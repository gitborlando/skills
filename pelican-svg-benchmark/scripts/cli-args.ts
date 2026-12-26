import { parseArgs } from 'node:util';
import { DEFAULT_EFFORTS, EFFORT_ORDER, PROBE_TIMEOUT_MS } from '#pelican/types';
import type { Benchmark } from '#pelican/types';

export const HELP = `鹈鹕骑自行车 SVG 中转站基准（Node 24+）
  node <绝对路径>/scripts/run-benchmark.ts --mode probe|run|render [flags]
  --base-url https://relay.example     API 根地址，也接受末尾 /v1
  --models A,B,C                       明确指定要隔离测试的模型
  --label NAME                         分组名，默认 relay
  --protocol auto|responses|chat       默认 auto（仅在协议不支持时切换）
  --effort max                         起始档位，默认回退链首项
  --fallback-efforts max,xhigh,high    仅在上游截断或 SVG 不完整时降档
  --no-fallback                        只测指定档位，短时网络瞬断可重试一次
  --probe-timeout-sec ${PROBE_TIMEOUT_MS / 1000}               快速前置探测超时（含协议/字段重试）
  --idle-timeout-sec 600               每个 SSE 字节块重置
  --total-timeout-sec 1800             单次请求总时长兜底
  --round 1 | --rounds 2                默认一轮；自动多轮在每轮后检查门控
  --resume PATH                        在已有结果上追加一轮（沿用原配置）
  --inputs a.json,b.json                render 模式，可重复传 --inputs
  --out DIR                            新输出目录（默认在系统临时目录）
  --help                               仅显示帮助
  Key 仅通过 BENCH_API_KEY 环境变量传入。render 不需要 Key。`;

const positiveInteger = (value: string | undefined, fallback: number, flag: string, ceiling: number) => {
  if (value === undefined) return fallback;
  const integer = Number(value);
  if (!/^\d+$/.test(value) || integer < 1 || integer > ceiling) throw new Error(`--${flag} 须为 1–${ceiling} 的整数`);
  return integer;
};

const list = (value: string) => [...new Set(value.split(',').map(entry => entry.trim()).filter(Boolean))];

export const relayOrigin = (baseUrl: string | undefined) => {
  if (!baseUrl) return undefined;
  const url = new URL(baseUrl);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new Error('仅允许 HTTPS 或本机 HTTP');
  if (url.username || url.password || url.search || url.hash) throw new Error('API URL 不得包含凭据、查询串或片段');
  return url.href.replace(/\/+$/, '').replace(/\/v1$/, '');
};

const parseOptions = (args: string[]) => parseArgs({ args, options: {
  mode: { type: 'string' }, 'base-url': { type: 'string' }, models: { type: 'string' },
  label: { type: 'string' }, protocol: { type: 'string' }, effort: { type: 'string' },
  'fallback-efforts': { type: 'string' }, 'no-fallback': { type: 'boolean' },
  'probe-timeout-sec': { type: 'string' }, 'idle-timeout-sec': { type: 'string' }, 'total-timeout-sec': { type: 'string' },
  round: { type: 'string' }, rounds: { type: 'string' }, resume: { type: 'string' },
  inputs: { type: 'string', multiple: true }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' },
} }).values;

const selectEfforts = (options: ReturnType<typeof parseOptions>) => {
  const chain = options['fallback-efforts'] === undefined ? DEFAULT_EFFORTS : list(options['fallback-efforts']);
  const effort = options.effort ?? chain[0];
  const rank = EFFORT_ORDER.indexOf(effort);
  if (rank < 0 || chain.some(entry => !EFFORT_ORDER.includes(entry))) throw new Error(`未知推理档位，允许：${EFFORT_ORDER.join(',')}`);
  const lower = chain.filter(entry => EFFORT_ORDER.indexOf(entry) < rank)
    .sort((left, right) => EFFORT_ORDER.indexOf(right) - EFFORT_ORDER.indexOf(left));
  return options['no-fallback'] ? [effort] : [effort, ...lower];
};

const readProtocol = (protocol: string | undefined): Benchmark['protocol'] | undefined => {
  if (protocol === undefined || protocol === 'auto' || protocol === 'responses' || protocol === 'chat') return protocol;
  throw new Error('无效 --protocol');
};

export const parseCli = (args: string[]) => {
  const options = parseOptions(args);
  const mode = options.mode ?? 'run';
  if (mode !== 'run' && mode !== 'probe' && mode !== 'render') throw new Error('无效 --mode');
  if (options.round && options.rounds) throw new Error('--round 与 --rounds 二选一');
  if (options.resume && (mode !== 'run' || options.out)) throw new Error('--resume 仅用于 run，并沿用原输出目录');

  return {
    mode, protocol: readProtocol(options.protocol), apiOrigin: relayOrigin(options['base-url']),
    models: options.models ? list(options.models) : undefined,
    effortOverride: Boolean(options.effort || options['fallback-efforts'] || options['no-fallback']),
    strict: Boolean(options['no-fallback']), effort: options.effort, efforts: selectEfforts(options),
    round: options.round ? positiveInteger(options.round, 1, 'round', 100) : undefined,
    rounds: positiveInteger(options.rounds, 1, 'rounds', 100), label: options.label, resume: options.resume,
    probeMs: positiveInteger(options['probe-timeout-sec'], PROBE_TIMEOUT_MS / 1000, 'probe-timeout-sec', 86_400) * 1_000,
    idleMs: positiveInteger(options['idle-timeout-sec'], 600, 'idle-timeout-sec', 86_400) * 1_000,
    totalMs: positiveInteger(options['total-timeout-sec'], 1800, 'total-timeout-sec', 86_400) * 1_000,
    inputs: options.inputs?.flatMap(list) ?? [], out: options.out,
  };
};
