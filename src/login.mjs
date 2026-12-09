// src/login.mjs —— 浏览器登录：固定 profile + 先落盘
//
// 为什么不用模板的 chromiumLogin：
//   它每次 mkdtemp 一个全新 profile、结束时还删掉 —— 一旦宿主那边的 deadline 先到，
//   登录态连同 profile 一起没了，用户只能从头再登（就是「输完验证码窗口关了、凭证还没存」）。
//
// 这里的三条硬要求：
//   ① profile 固定复用：超时后第二次点重试，浏览器打开时**已经登录**，cookie 几百毫秒就到手
//   ② 一拿到 refresh_token 就写盘，**先落盘再验 token**：验的时候网络抖了也不丢
//   ③ 轮询 400ms（模板是 1s），缩短「验证码输完 → 拿到 cookie」的窗口

import { execFileSync } from "node:child_process"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"

/** 固定 profile（不删）：留登录态给下一次重试。 */
export const PROFILE_DIR =
  process.env.INFINALL_PROFILE || join(process.env.TEMP || "D:\\DevCache\\temp", "infinall-login-profile")

/** 抓到就落盘的地方（magpie 自己的缓存目录，模板 store.mjs 也写这里）。 */
export const CACHE_DIR = join(homedir(), ".cache", "magpie")
export const CACHE_FILE = join(CACHE_DIR, "infinall-login.json")

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 读上次抓到的 refresh_token（跨 authorize 调用共享）。 */
export function readCachedToken() {
  try {
    const j = JSON.parse(readFileSync(CACHE_FILE, "utf8"))
    return String(j?.refreshToken ?? "")
  } catch {
    return ""
  }
}

/** 写盘（0600）。失败不抛 —— 拿不到缓存不该让登录失败。 */
export function writeCachedToken(refreshToken, extra = {}) {
  if (!refreshToken) return
  try {
    let prev = {}
    try {
      prev = JSON.parse(readFileSync(CACHE_FILE, "utf8")) || {}
    } catch {}
    mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 })
    writeFileSync(
      CACHE_FILE,
      JSON.stringify({ ...prev, refreshToken, at: new Date().toISOString(), ...extra }, null, 1),
      { mode: 0o600 },
    )
  } catch {}
}

/**
 * 读盘里缓存的 accessToken（**跨进程**复用）。
 *
 * 这一条是 429 的解药：`magpie provider test` 每次都起新宿主，模块内的 tokenCache 永远是空的，
 * 于是每跑一次就 refresh 一次 —— Infinall 对 refresh 有分钟级限流，连着来几次就 429。
 */
export function readCachedAccess(refreshToken) {
  if (!refreshToken) return null
  try {
    const j = JSON.parse(readFileSync(CACHE_FILE, "utf8"))
    if (String(j?.refreshToken ?? "") !== refreshToken) return null
    const access = String(j?.access ?? "")
    const expiresAt = Number(j?.expiresAt ?? 0)
    if (!access || !expiresAt) return null
    return { access, expiresAt }
  } catch {
    return null
  }
}

/** 丢掉缓存里的 token（验失败时用）。 */
export function clearCachedToken() {
  try {
    rmSync(CACHE_FILE, { force: true })
  } catch {}
}

function freePort() {
  return new Promise((resolve) => {
    const srv = createServer()
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port
      srv.close(() => resolve(p))
    })
  })
}

/** 该 profile 已被某个 chrome 占着就先杀掉，否则第二个实例会直接退出。 */
export function killProfileSquatters(profileDir) {
  if (process.platform !== "win32") return
  try {
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${profileDir}*' } | Select-Object -ExpandProperty ProcessId`,
      ],
      { encoding: "utf8", timeout: 8000 },
    )
    for (const pid of out.split(/\s+/).filter(Boolean)) {
      try {
        execFileSync("taskkill", ["/PID", pid, "/F"], { stdio: "ignore", timeout: 5000 })
      } catch {}
    }
  } catch {}
}

/** 连一个 page 的 CDP，拿全部 cookie。 */
async function cdpCookies(pageWsUrl) {
  const ws = new WebSocket(pageWsUrl)
  await new Promise((res, rej) => {
    ws.addEventListener("open", () => res(), { once: true })
    ws.addEventListener("error", () => rej(new Error("ws error")), { once: true })
    setTimeout(() => rej(new Error("ws open timeout")), 5000)
  })
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("cookie 读取超时")), 8000)
      ws.addEventListener("message", (ev) => {
        try {
          const m = JSON.parse(typeof ev.data === "string" ? ev.data : "")
          if (m.id !== 1) return
          clearTimeout(timer)
          resolve(m.result?.cookies ?? [])
        } catch {}
      })
      ws.send(JSON.stringify({ id: 1, method: "Network.getAllCookies" }))
    })
  } finally {
    try {
      ws.close()
    } catch {}
  }
}

/**
 * 打开受控浏览器，等 `refresh_token` 出现。
 *
 * **不删 profile**：这次超时了，下次打开还是登录态。
 *
 * @returns {Promise<{refreshToken:string, cookies:number, browser:string}>}
 */
export async function grabRefreshToken({
  browser,
  url,
  cookieName = "refresh_token",
  timeoutMs = 240_000,
  pollMs = 400,
  signal,
} = {}) {
  if (!browser?.path) throw new Error("没有可用的 Chromium 浏览器")
  mkdirSync(PROFILE_DIR, { recursive: true })
  killProfileSquatters(PROFILE_DIR)

  const port = await freePort()
  const child = spawn(
    browser.path,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${PROFILE_DIR}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      url,
    ],
    { stdio: "ignore", windowsHide: false },
  )
  const stop = () => {
    try {
      child.kill()
    } catch {}
  }

  const deadline = Date.now() + timeoutMs
  let pageWs = ""
  let seen = 0
  try {
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("登录已取消")
      if (!pageWs) {
        try {
          const targets = await (
            await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1200) })
          ).json()
          pageWs = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? ""
        } catch {}
      }
      if (pageWs) {
        const cookies = await cdpCookies(pageWs).catch(() => [])
        seen = cookies.length
        const hit = cookies.find((c) => c?.name === cookieName && typeof c.value === "string" && c.value)
        if (hit) {
          // ① 先落盘，再去验 token
          writeCachedToken(hit.value, { browser: browser.name ?? "" })
          stop()
          return { refreshToken: hit.value, cookies: cookies.length, browser: browser.name ?? "" }
        }
      }
      await sleep(pollMs)
    }
  } finally {
    if (!existsSync(PROFILE_DIR)) mkdirSync(PROFILE_DIR, { recursive: true })
  }

  stop()
  throw new Error(
    `没等到 ${cookieName}（看过 ${seen} 条 cookie）。profile 留在 ${PROFILE_DIR}，再点一次「重试」通常一秒就好`,
  )
}
