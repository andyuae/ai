import { createClient } from '@neon/neon-js/supabase'
import { NEON_AUTH_URL, NEON_DATA_API_URL } from '../config'

/* Neon 客户端（Supabase 兼容 API）
   · auth   —— Neon Auth（Better Auth），登录态由 httpOnly Cookie 维持
   · dataApi —— Neon Data API（PostgREST 兼容），JWT 自动注入，权限由 RLS 决定
   allowAnonymous：未登录时也拿一枚匿名令牌，让「分享结论卡」这类公开只读页面能查。 */
export const sb = createClient({
  auth: { url: NEON_AUTH_URL, allowAnonymous: true },
  dataApi: { url: NEON_DATA_API_URL }
})

export { NEON_AUTH_URL }

/** 直接调 Neon Auth 的 REST 接口（改密 / 用户管理）。
 *  SDK 的兼容层没有暴露 Better Auth 的 admin 插件，这些接口用原生 fetch 更直接；
 *  credentials: 'include' 会带上 httpOnly 会话 Cookie。 */
export async function authApi<T = any>(
  path: string,
  init: { method?: string; body?: unknown } = {}
): Promise<T> {
  const res = await fetch(NEON_AUTH_URL.replace(/\/+$/, '') + path, {
    method: init.method || 'GET',
    credentials: 'include',
    headers: init.body ? { 'Content-Type': 'application/json' } : undefined,
    body: init.body ? JSON.stringify(init.body) : undefined
  })
  const text = await res.text()
  let data: any = null
  try { data = text ? JSON.parse(text) : null } catch { data = { message: text } }
  if (!res.ok) throw new Error(data?.message || data?.error || `请求失败（${res.status}）`)
  return data as T
}
