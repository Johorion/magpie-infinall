// tests/guardrails.test.mjs —— 风控保护：限速器、退避、心跳
import test from "node:test"
import assert from "node:assert/strict"

import { BROWSER_HEADERS, backoffMs, createLimiter } from "../src/rate-limit.mjs"
import { startHeartbeat } from "../src/heartbeat.mjs"

test("createLimiter：窗口内满额才等待，且串行排队", async () => {
  // 极小窗口 + 无抖动，便于测时间
  const acquire = createLimiter({ perMinute: 2, jitterMs: 0 })
  const t0 = Date.now()
  await acquire()
  await acquire()
  const fast = Date.now() - t0
  assert.ok(fast < 300, `前两次不该等，实际 ${fast}ms`)

  // 第三次要等这个窗口滑过去（60s 太久，这里只验证它确实开始等）
  let waited = false
  const p = acquire().then(() => {
    waited = true
  })
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(waited, false, "第三次应该被窗口挡住")
  p.catch(() => {})
})

test("backoffMs：优先 retry-after，其次 x-ratelimit-reset，最后指数退避", () => {
  const mk = (headers = {}) => ({ headers: { get: (k) => headers[k] ?? null } })

  assert.equal(backoffMs(mk({ "retry-after": "7" }), 0), 7000)
  assert.equal(backoffMs(mk({ "x-ratelimit-reset-expensive": "60" }), 0), 60_000)
  assert.equal(backoffMs(mk(), 0), 20_000)
  assert.equal(backoffMs(mk(), 1), 40_000)
  assert.equal(backoffMs(mk(), 2), 80_000)
  // 上限 120s
  assert.equal(backoffMs(mk(), 9), 120_000)
})

test("BROWSER_HEADERS：带官方浏览器指纹（origin / referer / sec-ch-ua）", () => {
  assert.match(BROWSER_HEADERS["user-agent"], /^Mozilla\/5\.0 .*Chrome\/\d+/)
  assert.equal(BROWSER_HEADERS.origin, "https://app.infinall.ai")
  assert.match(BROWSER_HEADERS.referer, /^https:\/\/app\.infinall\.ai\//)
  assert.ok(BROWSER_HEADERS["sec-ch-ua"].includes("Chromium"))
  assert.equal(BROWSER_HEADERS["sec-fetch-site"], "same-origin")
  assert.equal(BROWSER_HEADERS["accept-language"].startsWith("zh-CN"), true)
})

test("startHeartbeat：按间隔跑、stop 之后不再跑", async () => {
  let beats = 0
  const hb = startHeartbeat({ intervalMs: 40, beat: async () => { beats += 1 } })
  assert.equal(hb.running, true)
  await new Promise((r) => setTimeout(r, 130))
  hb.stop()
  assert.equal(hb.running, false)
  const seen = beats
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(beats, seen, "stop 之后不该再心跳")
  assert.ok(seen >= 2, `130ms 内至少 2 拍，实际 ${seen}`)
})

test("startHeartbeat：beat 抛错不会把定时器打死", async () => {
  let calls = 0
  const errors = []
  const hb = startHeartbeat({
    intervalMs: 30,
    beat: async () => {
      calls += 1
      throw new Error("boom")
    },
    onError: (e) => errors.push(e.message),
  })
  await new Promise((r) => setTimeout(r, 110))
  hb.stop()
  assert.ok(calls >= 2, "抛错之后还要继续拍")
  assert.ok(errors.length >= 1 && errors[0] === "boom")
})
