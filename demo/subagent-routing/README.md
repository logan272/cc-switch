# Demo: 把 Claude subagent 分流到更便宜的模型（cc-switch POC）

本 demo 演示用 cc-switch 的本地代理，把 **Claude Code 的 subagent 流量**分流到一个更便宜的供应商（示例：cronos 的 `gpt-5.5-codex`），而 **主线程（main thread）仍走 Anthropic**。

## 支持的两类分流规则

在 cc-switch：**设置 → 路由 → 本地路由 → 「Subagent 分流 (POC)」** 折叠块里配置（仅 Claude）。

| 规则 | 触发条件 | 命中谁 | 优先级 |
|---|---|---|---|
| **Model 规则** | subagent frontmatter 的 `model` 字段与规则里的 model 精确匹配 | 指定了该 model 的 subagent（自定义或 builtin override 均可） | 高 |
| **Header 规则** | 请求带 `x-claude-code-agent-id`（或 body 里 `cc_is_subagent=true`） | 所有 subagent（含 builtin 及未被 override 的） | 低（兜底） |

同一请求先按 Model 规则匹配，未命中再走 Header 规则；两者都命中不了才用主线供应商。

## 关键：分流是「两层间接」，不要把 model 当成真实模型

subagent 的 `model` 字段在这套机制里是**「路由标签」**，不是「要用哪个真实模型」。链路分两跳、存在两个地方：

```
subagent frontmatter  model: demo-cheap-model          ← 只是路由标签(任意字符串)
        │  Claude Code 原样透传进请求体 model 字段
        ▼
① Model 规则(本 POC 面板):  demo-cheap-model → cronos    ← 决定「哪个 provider」
        │
        ▼
② provider 模型映射(cronos 供应商自己的配置):
      ANTHROPIC_MODEL / DEFAULT_*_MODEL = gpt-5.5-codex  ← 决定「哪个真实模型」
        │  cc-switch 出站前把 model 改写成真实模型
        ▼
真正发给上游的是 gpt-5.5-codex（那个不存在的标签永远不会到达上游）
```

- 「标签 → provider」在 **Subagent 分流面板**（`proxy_config.subagent_model_routes`）。
- 「provider → 真实模型」在 **该供应商自己的模型映射**（provider 编辑页的 `ANTHROPIC_MODEL` 等字段）。
- 所以面板里看到的是 `demo-cheap-model → cronos`，不会直接显示 `gpt-5.5-codex`。
- 也可以把标签直接写成真实模型名（如 `model: gpt-5.5-codex` + 规则 `gpt-5.5-codex → cronos`），效果一样、更直观。demo 用占位标签是为了强调「标签与真实模型解耦」。

---

## 本 demo 的三个 subagent

| # | subagent | 文件 | model 字段 | 命中规则 |
|---|---|---|---|---|
| 1 | 自定义 | `.claude/agents/cost-saver.md` | `demo-cheap-model` | Model 规则 |
| 2 | builtin override | `.claude/agents/Explore.md`（与内置 `Explore` 同名，覆盖之） | `demo-explore-model` | Model 规则 |
| 3 | 未被 override 的 builtin | `general-purpose`（无文件，Task 内置类型） | 继承主模型 | Header 规则 |

三者最终都落到便宜供应商；主线程保持 Anthropic。

---

## 一、在 cc-switch 里配置（一次性）

> 前提：cc-switch 已运行，本地代理监听 `127.0.0.1:15721`。

1. 准备两个 **Claude** 供应商：
   - **主线供应商**：你的 Anthropic（官方或网关），设为「当前供应商」。
   - **便宜供应商**（本 demo 用 cronos）：
     - `ANTHROPIC_BASE_URL = https://llm-proxy.cronoslabs.dev`
     - 鉴权用 `ANTHROPIC_AUTH_TOKEN`（你的 OpenAI key）
     - **API 格式 = `openai_responses`**（OpenAI Responses API）
     - 模型映射（`ANTHROPIC_MODEL` 及 haiku/sonnet/opus/fable）全部 → `gpt-5.5-codex`
2. 给 **Claude** 开启本地代理（接管）。
3. 打开 **设置 → 路由 → 本地路由 → 「Subagent 分流 (POC)」**：
   - **Header 规则：subagent 供应商** → 选「便宜供应商」。
   - **Model 规则** → 添加两条：`demo-cheap-model` → 便宜供应商；`demo-explore-model` → 便宜供应商。
   - 保存。

## 二、启动 Claude Code 跑 demo

⚠️ **不要修改全局 `~/.claude/settings.json` 的 env**——那会改掉你机器上所有 Claude 会话的 endpoint。用命令级 env 覆盖，仅让本次 CLI 指向 cc-switch 代理：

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

- cost-saver → `COST-SAVER here (custom subagent, routed by MODEL rule).`
- Explore → `EXPLORE-OVERRIDE here (builtin override, routed by MODEL rule).`
- general-purpose → 正常自我介绍（被 Header 规则分流）
- 主线程仍由 Anthropic 模型回答。

> 注意：文字自述不可尽信（便宜模型会照着 system prompt 说自己是 Opus）。请以下面的日志为准。

## 五、验证分流（客观证据）

### 5.1 cc-switch 出站日志（真实上游 + 真实模型）

```bash
sqlite3 ~/.cc-switch/cc-switch.db \
  "SELECT provider_id, request_model, model AS outbound_model, status_code \
   FROM proxy_request_logs ORDER BY created_at;"
```

应看到：

```
anthropic-main-...  global.anthropic.claude-opus-4-8  global.anthropic.claude-opus-4-8  200   ← 主线 → Anthropic
cronos-...          demo-cheap-model                  gpt-5.5-codex                     200   ← cost-saver
cronos-...          demo-explore-model                gpt-5.5-codex                     200   ← Explore override
cronos-...          global.anthropic.claude-opus-4-8  gpt-5.5-codex                     200   ← general-purpose(Header)
```

- `request_model` = Claude 实际发出的模型名（标签）；`outbound_model` = cc-switch 改写后真正发给上游的模型。
- `demo-cheap-model` / `demo-explore-model` 命中 Model 规则；`general-purpose` 的 `request_model` 仍是 `claude-*`，靠 Header 规则分流。

### 5.2（可选）HTTP 层实时监控：区分是哪个 subagent

cc-switch 的日志不带 agent 身份。若想直接看「每条 HTTP 请求是主线还是哪个 subagent」，在 Claude 与 cc-switch 之间插一个透明日志代理即可：

- 代理监听 `:8899`，转发到 cc-switch `:15721`，逐请求打印
  `时间 | 角色(MAIN / SUB:<agent-id>) | req=请求模型 | resp=响应模型 | 状态`；
- 启动 Claude 时把 `ANTHROPIC_BASE_URL` 指向 `http://127.0.0.1:8899`。

典型输出（本 demo）：

```
MAIN         | req=...claude-opus-4-8   | resp=...claude-opus-4-8  ← 主线
SUB:aab5b4dd | req=demo-cheap-model     | resp=gpt-5.5-codex       ← cost-saver
SUB:ad527a4f | req=demo-explore-model   | resp=gpt-5.5-codex       ← Explore override
SUB:a1cbceb0 | req=...claude-opus-4-8   | resp=gpt-5.5-codex       ← general-purpose(Header)
```

同一 subagent 的多次请求共用同一个 `SUB:<agent-id>`，可据此区分不同 subagent。

---

## 实现说明

- 识别 subagent：请求头 `x-claude-code-agent-id` 或 body `system` 里的 `cc_is_subagent=true`（均为 Claude Code 内部信号，跨版本可能变化，功能默认关闭）。
- 分流仅作用于 `claude`；命中时把本请求的 provider 覆盖为分流目标，并同步「起始 current provider」以免被误判为故障转移而持久化切换全局供应商。
- 相关代码：`src-tauri/src/proxy/handler_context.rs`、`src-tauri/src/proxy/types.rs`、`src-tauri/src/database/{schema.rs,dao/proxy.rs}`、`src/components/proxy/SubagentRoutingPanel.tsx`。
