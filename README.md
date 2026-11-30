# AI 群聊

一条消息（可带图片 / PDF / Word / 文本附件），同时发给多个 AI（ChatGPT / Gemini / DeepSeek / Kimi / Anthropic），各自独立作答、五栏并排展示。每个 AI 固定自己的"跑道"，支持放大单栏细读、复制、编辑重发、自动联网搜索。删掉的会话先进回收站：30 天内可恢复，也可以当场彻底删除。

**线上地址**：https://andyuae.github.io/ai/

## 架构

```
前端（本仓库）                        云端（Neon，新加坡）
├── src/        Vue 3 源码           ├── Neon Auth（邮箱+密码，Better Auth 托管）
├── index.html  Vite 入口            ├── Neon Postgres（会话/消息/密钥/用量/结论卡）
├── vite.config.ts  构建配置         ├── Neon Data API（PostgREST 兼容的 HTTPS 数据接口）
└── public/     静态资源（config.js 运行时配置，原样复制到站点根目录）
                                     └── 行级安全 RLS（JWT 里的用户 ID 决定能看到哪些行）
```

- 构建产物输出到 `dist/`，**不进仓库**：push 到 `main` 后由 GitHub Actions 构建并部署 Pages
- 技术栈：Vue 3 + Vite + TypeScript + Element Plus + `@neon/neon-js`
- **业务全在前端**：对话、调用各家 AI（OpenAI 兼容流式）都由浏览器直连完成，没有自己的常驻后端
- **没有需要部署的服务端代码**：登录用 Neon Auth 托管服务，数据走 Neon Data API；
  用户管理调 Neon Auth 自带的 Admin 接口（服务端校验调用者 role 必须是 admin），前端不持有任何密钥
- AI 密钥由用户在网站设置页自行填写，保存在 Neon（RLS 保证仅本人可读）

## 开发

```bash
npm install     # 安装依赖（Node 20+）
npm run dev     # 本地开发
npm run typecheck  # 类型检查（CI 必跑）
npm run build   # 构建输出到 dist/；push 到 main 后由 Actions 自动构建并部署
```

## 数据库

在 Neon 控制台的 SQL Editor 里**整段执行** `neon-schema.sql`（幂等，可重复跑）：

| 内容 | 作用 |
|---|---|
| 7 张表 | users（档案）+ provider_configs / conversations / messages / settings / usage_logs / insights |
| RLS 策略 | 本人读写自己的数据；管理员额外只读全站（密钥表除外） |
| `is_admin()` | 权限只认 `public.users.role = 'admin'`，代码里不写死任何邮箱 |
| `ensure_my_profile()` | 登录后自动补建档案（Neon 的 auth 表是托管表，挂不了触发器） |
| `get_shared_insight(tok)` | 分享页按 token 取一条结论卡，匿名可调用 |

### 回收站（软删除）

- 删除会话 = 把 `conversations.status` 改成 `trashed`，`updated_at` 记下删除时间；消息一条都不动，所以「恢复」是即时的。
- 聊天页的会话栏只取 `status <> 'trashed'` 的会话，回收站页面只取 `status = 'trashed'` 的会话。
- 「彻底删除」= 真删会话行，`messages` 靠外键 `on delete cascade` 一起清掉，数据库里不再留痕。
- 满 30 天的自动清理：前端每次进站、每次打开回收站都会执行
  `DELETE ... WHERE status='trashed' AND updated_at < now() - interval '30 days'`（RLS 保证只删自己的行）。
- 特意**不新增列、不新增 SQL 函数**：Neon Data API 会缓存表结构，新增列/函数要手动刷新缓存才生效，
  用现有列（`status` + `updated_at`）就完全绕开了这个问题。

### 用量日志只留 90 天

`usage_logs` 每问一次就多 5 行（几个 AI 各一行），账期一长会把库撑大，所以定成滚动保留：

- 保留最近 **90 天**（`store.ts` 的 `USAGE_KEEP_DAYS`），更早的进站时删掉：
  `DELETE FROM usage_logs WHERE created_at < now() - interval '90 days'`（RLS 只删得到自己的行）。
- 进站跑一次，同一标签页 12 小时内不重复跑；失败静默忽略，不影响使用。
- 设置页「用量统计」面板已标注这一点；翻到 90 天前的月份会显示「该月暂无调用记录」。
- 想改保留期就改 `USAGE_KEEP_DAYS`，不用动数据库。判断依据是 `created_at`（已有索引 `idx_usage_user`，结构不用改）。

Rollback：`legacy/supabase/` 里是迁移前的 Supabase 脚本，仅作历史参考，Neon 上不要执行。

## 迁移说明（2026-11-30，Supabase → Neon）

- Supabase 项目即将关闭，整体迁到 Neon（`ap-southeast-1` 新加坡）。历史数据（1 个会话、166 条消息、5 个 AI 密钥、516 条用量）已完整搬迁。
- 登录方式变化：**Neon Auth 只支持邮箱登录**，原「输 `ai` 也能登」的别名逻辑已删除，现在输入 `ai@qq.com`。
- 密码哈希无法跨平台迁移（算法不同），迁移时已在新库重建账号密码。
- 会话有效期 7 天（原来是 30 天），访问时自动续期。
- 上线前要在 Neon 控制台做两件事：`Settings → Better Auth → Domains` 加入站点域名；
  `Settings → Better Auth → Authentication` 关闭 **Sign-up with Email**（否则任何人都能自助注册）。
