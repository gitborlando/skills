import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const protocols = ['gemini', 'openai-chat', 'openai-responses', 'anthropic'] as const;
export type Protocol = typeof protocols[number];
export type JsonObject = Record<string, unknown>;

type Overrides = {
  provider?: string;
  model?: string;
  baseURL?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  protocol?: Protocol;
  authHeader?: string;
};

export class ProbeError extends Error {}

export const object = (value: unknown): JsonObject =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};

const text = (value: unknown) => typeof value === 'string' ? value : undefined;

export const parseJsonc = (source: string): unknown => {
  const output: string[] = [];
  let state: 'string' | 'line' | 'block' | 'plain' = 'plain';
  let pendingComma: number | undefined;
  let previousToken = '';

  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    const next = source[index + 1];
    if (state === 'string') {
      output.push(char);
      if (char === '\\' && next !== undefined) output.push(source[++index]);
      else if (char === '"') state = 'plain';
      continue;
    }
    if (state === 'line' && char !== '\n' && char !== '\r') continue;
    if (state === 'line') state = 'plain';
    if (state === 'block') {
      if (char === '*' && next === '/') {
        state = 'plain';
        index++;
      }
      continue;
    }
    if (char === '/' && (next === '/' || next === '*')) {
      state = next === '/' ? 'line' : 'block';
      output.push(' ');
      index++;
      continue;
    }

    if (!/\s/.test(char)) {
      if (pendingComma !== undefined && (char === ']' || char === '}')) output[pendingComma] = '';
      pendingComma = char === ',' && !['[', '{', ','].includes(previousToken) ? output.length : undefined;
      previousToken = char;
    }
    if (char === '"') state = 'string';
    output.push(char);
  }

  if (state === 'block') throw new ProbeError('配置中存在未闭合的 JSONC 块注释。');
  return JSON.parse(output.join('').replace(/^\uFEFF/, ''));
};

const readConfig = () => {
  const configDirectory = join(homedir(), '.config', 'opencode');
  for (const filename of ['opencode.jsonc', 'opencode.json']) {
    try {
      return object(parseJsonc(readFileSync(join(configDirectory, filename), 'utf8')));
    } catch (error) {
      if (object(error).code === 'ENOENT') continue;
      if (error instanceof ProbeError) throw error;
      throw new ProbeError('无法读取或解析 OpenCode 全局配置。');
    }
  }
  return {};
};

const expandEnvironment = (value: string) => value.replace(/\{env:([^{}]+)\}/g, (_, variable: string) => {
  const resolved = process.env[variable];
  if (resolved === undefined) throw new ProbeError('配置引用的环境变量未设置；其内容为 <REDACTED>。');
  return resolved;
});

const parseBaseURL = (url: string) => {
  const parsed = URL.parse(url);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new ProbeError('baseURL 必须为不含用户名、密码、查询串或片段的 HTTP(S) URL。');
  }
  if (parsed.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new ProbeError('远程 baseURL 必须使用 HTTPS。');
  }
  return parsed.href.replace(/\/+$/, '');
};

const inferProtocol = (providerPackage: string, baseURL: string): Protocol => {
  const parsed = new URL(baseURL);
  if (parsed.pathname.endsWith('/responses')) return 'openai-responses';
  if (parsed.pathname.endsWith('/messages')) return 'anthropic';
  if (parsed.pathname.endsWith('/chat/completions')) return 'openai-chat';
  if (/google|gemini/i.test(providerPackage) || parsed.hostname === 'generativelanguage.googleapis.com') return 'gemini';
  if (/anthropic/i.test(providerPackage) || parsed.hostname === 'api.anthropic.com') return 'anthropic';
  const responsesPackage = /(?:^|\/)openai(?:-responses)?$/i.test(providerPackage);
  if (responsesPackage || parsed.hostname === 'api.openai.com' && !/compatible/i.test(providerPackage)) {
    return 'openai-responses';
  }
  return 'openai-chat';
};

const selectModel = (config: JsonObject, overrides: Overrides) => {
  const providers = object(config.providers);
  const defaultModel = (text(config.model) ?? '').split('#', 1)[0];
  const slash = defaultModel.indexOf('/');
  const defaultProvider = slash > 0 ? defaultModel.slice(0, slash) : '';
  const providerID = overrides.provider ?? (Object.hasOwn(providers, 'gemini') ? 'gemini' : defaultProvider);
  const provider = Object.hasOwn(providers, providerID) ? object(providers[providerID]) : {};
  const models = object(provider.models);
  const matchingDefault = defaultProvider === providerID && slash > 0 ? defaultModel.slice(slash + 1) : undefined;
  const model = (overrides.model ?? matchingDefault ?? Object.keys(models)[0])?.split('#', 1)[0];
  if (!model || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(model)) {
    throw new ProbeError('无法确定有效模型，请指定 --provider 和/或 --model。');
  }

  const modelSettings = Object.hasOwn(models, model) ? object(object(models[model]).settings) : {};
  return { provider, model, modelSettings };
};

const defaultAuthHeader: Record<Protocol, string> = {
  gemini: 'x-goog-api-key',
  anthropic: 'x-api-key',
  'openai-chat': 'Authorization',
  'openai-responses': 'Authorization',
};

const buildHeaders = (protocol: Protocol, overrides: Overrides, settings: JsonObject) => {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  const authHeader = overrides.authHeader ?? defaultAuthHeader[protocol];
  const explicitKey = overrides.apiKey ?? (overrides.apiKeyEnv === undefined ? undefined : process.env[overrides.apiKeyEnv]);
  if (overrides.apiKeyEnv !== undefined && !explicitKey) throw new ProbeError('显式指定的 API 密钥环境变量为空或未设置：<REDACTED>。');

  try {
    for (const [name, value] of Object.entries(object(settings.headers))) {
      if (typeof value === 'string') headers.set(name, expandEnvironment(value));
    }
    const configuredKey = text(settings.apiKey);
    const key = explicitKey ?? (configuredKey === undefined ? undefined : expandEnvironment(configuredKey));
    if (key !== undefined && !key.trim()) throw new ProbeError('API 密钥为空：<REDACTED>。');
    if (key) {
      for (const name of Object.values(defaultAuthHeader)) headers.delete(name);
      const value = authHeader.toLowerCase() === 'authorization' && !/^Bearer\s/i.test(key) ? `Bearer ${key}` : key;
      headers.set(authHeader, value);
    }
    if (protocol === 'anthropic' && !headers.has('anthropic-version')) headers.set('anthropic-version', '2023-06-01');
  } catch (error) {
    if (error instanceof ProbeError) throw error;
    throw new ProbeError('请求头或凭据无效：<REDACTED>。');
  }

  return headers;
};

export const loadConnection = (overrides: Overrides) => {
  const { provider, model, modelSettings } = selectModel(readConfig(), overrides);
  const settings = object(provider.settings);
  const configuredBase = text(settings.baseURL);
  const requestedBase = overrides.baseURL ?? configuredBase;
  if (!requestedBase) throw new ProbeError('未配置 baseURL，请指定 --base-url。');

  const baseURL = parseBaseURL(expandEnvironment(requestedBase));
  // Do not forward credentials or other configured headers to another endpoint.
  let useConfiguredHeaders = overrides.baseURL === undefined;
  if (overrides.baseURL !== undefined && configuredBase) {
    try {
      useConfiguredHeaders = baseURL === parseBaseURL(expandEnvironment(configuredBase));
    } catch {
      useConfiguredHeaders = false;
    }
  }
  const protocol = overrides.protocol ?? inferProtocol(text(provider.package) ?? '', baseURL);
  const headers = buildHeaders(protocol, overrides, useConfiguredHeaders ? settings : {});
  return { model, modelSettings, baseURL, protocol, headers };
};

// Only fixed, locally authored messages cross the reporting boundary.
export const safeError = (error: unknown) => error instanceof ProbeError ? error.message : '发生未预期错误；详细信息不输出（<REDACTED>）。';
