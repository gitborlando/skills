import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { HELP, parseCli, relayOrigin } from '#pelican/cli-args';
import { errorText, isAuthFailure, redact, writeSafe } from '#pelican/sse-reader';
import { printProbe, probeRelay, runProtocol } from '#pelican/probe-relay';
import { auditBenchmark, normalizeBenchmark } from '#pelican/anomaly-audit';
import { renderHtml } from '#pelican/render-html';
import { PROMPT, QUICK_NETWORK_RETRY_MS } from '#pelican/types';
import type { Attempt, Benchmark, Trial } from '#pelican/types';

type Cli = ReturnType<typeof parseCli>;
type Run = { cli: Cli; benchmark: Benchmark; apiKey: string; outputDir: string; resultPath: string };

const safeLabel = (label: string) => label.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 64) || 'relay';

const outputDirectory = (out: string | undefined, label: string, apiKey: string) => {
  const dateStamp = new Date().toISOString().replace(/[:.]/g, '-');
  const directory = resolve(out ?? join(tmpdir(), 'opencode', 'pelican-audit', `${safeLabel(label)}-${dateStamp}`));
  if (redact(directory, apiKey) !== directory) throw new Error('输出目录不能包含 API Key');
  mkdirSync(dirname(directory), { recursive: true });
  mkdirSync(directory);
  return directory;
};

const readBenchmark = (path: string) => normalizeBenchmark(JSON.parse(readFileSync(path, 'utf8')), basename(dirname(resolve(path))));

const freshBenchmark = (cli: Cli): Benchmark => {
  if (!cli.apiOrigin || !cli.models?.length) throw new Error('probe/run 需要 --base-url 与 --models');
  return {
    version: 1, label: cli.label ?? 'relay', apiOrigin: cli.apiOrigin, models: cli.models, efforts: cli.efforts,
    protocol: cli.protocol ?? 'auto', startedAt: new Date().toISOString(), finishedAt: null, prompt: PROMPT,
    probe: null, trials: [],
  };
};

const resumeBenchmark = (cli: Cli, path: string) => {
  const benchmark = readBenchmark(path);
  if (!benchmark.trials.length) throw new Error('没有可续跑的历史轮次');
  const confirmedOrigin = relayOrigin(benchmark.apiOrigin);
  if (!confirmedOrigin) throw new Error('历史结果缺少 API 根地址');
  benchmark.apiOrigin = confirmedOrigin;
  if (cli.apiOrigin && cli.apiOrigin !== benchmark.apiOrigin) throw new Error('续跑不可更换中转站');
  if (cli.models && cli.models.join(',') !== benchmark.models.join(',')) throw new Error('续跑不可更换模型');
  if (cli.protocol && cli.protocol !== benchmark.protocol) throw new Error('续跑不可更换协议');
  if (cli.label && cli.label !== benchmark.label) throw new Error('续跑不可更换标签');
  if (cli.effortOverride) {
    const efforts = cli.strict && !cli.effort ? [benchmark.efforts[0]] : cli.efforts;
    if (efforts.join(',') !== benchmark.efforts.join(',')) throw new Error('续跑不可更换档位链');
  }
  return benchmark;
};

const persist = (run: Run) => {
  auditBenchmark(run.benchmark);
  writeSafe(run.resultPath, JSON.stringify(run.benchmark, null, 2), run.apiKey);
};

const writeSvg = (run: Run, trial: Trial, attempt: Attempt) => {
  if (!attempt.svg) return;
  const directory = join(run.outputDir, 'svgs');
  mkdirSync(directory, { recursive: true });
  const modelIndex = run.benchmark.models.indexOf(trial.model) + 1;
  const name = `round-${trial.round}-${modelIndex}-${safeLabel(trial.model)}-attempt-${trial.attempts.length}.svg`;
  const path = join(directory, name);
  if (existsSync(path)) throw new Error(`SVG 已存在：${path}`);
  writeSafe(path, attempt.svg.svg, run.apiKey);
};

const logAttempt = (trial: Trial, attempt: Attempt, apiKey: string) => {
  const flags = attempt.anomalies.map(anomaly => anomaly.code).join(',');
  const status = attempt.failureKind ?? 'ok';
  const firstLine = attempt.rawError?.replace(/\s+/g, ' ').slice(0, 240) ?? '';
  console.log(redact(`[轮 ${trial.round}] ${trial.model} #${trial.attempts.length} ${attempt.effortRequested}` +
    ` → ${attempt.returnedReasoning?.effort ?? '未回传'} ${status} ${attempt.elapsedMs}ms HTTP=${attempt.httpStatus ?? '—'}` +
    ` TTFT=${attempt.ttftMs ?? '—'}ms ${flags} ${firstLine}`.trimEnd(), apiKey));
};

const tryEffort = async (run: Run, trial: Trial, effort: string, roundController: AbortController) => {
  const { benchmark, cli, apiKey } = run;
  const fingerprint = benchmark.probe?.fingerprints.find(candidate => candidate.model === trial.model);
  const protocol = fingerprint?.protocol ?? (benchmark.protocol === 'chat' ? 'chat' : 'responses');
  const attempt = await runProtocol(protocol, {
    apiOrigin: benchmark.apiOrigin, apiKey, model: trial.model, effort, prompt: benchmark.prompt,
    idleMs: cli.idleMs, totalMs: cli.totalMs, omittedFields: fingerprint?.omittedFields ?? [], probe: false,
    roundSignal: roundController.signal,
    onAuthFailure: status => roundController.abort(new Error(`同轮 ${trial.model} 收到 HTTP ${status}，取消其余请求`)),
  });
  trial.attempts.push(attempt);
  if (attempt.svg) {
    const returnedEffort = attempt.returnedReasoning?.effort;
    trial.effectiveEffort = typeof returnedEffort === 'string' ? returnedEffort : effort;
  }
  persist(run);
  writeSvg(run, trial, attempt);
  logAttempt(trial, attempt, apiKey);
  return attempt;
};

const runModel = async (run: Run, trial: Trial, roundController: AbortController) => {
  for (const effort of run.benchmark.efforts) {
    if (roundController.signal.aborted) return;
    let attempt = await tryEffort(run, trial, effort, roundController);
    if (roundController.signal.aborted) return;
    if (attempt.failureKind === 'network' && attempt.elapsedMs < QUICK_NETWORK_RETRY_MS) {
      attempt = await tryEffort(run, trial, effort, roundController);
    }
    if (attempt.failureKind !== 'upstream_cutoff' && attempt.failureKind !== 'invalid_svg') break;
  }
};

const gateRound = (benchmark: Benchmark, round: number) => {
  const attempts = benchmark.trials.filter(trial => trial.round === round).flatMap(trial => trial.attempts);
  const authFailure = attempts.find(isAuthFailure);
  if (authFailure) throw new Error(`第 ${round} 轮鉴权失败，停止：${authFailure.rawError}`);
  if (!attempts.some(attempt => attempt.svg)) {
    throw new Error(`第 ${round} 轮无有效 SVG，停止：\n${attempts.map(attempt => attempt.rawError).filter(Boolean).join('\n')}`);
  }
};

const previewRound = (run: Run, round: number) => {
  const previewPath = join(run.outputDir, `round-${round}.html`);
  if (existsSync(previewPath)) throw new Error(`预览已存在：${previewPath}`);
  writeSafe(previewPath, renderHtml([run.benchmark]), run.apiKey);
  console.log(`第 ${round} 轮预览：${previewPath}`);
};

const executeRound = async (run: Run, round: number) => {
  run.benchmark.finishedAt = null;
  const roundController = new AbortController();
  const trials = run.benchmark.models.map((model): Trial => ({ model, round, attempts: [], anomalies: [], effectiveEffort: null }));
  run.benchmark.trials.push(...trials);
  await Promise.all(trials.map(trial => runModel(run, trial, roundController))).catch(failure => {
    roundController.abort(failure);
    throw failure;
  });

  run.benchmark.finishedAt = new Date().toISOString();
  persist(run);
  previewRound(run, round);
  gateRound(run.benchmark, round);
};

const executeProbe = async (run: Run) => {
  const { benchmark, apiKey } = run;
  benchmark.probe ??= await probeRelay(benchmark, apiKey, run.cli.probeMs);
  const probe = benchmark.probe;
  persist(run);
  printProbe(probe);
  const failure = probe.fingerprints.flatMap(fingerprint => fingerprint.attempts).find(isAuthFailure);
  if (failure || [401, 403].includes(probe.modelsHttpStatus ?? 0)) {
    throw new Error(`前置探测鉴权失败，停止：${failure?.rawError ?? probe.modelsRawError}`);
  }
};

const prepareRun = (cli: Cli, apiKey: string) => {
  const benchmark = cli.resume ? resumeBenchmark(cli, cli.resume) : freshBenchmark(cli);
  const lastRound = Math.max(0, ...benchmark.trials.map(trial => trial.round));
  const firstRound = cli.round ?? lastRound + 1;
  if (lastRound) {
    gateRound(benchmark, lastRound);
    if (firstRound !== lastRound + 1) throw new Error(`下一轮必须是 ${lastRound + 1}`);
    const priorTrials = benchmark.trials.filter(trial => trial.round === lastRound && trial.attempts.length);
    if (!benchmark.finishedAt || benchmark.models.some(model => !priorTrials.some(trial => trial.model === model))) {
      throw new Error(`第 ${lastRound} 轮未完成，不进入下一轮`);
    }
  }
  if (redact(JSON.stringify(benchmark), apiKey) !== JSON.stringify(benchmark)) throw new Error('配置或历史结果含当前 Key，已停止');

  const outputDir = cli.resume ? dirname(resolve(cli.resume)) : outputDirectory(cli.out, benchmark.label, apiKey);
  const resultPath = cli.resume ? resolve(cli.resume) : join(outputDir, 'results.json');
  if (!cli.resume && existsSync(resultPath)) throw new Error(`结果已存在：${resultPath}`);
  return { run: { cli, benchmark, apiKey, outputDir, resultPath }, firstRound };
};

const renderReports = (cli: Cli, apiKey: string) => {
  if (!cli.inputs.length) throw new Error('render 需要 --inputs');
  const groups = cli.inputs.map(readBenchmark);
  for (const benchmark of groups) auditBenchmark(benchmark);
  const directory = outputDirectory(cli.out, cli.label ?? 'comparison', apiKey);
  const path = join(directory, 'comparison.html');
  writeSafe(path, renderHtml(groups), apiKey);
  console.log(`合并预览：${path}`);
};

const main = async () => {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) { console.log(HELP); return; }
  const cli = parseCli(args);
  const apiKey = process.env.BENCH_API_KEY ?? '';
  if (cli.mode === 'render') { renderReports(cli, apiKey); return; }
  if (!apiKey) throw new Error('请通过环境变量 BENCH_API_KEY 设置临时 Key');
  const { run, firstRound } = prepareRun(cli, apiKey);
  console.log(`结果：${run.resultPath}`);
  await executeProbe(run);
  if (cli.mode === 'probe') return;
  for (let offset = 0; offset < cli.rounds; offset++) await executeRound(run, firstRound + offset);
};

try {
  await main();
} catch (failure) {
  console.error(redact(errorText(failure), process.env.BENCH_API_KEY ?? ''));
  process.exitCode = 1;
}
