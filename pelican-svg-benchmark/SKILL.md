---
name: pelican-svg-benchmark
description: 隔离盲测中转站多模型画鹈鹕骑自行车的 SVG 动画，排查疑似降质、套壳、混池路由漂移、上游约 311 秒截断和隐藏指令注入，生成独立的多轮、多分组对比 HTML。
---

# 中转站 SVG 隔离盲测

适合比较模型 ID、价位组及中转站。每次尝试用同一条提示独立请求，不传会话 ID、不设正式输出 token 上限；Responses 默认 `store: false`，只有前置探测明确拒绝时才移除并记账。短探测不代替正式生图。只用授权站点和临时 Key，不把 Key 放到聊天、命令行、日志、报告或文件里。正式跑会消耗 token；不要盲开下一轮。

## 标准流程

1. `--mode probe`：快速前置探测，默认超时 30 秒，可用 `--probe-timeout-sec` 调整。并行探 `/v1/models` 和各模型的起始档位，核对模型、回传 effort、用量指纹、协议和可选字段降级。`auto` 仅在 Responses 返回 404/405/501 时试 Chat；探测超时或没回传元数据不能证明任何档位已生效。
2. `--mode run --round 1`：同轮模型并发、请求相互隔离，结果按指定模型顺序展示。每次尝试即落盘、打进度；401/403 会取消该轮尚未完成的请求，鉴权失败或整轮无图都不进下一轮。打开 `round-1.html` 看预览，遇重大异常先给用户看异常和原始错误，再决定是否续跑。正式运行会再做一次前置探测并随 `results.json` 保存。
3. `--resume` 接第 2 轮：沿用第一轮的模型、协议探测、档位链和提示，不覆盖其 SVG 或 HTML；只有完整上一轮通过门控才继续。自动 `--rounds 2` 只在明确同意自动跑时用：只做机械门控，不替代人眼检查重大异常。
4. `--mode render --inputs` 生成独立 HTML，可合并不同站点或分组。浏览器核验动画、背景切换、重播及尝试历史；SVG 以隔离预览显示，下载的是原始 SVG（不要在可信页面中直接内嵌陌生源码）。
5. 无论成功失败，清掉进程环境变量；提醒用户到中转站后台撤销/销毁临时 Key。分享前检查私有站点地址、模型名和原始报错是否适合公开。

## PowerShell 模板

```powershell
$bench = Join-Path $HOME '.config/opencode/skills/pelican-svg-benchmark/scripts/run-benchmark.ts'
$relay = 'https://relay.example'
$models = 'model-A,model-B,model-C'
# Node 24+；选择下面需要的一条，不要连跑所有示例。
try {
  $env:BENCH_API_KEY = Read-Host '临时 API Key' -MaskInput
  node $bench --mode probe --base-url $relay --models $models --label full-price
  # node $bench --mode run --base-url $relay --models $models --label full-price --round 1
  # node $bench --mode run --resume 'C:\path\to\round-1\results.json' --round 2
  # node $bench --mode run --base-url $relay --models $models --label auto-two --rounds 2
  # node $bench --mode run --base-url $relay --models $models --effort max --no-fallback
} finally {
  Remove-Item Env:BENCH_API_KEY -ErrorAction SilentlyContinue
}
node $bench --mode render --inputs 'C:\path\full\results.json,C:\path\half\results.json'
# Start-Process 'C:\path\from\output\comparison.html'
```

## 取证与踩坑

- 600 秒是**无字节**空闲窗口，任意 SSE 字节（含保活注释）都重置；1800 秒是总兜底。`client_idle_timeout` / `client_total_timeout` 是本地停止，不属于上游 311s 墙。上游明确失败、HTTP 5xx（例如 502/504）或终结前断流报 `UPSTREAM_CUTOFF`；多次在 ~311s 重现才支持固定截止时间的判断。
- 正式 SVG 不闭合/不通过 XML 校验，或上游截断，默认从 `max` 降 `xhigh` 再 `high`；每档原始失败保留。`EFFORT_FALLBACK_LOCAL` 不等于 `EFFORT_DOWNGRADED_BY_RELAY`（后者必须观测到比请求更低的回传 effort）。401/403/404/400、协议解析错误不自动重试，明确短时网络瞬断可同档重试一次。
- `HIDDEN_INSTRUCTIONS`：`instructionsTokens > 200` 或 `input_tokens > 1000`。前者来自归因，后者只表示输入偏高；缺失不是零。稳定低值是干净通道的参考，稳定的数千指令 token 是注入线索，不足以确认实现来源。
- `ROUTE_DRIFT`：同模型的输入/指令 token 跳变至少 500；探测提示较短，优先看指令归因以及同提示两轮复现。半价组若同配置交替出现几百/几千输入或指令 token，值得排查混池；不能仅凭标签认定混池、逆向或降质。
- `MODEL_MISMATCH` 也可能只是别名或版本标识。档位/模型未回传不当作一致；源码指纹和动画统计是对照线索，不是画质裁判。报告的 TTFT 从首个可见输出 delta 计算，不计保活或思考摘要。
