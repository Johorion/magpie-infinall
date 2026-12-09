// src/rate-limit.mjs —— 主动限速 + 浏览器指纹头
//
// 为什么必须有这一层（实测 2026-12-09）：
//   上游的 429 有两种，长得像但完全不是一回事 ——
//
//   ① 应用限流：`x-ratelimit-limit-expensive: 30 / reset: 60`（每分钟 30 次「贵」请求）
//      回的是 JSON，带完整头。
//   ② **CloudFront / WAF 层限流**：
//        via: 1.1 xxx.cloudfront.net
//        x-cache: Error from cloudfront
//        content-length: 0
//      连 `/api/settings` 这种只读端点都 429 —— 这就是「被风控」的样子。
//      密集探测几轮就会踩到，而且冷却按分钟到十几分钟算。
//
// 所以插件自己先把自己管住：**默认 10 次/分钟**（不到上限的三分之一），
// 每次请求前加 0–400ms 抖动，并且补齐浏览器会带的那些头。
// 目的不是更快，是别让账号看起来像脚本。

export const BROWSER_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
  origin: "https://app.infinall.ai",
  referer: "https://app.infinall.ai/home",
  "sec-ch-ua": '"Chromium";v="131", "Not_A Brand";v="24"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"Windows"',
  "sec-fetch-site": "same-origin",
  "sec-fetch-mode": "cors",
  "sec-fetch-dest": "empty",
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 滑动窗口限速器（串行化 + 抖动）。
 *
 * @param {{perMinute?:number, jitterMs?:number}} o
 * @returns {() => Promise<void>} acquire()
 */
export function createLimiter({ perMinute = 10, jitterMs = 400 } = {}) {
  const windowMs = 60_000
  const stamps = []
  let chain = Promise.resolve()

  const take = async () => {
    const now = Date.now()
    while (stamps.length && now - stamps[0] > windowMs) stamps.shift()

    if (stamps.length >= perMinute) {
      const wait = windowMs - (now - stamps[0]) + 80
      if (wait > 0) await sleep(wait)
    }
    stamps.push(Date.now())
    if (jitterMs > 0) await sleep(Math.random() * jitterMs)
  }

  // 串行化：并发请求也排队，不会同时挤在窗口边界上
  return () => {
    const next = chain.then(take, take)
    chain = next.catch(() => {})
    return next
  }
}

/**
 * 一次 429 / 5xx 之后该等多久（毫秒）。
 * 优先用上游给的 `retry-after` / `x-ratelimit-reset-expensive`，否则按指数退避。
 */
export function backoffMs(res, attempt = 0) {
  const retry = Number(res?.headers?.get?.("retry-after") ?? 0)
  if (retry > 0) return Math.min(600_000, retry * 1000)
  const reset = Number(res?.headers?.get?.("x-ratelimit-reset-expensive") ?? 0)
  if (reset > 0) return Math.min(600_000, reset * 1000)
  // CloudFront 那层不给头，只能猜：20s / 40s / 80s
  return Math.min(120_000, 20_000 * 2 ** attempt)
}
