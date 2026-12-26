import { decodeFrame, finishStream, inspectOutput, newAttempt, receiveStream, setUsage } from '#pelican/sse-reader';
import type { Frame } from '#pelican/sse-reader';
import type { Attempt, RequestOptions, Usage } from '#pelican/types';

type Part = { type?: string; text?: string };
type ResponseOutput = { content?: Part[]; summary?: Part[] };
type RelayResponse = {
  status?: string;
  model?: string;
  reasoning?: Attempt['returnedReasoning'];
  usage?: Usage;
  instructionsTokens?: number;
  output?: ResponseOutput[];
  error?: unknown;
  incomplete_details?: unknown;
};
type RelayEvent = { type?: string; delta?: string; response?: RelayResponse; error?: unknown };
type Snapshot = { output: string[]; summary: string[] };

const requestBody = (options: RequestOptions) => {
  const reasoning: Record<string, unknown> = { effort: options.effort };
  const request: Record<string, unknown> = { model: options.model, input: options.prompt, stream: true, reasoning };
  if (!options.omittedFields.includes('reasoning.summary')) reasoning.summary = 'auto';
  if (!options.omittedFields.includes('store')) request.store = false;
  return request;
};

const applyResponse = (attempt: Attempt, response: RelayResponse | undefined) => {
  if (!response) return;
  if (typeof response.status === 'string') attempt.responseStatus = response.status;
  if (typeof response.model === 'string') attempt.returnedModel = response.model;
  if (response.reasoning && typeof response.reasoning === 'object') attempt.returnedReasoning = response.reasoning;
  setUsage(attempt, response.usage, response.instructionsTokens);
};

const applyFinalContent = (snapshot: Snapshot, response: RelayResponse | undefined) => {
  const output = response?.output?.flatMap(entry => entry.content ?? [])
    .filter(part => part.type === 'output_text').map(part => part.text ?? '').join('');
  const summary = response?.output?.flatMap(entry => entry.summary ?? [])
    .filter(part => part.type === 'summary_text').map(part => part.text ?? '').join('\n\n');
  if (output && output.length >= snapshot.output.join('').length) snapshot.output = [output];
  if (summary) snapshot.summary = [summary];
};

const receiveEvent = (attempt: Attempt, snapshot: Snapshot, frame: Frame, elapsedMs: number) => {
  if (frame.payload === '[DONE]') return false;
  const event = decodeFrame<RelayEvent>(frame);
  const eventType = event.type ?? frame.event;
  applyResponse(attempt, event.response);
  if (eventType === 'response.output_text.delta' && typeof event.delta === 'string' && event.delta) {
    attempt.ttftMs ??= elapsedMs;
    snapshot.output.push(event.delta);
  }
  if (eventType === 'response.reasoning_summary_text.delta' && typeof event.delta === 'string') snapshot.summary.push(event.delta);
  if (!['response.completed', 'response.failed', 'response.incomplete', 'response.cancelled', 'error'].includes(eventType)) return false;

  applyFinalContent(snapshot, event.response);
  const terminalStatus = eventType.replace('response.', '');
  attempt.responseStatus = event.response?.status ?? terminalStatus;
  if (eventType !== 'response.completed' || attempt.responseStatus !== 'completed') {
    attempt.failureKind = 'upstream_cutoff';
    attempt.rawError = `${eventType}\n${frame.payload}`;
  }
  return true;
};

export const runResponses = async (options: RequestOptions) => {
  const attempt = newAttempt(options.effort);
  const snapshot: Snapshot = { output: [], summary: [] };
  await receiveStream(options, 'responses', requestBody(options), attempt,
    (frame, elapsedMs) => receiveEvent(attempt, snapshot, frame, elapsedMs));
  const output = snapshot.output.join('');
  inspectOutput(attempt, output, options);
  return finishStream(attempt, output, snapshot.summary.join(''), options.apiKey);
};
