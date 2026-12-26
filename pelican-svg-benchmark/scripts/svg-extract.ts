import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { SvgStats } from '#pelican/types';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
const XML_SPACE = '[ \\t\\r\\n]';
// XML 1.0 NameStartChar, without the colon used to separate a QName.
const NAME_START = 'A-Z_a-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C-\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD\u{10000}-\u{EFFFF}';
const NAME_CHAR = `${NAME_START}0-9.\\-\u00B7\u0300-\u036F\u203F-\u2040`;
const NCNAME = `[${NAME_START}][${NAME_CHAR}]*`;
const QNAME = `(?:${NCNAME}:)?${NCNAME}`;
const ATTRIBUTE_EQUALS = `${XML_SPACE}*=${XML_SPACE}*`;
const ATTRIBUTE = new RegExp(`(${QNAME})${ATTRIBUTE_EQUALS}(?:"([^"<]*)"|'([^'<]*)')`, 'gu');
const START_TAG = new RegExp(`<(${QNAME})((?:${XML_SPACE}+${QNAME}${ATTRIBUTE_EQUALS}(?:"[^"<]*"|'[^'<]*'))*)${XML_SPACE}*(/?)>`, 'uy');
const END_TAG = new RegExp(`</(${QNAME})${XML_SPACE}*>`, 'uy');
const PI = new RegExp(`<\\?([:${NAME_START}][:${NAME_CHAR}]*)(?:${XML_SPACE}[\\s\\S]*?)?\\?>`, 'uy');
const COMMENT = /<!--([\s\S]*?)-->/y;
const CDATA = /<!\[CDATA\[([\s\S]*?)\]\]>/y;
const ROOT_OR_ATOM = new RegExp(`<!--[\\s\\S]*?-->|<!\\[CDATA\\[[\\s\\S]*?\\]\\]>|<\\?[\\s\\S]*?\\?>|<!DOCTYPE\\b|<(?:${NCNAME}:)?svg(?=[\\t\\n\\r />])`, 'gu');
const INVALID_CHAR = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const REFERENCE = /&(?:amp|lt|gt|apos|quot|#[0-9]+|#x[0-9a-fA-F]+);|&/g;
const ENTITIES = new Map([['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'], ['&apos;', "'"], ['&quot;', '"']]);
const SMIL_ELEMENTS = new Set(['animate', 'animateMotion', 'animateTransform', 'animateColor', 'set']);

type Frame = { name: string; namespaces: ReadonlyMap<string, string>; styleText?: string[] };
type Metrics = { paths: number; animationElements: number; cssKeyframes: boolean };

const decodeXml = (text: string) => {
  if (INVALID_CHAR.test(text)) return null;

  let valid = true;
  const decoded = text.replace(REFERENCE, (reference: string) => {
    const entity = ENTITIES.get(reference);
    if (entity !== undefined) return entity;
    if (reference !== '&') {
      const hex = reference.startsWith('&#x');
      const codePoint = Number.parseInt(reference.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
      if (codePoint <= 0x10FFFF) {
        const character = String.fromCodePoint(codePoint);
        if (!INVALID_CHAR.test(character)) return character;
      }
    }
    valid = false;
    return '';
  });
  return valid ? decoded : null;
};

const splitName = (name: string) => {
  const colon = name.indexOf(':');
  return colon === -1 ? ['', name] : [name.slice(0, colon), name.slice(colon + 1)];
};

const readNamespaces = (attributes: Map<string, string>, inherited: ReadonlyMap<string, string>) => {
  let declarations: Map<string, string> | undefined;
  for (const [name, uri] of attributes) {
    const [prefix, localName] = splitName(name);
    if (name !== 'xmlns' && prefix !== 'xmlns') continue;

    const declared = name === 'xmlns' ? '' : localName;
    if (declared === 'xmlns' || uri === XMLNS_NS || (declared === 'xml') !== (uri === XML_NS)) return null;
    if (declared && !uri) return null;
    declarations ??= new Map(inherited);
    declarations.set(declared, uri);
  }
  return declarations ?? inherited;
};

const readAttributes = (source: string, inherited: ReadonlyMap<string, string>) => {
  const attributes = new Map<string, string>();
  for (const [, name, doubleQuoted, singleQuoted] of source.matchAll(ATTRIBUTE)) {
    const value = decodeXml((doubleQuoted ?? singleQuoted).replace(/\r\n|[\r\n\t]/g, ' '));
    if (attributes.has(name) || value === null) return null;
    attributes.set(name, value);
  }

  const namespaces = readNamespaces(attributes, inherited);
  if (!namespaces) return null;

  const expandedNames = new Set<string>();
  for (const name of attributes.keys()) {
    const [prefix, localName] = splitName(name);
    if (name === 'xmlns' || prefix === 'xmlns') continue;
    const uri = prefix ? namespaces.get(prefix) : '';
    const expanded = `${uri}\0${localName}`;
    if (uri === undefined || expandedNames.has(expanded)) return null;
    expandedNames.add(expanded);
  }
  return namespaces;
};

const INITIAL_NAMESPACES = new Map([['', ''], ['xml', XML_NS]]);

const openElement = (opening: RegExpExecArray, frames: Frame[], metrics: Metrics) => {
  const [, name, attributes, selfClosing] = opening;
  const namespaces = readAttributes(attributes, frames.at(-1)?.namespaces ?? INITIAL_NAMESPACES);
  if (!namespaces) return false;

  const [prefix, localName] = splitName(name);
  const uri = namespaces.get(prefix);
  if (uri === undefined || (frames.length === 0 && (localName !== 'svg' || uri !== SVG_NS))) return false;

  const inSvg = uri === SVG_NS;
  if (inSvg && localName === 'path') metrics.paths++;
  if (inSvg && SMIL_ELEMENTS.has(localName)) metrics.animationElements++;
  if (!selfClosing) frames.push({ name, namespaces, styleText: inSvg && localName === 'style' ? [] : undefined });
  return true;
};

const hasKeyframes = (css: string) => {
  const cssTokens = /\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|@(?:-webkit-)?keyframes(?![\w\u0080-\uFFFF-])/gi;
  return Array.from(css.matchAll(cssTokens)).some(([token]) => token.startsWith('@'));
};

const scanNonElement = (text: string, cursor: number, frame: Frame) => {
  if (text.startsWith('<!', cursor)) {
    COMMENT.lastIndex = CDATA.lastIndex = cursor;
    const comment = COMMENT.exec(text);
    if (comment) return /--|-$/.test(comment[1]) || INVALID_CHAR.test(comment[1]) ? null : COMMENT.lastIndex;
    const cdata = CDATA.exec(text);
    if (!cdata || INVALID_CHAR.test(cdata[1])) return null;
    frame.styleText?.push(cdata[1]);
    return CDATA.lastIndex;
  }
  PI.lastIndex = cursor;
  const instruction = PI.exec(text);
  if (!instruction || /^xml$/i.test(instruction[1]) || INVALID_CHAR.test(instruction[0])) return null;
  return PI.lastIndex;
};

const scanMarkup = (text: string, cursor: number, frames: Frame[], metrics: Metrics) => {
  const frame = frames.at(-1);
  if (frame && (text.startsWith('<!', cursor) || text.startsWith('<?', cursor))) return scanNonElement(text, cursor, frame);

  END_TAG.lastIndex = cursor;
  const closing = END_TAG.exec(text);
  if (closing) {
    if (!frame || frame.name !== closing[1]) return null;
    if (frame.styleText && hasKeyframes(frame.styleText.join(''))) metrics.cssKeyframes = true;
    frames.pop();
    return END_TAG.lastIndex;
  }

  START_TAG.lastIndex = cursor;
  const opening = START_TAG.exec(text);
  return opening && openElement(opening, frames, metrics) ? START_TAG.lastIndex : null;
};

const scanSvg = (text: string, start: number) => {
  const frames: Frame[] = [];
  const metrics: Metrics = { paths: 0, animationElements: 0, cssKeyframes: false };
  let cursor = start;
  do {
    const markupStart = text.indexOf('<', cursor);
    if (markupStart === -1) return null;

    const content = text.slice(cursor, markupStart);
    const decoded = decodeXml(content);
    if (decoded === null || content.includes(']]>')) return null;
    frames.at(-1)?.styleText?.push(decoded);

    const markupEnd = scanMarkup(text, markupStart, frames, metrics);
    if (markupEnd === null) return null;
    cursor = markupEnd;
  } while (frames.length > 0);

  return { end: cursor, metrics };
};

const READ_SVG_XML = `
$ErrorActionPreference = 'Stop'
try {
  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false, $true)
  $settings = [Xml.XmlReaderSettings]::new()
  $settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit
  $settings.XmlResolver = $null
  $reader = [Xml.XmlReader]::Create([IO.StringReader]::new([Console]::In.ReadToEnd()), $settings)
  try {
    if ($reader.MoveToContent() -ne [Xml.XmlNodeType]::Element -or $reader.LocalName -cne 'svg' -or $reader.NamespaceURI -cne '${SVG_NS}') { exit 2 }
    while ($reader.Read()) {}
  } finally { $reader.Dispose() }
} catch [Xml.XmlException] { exit 2 }
`;

const passesNativeValidation = (svg: string) => {
  if (process.platform !== 'win32') return true;

  const validation = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', READ_SVG_XML], {
    input: svg, encoding: 'utf8', timeout: 15_000, windowsHide: true,
  });
  if (validation.error && 'code' in validation.error && validation.error.code === 'ENOENT') return true;
  return validation.status === 0;
};

const scanCandidates = (outputText: string) => {
  const candidates: { start: number; end: number; metrics: Metrics }[] = [];
  let scannedEnd = 0;
  for (const match of outputText.matchAll(ROOT_OR_ATOM)) {
    const [markup] = match;
    const start = match.index;
    if (start < scannedEnd) continue;
    if (markup.startsWith('<!DOCTYPE')) return null;
    if (markup.startsWith('<!') || markup.startsWith('<?')) continue;
    const candidate = scanSvg(outputText, start);
    if (!candidate) continue;
    candidates.push({ start, ...candidate });
    scannedEnd = candidate.end;
  }

  return candidates.sort((left, right) => (right.end - right.start) - (left.end - left.start));
};

export const extractSvg = (outputText: string): SvgStats | null => {
  const candidates = scanCandidates(outputText);
  if (!candidates) return null;
  for (const { start, end, metrics } of candidates) {
    const svg = outputText.slice(start, end);
    if (!passesNativeValidation(svg)) continue;
    return {
      svg, bytes: Buffer.byteLength(svg), sha256: createHash('sha256').update(svg).digest('hex'),
      smil: metrics.animationElements > 0, ...metrics,
    };
  }
  return null;
};
