# MVP 设计方案：Subagent 流量路由到便宜供应商

> 目标：Claude Code 运行时，**main thread 走 Anthropic 官方模型**，而 **subagent（含 builtin 的 Explore / general-purpose / Plan 等，以及用户自定义 agent）的 LLM 调用走更便宜的第三方模型（GLM / DeepSeek 等）**，以降低 token 成本。
>
> 实现层面：cc-switch 内置代理在「选 provider」时识别出 subagent 请求，改用一个单独配置的「subagent 供应商」。下游的鉴权 / base_url / 模型映射 / 格式转换全部复用现有 Provider 机制。

---

## 1. 背景与可行性（已实测）

cc-switch 让 Claude Code 把 `ANTHROPIC_BASE_URL` 指向本地代理（`127.0.0.1:15721`），代理按 app + 故障转移队列选 Provider 转发。

实测（Claude Code v2.1.195，透明日志代理抓真实请求）确认：

| 请求来源 | 请求头 `x-claude-code-agent-id` | body `system` 内 `cc_is_subagent=true` |
|---|---|---|
| main thread（opus/sonnet） | ❌ 无 | ❌ 无 |
| 后台小任务（haiku） | ❌ 无 | ❌ 无 |
| 自定义 subagent | ✅ 有 | ✅ 有 |
| **builtin Explore subagent** | ✅ 有 | ✅ 有 |

结论：
- **存在干净的 HTTP 层信号**：subagent 请求（无论 builtin 还是自定义）都带请求头 `x-claude-code-agent-id`，main thread 不带。该标记在「Task 派生」层打上，自动覆盖全部 subagent。
- subagent frontmatter 的 `model:` 会**原样透传**进 body（实测任意字符串如 `glm-4-arbitrary-test` 不被校验），但 MVP **不依赖**它——按 header 一刀切即可。
- 同一 subagent 调用内多次请求共享同一个 `x-claude-code-agent-id`（不透明哈希，非 agent 名）。

> ⚠️ 该 header 与 `cc_is_subagent` 均为 **Claude Code 未公开的内部信号**，跨版本可能变更。因此功能整体放在一个**默认关闭**的开关后面，并同时匹配两个信号以增强鲁棒性。

---

## 2. MVP 范围

**做：**
- 每个 app（先只接 `claude`）可配置一个「subagent 供应商」。
- 代理识别 subagent 请求 → 改用该供应商；否则维持现有逻辑（当前 provider / 故障转移）。
- 一刀切：所有 subagent 走同一个便宜供应商。

**不做（留待后续）：**
- 按 model 名 / agent 角色细分到不同供应商（A 方案）。
- subagent 供应商自己的故障转移 / 熔断链（MVP 下它是**单 provider、不参与 failover**）。
- 对 `codex` / `gemini` 等其他 app 的支持（信号机制不同，单列）。

---

## 3. 识别逻辑

新增一个纯函数，输入请求头 + body，判定是否 subagent：

```rust
// 建议放在 src-tauri/src/proxy/handler_context.rs 或新 util
pub fn is_subagent_request(headers: &HeaderMap, body: &serde_json::Value) -> bool {
    // 1) 首选：HTTP 头（最干净）
    if headers.contains_key("x-claude-code-agent-id") {
        return true;
    }
    // 2) 兜底：body.system 前缀里的计费标记（system 可能是 string 或 block 数组）
    let sys_has_marker = match body.get("system") {
        Some(Value::String(s)) => s.contains("cc_is_subagent=true"),
        Some(Value::Array(arr)) => arr.iter().any(|b| {
            b.get("text").and_then(Value::as_str)
                .map(|t| t.contains("cc_is_subagent=true")).unwrap_or(false)
        }),
        _ => false,
    };
    sys_has_marker
}
```

- header 名小写：axum `HeaderMap` 不区分大小写，`contains_key("x-claude-code-agent-id")` 即可。
- 仅在 `app_type == claude` 时启用判定（其他 app 直接返回 false）。

---

## 4. 后端改动清单（精确到文件 / 函数）

### 4.1 数据模型：给 `proxy_config` 增加 `subagent_provider_id`

**① 建表 DDL** — `src-tauri/src/database/schema.rs:124`
在 `CREATE TABLE IF NOT EXISTS proxy_config (...)` 中追加列：
```sql
subagent_provider_id TEXT
```
（可空；`NULL`/空串表示「未配置 → 不分流」）

**② 升级迁移** — `src-tauri/src/database/schema.rs`（约 296–335，已有一串 `ALTER TABLE proxy_config ADD COLUMN ...`）
仿照现有写法追加：
```rust
let _ = conn.execute(
    "ALTER TABLE proxy_config ADD COLUMN subagent_provider_id TEXT",
    [],
);
```
或用现成助手 `Self::add_column_if_missing(conn, "proxy_config", "subagent_provider_id", "TEXT")?;`

**③ 结构体字段** — `src-tauri/src/proxy/types.rs:170` `AppProxyConfig`
```rust
/// subagent 流量改用的供应商 id（None/空 = 不分流）
#[serde(default)]
pub subagent_provider_id: Option<String>,
```

**④ DAO 读写** — `src-tauri/src/database/dao/proxy.rs`
- `get_proxy_config_for_app`（215）：SELECT 增加该列，`row.get` 映射到字段；`QueryReturnedNoRows` 默认分支补 `subagent_provider_id: None`。
- `update_proxy_config_for_app`（约 275）：UPDATE 增加 `subagent_provider_id = ?N` 与对应 param。
- `init_proxy_config_rows` 等 seed/INSERT 处无需必填（列可空）。

### 4.2 路由：subagent 命中时改用 subagent 供应商

**核心改动点** — `src-tauri/src/proxy/handler_context.rs:88` `RequestContext::new`
此处 `headers`、`body`、`app_config` 均已在手，`request_model` 已解析。在调用 `select_providers` 之后插入覆盖逻辑：

```rust
// 既有：
let mut providers = state.provider_router.select_providers(app_type_str).await?;

// 新增：subagent 分流（仅 claude，且配置了 subagent_provider_id）
if matches!(app_type, AppType::Claude) {
    if let Some(sub_id) = app_config.subagent_provider_id.as_deref()
        .filter(|s| !s.is_empty())
    {
        if is_subagent_request(headers, body) {
            if let Some(p) = state.db.get_provider_by_id(sub_id, app_type_str)? {
                log::info!("[{tag}] subagent 请求 → 改用供应商 {}", p.name);
                providers = vec![p];   // MVP：单 provider，不参与 failover
            } else {
                log::warn!("[{tag}] 配置的 subagent 供应商 {sub_id} 不存在，回退默认");
            }
        }
    }
}

let provider = providers.first().cloned().ok_or(ProxyError::NoAvailableProvider)?;
```

要点：
- **替换 `providers` 列表为单元素**，使后续 `forwarder` 不会因 failover 回退到 Anthropic（也不写熔断状态）。
- 不改 `select_providers` 签名也行（在外层覆盖）；若想更内聚，可改为 `select_providers(app_type_str, is_subagent, &app_config)`，但 MVP 外层覆盖最小侵入。

### 4.3 鉴权 / base_url / 模型映射 / 格式转换：**零改动**

选中 subagent 供应商（一个普通 Provider）后，下游全部复用现有 Provider 机制：
- base_url、API key 来自该 Provider 的 `settings_config`，由 `forwarder` 既有逻辑套用。
- 模型映射：`src-tauri/src/proxy/model_mapper.rs` 的 `apply_model_mapping` 会把 body 里的 `claude-*` 按该 Provider 的 `ANTHROPIC_DEFAULT_{HAIKU,SONNET,OPUS,FABLE}_MODEL` 映射成 GLM/DeepSeek 的模型名。
  - ⚠️ **配置约束**：subagent 供应商必须把这些 `ANTHROPIC_DEFAULT_*_MODEL` 都配上目标模型，否则映射后仍是 `claude-*` 会被上游拒绝（实测会陷入「未知模型→报错→重试」）。这点要在 UI/文档里提示。

#### 关于格式转换：为什么这里不需要写新代码

一个常见疑虑：不同 provider 的 API 互不兼容，Claude Code 绑定 Anthropic 格式，跨 provider 是否需要专门的「请求/响应翻译层」？

答案是：**翻译层 cc-switch 早已具备，且按「协议」而非「模型」组织，所以接入便宜模型是加配置、不是加工程。** 关键在 `ClaudeAdapter`（`src-tauri/src/proxy/providers/claude.rs`）对每个 Provider 支持一个 **`api_format`** 标记，取值：

| `api_format` | 含义 | 是否转换 |
|---|---|---|
| `claude`（默认） | 上游已是 Anthropic Messages 格式 | **透传，零转换** |
| `openai_chat` | 上游是 OpenAI Chat Completions | Anthropic ↔ OpenAI（`transform::anthropic_to_openai_with_reasoning_content` + 响应/SSE 回翻） |
| `openai_responses` | 上游是 OpenAI Responses API | Anthropic ↔ Responses（`transform_responses.rs`） |
| `gemini_native` | 上游是 Gemini 原生 | Anthropic ↔ Gemini（`transform_gemini.rs`） |

> 整套转换是 cc-switch 手写的 Rust（`proxy/providers/` 约 2.4 万行，仅依赖 `reqwest`+`serde_json`），**未使用 litellm 或任何外部 LLM 库**——litellm 是 Python，且其中枢格式是 OpenAI Chat，无法高保真产出 Claude Code 强校验的 Anthropic 方言（thinking 签名块、`tool_use`、`cache_control`、SSE 事件顺序）。复杂度是 O(协议²) 而非 O(模型数)，故新增模型只要落在上述协议之一即复用现成转换。

因此 subagent 供应商接 GLM/DeepSeek 有两种配法，**都不新增转换代码**：
1. **最省（推荐）**：指向 GLM/DeepSeek 的 **Anthropic 兼容中转端点**（`/v1/messages`，多数中转/官方已提供）→ `api_format = claude`，纯透传。
2. **次之**：把该 Provider 的 `api_format` 设为 `openai_chat`、指向其原生 OpenAI 端点 → 复用既有 Anthropic↔OpenAI 转换链路。

> MVP 建议在 UI 文案里引导用户优先用配法 1（最稳、零转换开销）。配法 2 作为兜底。

### 4.4 命令层 — `src-tauri/src/commands/proxy.rs`
`get_proxy_config_for_app` / `update_proxy_config_for_app` 透传新字段，无逻辑改动（结构体已带字段，serde 自动）。

---

## 5. 前端改动清单

**① TS 类型** — `src/types/proxy.ts:127` `AppProxyConfig`
```ts
subagentProviderId?: string | null;
```

**② API** — `src/lib/api/proxy.ts:87/92`
`getProxyConfigForApp` / `updateProxyConfigForApp` 无需改（透传）。

**③ UI 控件** — `src/components/proxy/AutoFailoverConfigPanel.tsx`（或同目录新增小节）
- 加一个「Subagent 供应商」下拉：选项来自 `get_providers({ app: 'claude' })`（见 `src/lib/api/providers.ts:51`），含一个「不分流（默认）」空选项。
- 选中后写入 `subagentProviderId` 并调用 `updateProxyConfigForApp`。
- 旁边加说明文案：①需开启代理；②该供应商需配好模型映射；③信号为 CC 内部实现，升级后如失效请反馈。

**④ i18n** — 对应中/英/日/德文案 key。

---

## 6. 改动量评估

| 部分 | 文件 | 量级 |
|---|---|---|
| 识别函数 | handler_context.rs（+util） | ~20 行 |
| 路由覆盖 | handler_context.rs | ~15 行 |
| DB schema + 迁移 | schema.rs | ~3 行 |
| 结构体 + DAO 读写 | types.rs, dao/proxy.rs | ~15 行（机械） |
| 下游转发/映射 | — | **0** |
| 前端类型 + UI + i18n | proxy.ts, AutoFailoverConfigPanel.tsx, locales | ~120–180 行 |

核心逻辑很小；体量集中在 DB 字段铺管和前端 UI，均为仿照现有字段的机械改动。**预计 1–2 天**（熟悉本仓库者）。

---

## 7. 测试计划

**单元测试**（Rust）
- `is_subagent_request`：header 命中 / system string 命中 / system block 数组命中 / 都没有 → false。
- 路由覆盖：构造带/不带 header 的请求，断言选中的 provider 是 subagent provider / 默认 provider；`subagent_provider_id` 为空时不分流；配置了但 id 不存在时回退默认。
- DAO 往返：写入含 `subagent_provider_id` 的配置后读出一致；旧库（无该列）迁移后默认 `None`。

**端到端**（复用本次验证手法）
1. 启动 cc-switch 代理，配 claude 主供应商=Anthropic、subagent 供应商=GLM（配好模型映射）。
2. 用透明日志代理或直接看 cc-switch 日志，跑 `claude -p "用 Explore 子代理 …"`。
3. 断言：主线请求落 Anthropic 上游，subagent 请求落 GLM 上游，且最终成功（无重试风暴）。

---

## 8. 风险与缓解

| 风险 | 缓解 |
|---|---|
| `x-claude-code-agent-id` / `cc_is_subagent` 是未公开信号，CC 升级可能改名/移除 | 功能默认关；同时匹配两个信号；日志可观测；UI 提示「失效请反馈」 |
| subagent 供应商未配模型映射 → 上游拒绝 + 重试风暴 | UI 强制/提示配置 `ANTHROPIC_DEFAULT_*_MODEL`；映射后若仍为 `claude-*` 打 warn |
| 便宜模型工具调用/长任务质量下降 | 产品取舍；保留「不分流」默认；后续 A 方案支持按角色细分 |
| 误判（某些非 subagent 后台调用也带 header？） | 实测后台 haiku 任务不带 header；仅 Task 派生带。保持仅 claude 生效 |

---

## 9. 后续可选增强（非 MVP）

- **A 方案叠加**：在「是否 subagent」之上，再按 body 的 `model` 名细分到不同供应商（用户给各 subagent 配不同 `model:`）。需新增 model→provider 映射表 + UI。
- subagent 供应商支持独立故障转移队列。
- 扩展到 codex / gemini（各自的 subagent 信号需另行实测）。

---

*验证环境：Claude Code 2.1.195 / cc-switch 当前 main。信号实测于 2026-06。*
