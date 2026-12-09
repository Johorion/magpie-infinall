// src/heartbeat.mjs —— 保活心跳（默认关，插件选项里开）
//
// 官方前端不是定时空转：accessToken 15 分钟过期，它只在**需要时**调 refresh。
// 所以「像不像官方」的关键不是发得多，而是别发得太规律、太密。
//
// 这个心跳是给「长时间不聊天但想让会话别掉」的场景用的：
//   · 间隔 10 分钟（refresh 端点有自己的限流，10 分钟足够安全）
//   · 每次刷新后把轮换的 refresh_token 写回，否则下一次就用旧的（直接掉号）
//   · 定时器 unref()，不会吊住进程退出

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * @param {{intervalMs?:number, beat:() => Promise<void>, onError?:(e:Error)=>void, immediate?:boolean}} o
 * @returns {{stop:()=>void, tick:()=>Promise<void>, running:boolean}}
 */
export function startHeartbeat({ intervalMs = 10 * 60_000, beat, onError, immediate = false } = {}) {
  let stopped = false
  let timer = null

  const tick = async () => {
    if (stopped) return
    try {
      await beat()
    } catch (e) {
      try {
        onError?.(e)
      } catch {}
    }
  }

  timer = setInterval(tick, intervalMs)
  // 不要因为一个定时器就不让进程退出
  timer.unref?.()

  if (immediate) {
    // 错开首拍，避免和「刚登录那次 refresh」撞在同一个窗口
    setTimeout(tick, 5_000)?.unref?.()
  }

  return {
    get running() {
      return !stopped
    },
    tick,
    stop() {
      stopped = true
      if (timer) clearInterval(timer)
      timer = null
    },
  }
}

export { sleep }
