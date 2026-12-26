---
name: cache-rate-probe
description: 测模型缓存率、Prompt Cache 命中率和 TTFT；排查 Gemini / OpenAI / Anthropic 中转站的缓存字段、号池轮询、粘性路由和缓存 TTL。
---

# 模型缓存率探测

使用 Node.js 24+ 直接执行 `scripts/probe-cache.ts`，无需安装依赖。此路径相对于本 `SKILL.md`；若当前工作目录不是 Skill 目录，使用实际绝对路径。Windows 示例：

```powershell
$probe = Join-Path $HOME '.config/opencode/skills/cache-rate-probe/scripts/probe-cache.ts'
node $probe --help
node $probe
```

可直接无参运行。脚本优先只读 `~/.config/opencode/opencode.jsonc`，文件不存在时读取 `opencode.json`。默认优先用 `gemini` provider，并按配置推断协议；可用 `--protocol` 覆盖。模型 ID 查找和请求会忽略 `#variant` 后缀。探测会向所选 provider 发送合成清单并可能产生费用，默认发 1 冷 + 5 热轮。

每轮都发送三段会话：用户共享前缀 → 助手 `READY` → 用户问题。每次运行随机生成前缀标识；同一次运行的首条用户消息字节级不变，只有最后一条用户问题随轮次变化，适合探测按首条消息哈希的粘性路由。

## 推荐流程

1. 先跑默认 `agent`：固定系统提示、工具定义和配置中的 Gemini `thinkingConfig`，检查用量字段和各轮命中率。
2. 如果结果异常，用同样的 provider、模型、`--tokens` 和 `--mode basic` 对照纯文本请求。不发送工具和显式 thinking 配置，模型仍可能启用默认推理。若用量缺失，用 `--no-stream` 对照；非流式只显示总耗时。
3. 短间隔已有稳定命中时，再用 `--mode ttl --delays 5,30,60,180` 测相邻请求间的保活。每个热轮都可能刷新缓存，间隔并非从冷轮累计；部分命中不能单凭一次实验区分过期与后端切换。
4. 使用 `--json` 获取结构化报告。缺失的缓存字段按 0 计算，但保留字段是否存在的原始用量摘要。TTFT 按首个有效 SSE 数据估算，不一定是首个可见字；TTFT 变快不是缓存命中的证明。

## 读懂 Gemini 4 的参考值

先看冷轮实际输入是否达到 **4096 Token**，不要把 `--tokens` 的字符估算当成服务端计数。理论上限参考 `max(0, (输入 Token − 2050) / 输入 Token)`，将尾部约 **2050 Token** 当作重算区间。这是探针的比较基准，不是各模型、中转实现或版本的服务承诺。

## 凭据安全

优先使用配置里的密钥或 `--api-key-env <ENV>`；避免在命令历史或进程参数中放明文。报告会显示 `model` 和 `baseURL`，不要在这两个字段中放凭据，分享前可遮盖私有站点地址。不同 `--base-url` 不继承配置凭据，且脚本不会跟随重定向。不得输出密钥或鉴权头（包括任何前缀），统一写 `<REDACTED>`。不要转贴原始响应、配置正文或请求头；只分享探针输出的用量摘要与时延。
