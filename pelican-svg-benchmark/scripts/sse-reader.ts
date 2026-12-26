import { renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { extractSvg } from '#pelican/svg-extract';
import type { Attempt, FailureKind, RequestOptions, Usage } from '#pelican/types';

export type Frame = { event: string; payload: string };
type RequestClock = ReturnType<typeof startClock>;
export const isAuthFailure = (attempt: Attempt) => attempt.httpStatus === 401 || attempt.httpStatus === 403;

export const redact = (text: string, key: string) => {
  if (!key) return text;
  const variants = [key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1)];
  return variants.reduce((safeText, variant) => safeText.replaceAll(variant, '[REDACTED]'), text);
};

export const writeSafe = (path: string, content: string, key: string) => {
  if (key && (redact(content, key) !== content || redact(path, key) !== path)) {
    throw new Error('输出内容或路径含凭据，已阻止写入');
  }
  const stagingPath = `${path}.${randomUUID()}.partial`;
  writeFileSync(stagingPath, content, { flag: 'wx' });
  renameSync(stagingPath, path);
};

export const errorText = (failure: unknown): string => {
  if (!(failure instanceof Error)) return String(failure);
  if (!failure.cause) return failure.message;
  return `${failure.message}: ${errorText(failure.cause)}`;
};

class ProtocolError extends Error {}
class ClientTimeout extends Error {
  kind: FailureKind;
  constructor(kind: FailureKind, durationMs: number) {
    super(`${kind} after ${durationMs / 1000}s`);
    this.kind = kind;
  }
}

const startClock = (idleMs: number, totalMs: number, roundSignal?: AbortSignal) => {
  const controller = new AbortController();
  const stopForRound = () => controller.abort(roundSignal?.reason);
  const detachRound = () => roundSignal?.removeEventListener('abort', stopForRound);
  if (roundSignal?.aborted) stopForRound();
  else roundSignal?.addEventListener('abort', stopForRound, { once: true });

  const abortAfter = (kind: FailureKind, durationMs: number) => setTimeout(
    () => controller.abort(new ClientTimeout(kind, durationMs)), durationMs,
  );
  let idleTimer = abortAfter('client_idle_timeout', idleMs);
  const totalTimer = abortAfter('client_total_timeout', totalMs);

  return {
    signal: controller.signal,
    roundAborted: () => Boolean(roundSignal?.aborted && controller.signal.reason === roundSignal.reason),
    detachRound,
    onChunk: () => { clearTimeout(idleTimer); idleTimer = abortAfter('client_idle_timeout', idleMs); },
    stopErrorBody: () => controller.abort(new Error('HTTP 错误正文 5 秒内未读完；保留已收到的原文')),
    close: () => { detachRound(); clearTimeout(idleTimer); clearTimeout(totalTimer); },
  };
};

const frameReader = (onFrame: (frame: Frame) => boolean) => {
  let lineBuffer = '';
  let payloadLines: string[] = [];
  let event = '';
  const receiveLine = (line: string) => {
    if (line.startsWith('data:')) payloadLines.push(line.slice(5).replace(/^ /, ''));
    if (line.startsWith('event:')) event = line.slice(6).replace(/^ /, '');
    if (line) return false;
    const frame = { event, payload: payloadLines.join('\n') };
    payloadLines = [];
    event = '';
    return Boolean(frame.payload) && onFrame(frame);
  };
  const receiveText = (text: string) => {
    const lines = (lineBuffer + text).split(/\r\n|\n|\r(?!$)/);
    lineBuffer = lines.pop() ?? '';
    return lines.some(receiveLine);
  };
  return { receiveText, finish: () => lineBuffer.endsWith('\r') && receiveText('\n') };
};

const consumeBody = async (body: ReadableStream<Uint8Array>, clock: RequestClock, onText: (text: string) => boolean) => {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return onText(decoder.decode());
      clock.onChunk();
      if (onText(decoder.decode(chunk.value, { stream: true }))) return true;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
};

export const decodeFrame = <Event extends object>(frame: Frame): Event => {
  try {
    const event = JSON.parse(frame.payload);
    if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('payload 不是 JSON object');
    return event;
  } catch (failure) {
    throw new ProtocolError(`SSE ${frame.event || 'data'}: ${errorText(failure)}\n${frame.payload}`);
  }
};

export const newAttempt = (effortRequested: string): Attempt => ({
  effortRequested, startedAt: new Date().toISOString(), returnedModel: null, returnedReasoning: null,
  httpStatus: null, responseStatus: null, elapsedMs: 0, ttftMs: null, usage: null, instructionsTokens: null,
  rawError: null, failureKind: null, partialOutputChars: 0, partialOutputPreview: '', reasoningSummary: '',
  svg: null, anomalies: [],
});

export const setUsage = (attempt: Attempt, usage: Usage | undefined, instructionsTokens?: number) => {
  if (usage) attempt.usage = usage;
  const observed = instructionsTokens ?? usage?.attribution?.request_fields?.instructions?.input_tokens;
  if (typeof observed === 'number' && Number.isSafeInteger(observed) && observed >= 0) attempt.instructionsTokens = observed;
};

const readErrorBody = async (response: Response, clock: RequestClock, attempt: Attempt) => {
  if (!response.body) return;
  const bodyDeadline = setTimeout(clock.stopErrorBody, 5_000);
  try {
    await consumeBody(response.body, clock, text => { attempt.rawError += text; return false; });
  } finally {
    clearTimeout(bodyDeadline);
  }
};

const readHttp = async (response: Response, clock: RequestClock, attempt: Attempt, onFrame: (frame: Frame) => boolean) => {
  if (!response.ok) {
    attempt.failureKind = response.status >= 500 ? 'upstream_cutoff' : 'http';
    attempt.rawError = `HTTP ${response.status}\n`;
    await readErrorBody(response, clock, attempt);
    return;
  }
  if (!response.body) throw new ProtocolError('没有 SSE 响应体');
  if (!/^text\/event-stream(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')) {
    attempt.failureKind = 'protocol';
    attempt.rawError = `预期 text/event-stream，实际 ${response.headers.get('content-type')}\n`;
    await readErrorBody(response, clock, attempt);
    return;
  }
  const frames = frameReader(onFrame);
  if (await consumeBody(response.body, clock, frames.receiveText) || frames.finish()) return;

  attempt.failureKind ??= 'upstream_cutoff';
  attempt.rawError = [attempt.rawError, 'SSE EOF before a terminal event'].filter(Boolean).join('\n');
};

const recordReceiveError = (attempt: Attempt, clock: RequestClock, failure: unknown) => {
  const reason = clock.signal.aborted ? clock.signal.reason : failure;
  attempt.rawError = [attempt.rawError, errorText(reason)].filter(Boolean).join('\n');
  if (attempt.failureKind === 'http' || attempt.failureKind === 'protocol' || (attempt.httpStatus ?? 0) >= 500) return;
  if (clock.roundAborted()) { attempt.failureKind = 'round_aborted'; return; }
  if (reason instanceof ClientTimeout) { attempt.failureKind = reason.kind; return; }
  if (reason instanceof ProtocolError || reason instanceof SyntaxError) { attempt.failureKind = 'protocol'; return; }
  attempt.failureKind = attempt.httpStatus === null ? 'network' : 'upstream_cutoff';
};

export const receiveStream = async (options: RequestOptions, endpoint: string, body: object, attempt: Attempt, onFrame: (frame: Frame, elapsedMs: number) => boolean) => {
  const startedMs = performance.now();
  const clock = startClock(options.idleMs, options.totalMs, options.roundSignal);
  const elapsed = () => Math.round(performance.now() - startedMs);
  try {
    const response = await fetch(`${options.apiOrigin}/v1/${endpoint}`, {
      method: 'POST', redirect: 'error', signal: clock.signal,
      headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
    });
    attempt.httpStatus = response.status;
    if (isAuthFailure(attempt)) {
      clock.detachRound();
      options.onAuthFailure?.(response.status);
    }
    await readHttp(response, clock, attempt, frame => onFrame(frame, elapsed()));
  } catch (failure) {
    recordReceiveError(attempt, clock, failure);
  } finally {
    clock.close();
    attempt.elapsedMs = elapsed();
  }
};

const redactJson = (value: unknown, apiKey: string): unknown => {
  if (typeof value === 'string') return redact(value, apiKey);
  if (Array.isArray(value)) return value.map(entry => redactJson(entry, apiKey));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .map(([field, fieldValue]) => [redact(field, apiKey), redactJson(fieldValue, apiKey)]));
  return value;
};

export const finishStream = (attempt: Attempt, output: string, summary: string, apiKey: string): Attempt => {
  const safeAttempt = redactJson(attempt, apiKey) as Attempt;
  safeAttempt.partialOutputChars = [...output].length;
  safeAttempt.partialOutputPreview = [...redact(output, apiKey)].slice(0, 400).join('');
  safeAttempt.reasoningSummary = redact(summary, apiKey);
  return safeAttempt;
};

export const inspectOutput = (attempt: Attempt, output: string, options: RequestOptions) => {
  if (options.probe) return;
  if (attempt.failureKind && attempt.failureKind !== 'upstream_cutoff') return;
  const candidate = extractSvg(redact(output, options.apiKey));
  attempt.svgValidation = candidate ? 'valid' : 'invalid';
  if (attempt.failureKind) return;
  attempt.svg = candidate;
  if (attempt.svg) return;
  attempt.failureKind = 'invalid_svg';
  attempt.rawError = '未提取到完整闭合且通过 XML 校验的 SVG';
};
