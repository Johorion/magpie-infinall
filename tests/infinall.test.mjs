// tests/infinall.test.mjs —— 协议层的锁
//
// 形状全部来自对 app.infinall.ai 的 JS bundle 逆向：
//   POST /api/v1/auth/refresh → { data: { accessToken } }
//   POST /api/v1/chat/api/chat (multipart) → { run_id }
//   GET  /api/v1/chat/api/runs/<id>/events  → SSE（字符串=正文，对象=事件）
import test from "node:test"
import assert from "node:assert/strict"

import {
  credentialOf,
  jwtExp,
  readEvents,
  refreshTokenOf,
  splitMessages,
  textOfContent,
  failureOfStatus,
} from "../src/infinall-api.mjs"
import { MODELS, clientIdOf, parseBridgeKey, staticModels } from "../src/infinall.mjs"

// ---------- 模型表 ----------
test("staticModels：7 个模型，两处形状都写全", () => {
  const models = staticModels()
  assert.equal(Object.keys(models).length, 7)
  assert.deepEqual(
    Object.keys(models).sort(),
    MODELS.map(([id]) => id).sort(),
  )
  const m = models["claude-fable-5-2"]
  assert.equal(m.name, "Claude Fable 5.2")
  assert.equal(m.api.npm, "@ai-sdk/openai-compatible")
  // config 路径
  assert.equal(m.tool_call, false)
  assert.deepEqual(m.modalities, { input: ["text"], output: ["text"] })
  // provider 路径（capabilities 必须是布尔）
  assert.equal(m.capabilities.toolcall, false)
  assert.equal(m.capabilities.input.image, false, "上游不收图，必须显式 false")
  assert.ok(m.limit.context > 0 && m.limit.output > 0)
})

// ---------- bridge_key ----------
test("parseBridgeKey：默认 baseURL、@ 覆盖、非法地址", () => {
  const plain = parseBridgeKey("bridge-abc")
  assert.equal(plain.key, "bridge-abc")
  assert.match(plain.baseURL, /:18612\/v1$/)

  const remote = parseBridgeKey("bridge-abc@http://192.0.2.10:18612")
  assert.equal(remote.key, "bridge-abc")
  assert.equal(remote.baseURL, "http://192.0.2.10:18612/v1")

  const withV1 = parseBridgeKey("k@https://bridge.example.com/v1/")
  assert.equal(withV1.baseURL, "https://bridge.example.com/v1")

  assert.match(parseBridgeKey("k@not-a-url").error, /http/)
  assert.match(parseBridgeKey("").error, /bridge_key/)
})

// ---------- refresh_token ----------
test("refreshTokenOf：cookie 形态 / 裸 token / 垃圾输入", () => {
  assert.equal(refreshTokenOf("cookie:refresh_token=abc.def.ghi"), "abc.def.ghi")
  assert.equal(refreshTokenOf("refresh_token=xyz; other=1"), "xyz")
  assert.equal(refreshTokenOf("abcdefghij0123456789xyz"), "abcdefghij0123456789xyz")
  assert.equal(refreshTokenOf(""), "")
  assert.equal(refreshTokenOf("!!!"), "")
})

test("credentialOf 写回的形状能被 refreshTokenOf 读出来", () => {
  const rt = "abc.def.ghi-jkl"
  assert.equal(refreshTokenOf(credentialOf(rt)), rt)
})

// ---------- JWT ----------
test("jwtExp：读 exp；读不到给 15 分钟兜底", () => {
  const payload = Buffer.from(JSON.stringify({ exp: 1900000000 })).toString("base64url")
  assert.equal(jwtExp(`x.${payload}.y`), 1_900_000_000_000)

  const before = Date.now()
  const fallback = jwtExp("garbage")
  assert.ok(fallback > before + 14 * 60_000 && fallback < before + 16 * 60_000)
})

// ---------- 消息折算 ----------
test("textOfContent：字符串 / parts 数组 / null", () => {
  assert.equal(textOfContent("hi"), "hi")
  assert.equal(textOfContent([{ type: "text", text: "a" }, { type: "input_text", text: "b" }]), "a\nb")
  assert.equal(textOfContent(null), "")
})

test("splitMessages：system 折进第一条 user，最后一条 user 当 message", () => {
  const out = splitMessages([
    { role: "system", content: "你是助手" },
    { role: "user", content: "第一问" },
    { role: "assistant", content: "第一答" },
    { role: "user", content: "第二问" },
  ])
  assert.equal(out.message, "第二问")
  assert.equal(out.history.length, 2)
  assert.equal(out.history[0].role, "user")
  assert.match(out.history[0].content, /你是助手[\s\S]*第一问/, "system 要折进历史里第一条 user")
  assert.equal(out.history[1].content, "第一答")
})

test("splitMessages：只有 system 时折进 message；没有 user 时报错", () => {
  const onlySystem = splitMessages([
    { role: "system", content: "规则" },
    { role: "user", content: "问" },
  ])
  assert.match(onlySystem.message, /规则[\s\S]*问/, "历史为空时 system 折进 message")
  assert.equal(onlySystem.history.length, 0)

  const none = splitMessages([{ role: "assistant", content: "自言自语" }])
  assert.match(none.error, /user/)
})

test("splitMessages：tool 结果按 user 折回去", () => {
  const out = splitMessages([
    { role: "user", content: "算一下" },
    { role: "tool", content: "42" },
    { role: "user", content: "然后呢" },
  ])
  assert.equal(out.message, "然后呢")
  assert.match(out.history[1].content, /tool result[\s\S]*42/)
})

// ---------- 错误分流 ----------
test("failureOfStatus：401 标账号、402 当额度、404 当模型、5xx 换号", () => {
  assert.equal(failureOfStatus(401).status, 401)
  assert.equal(failureOfStatus(403).status, 401)
  assert.equal(failureOfStatus(402).status, 429)
  assert.equal(failureOfStatus(404).status, 404)
  assert.equal(failureOfStatus(429).status, 429)
  assert.equal(failureOfStatus(500).status, 503)
  assert.equal(failureOfStatus(502).status, 503)
})

// ---------- 事件流 ----------
test("readEvents：字符串=正文，对象按 type 分流，run_end 收尾", async () => {
  const lines = [
    'data: "Hello"',
    "",
    'data: " world"',
    "",
    'data: {"type":"model","model":"claude-opus-5-5"}',
    "",
    'data: {"type":"context","used":1234}',
    "",
    'data: {"type":"credits","used":0.25}',
    "",
    'data: {"type":"thinking_start","effort":"high"}',
    "",
    'data: {"type":"run_end","status":"completed"}',
    "",
    "data: [DONE]",
    "",
  ].join("\n")

  const res = new Response(lines, { status: 200, headers: { "content-type": "text/event-stream" } })
  const got = []
  for await (const ev of readEvents({ access: "t", runId: "r1", fetchImpl: async () => res })) {
    got.push(ev)
  }

  assert.deepEqual(
    got.map((e) => e.kind),
    ["text", "text", "model", "context", "credits", "end"],
    "thinking 之类目前丢弃，只保留正文与关键事件",
  )
  assert.equal(got[0].value, "Hello")
  assert.equal(got[2].value, "claude-opus-5-5")
  assert.equal(got[3].value.used, 1234)
  assert.equal(got[4].value, 0.25)
})

test("readEvents：上游 404 抛带 status 的错（回复失效）", async () => {
  const res = new Response("gone", { status: 404 })
  await assert.rejects(async () => {
    for await (const _ of readEvents({ access: "t", runId: "r2", fetchImpl: async () => res })) {
      // 不该有事件
    }
  }, /不存在/)
})

// ---------- 账号指纹 ----------
test("clientIdOf：同一个 key 稳定，不同 key 不同，不把 key 当账号名", () => {
  const a = clientIdOf("bridge-abc")
  const b = clientIdOf("bridge-abc")
  const c = clientIdOf("bridge-abd")
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.match(a, /^infinall-[0-9a-f]{8}$/)
  assert.equal(a.includes("abc"), false, "指纹里不该出现原值")
})
