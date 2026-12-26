import { runChat } from '#pelican/chat-adapter';
import { runResponses } from '#pelican/responses-adapter';
import { errorText, redact } from '#pelican/sse-reader';
import { PROBE_PROMPT, UNSUPPORTED_PROTOCOL } from '#pelican/types';
import type { Attempt, Benchmark, ProbeFingerprint, ProbeReport, Protocol, RequestOptions } from '#pelican/types';

const listModels = async (apiOrigin: string, apiKey: string, timeoutMs: number) => {
  let modelsHttpStatus = null;
  try {
    const response = await fetch(`${apiOrigin}/v1/models`, {
      headers: { Authorization: `Bearer ${apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    });
    modelsHttpStatus = response.status;
    const body = await response.text();
    if (!response.ok) return { modelsHttpStatus, models: [], modelsRawError: redact(body, apiKey) };
    const catalog: { data?: { id?: string }[] } = JSON.parse(body);
    const models = (catalog.data ?? []).flatMap(model => typeof model.id === 'string' ? [redact(model.id, apiKey)] : []);
    return { modelsHttpStatus, models, modelsRawError: null };
  } catch (failure) {
    return { modelsHttpStatus, models: [], modelsRawError: redact(errorText(failure), apiKey) };
  }
};

export const runProtocol = (protocol: Protocol, options: RequestOptions) => {
  if (protocol === 'chat') return runChat(options);
  return runResponses(options);
};

const rejectedField = (attempt: Attempt, omitted: string[]) => {
  if (![400, 422].includes(attempt.httpStatus ?? 0)) return undefined;
  const error = attempt.rawError ?? '';
  if (!/unknown|invalid|unsupported|unrecognized|not (?:supported|allowed|permitted)|unexpected|extra|disabled/i.test(error)) return undefined;
  if (!omitted.includes('reasoning.summary') && /reasoning[.\s_"']+summary|\bsummary\b/i.test(error)) return 'reasoning.summary';
  if (!omitted.includes('store') && /\bstore\b/i.test(error)) return 'store';
  return undefined;
};

const fingerprintModel = async (benchmark: Benchmark, model: string, apiKey: string, timeoutMs: number): Promise<ProbeFingerprint> => {
  const deadline = Date.now() + timeoutMs;
  const fingerprint: ProbeFingerprint = {
    model, protocol: benchmark.protocol === 'chat' ? 'chat' : 'responses', omittedFields: [], attempts: [],
  };
  while (Date.now() < deadline) {
    const budgetMs = Math.max(1, deadline - Date.now());
    const attempt = await runProtocol(fingerprint.protocol, {
      apiOrigin: benchmark.apiOrigin, apiKey, model, effort: benchmark.efforts[0], prompt: PROBE_PROMPT,
      idleMs: budgetMs + 1, totalMs: budgetMs, omittedFields: fingerprint.omittedFields, probe: true,
    });
    fingerprint.attempts.push(attempt);
    if (fingerprint.protocol === 'chat') break;
    if (benchmark.protocol === 'auto' && UNSUPPORTED_PROTOCOL.includes(attempt.httpStatus ?? 0)) {
      if (Date.now() >= deadline) break;
      fingerprint.protocol = 'chat';
      continue;
    }
    const field = rejectedField(attempt, fingerprint.omittedFields);
    if (!field || Date.now() >= deadline) break;
    fingerprint.omittedFields.push(field);
  }
  return fingerprint;
};

export const probeRelay = async (benchmark: Benchmark, apiKey: string, timeoutMs: number): Promise<ProbeReport> => {
  const [catalog, fingerprints] = await Promise.all([
    listModels(benchmark.apiOrigin, apiKey, timeoutMs),
    Promise.all(benchmark.models.map(model => fingerprintModel(benchmark, model, apiKey, timeoutMs))),
  ]);
  return { ...catalog, fingerprints };
};

export const printProbe = (probe: ProbeReport) => {
  console.log(`/models HTTP=${probe.modelsHttpStatus ?? '—'} models=${probe.models.length}${probe.modelsRawError ? ` error=${probe.modelsRawError}` : ''}`);
  console.table(probe.fingerprints.map(fingerprint => {
    const attempt = fingerprint.attempts.at(-1);
    return {
      model: fingerprint.model, protocol: fingerprint.protocol, http: attempt?.httpStatus,
      requested: attempt?.effortRequested, returnedModel: attempt?.returnedModel, effort: attempt?.returnedReasoning?.effort,
      input: attempt?.usage?.input_tokens ?? attempt?.usage?.prompt_tokens, instructions: attempt?.instructionsTokens,
      elapsedMs: attempt?.elapsedMs, omitted: fingerprint.omittedFields.join(', '),
      anomalies: attempt?.anomalies.map(anomaly => anomaly.code).join(', '),
      rawError: attempt?.rawError,
    };
  }));
};
