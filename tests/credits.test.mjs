// tests/credits.test.mjs —— 额度：余额 / 授信 / 进度条输入
import test from "node:test"
import assert from "node:assert/strict"

import { fetchBalance, fetchCreditSummary, fetchGranted } from "../src/infinall-api.mjs"

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

const balanceBody = (total, free = total, pro = 0) => ({
  success: true,
  data: { free_credits: free, pro_credits: pro, total, is_negative: false },
})

const txBody = (rows) => ({ success: true, data: { transactions: rows, total: rows.length, page: 0, has_more: false } })

/** 按 URL 分流的假 fetch。 */
function routedFetch({ balance, transactions }) {
  return async (url) => {
    const u = String(url)
    if (u.includes("/credits/balance")) {
      return typeof balance === "number" ? json(balanceBody(balance)) : balance
    }
    return typeof transactions === "object" && !(transactions instanceof Response)
      ? json(txBody(transactions))
      : transactions
  }
}

test("fetchBalance：解析 total / free / pro", async () => {
  const fetchImpl = async () => json(balanceBody(1000, 800, 200))
  const b = await fetchBalance("tok-balance-1", { fetchImpl, force: true })
  assert.deepEqual(b, { total: 1000, free: 800, pro: 200, isNegative: false })
})

test("fetchBalance：非 2xx 抛带 status 的错（429 要让上层退避）", async () => {
  const fetchImpl = async () => new Response("", { status: 429 })
  await assert.rejects(() => fetchBalance("tok-balance-2", { fetchImpl, force: true }), /429/)
})

test("fetchGranted：只累加 grant，退款/消费不算", async () => {
  const fetchImpl = async () =>
    json(
      txBody([
        { amount: "1000", transaction_type: "grant" },
        { amount: "500", transaction_type: "grant" },
        { amount: "-30", transaction_type: "consume" },
        { amount: "-20", transaction_type: "refund" },
      ]),
    )
  assert.equal(await fetchGranted("tok-granted-1", { fetchImpl, force: true }), 1500)
})

test("fetchGranted：没有 grant 时返回 0", async () => {
  const fetchImpl = async () => json(txBody([{ amount: "-5", transaction_type: "consume" }]))
  assert.equal(await fetchGranted("tok-granted-2", { fetchImpl, force: true }), 0)
})

test("fetchCreditSummary：used = 授信 - 余额（进度条要的两个数）", async () => {
  const fetchImpl = routedFetch({
    balance: 820,
    transactions: [{ amount: "1000", transaction_type: "grant" }],
  })
  const s = await fetchCreditSummary("tok-summary-1", { fetchImpl, force: true })
  assert.equal(s.balance, 820)
  assert.equal(s.granted, 1000)
  assert.equal(s.used, 180)
})

test("fetchCreditSummary：充值让余额超过授信时 used 夹到 0（不显示负进度）", async () => {
  const fetchImpl = routedFetch({
    balance: 3000,
    transactions: [{ amount: "1000", transaction_type: "grant" }],
  })
  const s = await fetchCreditSummary("tok-summary-2", { fetchImpl, force: true })
  assert.equal(s.granted, 3000, "授信要抬到余额，否则进度条超过 100%")
  assert.equal(s.used, 0)
})

test("fetchCreditSummary：流水读不到时退化成「余额即授信」", async () => {
  const fetchImpl = routedFetch({
    balance: 640,
    transactions: new Response("", { status: 500 }),
  })
  const s = await fetchCreditSummary("tok-summary-3", { fetchImpl, force: true })
  assert.equal(s.balance, 640)
  assert.equal(s.granted, 640)
  assert.equal(s.used, 0)
})
