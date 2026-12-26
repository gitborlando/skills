import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { loadConnection, ProbeError, protocols, safeError } from './config.ts';
import type { Protocol } from './config.ts';
import { runRequest } from './protocols.ts';

const help = `模型 Prompt Cache 探针（Node.js 24+）
用法：node scripts/probe-cache.ts [选项]
  --provider <id>             默认优先取已配置的 gemini，其次取顶层默认模型所属 provider
  --model <id>                默认取匹配的顶层默认模型，或 provider 的首个模型
  --base-url <url>             覆盖配置的 baseURL；不同地址不继承配置凭据
  --api-key-env <ENV>          从环境变量读取密钥（推荐；也支持 --api-key <key>）
  --protocol <id>             gemini | openai-chat | openai-responses | anthropic
  --auth-header <name>         覆盖协议默认鉴权请求头
  --mode <mode>                agent（默认）| basic | ttl（agent 前缀结构）
  --tokens <n>                 估算静态前缀 token 数（默认 8000）
  --rounds <n>                 热轮数，不含冷轮（默认 5，ttl 改用 --delays）
  --delay-ms <n>               非 ttl 模式两轮间隔毫秒（默认 1500）
  --delays <csv>               ttl 模式相邻两轮间隔秒数（默认 5,30,60,180）
  --no-stream                  改用非流式请求（TTFT 不适用）
  --json                       输出结构化 JSON
  --help, -h                   显示帮助`;

const readArgs = () => {
  try {
    return parseArgs({ options: {
      provider: { type: 'string' }, model: { type: 'string' }, 'base-url': { type: 'string' },
      'api-key': { type: 'string' }, 'api-key-env': { type: 'string' },
      protocol: { type: 'string' }, 'auth-header': { type: 'string' }, mode: { type: 'string' },
      tokens: { type: 'string' }, rounds: { type: 'string' }, 'delay-ms': { type: 'string' },
      delays: { type: 'string' }, 'no-stream': { type: 'boolean' }, json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    } }).values;
  } catch {
    throw new ProbeError('CLI 参数不合法；不回显参数值。请查看 --help。');
  }
};

const boundedInteger = (raw: string | undefined, fallback: number, option: string, min: number, max: number) => {
  if (raw === undefined) return fallback;
  const count = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(count) || count < min || count > max) {
    throw new ProbeError(`${option} 必须是 ${min} 到 ${max} 的整数。`);
  }
  return count;
};

const parseOptions = (args: ReturnType<typeof readArgs>) => {
  const mode = args.mode ?? 'agent';
  if (mode !== 'agent' && mode !== 'basic' && mode !== 'ttl') throw new ProbeError('--mode 无效，请查看 --help。');
  const protocol = protocols.find((supported) => supported === args.protocol);
  if (args.protocol !== undefined && !protocol) throw new ProbeError('--protocol 无效，请查看 --help。');
  if (args['api-key'] !== undefined && args['api-key-env'] !== undefined) throw new ProbeError('请只使用一种密钥输入方式。');

  const rounds = boundedInteger(args.rounds, 5, '--rounds', 0, 100);
  const delayMs = boundedInteger(args['delay-ms'], 1500, '--delay-ms', 0, 2_147_483_647);
  const delays = mode === 'ttl'
    ? (args.delays ?? '5,30,60,180').split(',').map((part) => boundedInteger(part.trim(), 0, '--delays 每项秒数', 0, 2_147_483) * 1000)
    : Array.from({ length: rounds }, () => delayMs);
  return { mode, protocol, delays, tokens: boundedInteger(args.tokens, 8000, '--tokens', 1, 1_000_000), stream: !args['no-stream'] };
};

const system = 'You are auditing synthetic inventory. Never use tools. Answer only the final question in one word; do not explain or quote the records.';
const regions = ['glacier coast', 'western orchard', 'limestone basin', 'south plateau', 'tidal meadow', 'copper valley', 'pine ridge'];
const goods = ['ceramic tiles', 'linen rolls', 'oak boxes', 'steel bearings', 'paper parcels', 'glass flasks'];
const states = ['inspection due', 'released to shelf', 'pending transfer', 'cycle counted', 'sealed in transit'];

const buildPrefix = (tokens: number) => {
  // Four characters per token is a sizing heuristic, not a tokenizer.
  const lines = [`Probe run ${randomUUID()} — synthetic inventory register\n`];
  let length = lines[0].length;
  for (let index = 0; length < tokens * 4; index++) {
    const region = regions[index % regions.length];
    const good = goods[Math.floor(index / regions.length) % goods.length];
    const state = states[(index * 7) % states.length];
    const line = `Record ${1000 + index} | depot: ${region} | stock: ${good} | units: ${13 + (index * 29) % 197} | bin ${String.fromCharCode(65 + index % 26)}-${19 + (index * 11) % 83} | status: ${state}\n`;
    lines.push(line);
    length += line.length;
  }
  return lines.join('');
};

type Options = ReturnType<typeof parseOptions>;
type Connection = ReturnType<typeof loadConnection>;
type Round = Awaited<ReturnType<typeof runRequest>> & {
  round: number;
  delayBeforeMs: number;
  hitRate: number | null;
  gemini4Reference: number | null;
};

const average = (numbers: number[]) => numbers.length ? numbers.reduce((sum, number) => sum + number, 0) / numbers.length : null;

const collectRounds = async (options: Options, connection: Connection, gemini4: boolean) => {
  const prefix = buildPrefix(options.tokens);
  const rounds: Round[] = [];
  for (const [index, delayBeforeMs] of [0, ...options.delays].entries()) {
    if (delayBeforeMs) await sleep(delayBeforeMs);
    const question = `Check ${index + 1}: reply only with the word OK.`;
    const prompt = { prefix, question, system: options.mode === 'basic' ? undefined : system };
    try {
      const metrics = await runRequest(connection, prompt, options.stream);
      const { promptTokens, cachedTokens } = metrics;
      const hitRate = promptTokens ? cachedTokens / promptTokens : null;
      const gemini4Reference = gemini4 && promptTokens ? Math.max(0, (promptTokens - 2050) / promptTokens) : null;
      rounds.push({ ...metrics, round: index + 1, delayBeforeMs, hitRate, gemini4Reference });
    } catch (error) {
      return { rounds, failure: { round: index + 1, message: safeError(error) } };
    }
  }
  return { rounds, failure: null };
};

const summarize = (rounds: Round[], gemini4: boolean) => {
  const [cold, ...warm] = rounds;
  const coldTokens = cold?.promptTokens ?? null;
  const rates = warm.flatMap(({ hitRate }) => hitRate === null ? [] : [hitRate]);
  const warmTTFT = average(warm.flatMap(({ ttftMs }) => ttftMs === null ? [] : [ttftMs]));
  const coldTTFT = cold?.ttftMs ?? null;
  const ttftImprovement = coldTTFT && warmTTFT !== null ? 1 - warmTTFT / coldTTFT : null;

  return {
    coldTokens, belowGemini4Threshold: gemini4 && coldTokens !== null ? coldTokens < 4096 : null,
    warmRounds: warm.length, warmMeasured: rates.length, warmHits: warm.filter(({ cachedTokens }) => cachedTokens > 0).length,
    averageHitRate: average(rates), maxHitRate: rates.length ? Math.max(...rates) : null,
    minHitRate: rates.length ? Math.min(...rates) : null, coldTTFT, warmTTFT, ttftImprovement,
  };
};

const diagnose = (rounds: Round[], summary: ReturnType<typeof summarize>, mode: Options['mode']) => {
  const { warmHits, warmRounds, warmMeasured, averageHitRate, minHitRate, ttftImprovement } = summary;
  if (summary.belowGemini4Threshold) return '输入未达门槛：冷轮实际输入低于 Gemini 4 的 4096 Token 参考门槛。';
  if (warmRounds < 1) return '热轮数据不足，无法诊断。';
  if (warmMeasured !== warmRounds || averageHitRate === null) return '部分热轮缺少输入用量，无法可靠诊断。';
  if (warmHits > 0 && warmHits < warmRounds) {
    if (mode === 'ttl') return '部分热轮命中：可能存在缓存过期或后端切换，建议固定短间隔复测以区分。';
    return '疑似号池轮询 / 无粘性路由：仅部分热轮命中；也可能是缓存过期或被淘汰。';
  }
  if (warmHits === 0 && ttftImprovement !== null && ttftImprovement > 0.35) {
    return '疑似中转站吞掉缓存字段：热轮报告零命中，但平均 TTFT 降幅超过 35%；时延不能单独证明命中。';
  }

  const reference = average(rounds.slice(1).flatMap(({ gemini4Reference }) => gemini4Reference === null ? [] : [gemini4Reference]));
  if (warmHits > 0 && minHitRate !== null && minHitRate >= Math.max(0.01, (reference ?? 0.7) - 0.15)) {
    return '稳定命中：各热轮均命中，实测命中率达到或接近参考值。';
  }
  if (warmHits > 0) return '热轮均有命中，但至少一轮明显低于参考值，建议复测并检查实际共享前缀。';
  const advice = mode === 'agent' ? ' 建议再跑 --mode basic，对比 tools / thinking 差异。' : '';
  const timing = ttftImprovement === null ? '本次没有可比较的 TTFT' : '没有明显的 TTFT 改善证据';
  return `缓存未生效（按返回用量）：所有热轮报告零命中；${timing}。${advice}`;
};

type Report = {
  protocol: Protocol;
  model: string;
  baseURL: string;
  mode: Options['mode'];
  stream: boolean;
  estimatedPrefixTokens: number;
  plannedWarmRounds: number;
  gemini4: boolean;
  rounds: Round[];
  failure: { round: number; message: string } | null;
  summary: ReturnType<typeof summarize>;
  diagnosis: string;
};

const percent = (ratio: number | null) => ratio === null ? '—' : `${(ratio * 100).toFixed(1)}%`;
const duration = (ms: number | null) => ms === null ? '—' : `${Math.round(ms)} ms`;

const renderMarkdown = (report: Report) => {
  const { protocol, model, baseURL, mode, stream, estimatedPrefixTokens, plannedWarmRounds, gemini4, rounds, summary, diagnosis, failure } = report;
  const lines = [
    '# 模型缓存率探测', '',
    `模型：\`${model}\` · baseURL：\`${baseURL}\``, '',
    `协议：${protocol} · 模式：${mode} · ${stream ? '流式' : '非流式'} · 前缀约 ${estimatedPrefixTokens} Token`, '',
    '| 轮次 | 类型 | 输入 Token | 缓存命中 | 实测命中率 | Gemini 4 理论上限（参考） | TTFT | 总耗时 |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const round of rounds) {
    const kind = round.round === 1 ? '冷' : '热';
    lines.push(`| ${round.round} | ${kind} | ${round.promptTokens ?? '—'} | ${round.cachedTokens} | ${percent(round.hitRate)} | ${percent(round.gemini4Reference)} | ${duration(round.ttftMs)} | ${duration(round.totalMs)} |`);
  }

  lines.push('', '## 汇总', '',
    `- 热轮命中：${summary.warmHits}/${summary.warmRounds}（计划 ${plannedWarmRounds} 轮，有效输入统计 ${summary.warmMeasured} 轮）。`,
    `- 热轮命中率（平均 / 最高 / 最低）：${percent(summary.averageHitRate)} / ${percent(summary.maxHitRate)} / ${percent(summary.minHitRate)}。`,
    `- TTFT（冷 / 热平均 / 降幅）：${duration(summary.coldTTFT)} / ${duration(summary.warmTTFT)} / ${percent(summary.ttftImprovement)}。`,
    `- 诊断：${diagnosis}`);
  if (failure) lines.push(`- 第 ${failure.round} 轮失败，已停止：${failure.message}`);
  if (gemini4) {
    let threshold = '未知';
    if (summary.belowGemini4Threshold === true) threshold = '未达门槛';
    if (summary.belowGemini4Threshold === false) threshold = '达到门槛';
    lines.push(`- 冷轮：${summary.coldTokens ?? '—'} Token；4096 门槛检查：${threshold}。`,
      '- Gemini 4 上限按 max(0, (输入 Token − 2050) / 输入 Token) 计算，使用尾部重算参考量，不是服务保证。');
  }
  lines.push('- TTFT 为首个有效 SSE 数据（可能是元数据而非首个可见字）；非流式不计算。缓存字段缺失时按 0 计，原始字段见下。');

  lines.push('', '## 原始 usage 摘要', '');
  for (const round of rounds) lines.push(`- 轮 ${round.round}（前置等待 ${round.delayBeforeMs} ms）：\`${JSON.stringify(round.usage)}\``);
  return lines.join('\n');
};

const main = async () => {
  const args = readArgs();
  if (args.help) return console.log(help);

  const options = parseOptions(args);
  const connection = loadConnection({
    provider: args.provider, model: args.model, baseURL: args['base-url'], apiKey: args['api-key'],
    apiKeyEnv: args['api-key-env'], protocol: options.protocol, authHeader: args['auth-header'],
  });
  const gemini4 = connection.protocol === 'gemini' && /(?:^|\/)gemini-4(?:[.-]|$)/i.test(connection.model);
  const { rounds, failure } = await collectRounds(options, connection, gemini4);
  const summary = summarize(rounds, gemini4);
  const report: Report = {
    protocol: connection.protocol, model: connection.model, baseURL: connection.baseURL,
    mode: options.mode, stream: options.stream, estimatedPrefixTokens: options.tokens,
    plannedWarmRounds: options.delays.length, gemini4, rounds, failure, summary,
    diagnosis: diagnose(rounds, summary, options.mode),
  };
  console.log(args.json ? JSON.stringify(report, null, 2) : renderMarkdown(report));
  if (failure) process.exitCode = 1;
};

main().catch((error: unknown) => {
  console.error(safeError(error));
  process.exitCode = 1;
});
