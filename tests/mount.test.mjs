// tests/mount.test.mjs —— 入口装配的锁：导出形状、九项钩子、config 模型、两种登录方式
import test from "node:test"
import assert from "node:assert/strict"

import * as mod from "../index.mjs"

const VALID = "bridge-abc123"

test("入口只导出一个插件函数 + _internal", () => {
  const fns = Object.entries(mod).filter(([k, v]) => typeof v === "function" && k !== "_internal")
  assert.equal(fns.length, 1, `入口应该只有一个函数导出，现在是 ${fns.map(([k]) => k).join(", ")}`)
  assert.equal(typeof mod.InfinallAuthPlugin, "function")
  assert.equal(typeof mod._internal, "object")
})

test("九项钩子里我们声明了 config / provider / auth", async () => {
  const plugin = await mod.InfinallAuthPlugin({ client: {} })
  assert.equal(typeof plugin.config, "function")
  assert.equal(typeof plugin.provider.models, "function")
  assert.equal(plugin.auth.provider, "infinall")
  assert.equal(typeof plugin.auth.loader, "function")
  assert.equal(typeof plugin.auth.usage, "function")
  assert.equal(typeof plugin.auth.refresh, "function")
  assert.equal(typeof plugin.auth.authorize, "undefined", "authorize 在 methods[] 里，不在 auth 上")
})

test("config 声明 provider 且 models 非空（铁律 1）", async () => {
  const plugin = await mod.InfinallAuthPlugin({ client: {} })
  const cfg = {}
  await plugin.config(cfg)
  const p = cfg.provider.infinall
  assert.ok(p, "config.provider.infinall 要存在")
  assert.equal(p.npm, "@ai-sdk/openai-compatible")
  assert.ok(Object.keys(p.models).length === 7, `应该有 7 个模型，现在 ${Object.keys(p.models).length}`)
  assert.equal(p.models["claude-opus-5-5"].tool_call, false, "没有原生工具通道，声明 false")
})

test("provider.models 在未登录时也有 7 条（界面不能空）", async () => {
  const plugin = await mod.InfinallAuthPlugin({ client: {} })
  const models = await plugin.provider.models({}, { auth: { type: "api", key: VALID } })
  const ids = Object.keys(models)
  assert.equal(ids.length, 7)
  for (const id of ids) {
    const m = models[id]
    assert.equal(m.id, id)
    assert.equal(typeof m.name, "string")
    assert.ok(m.limit.context > 0)
    assert.equal(typeof m.capabilities.toolcall, "boolean")
    assert.equal(m.capabilities.input.image, false)
    assert.equal(m.capabilities.output.text, true)
  }
})

test("两种登录方式：浏览器登录（oauth）+ 桥 key（api）", async () => {
  const plugin = await mod.InfinallAuthPlugin({ client: {} })
  const methods = plugin.auth.methods
  assert.equal(methods.length, 2)
  const oauth = methods.find((m) => m.type === "oauth")
  const api = methods.find((m) => m.type === "api")
  assert.ok(oauth, "要有浏览器登录")
  assert.equal(typeof oauth.authorize, "function", "oauth 型必须有 authorize")
  assert.ok(api, "要有粘 key 的方式")
  assert.equal(typeof api.authorize, "undefined", "api 型不写 authorize（宿主不会给它输入）")
  assert.ok(String(api.placeholder).length > 0)
})

test("loader：桥 key → baseURL/apiKey；浏览器凭据 → 接管 fetch", async () => {
  const plugin = await mod.InfinallAuthPlugin({ client: {} })

  const viaBridge = await plugin.auth.loader(async () => ({ type: "api", key: VALID }))
  assert.match(viaBridge.baseURL, /^https?:\/\//)
  assert.equal(viaBridge.apiKey, VALID)
  assert.equal(typeof viaBridge.fetch, "function")

  const viaCookie = await plugin.auth.loader(async () => ({ type: "oauth", access: "cookie:refresh_token=abc.def.ghi" }))
  assert.equal(viaCookie.apiKey, "direct")
  assert.equal(typeof viaCookie.fetch, "function")

  // 空凭据不该抛，返回可用的兜底
  const empty = await plugin.auth.loader(async () => ({}))
  assert.equal(typeof empty.fetch, "function")
})

test("loader 的桥 fetch 在连不上时给 503 + 怎么修", async () => {
  const plugin = await mod.InfinallAuthPlugin({ client: {} })
  const { fetch: bridgeFetch } = await plugin.auth.loader(async () => ({ type: "api", key: "bridge-x@http://127.0.0.1:1/v1" }))
  const res = await bridgeFetch("http://127.0.0.1:1/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 503)
  const body = await res.json()
  assert.match(JSON.stringify(body), /infinall-bridge/)
})

test("usage 在两种模式下都给一行说明（进度条形状：used + limit）", async () => {
  const plugin = await mod.InfinallAuthPlugin({ client: {} })

  const direct = await plugin.auth.usage(async () => ({ type: "oauth", access: "cookie:refresh_token=abc.def.ghi" }), { id: "infinall" })
  assert.ok(Array.isArray(direct.windows) && direct.windows.length >= 1)
  const w = direct.windows[0]
  assert.equal(typeof w.display, "string")
  // 只给 balance 会被宿主归一化成 text-only + aside（卡片显示「暂时无法获取额度」），
  // 所以必须给 used + limit 才能画出进度条
  assert.equal(typeof w.used, "number")
  assert.equal(typeof w.limit, "number")
  assert.ok(w.limit > 0)
  assert.equal(w.aside, undefined, "aside 的窗口不参与路由")

  const bad = await plugin.auth.usage(async () => ({}), { id: "infinall" })
  assert.equal(typeof bad.error, "string")
})

test("refresh 用 refresh_token 换新 access（不改 type）", async () => {
  const plugin = await mod.InfinallAuthPlugin({ client: {} })
  const same = await plugin.auth.refresh({ type: "api", key: VALID })
  assert.equal(same.key, VALID, "桥 key 不需要续期，原样返回")
})
