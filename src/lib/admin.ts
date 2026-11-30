import { sb, authApi } from './db'

/* ===== 用户管理（仅管理员）=====
   账号的增删改查全部走 Neon Auth 的 Admin 接口（Better Auth admin 插件）：
   · 服务端会校验调用者会话，role 不是 admin 的请求直接 403
   · 不需要任何 service_role 密钥，也不用手工部署边缘函数
   业务档案（用户名 / 初始密码 / 备注 / 停用标记）存在 public.users，
   与 Neon Auth 的账号 id 一一对应。 */

/** 权限判定只看 public.users.role，不再依赖任何写死的人名/邮箱 */
export function isAdminRole(role?: string | null): boolean {
  return String(role || '').toLowerCase() === 'admin'
}

/** 管理员界面一行：Neon Auth 账号 + public.users 档案合并后的结果 */
export interface AdminUserRow {
  id: string
  username: string
  email: string
  role: 'admin' | 'member' | string
  /** 初始密码（仅管理员可见；非登录凭据，可随时清除） */
  init_password: string
  note: string
  /** 停用状态（Auth 封禁派生；停用后无法登录） */
  disabled: boolean
  created_at: string | null
  last_sign_in_at: string | null
}

interface AuthUser {
  id: string
  email: string
  name: string
  role?: string | null
  banned?: boolean | null
  createdAt: string
  updatedAt: string
}

interface ProfileRow {
  id: string
  username: string
  email: string
  role: string
  init_password: string | null
  note: string | null
  disabled: boolean
  created_at: string
}

/** 拉取全部账号：Auth 侧（邮箱/封禁/角色）+ 档案侧（用户名/初始密码/备注） */
export async function listUsers(): Promise<AdminUserRow[]> {
  const [authList, profiles] = await Promise.all([
    authApi<{ users: AuthUser[]; total: number }>('/admin/list-users?limit=200&offset=0'),
    sb.from('users').select('*')
  ])
  if (profiles.error) throw new Error(profiles.error.message)

  const pmap = new Map<string, ProfileRow>()
  ;((profiles.data || []) as ProfileRow[]).forEach(p => pmap.set(p.id, p))

  const rows: AdminUserRow[] = (authList.users || []).map(u => {
    const p = pmap.get(u.id)
    return {
      id: u.id,
      username: p?.username || u.name || '',
      email: u.email || p?.email || '',
      role: (p?.role as string) || (u.role === 'admin' ? 'admin' : 'member'),
      init_password: p?.init_password || '',
      note: p?.note || '',
      disabled: !!u.banned || !!p?.disabled,
      created_at: p?.created_at || u.createdAt || null,
      last_sign_in_at: null
    }
  })

  return rows.sort((a, b) => {
    if (a.role !== b.role) return a.role === 'admin' ? -1 : 1
    return String(a.created_at || '').localeCompare(String(b.created_at || ''))
  })
}

export interface CreateUserPayload {
  /** 用户名：显示用，可中文/空格/符号，必填且不重名 */
  username: string
  /** 登录邮箱：选填，留空则自动生成内部账号（用户用这个邮箱登录） */
  email?: string
  /** 密码：任意字符，至少 6 位 */
  password: string
  role?: 'admin' | 'member'
  note?: string
}

/** 用户名重名时自动加 2、3…（不区分大小写） */
async function uniqueUsername(base: string): Promise<string> {
  const { data } = await sb.from('users').select('username')
  const used = new Set(((data || []) as { username: string }[]).map(r => String(r.username).toLowerCase()))
  let name = base
  let n = 1
  while (used.has(name.toLowerCase())) { n += 1; name = base + n }
  return name
}

function randomEmail(): string {
  const rnd = Math.random().toString(36).slice(2, 10)
  return `u_${rnd}@users.local`
}

export async function createUser(p: CreateUserPayload): Promise<string> {
  const username = await uniqueUsername(p.username.trim())
  const email = (p.email || '').trim() || randomEmail()
  const role = p.role === 'admin' ? 'admin' : 'member'

  const created = await authApi<{ user: AuthUser }>('/admin/create-user', {
    method: 'POST',
    body: { email, password: p.password, name: username, role: role === 'admin' ? 'admin' : 'user' }
  })
  const id = created?.user?.id
  if (!id) throw new Error('账号已创建但未返回 ID，请刷新列表确认')

  const { error } = await sb.from('users').insert({
    id, username, email, role,
    init_password: p.password,
    note: (p.note || '').trim() || null
  })
  if (error) throw new Error(`账号已创建，但档案写入失败：${error.message}`)

  return id
}

export async function setUserPassword(id: string, password: string): Promise<void> {
  await authApi('/admin/set-user-password', { method: 'POST', body: { userId: id, newPassword: password } })
  const { error } = await sb.from('users').update({ init_password: password }).eq('id', id)
  if (error) throw new Error(error.message)
}

export async function clearInitPassword(id: string): Promise<void> {
  const { error } = await sb.from('users').update({ init_password: null }).eq('id', id)
  if (error) throw new Error(error.message)
}

/** 启用 / 停用账号（停用 = Auth 封禁，对方无法登录；历史数据保留） */
export async function setUserStatus(id: string, enabled: boolean): Promise<void> {
  await authApi(enabled ? '/admin/unban-user' : '/admin/ban-user', {
    method: 'POST',
    body: enabled ? { userId: id } : { userId: id, banReason: '管理员停用' }
  })
  const { error } = await sb.from('users').update({ disabled: !enabled }).eq('id', id)
  if (error) throw new Error(error.message)
}

/** 删除账号：先删 Auth 账号，再删档案（档案级联清掉该用户的会话/消息/密钥/用量） */
export async function deleteUser(id: string): Promise<void> {
  await authApi('/admin/remove-user', { method: 'POST', body: { userId: id } })
  const { error } = await sb.from('users').delete().eq('id', id)
  if (error) throw new Error(error.message)
}
