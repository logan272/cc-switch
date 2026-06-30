# Demo: Claude subagent 分流到便宜模型（cc-switch POC）

本 demo 演示用 cc-switch 把 **Claude Code 的 subagent 流量**分流到一个便宜的供应商
（示例：cronos / `gpt-5.5-codex`），而 **main thread 仍走 Anthropic**。

支持两类分流规则（在 cc-switch「本地代理 → 自动故障转移」面板下方的
**Subagent 分流（POC）** 区域配置）：

| 规则 | 触发条件 | 命中谁 |
|---|---|---|
| **Header 规则** | 请求带 `x-claude-code-agent-id` 或 `cc_is_subagent=true` | 所有 subagent（含 builtin 与其 override） |
| **Model 规则** | subagent frontmatter 的 `model` 字段精确匹配 | 指定了该 model 的 subagent（自定义或 builtin override 均可，优先级高于 Header） |

---

## 本 demo 包含的三个 subagent

1. **自定义 subagent** — `.claude/agents/cost-saver.md`，`model: demo-cheap-model`
   → 命中 **Model 规则**。
2. **builtin override** — `.claude/agents/Explore.md`（与 builtin `Explore` 同名，覆盖之），`model: demo-explore-model`
   → 命中 **Model 规则**。
3. **未被 override 的 builtin** — `general-purpose`（无文件，Task 内置类型）
   → 命中 **Header 规则**。

三者都会被分流到便宜供应商；main thread 仍走 Anthropic。

---

## 一、在 cc-switch 里配置（一次性）

> 前提：cc-switch dev 已运行（`pnpm dev`），本地代理监听 `127.0.0.1:15721`。

1. 准备两个 **Claude** 供应商：
   - **主线供应商**：你的 Anthropic（官方或网关），设为「当前供应商」。
   - **便宜供应商**：指向便宜模型的端点。本 demo 用 cronos：
     - `ANTHROPIC_BASE_URL = https://llm-proxy.cronoslabs.dev`
     - 鉴权用 `ANTHROPIC_AUTH_TOKEN`（你的 OpenAI key）
     - **API 格式 = `openai_responses`**（Responses API）
     - 模型映射（haiku/sonnet/opus/fable/`ANTHROPIC_MODEL`）全部 → `gpt-5.5-codex`
2. 打开 **设置 → 本地代理**，给 **Claude** 开启代理。
3. 在 **Subagent 分流（POC）** 区域：
   - **Header 规则：subagent 供应商** → 选「便宜供应商」。
   - **Model 规则** → 添加两条：`demo-cheap-model` → 「便宜供应商」；`demo-explore-model` → 「便宜供应商」。
   - 保存。

## 二、启动 Claude Code 跑 demo

⚠️ 不要修改全局 `~/.claude/settings.json`。用命令级 env 覆盖，仅让本次 CLI 指向 cc-switch 代理：

```bash
cd demo/subagent-routing

env ANTHROPIC_BASE_URL=http://127.0.0.1:15721 \
    ANTHROPIC_AUTH_TOKEN=dummy-local-proxy-token \
    claude
```

> cc-switch 代理会用「便宜供应商」自己配置的鉴权替换请求头，所以这里的 token 用占位符即可。

## 三、输入这个 prompt

```
请用 Task 工具同时启动以下三个 subagent，并把每个 subagent 的原样回复分别列出来：
1. cost-saver 子代理 —— 让它自我介绍
2. Explore 子代理 —— 让它自我介绍
3. general-purpose 子代理 —— 让它自我介绍
最后再用一句话说明你（主线程）自己用的是什么模型。
```

## 四、预期效果

- 三个 subagent 分别返回：
  - `COST-SAVER here (custom subagent, routed by MODEL rule).`
  - `EXPLORE-OVERRIDE here (builtin override, routed by MODEL rule).`
  - `general-purpose` 的自我介绍（被 Header 规则分流）
- 主线程仍由 Anthropic 模型回答。

## 五、用 cc-switch 日志验证分流（客观证据）

```bash
sqlite3 ~/.cc-switch/cc-switch.db \
  "SELECT provider_id, request_model, model FROM proxy_request_logs ORDER BY created_at;"
```

应看到：
- 主线请求 → 主线（Anthropic）供应商，`model` 为 `claude-*`
- 三个 subagent 请求 → 便宜供应商，`model` 映射为 `gpt-5.5-codex`
  - `cost-saver`：`request_model = demo-cheap-model`（Model 规则）
  - `Explore`：`request_model = demo-explore-model`（Model 规则）
  - `general-purpose`：`request_model = claude-*`（Header 规则）
