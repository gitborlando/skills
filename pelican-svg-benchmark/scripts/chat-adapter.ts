import { decodeFrame, finishStream, inspectOutput, newAttempt, receiveStream, setUsage } from '#pelican/sse-reader';
import type { Frame } from '#pelican/sse-reader';
import type { Attempt, RequestOptions, Usage } from '#pelican/types';

type ChatChunk = {
  model?: string;
  reasoning?: Attempt['returnedReasoning'];
  reasoning_effort?: string;
  usage?: Usage;
  instructionsTokens?: number;
  error?: unknown;
  choices?: { index?: number; delta?: { content?: string; reasoning_summary?: string }; finish_reason?: string }[];
};
type Snapshot = { output: string[]; summary: string[] };

const readContent = (attempt: Attempt, snapshot: Snapshot, chunk: ChatChunk, elapsedMs: number, rawPayload: string) => {
  const choice = chunk.choices?.find(choice => (choice.index ?? 0) === 0);
  const delta = choice?.delta;
  if (typeof delta?.content === 'string' && delta.content) {
    attempt.ttftMs ??= elapsedMs;
    snapshot.output.push(delta.content);
  }
  if (typeof delta?.reasoning_summary === 'string') snapshot.summary.push(delta.reasoning_summary);
  if (!choice?.finish_reason) return;
  attempt.responseStatus = choice.finish_reason;
  if (['stop', 'tool_calls', 'function_call'].includes(choice.finish_reason)) return;

  attempt.failureKind = 'upstream_cutoff';
  attempt.rawError = `finish_reason=${choice.finish_reason}\n${rawPayload}`;
};

const receiveEvent = (attempt: Attempt, snapshot: Snapshot, frame: Frame, elapsedMs: number) => {
  if (frame.payload === '[DONE]') {
    if (!attempt.responseStatus) {
      attempt.failureKind = 'upstream_cutoff';
      attempt.rawError = '[DONE] without finish_reason';
    }
    return true;
  }
  const chunk = decodeFrame<ChatChunk>(frame);
  if (typeof chunk.model === 'string') attempt.returnedModel = chunk.model;
  if (chunk.reasoning && typeof chunk.reasoning === 'object') attempt.returnedReasoning = chunk.reasoning;
  if (typeof chunk.reasoning_effort === 'string') attempt.returnedReasoning = { ...attempt.returnedReasoning, effort: chunk.reasoning_effort };
  setUsage(attempt, chunk.usage, chunk.instructionsTokens);
  if (chunk.error || frame.event === 'error') {
    attempt.responseStatus = 'error';
    attempt.failureKind = 'upstream_cutoff';
    attempt.rawError = frame.payload;
    return true;
  }
  readContent(attempt, snapshot, chunk, elapsedMs, frame.payload);
  return false;
};

export const runChat = async (options: RequestOptions) => {
  const attempt = newAttempt(options.effort);
  const snapshot: Snapshot = { output: [], summary: [] };
  const request = {
    model: options.model, messages: [{ role: 'user', content: options.prompt }],
    reasoning_effort: options.effort, stream: true, stream_options: { include_usage: true },
  };
  await receiveStream(options, 'chat/completions', request, attempt,
    (frame, elapsedMs) => receiveEvent(attempt, snapshot, frame, elapsedMs));
  const output = snapshot.output.join('');
  inspectOutput(attempt, output, options);
  return finishStream(attempt, output, snapshot.summary.join(''), options.apiKey);
};
