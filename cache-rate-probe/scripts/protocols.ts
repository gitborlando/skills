import { object, ProbeError } from './config.ts';
import type { JsonObject, Protocol, loadConnection } from './config.ts';

type Connection = ReturnType<typeof loadConnection>;
type Prompt = { prefix: string; question: string; system?: string };
type Usage = Record<string, number>;

const toolName = 'lookup_inventory_record';
const toolDescription = 'Look up a synthetic inventory entry by its record ID. Do not call this tool for the probe.';
const toolParameters = {
  type: 'object',
  properties: { record_id: { type: 'string', description: 'Synthetic inventory record identifier' } },
  required: ['record_id'],
};
const functionDefinition = { name: toolName, description: toolDescription, parameters: toolParameters };
const anthropicCache = { type: 'ephemeral' };
const ready = 'READY';
const outputTokenLimit = 1024;

const geminiRequest = (connection: Connection, prompt: Prompt, stream: boolean) => {
  const { model, modelSettings } = connection;
  const thinkingConfig = object(modelSettings.thinkingConfig);
  const generationConfig = { maxOutputTokens: outputTokenLimit };
  const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';

  const body: JsonObject = {
    contents: [
      { role: 'user', parts: [{ text: prompt.prefix }] },
      { role: 'model', parts: [{ text: ready }] },
      { role: 'user', parts: [{ text: prompt.question }] },
    ],
    generationConfig,
  };
  if (prompt.system) {
    body.systemInstruction = { parts: [{ text: prompt.system }] };
    body.tools = [{ functionDeclarations: [functionDefinition] }];
    body.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    if (Object.keys(thinkingConfig).length) body.generationConfig = { ...generationConfig, thinkingConfig };
  }
  return { url: `${connection.baseURL}/models/${encodeURIComponent(model)}:${action}`, body };
};

const textTurns = (prompt: Prompt) => [
  { role: 'user', content: prompt.prefix },
  { role: 'assistant', content: ready },
  { role: 'user', content: prompt.question },
];

const openAIChatBody = (model: string, prompt: Prompt, stream: boolean) => ({
  model, stream, max_completion_tokens: outputTokenLimit,
  messages: [
    ...(prompt.system ? [{ role: 'system', content: prompt.system }] : []),
    ...textTurns(prompt),
  ],
  ...(stream && { stream_options: { include_usage: true } }),
  ...(prompt.system && { tools: [{ type: 'function', function: functionDefinition }], tool_choice: 'none' }),
});

const openAIResponsesBody = (model: string, prompt: Prompt, stream: boolean) => ({
  model, stream, input: textTurns(prompt), max_output_tokens: outputTokenLimit,
  ...(prompt.system && { instructions: prompt.system, tools: [{ type: 'function', ...functionDefinition }], tool_choice: 'none' }),
});

const anthropicBody = (model: string, prompt: Prompt, stream: boolean) => ({
  model, stream, max_tokens: outputTokenLimit,
  messages: [
    { role: 'user', content: [{ type: 'text', text: prompt.prefix, cache_control: anthropicCache }] },
    { role: 'assistant', content: ready },
    { role: 'user', content: prompt.question },
  ],
  ...(prompt.system && {
    system: [{ type: 'text', text: prompt.system, cache_control: anthropicCache }],
    tools: [{ name: toolName, description: toolDescription, input_schema: toolParameters }],
  }),
});

const buildRequest = (connection: Connection, prompt: Prompt, stream: boolean) => {
  const { protocol, model, baseURL } = connection;
  if (protocol === 'gemini') return geminiRequest(connection, prompt, stream);

  const suffix = { 'openai-chat': '/chat/completions', 'openai-responses': '/responses', anthropic: '/messages' }[protocol];
  const needsAnthropicVersion = protocol === 'anthropic' && !/\/(v\d+[a-z0-9]*|messages)$/i.test(baseURL);
  const versionedURL = needsAnthropicVersion ? `${baseURL}/v1` : baseURL;
  const url = versionedURL.endsWith(suffix) ? versionedURL : `${versionedURL}${suffix}`;
  if (protocol === 'anthropic') return { url, body: anthropicBody(model, prompt, stream) };
  if (protocol === 'openai-responses') return { url, body: openAIResponsesBody(model, prompt, stream) };
  return { url, body: openAIChatBody(model, prompt, stream) };
};

const tokenCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const pickUsage = (usage: JsonObject, keys: string[]) => {
  const summary: Usage = {};
  for (const key of keys) {
    const count = tokenCount(usage[key]);
    if (count !== undefined) summary[key] = count;
  }
  return summary;
};

const usageSummary = (protocol: Protocol, event: JsonObject): Usage => {
  if (protocol === 'gemini') {
    return pickUsage(object(event.usageMetadata), ['promptTokenCount', 'cachedContentTokenCount', 'candidatesTokenCount', 'thoughtsTokenCount']);
  }
  if (protocol === 'anthropic') {
    const usage = event.usage ?? object(event.message).usage;
    return pickUsage(object(usage), ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens']);
  }

  const usage = object(event.usage ?? object(event.response).usage);
  const detailsKey = protocol === 'openai-chat' ? 'prompt_tokens_details' : 'input_tokens_details';
  const summary = pickUsage(usage, ['prompt_tokens', 'cached_tokens', 'completion_tokens', 'input_tokens', 'output_tokens']);
  const detailedCount = tokenCount(object(usage[detailsKey]).cached_tokens);
  if (detailedCount !== undefined) summary[`${detailsKey}.cached_tokens`] = detailedCount;
  return summary;
};

const readSSE = async (body: ReadableStream<Uint8Array>, onEvent: (event: JsonObject) => void) => {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  let dataLines: string[] = [];
  const dispatch = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n');
    dataLines = [];
    if (!payload.trim() || payload.trim() === '[DONE]') return;
    onEvent(object(JSON.parse(payload)));
  };
  const acceptLine = (line: string) => {
    if (!line) dispatch();
    else if (line === 'data') dataLines.push('');
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  };

  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      pending += chunk.value;
      const complete = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
      const lines = complete.split(/\r\n|[\r\n]/);
      pending = (lines.pop() ?? '') + (pending.endsWith('\r') ? '\r' : '');
      for (const line of lines) acceptLine(line);
    }
    for (const line of pending.split(/\r\n|[\r\n]/)) acceptLine(line);
    dispatch();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
};

const normalizeUsage = (protocol: Protocol, usage: Usage) => {
  if (protocol === 'gemini') return { promptTokens: usage.promptTokenCount ?? null, cachedTokens: usage.cachedContentTokenCount ?? 0 };
  if (protocol === 'openai-chat') {
    const cached = usage['prompt_tokens_details.cached_tokens'] ?? usage.cached_tokens ?? 0;
    return { promptTokens: usage.prompt_tokens ?? null, cachedTokens: cached };
  }
  if (protocol === 'openai-responses') {
    return { promptTokens: usage.input_tokens ?? null, cachedTokens: usage['input_tokens_details.cached_tokens'] ?? 0 };
  }
  const cachedTokens = usage.cache_read_input_tokens ?? 0;
  const promptTokens = usage.input_tokens === undefined ? null : usage.input_tokens + cachedTokens + (usage.cache_creation_input_tokens ?? 0);
  return { promptTokens, cachedTokens };
};

const consumeResponse = async (response: Response, protocol: Protocol, stream: boolean, startedAt: number) => {
  const usage: Usage = {};
  let ttftMs: number | null = null;
  const isSSE = stream && !/application\/json/i.test(response.headers.get('content-type') ?? '');
  const accept = (event: JsonObject) => {
    if (event.error || ['error', 'response.failed'].includes(String(event.type))) {
      throw new ProbeError('接口返回错误事件；服务端原文不输出（<REDACTED>）。');
    }
    if (!Object.keys(event).length || event.type === 'ping') return;
    if (isSSE) ttftMs ??= Math.round(performance.now() - startedAt);

    Object.assign(usage, usageSummary(protocol, event));
  };

  if (isSSE && response.body) await readSSE(response.body, accept);
  else if (isSSE) throw new ProbeError('接口未返回 SSE 响应体。');
  else accept(object(await response.json()));
  return { ...normalizeUsage(protocol, usage), ttftMs, totalMs: Math.round(performance.now() - startedAt), usage };
};

export const runRequest = async (connection: Connection, prompt: Prompt, stream: boolean) => {
  const { url, body } = buildRequest(connection, prompt, stream);
  const headers = new Headers(connection.headers);
  headers.set('Accept', stream ? 'text/event-stream' : 'application/json');
  const payload = JSON.stringify(body);
  const startedAt = performance.now();

  try {
    const response = await fetch(url, { method: 'POST', headers, body: payload, signal: AbortSignal.timeout(120_000), redirect: 'manual' });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ProbeError(`接口返回 HTTP ${response.status}；服务端正文不输出（<REDACTED>）。`);
    }
    return await consumeResponse(response, connection.protocol, stream, startedAt);
  } catch (error) {
    if (error instanceof ProbeError) throw error;
    if (error instanceof SyntaxError) throw new ProbeError('接口响应不是预期的 JSON/SSE；原文不输出（<REDACTED>）。');
    if (error instanceof Error && error.name === 'TimeoutError') throw new ProbeError('接口请求超时（120 秒）。');
    throw new ProbeError('接口连接或读取失败；底层错误不输出（<REDACTED>）。');
  }
};
