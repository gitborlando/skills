---
name: ccfp-relay-check
description: 用 HoneyMeta/ccfingerprint（ccfp）做中转站降智检测，查套壳与身份指纹、思考档位压平、长上下文与长输出截断、混池与隐藏提示词注入、原生音频验身，支持同种子多站对比和多轮巡检。
---

# 中转站 CCFingerprint 体检

- 本 skill 用于日常量化体检与抓现行：随机出题，降低对方背题或对白名单题目特殊处理的影响；查推理强度、长文和长输出、身份指纹、音频能力及多轮漂移。
- 查 5 分钟以上长思考的约 311 秒断流，或复杂 SVG 极限画质：用 `pelican-svg-benchmark`。
- 查 Prompt Cache 命中率、TTFT、粘性路由或缓存 TTL：用 `cache-rate-probe`。

## 先检查版本

需要 Node.js 20+ 和 Git。先查 `ccfp --version`、`node --version`，下列参数已按 `ccfp 2.12.0` 核对。未安装或过旧，从官方 GitHub 安装：`npm install -g github:HoneyMeta/ccfingerprint`。GitHub 不可达时改用 `npm install -g git+https://gitee.com/honeymeta/ccfingerprint.git`。别装 npm 上过时的同名包，装完再查 `ccfp --version`。

Windows 上如果通过 `HTTP_PROXY` / `HTTPS_PROXY` 环境变量走代理，启动 `ccfp` 前建议设置 `$env:NODE_USE_ENV_PROXY = '1'`；须用支持该开关的 Node 版本，不要假定 Node 原生 `fetch` 会继承系统代理。

## 按场景选命令

以下省略端点、凭据及报告路径，实跑用后面的模板。支持的 `--api` 值只有 `openai`（Chat Completions）、`responses`、`anthropic`、`gemini`，按实际接口选择。

1. **抓现行快检（约 30 秒，视线路而定）**：`ccfp iq --level quick --reasoning-effort high --effort-check`。`iq` 用 `--level quick` 和 `--rounds`，不是 `--quick` / `--runs`。快检默认测约 8k token 长上下文。
2. **标准体检 / 多站同卷**：`ccfp iq --level standard --reasoning-effort high --effort-check --long-output --seed <固定种子>`。标准档默认测约 32k 长上下文；要测更长可加 `--context 128k`。跨站或跨分组必须固定同一个 `--seed`，同时保持模型、协议、档位、长文长度和 ccfp 版本一致。官方和中转之间可加 `--baseline <官方 IQ JSON>`。对比批次内固定种子，不同批次可以换种子。
3. **查晚高峰和偶发混池**：用 `ccfp iq --rounds 3 ...` 重复全套；也可按同一配置在平峰和晚高峰分别复测。多端点用 `ccfp run --config <file> --fail-on-drift`，常驻巡检用 `ccfp watch --config <file> --every 6h`。`run` / `watch` 没有 CLI `--api`，协议写到 JSON 的 `api` 字段。`watch --times` 到轮数后退出码只看最后一轮；要每次自动告警，用系统计划任务调用 `run --fail-on-drift`，保持历史文件路径不变。
4. **身份指纹与原生音频验身**（如 `gpt-6.3-astra`）：`ccfp probe --api responses --quick --audio --audio-seed <种子>`。`--audio` 是实验性探针，仅支持 `--api responses`；`probe` 用 `--quick`，多轮用 `--runs`。只测指纹时可去掉音频参数。
5. **长期锚点（可选）**：用 `ccfp baseline pin --name <name> --rounds 20` 从授权的官方端点录固定锚点，再用 `ccfp baseline check --name <name> --fail-on-drift` 检查，确认下降时退出码为 2。`check` 继承锚点协议，没有 `--api`。已有指纹 JSON 可用 `ccfp compare <reports...>` 并排看，不把 IQ JSON 当指纹报告。

## PowerShell 模板

只测用户授权的端点。先确认协议、模型、轮数与费用；不要默认连跑所有方案。绝不把明文 Key 放进聊天、命令行参数、配置文件、日志或报告。用 PowerShell 7.2+ 的 `Read-Host -MaskInput` 在终端输入临时 Key。

```powershell
$relay = 'https://relay.example/v1'
$model = 'gpt-6.3-astra'
$api = 'responses'
$seed = 123456 # 同一对比批次固定；单站随机快检不传
$outDir = Join-Path $env:TEMP 'opencode\ccfp-check'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$reportStem = Join-Path $outDir 'relay-a' # 换站、分组或时段时改名，避免覆盖
$reports = @('--report', "$reportStem.json", '--output', "$reportStem.md", '--html', "$reportStem.html")

try {
  $env:CCFP_TMP_KEY = Read-Host '临时 API Key' -MaskInput
  if ([string]::IsNullOrWhiteSpace($env:CCFP_TMP_KEY)) { throw '未输入临时 Key，停止检测' }
  $endpoint = @('--base-url', $relay, '--model', $model, '--api-key-env', 'CCFP_TMP_KEY')
  ccfp iq @endpoint --api $api --level quick --reasoning-effort high --effort-check @reports
  # ccfp iq @endpoint --api $api --level standard --reasoning-effort high --effort-check --long-output --seed $seed @reports
  # ccfp iq @endpoint --api $api --level quick --reasoning-effort high --effort-check --rounds 3 @reports
  # ccfp probe @endpoint --api responses --quick --audio --audio-seed $seed @reports
  # ccfp baseline pin @endpoint --api $api --name relay-anchor --rounds 20 --dir (Join-Path $outDir 'anchors')
  # ccfp baseline check @endpoint --name relay-anchor --fail-on-drift --dir (Join-Path $outDir 'anchors') --output "$reportStem.md" --html "$reportStem.html"
} finally {
  Remove-Item Env:CCFP_TMP_KEY -ErrorAction SilentlyContinue
}
```

录锚点时把模板端点换成官方接口并使用对应临时 Key；检查时再换回被测端点。保留锚点、历史及报告用于对比，不把临时目录当长期备份。

## 配置多端点巡检

把下面的 JSON 保存到临时输出目录，例如 `opencode\ccfp-check\ccfp.config.json`。这里只写环境变量名，每个端点都要有独立的 `api_key_env`：执行前确认相应进程变量非空，否则 ccfp 仍可能回退到 `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`（Gemini 还可能回退到 `GOOGLE_API_KEY`）。计划任务也要在自己的进程里安全注入对应 Key，不把 Key 写入任务参数。

```json
{
  "out_dir": "runs",
  "endpoints": [
    {
      "name": "relay-a",
      "base_url": "https://relay-a.example/v1",
      "model": "gpt-6.3-astra",
      "api": "responses",
      "api_key_env": "CCFP_RELAY_A_KEY",
      "quick": true,
      "iq": { "level": "quick", "reasoning_effort": "high", "effort_check": true }
    },
    {
      "name": "relay-b",
      "base_url": "https://relay-b.example/v1",
      "model": "gpt-6.3-astra",
      "api": "responses",
      "api_key_env": "CCFP_RELAY_B_KEY",
      "quick": true,
      "iq": { "level": "quick", "reasoning_effort": "high", "effort_check": true }
    }
  ]
}
```

`out_dir` 相对配置文件。`run` / `watch` 默认跑身份指纹；配置 `iq` 才额外跑降智检测。同一次批量运行自动共享一个题目种子；需要不同批次也同卷时，设置顶层 `iq_seed`。

## 读结果，别过度下结论

- 单次 `iq` 满分只说明当前时段和本次样本未测出异常，不排除晚高峰或偶发混池，也不覆盖 5 分钟以上的约 311 秒断流。
- `--effort-check` 必须配合模型支持的 `high` / `xhigh` / `max`。高档和 `low` 的难题推理 token 倍率接近 `1.0×`，警惕思考档位未生效或被压平；token 没回传不是 0，有条件用同协议官方基准复核。
- 同批只有部分题的输入 token 突增数千，是分流加隐藏提示词注入的强信号，不是最终定案；用同一提示、同协议和官方基准复核。返回 `model` 与请求一致，也不能排除套壳。
- 长文优先看头、中、尾三处标记是否找全及输入用量；输出变短要区分长度上限截断和模型自行省略。
- `--audio` 通过只说明后端具备音频理解能力，不单独证明型号；请求被拒也不能区分中转没转发和后端不支持。
- `--json` 只改变 stdout 格式，不禁止生成报告。分享前脱敏 JSON、Markdown、HTML 里的私有站点地址和敏感原始响应；测试完提醒用户撤销临时 Key。
