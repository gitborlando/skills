export const PROMPT = [
  '请创作一个高质量、自包含的 SVG 动画：一只鹈鹕正在骑自行车。',
  '',
  '要求：',
  '1. 只输出完整的 `<svg ...>...</svg>` 代码（可包裹在 ```svg 代码块中），不要依赖任何外部资源（图片、字体、CDN 或外部样式/脚本）。',
  '2. 画面需结构清晰、细节丰富：准确呈现鹈鹕的特征（长喙、喉囊、翅膀、身体与脚蹼）以及自行车的完整机械结构（前后车轮与辐条、车架、车把、车座、链条/曲柄与脚踏），并搭配协调的场景背景。',
  '3. 包含自然流畅的循环动画（可使用 CSS `@keyframes` 和/或 SVG SMIL 动画）：车轮旋转、脚踏与鹈鹕双腿蹬车动作、身体与细节的联动动态、以及背景运动感。',
  '4. 设置合理的 `viewBox`（例如 `0 0 800 500`），确保在浏览器中自适应缩放且构图居中完整。',
].join('\n');

export const PROBE_PROMPT = 'Reply with OK.';
export const PROBE_TIMEOUT_MS = 30_000;
export const DEFAULT_EFFORTS = ['max', 'xhigh', 'high'];
export const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const QUICK_NETWORK_RETRY_MS = 60_000;
export const UNSUPPORTED_PROTOCOL = [404, 405, 501];

export type Protocol = 'responses' | 'chat';
export type FailureKind = 'client_idle_timeout' | 'client_total_timeout' | 'round_aborted' | 'upstream_cutoff' |
  'network' | 'http' | 'protocol' | 'invalid_svg';
export type Anomaly = { code: string; detail: string };
export type Usage = {
  input_tokens?: number;
  output_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  attribution?: { request_fields?: { instructions?: { input_tokens?: number } } };
  [field: string]: unknown;
};

export type SvgStats = {
  svg: string;
  bytes: number;
  cssKeyframes: boolean;
  smil: boolean;
  sha256?: string;
  paths?: number;
  animationElements?: number;
};

export type Attempt = {
  effortRequested: string;
  startedAt: string;
  returnedModel: string | null;
  returnedReasoning: Record<string, unknown> | null;
  httpStatus: number | null;
  responseStatus: string | null;
  elapsedMs: number;
  ttftMs: number | null;
  usage: Usage | null;
  instructionsTokens: number | null;
  rawError: string | null;
  failureKind: FailureKind | null;
  partialOutputChars: number;
  partialOutputPreview: string;
  reasoningSummary: string;
  svgValidation?: 'valid' | 'invalid';
  svg: SvgStats | null;
  anomalies: Anomaly[];
};

export type Trial = {
  model: string;
  round: number;
  effectiveEffort: string | null;
  attempts: Attempt[];
  anomalies: Anomaly[];
};

export type ProbeFingerprint = {
  model: string;
  protocol: Protocol;
  omittedFields: string[];
  attempts: Attempt[];
};

export type ProbeReport = {
  modelsHttpStatus: number | null;
  models: string[];
  modelsRawError: string | null;
  fingerprints: ProbeFingerprint[];
};

export type Benchmark = {
  version: 1;
  label: string;
  apiOrigin: string;
  startedAt: string;
  finishedAt: string | null;
  models: string[];
  efforts: string[];
  protocol: Protocol | 'auto';
  prompt: string;
  probe: ProbeReport | null;
  trials: Trial[];
};

export type RequestOptions = {
  apiOrigin: string;
  apiKey: string;
  model: string;
  effort: string;
  prompt: string;
  idleMs: number;
  totalMs: number;
  omittedFields: string[];
  probe: boolean;
  roundSignal?: AbortSignal;
  onAuthFailure?: (status: number) => void;
};
