import { EFFORT_ORDER } from '#pelican/types';
import { newAttempt } from '#pelican/sse-reader';
import type { Anomaly, Attempt, Benchmark, FailureKind, Trial } from '#pelican/types';

const inputTokens = (attempt: Attempt) => attempt.usage?.input_tokens ?? attempt.usage?.prompt_tokens ?? null;

const inspectAttempt = (model: string, attempt: Attempt): Anomaly[] => {
  const anomalies: Anomaly[] = [];
  const input = inputTokens(attempt);
  const instructions = attempt.instructionsTokens;
  if ((instructions ?? 0) > 200 || (input ?? 0) > 1000) anomalies.push({
    code: 'HIDDEN_INSTRUCTIONS', detail: `instructions=${instructions ?? '未知'}，input=${input ?? '未知'}；只有归因字段能量化指令 token`,
  });
  if (attempt.failureKind === 'upstream_cutoff') anomalies.push({
    code: 'UPSTREAM_CUTOFF',
    detail: `${(attempt.httpStatus ?? 0) >= 500 ? `上游 HTTP ${attempt.httpStatus}` : '上游失败/非终结断流'}，耗时 ${(attempt.elapsedMs / 1000).toFixed(1)}s`,
  });
  const actualEffort = attempt.returnedReasoning?.effort;
  const actualRank = typeof actualEffort === 'string' ? EFFORT_ORDER.indexOf(actualEffort) : -1;
  if (actualRank >= 0 && actualRank < EFFORT_ORDER.indexOf(attempt.effortRequested)) anomalies.push({
    code: 'EFFORT_DOWNGRADED_BY_RELAY', detail: `请求 ${attempt.effortRequested}，回传 ${actualEffort}`,
  });
  if (attempt.returnedModel && attempt.returnedModel !== model) anomalies.push({
    code: 'MODEL_MISMATCH', detail: `请求 ${model}，回传 ${attempt.returnedModel}；可能是别名或版本标识`,
  });
  if (attempt.failureKind === 'invalid_svg' || attempt.svgValidation === 'invalid') {
    anomalies.push({ code: 'SVG_INVALID_OR_TRUNCATED', detail: '未得到通过 XML 校验的正式 SVG' });
  }
  return anomalies;
};

const compareRoute = (attempt: Attempt, baseline: Attempt, baselineLabel: string) => {
  const fields = [
    ['input_tokens', inputTokens(baseline), inputTokens(attempt)],
    ['instructionsTokens', baseline.instructionsTokens, attempt.instructionsTokens],
  ] as const;
  return fields.flatMap(([field, before, after]) => {
    if (before === null || after === null || Math.abs(after - before) < 500) return [];
    const caveat = baselineLabel === '探测' && field === 'input_tokens' ? '（探测提示词较短，不能仅凭此项确认换池）' : '';
    return [{ code: 'ROUTE_DRIFT', detail: `${baselineLabel} ${field} ${before} → ${after}${caveat}` }];
  });
};

const auditTrial = (benchmark: Benchmark, trial: Trial) => {
  const probe = benchmark.probe?.fingerprints.find(fingerprint => fingerprint.model === trial.model)?.attempts.at(-1);
  const previous = benchmark.trials.filter(candidate => candidate.model === trial.model && candidate.round < trial.round);
  const earlierAttempts = [...(probe ? [{ attempt: probe, label: '探测' }] : [])];
  for (const earlier of previous) {
    earlierAttempts.push(...earlier.attempts.map(attempt => ({ attempt, label: `第 ${earlier.round} 轮` })));
  }
  trial.attempts.forEach((attempt, index) => {
    attempt.anomalies = inspectAttempt(trial.model, attempt);
    const prior = trial.attempts[index - 1];
    if (prior && prior.effortRequested !== attempt.effortRequested) attempt.anomalies.push({
      code: 'EFFORT_FALLBACK_LOCAL', detail: `${prior.effortRequested} → ${attempt.effortRequested}，原因 ${prior.failureKind ?? '未知'}；原始失败见尝试历史`,
    });
    for (const baseline of earlierAttempts) attempt.anomalies.push(...compareRoute(attempt, baseline.attempt, baseline.label));
    if (prior) attempt.anomalies.push(...compareRoute(attempt, prior, '本轮上一次尝试'));
  });
  const deduped = new Map(trial.attempts.flatMap(attempt => attempt.anomalies).map(anomaly => [`${anomaly.code}:${anomaly.detail}`, anomaly]));
  trial.anomalies = [...deduped.values()];
};

export const auditBenchmark = (benchmark: Benchmark) => {
  for (const fingerprint of benchmark.probe?.fingerprints ?? []) {
    for (const attempt of fingerprint.attempts) attempt.anomalies = inspectAttempt(fingerprint.model, attempt)
      .filter(anomaly => anomaly.code !== 'SVG_INVALID_OR_TRUNCATED');
  }
  for (const trial of benchmark.trials) auditTrial(benchmark, trial);
};

type LegacyAttempt = Partial<Omit<Attempt, 'failureKind'>> & { effort: string; error?: string; failureKind?: string; outputText?: string };
type LegacyTrial = Omit<Trial, 'attempts'> & { attempts: LegacyAttempt[] };
type LegacyBenchmark = Omit<Benchmark, 'trials'> & { trials: LegacyTrial[]; reasoning?: { effort?: string } };

const normalizeFailure = (attempt: LegacyAttempt): FailureKind | null => {
  const observed = attempt.failureKind;
  if (observed === 'upstream') return 'upstream_cutoff';
  if (observed === 'timeout') {
    if (/SSE idle/i.test(attempt.error ?? '')) return 'client_idle_timeout';
    if (/Total request/i.test(attempt.error ?? '')) return 'client_total_timeout';
  }
  if (observed === 'network' && /SSE ended before a terminal/i.test(attempt.error ?? '')) return 'upstream_cutoff';
  return (observed as FailureKind) ?? null;
};

const normalizeAttempt = (legacy: LegacyAttempt): Attempt => {
  const output = legacy.outputText ?? '';
  const { effort, failureKind: _legacyKind, outputText: _legacyOutput, error, ...observed } = legacy;
  return {
    ...newAttempt(effort), ...observed, effortRequested: effort, rawError: error ?? null, failureKind: normalizeFailure(legacy),
    partialOutputChars: [...output].length, partialOutputPreview: [...output].slice(0, 400).join(''),
  };
};

export const normalizeBenchmark = (source: LegacyBenchmark | Benchmark, fallbackLabel: string): Benchmark => {
  if (!Array.isArray(source?.trials) || !Array.isArray(source.models)) throw new Error('无法识别的 results.json 格式');
  if (source.version === 1) return source as Benchmark;
  const legacy = source as LegacyBenchmark;
  const trials = legacy.trials.map(({ model, round, effectiveEffort, attempts }) => ({
    model, round, effectiveEffort, attempts: attempts.map(normalizeAttempt), anomalies: [],
  }));
  return {
    version: 1, label: fallbackLabel, apiOrigin: legacy.apiOrigin, startedAt: legacy.startedAt, finishedAt: legacy.finishedAt,
    models: legacy.models, efforts: [legacy.reasoning?.effort ?? 'max'], protocol: 'responses', prompt: legacy.prompt,
    probe: null, trials,
  };
};
