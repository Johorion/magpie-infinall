# 更新记录

## 0.1.0 — 2026-12-09

**首个版本：把 Infinall 经本地桥接进 magpie**

- 供应商 `infinall`，`type: "api"`（粘贴 bridge_key，不写 `authorize` —— 宿主不会给它输入）
- 7 个模型静态声明：Claude Opus 5.5 / Fable 5.2 / Sonnet 5.5、GPT-6.2 Astra / Sol、GLM 5.3、Kimi K3.1 Pro
- `tool_call: true` —— 桥把 OpenAI `tools` 翻译成 prompt 级 shim，模型吐 ```tool_call 块再转回 OpenAI `tool_calls`
- `loader` 纯本地：解析 `bridge_key` 或 `bridge_key@http://host:port/v1`，把 ECONNREFUSED 变成「先启动桥」的 503
- `usage` 显示桥的 `/healthz` 状态（3 秒超时，不花 credits）；没有真实额度读数，所以只给 text-only 窗口
- 错误分流：桥 401 → 账号失效；404 → 模型不存在；429 → 限流带 retry-after；5xx → 503 可换号重试

### 逆向依据（app.infinall.ai 的 41 个 JS chunk）

```
POST /api/v1/auth/refresh            Cookie: refresh_token → { data: { accessToken } }，Set-Cookie 轮换
POST /api/v1/chat/api/chat           multipart → { run_id }
GET  /api/v1/chat/api/runs/<id>/events?after=<cursor>   SSE
```

- 事件类型 22 种，其中 `credits`（本条实际消耗）、`model`（实际路由）、`context`（上下文用量）、`run_end`/`error` 最关键
- 上游把 `history` 当 multipart 字段收，所以**上下文由客户端决定**（不是服务端记忆）
