// src/infinall.mjs —— Infinall（app.infinall.ai）经 infinall-bridge 接进 magpie 的协议层
//
// 和 surething 那个插件最大的不同：**这一层全是 OpenAI 形状**。
// 上游的怪异之处（multipart POST → run_id → 另一个 SSE 端点、refresh_token 每次刷新都轮换）
// 已经由本地桥 https://github.com/keicodex/infinall-bridge 处理掉了，
// 所以这里只需要：声明 7 个模型、把 bridge_key 当 apiKey、把错误分流说清楚。
//
// 依据官方插件契约（https://usemagpie.ai/docs/zh/plugins）：
//   · config 用 `??=` 声明 provider，`models` 不能为空
//   · `type: "api"` 不写 authorize（宿主把用户粘的值原样存成 `{type:"api", key}`）
//   · loader 返回 `{ baseURL, apiKey, headers }`，apiKey 由宿主按 npm 包加头（openai-compatible → Bearer）
//   · 失败用该 API 自己的错误形状 + 稳定的 code；401 标账号、5xx 换号重试、超时 504

import { CODES, OFFICIAL_UA, errorResponse, errorText } from "./http.mjs"

export const PROVIDER = "infinall"
export const PROVIDER_NAME = "无限 Infinall"
/** 桥的默认地址（桥只绑 localhost，见它的 README）。 */
export const BASE = "http://127.0.0.1:18612/v1"
export const HEALTH_URL = "http://127.0.0.1:18612/healthz"
export const SDK = "@ai-sdk/openai-compatible"

/**
 * 桥暴露的 7 个模型（README 2026-11-29 实测端到端 200）。
 *
 * ⚠ 上下文窗口是**保守声明**：桥与上游都不上报真实窗口，别拿它当真。
 * 上游有 fallback 链（主模型报错会换别的模型服务），桥会把**实际服务的 model** 放进响应，
 * 所以你在日志里看到的 model 才是真的那个。
 */
export const MODELS = [
  ["claude-opus-5-5", "Claude Opus 5.5", 200_000],
  ["claude-sonnet-5-5", "Claude Sonnet 5.5", 200_000],
  ["claude-fable-5-2", "Claude Fable 5.2", 200_000],
  ["gpt-6.2-astra", "GPT-6.2 Astra", 256_000],
  ["gpt-6.2-sol", "GPT-6.2 Sol", 256_000],
  ["FW-GLM-5.3", "GLM 5.3", 128_000],
  ["Kimi-K3.1-Pro", "Kimi K3.1 Pro", 256_000],
]

const DEFAULT_OUTPUT = 32_000

/**
 * 静态模型表：未登录也要有内容（铁律 1）。
 *
 * config 路径（OpenCode provider 形状）读 `tool_call` / `modalities`；
 * provider.models 路径（Model 形状）读 `capabilities`。两处都写全，别只写一处。
 */
export function staticModels() {
  const out = {}
  for (const [id, name, context] of MODELS) {
    out[id] = {
      id,
      name,
      api: { id, url: BASE, npm: SDK },
      status: "active",
      // 桥把 tool calls 做成 prompt 级 shim（模型吐 ```tool_call 块，桥转成 OpenAI tool_calls）
      tool_call: false,
      reasoning: false,
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context, output: DEFAULT_OUTPUT },
      modalities: { input: ["text"], output: ["text"] },
      capabilities: {
        temperature: true,
        reasoning: false,
        toolcall: false,
        attachment: false,
        input: { text: true, image: false, audio: false, video: false, pdf: false },
        output: { text: true },
      },
    }
  }
  return out
}

/**
 * 解析用户粘进来的 bridge 凭据。
 *
 * 两种写法都认：
 *   bridge-xxxx                                  → 用默认 http://127.0.0.1:18612/v1
 *   bridge-xxxx@http://192.0.2.10:18612        → 桥在别处（NAS / 另一台机器）
 *
 * @param {unknown} raw
 * @returns {{key: string, baseURL: string} | {error: string}}
 */
export function parseBridgeKey(raw) {
  const value = typeof raw === "string" ? raw.trim() : ""
  if (!value) return { error: "请粘贴 infinall-bridge 的 bridge_key（config.json 里那个）" }

  const at = value.lastIndexOf("@")
  if (at > 0) {
    const key = value.slice(0, at).trim()
    let base = value.slice(at + 1).trim().replace(/\/+$/, "")
    if (!/^https?:\/\//i.test(base)) return { error: `「@」后面要是 http(s) 地址，收到 ${base}` }
    if (!/\/v1$/.test(base)) base += "/v1"
    return { key, baseURL: base }
  }
  return { key: value, baseURL: BASE }
}

/** 从 getAuth() 拿到的凭据里取那段字符串（api 型在 key 上）。 */
export function accessOf(auth) {
  if (typeof auth === "string") return auth.trim()
  if (!auth || typeof auth !== "object") return ""
  for (const k of ["key", "access", "token", "apiKey", "value"]) {
    const v = auth[k]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}

/** 稳定指纹（uid 用，不把 bridge_key 当账号名）。 */
export function clientIdOf(key) {
  let h = 0
  const s = String(key ?? "")
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0
  return `infinall-${h.toString(16).padStart(8, "0")}`
}

/** 桥活着吗（GET /healthz，不带鉴权）。 */
export async function bridgeStatus({ baseURL = BASE, fetchImpl = fetch, signal } = {}) {
  const health = baseURL.replace(/\/v1\/?$/, "") + "/healthz"
  try {
    const res = await fetchImpl(health, {
      headers: { "user-agent": OFFICIAL_UA, accept: "application/json" },
      signal: signal ?? AbortSignal.timeout(3000),
    })
    const body = await res.json().catch(() => ({}))
    return { up: res.ok, status: res.status, body }
  } catch (e) {
    return { up: false, status: 0, error: String(e?.message ?? e) }
  }
}

/**
 * 上游非 2xx 的分流。
 *
 * 桥自己的语义：
 *   401 → bridge_key 不对（bridge 用 Bearer 校验）
 *   502/503 → 桥连不上 Infinall，或 Infinall 的 per-model 503 窗口（会自愈）
 *   504 / 超时 → 一次 chat 可能要 100+ 秒，别当成永久失败
 * @param {Response} res
 * @param {*} payload
 */
export function failureOf(res, payload) {
  const status = Number(res?.status) || 0
  const detail = errorText(payload).slice(0, 200)

  if (status === 401 || status === 403) {
    return errorResponse(
      `infinall-bridge 拒绝了这把 key（HTTP ${status}）：检查 config.json 里的 bridge_key 是否和 magpie 里填的一致${detail ? `；桥原文：${detail}` : ""}`,
      401,
      CODES.sessionExpired,
      { signIn: "expired" },
    )
  }
  if (status === 404) {
    return errorResponse(
      `桥上没有这个模型（HTTP 404）${detail ? `：${detail}` : ""} —— 用 GET /v1/models 看它当前暴露哪些`,
      404,
      CODES.modelNotFound,
    )
  }
  if (status === 429) {
    const retry = res?.headers?.get?.("retry-after") ?? ""
    const extra = retry ? { "retry-after": String(retry) } : {}
    return errorResponse(`桥/上游限流（HTTP 429）${detail ? `：${detail}` : ""}`, 429, CODES.rateLimited, extra)
  }
  if (status >= 500) {
    return errorResponse(
      `桥或 Infinall 暂时不可用（HTTP ${status}）${detail ? `：${detail}` : ""} —— 桥的 README 提到 per-model 503 窗口会自愈，重试通常就好`,
      503,
      CODES.upstreamUnavailable,
    )
  }
  if (status >= 400) {
    return errorResponse(`桥不接受这次请求（HTTP ${status}）${detail ? `：${detail}` : ""}`, 400, CODES.invalidRequest)
  }
  return errorResponse(`桥返回了无法处理的结果${detail ? `：${detail}` : ""}`, 502, CODES.upstreamError)
}
