-- ============================================================
-- AI 群聊 · Neon（Postgres 18 + Neon Auth + Data API）初始化脚本
-- 用法：在 Neon 控制台 SQL Editor 整段粘贴执行，或用 node 脚本执行
-- 说明：
--   · 身份数据由 Neon Auth 托管在 neon_auth schema，本文件只建业务表
--   · public.users 是「档案表」，id 与 neon_auth.user.id 一一对应
--   · 所有业务表的 user_id 外键指向 public.users(id)，删档案即级联清数据
--   · RLS 用 auth.uid()（Neon Auth 的 JWT sub 是 uuid，类型匹配）
-- 可重复执行（幂等），不会重复建表或丢数据
-- ============================================================

/* ---------- 1. 用户档案 ---------- */
create table if not exists public.users (
  id            uuid primary key,
  username      text not null,
  email         text not null,
  role          text not null default 'member' check (role in ('admin', 'member')),
  init_password text,
  note          text,
  disabled      boolean not null default false,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create unique index if not exists users_username_lower_key on public.users (lower(username));
create index if not exists users_email_idx on public.users (lower(email));
create index if not exists users_role_idx  on public.users (role);

/* ---------- 2. 业务表 ---------- */
create table if not exists public.provider_configs (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references public.users(id) on delete cascade,
  provider text not null,
  enabled boolean not null default true,
  api_key text,
  unique (user_id, provider)
);

create table if not exists public.conversations (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references public.users(id) on delete cascade,
  title text not null default '新讨论',
  mode text not null default 'roundtable',
  participants jsonb not null default '[]'::jsonb,
  rounds int not null default 2,
  host_provider text,
  host_model text,
  status text not null default 'active',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

/* 回收站不需要新列：status = 'trashed' 即「已删除」，
   删除时间记在 updated_at 上（恢复时改回 'completed'）。
   好处：不新增列，Data API 的 schema 缓存不用刷新，改完立刻生效。 */
create index if not exists idx_conv_status on public.conversations(user_id, status);

create table if not exists public.messages (
  id bigint generated always as identity primary key,
  conversation_id bigint not null references public.conversations(id) on delete cascade,
  sender text not null,
  provider text,
  model text,
  round_no int,
  content text not null default '',
  tokens int not null default 0,
  status text not null default 'done',
  created_at timestamptz not null default now()
);

create table if not exists public.settings (
  user_id uuid primary key references public.users(id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists public.usage_logs (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references public.users(id) on delete cascade,
  provider text,
  model text,
  prompt_tokens int not null default 0,
  completion_tokens int not null default 0,
  cost_estimate numeric not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.insights (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references public.users(id) on delete cascade,
  conversation_id bigint,
  title text not null default '未命名结论',
  question text default '',
  conclusion text default '',
  evidence text default '',
  disputes text default '',
  counter text default '',
  followup text default '',
  sources text[] not null default '{}',
  tags text[] not null default '{}',
  share_token text unique,
  shared_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_conv_user on public.conversations(user_id);
create index if not exists idx_msg_conv on public.messages(conversation_id);
create index if not exists idx_usage_user on public.usage_logs(user_id);
create index if not exists idx_insights_user on public.insights(user_id);
create index if not exists idx_insights_created on public.insights(created_at desc);

/* ---------- 3. updated_at 自动刷新 ---------- */
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end $$;

drop trigger if exists users_touch_updated_at on public.users;
create trigger users_touch_updated_at
  before update on public.users
  for each row execute function public.touch_updated_at();

/* ---------- 4. 管理员判定 ----------
   只看 public.users.role = 'admin'
   security definer：以定义者身份读 users，绕开 users 自身的 RLS，避免递归 */
create or replace function public.is_admin()
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select exists (
    select 1 from public.users
    where id = auth.uid() and role = 'admin'
  );
$$;

revoke all on function public.is_admin() from public;
grant execute on function public.is_admin() to authenticated;

/* ---------- 5. 行级安全 ---------- */
alter table public.users            enable row level security;
alter table public.provider_configs enable row level security;
alter table public.conversations    enable row level security;
alter table public.messages         enable row level security;
alter table public.settings         enable row level security;
alter table public.usage_logs       enable row level security;
alter table public.insights         enable row level security;

drop policy if exists users_read_self on public.users;
create policy users_read_self on public.users
  for select to authenticated
  using (auth.uid() = id);

drop policy if exists users_admin_all on public.users;
create policy users_admin_all on public.users
  for all to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists pcfg_own on public.provider_configs;
create policy pcfg_own on public.provider_configs
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists conv_own on public.conversations;
create policy conv_own on public.conversations
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists msg_own on public.messages;
create policy msg_own on public.messages
  for all to authenticated
  using (exists (select 1 from public.conversations c where c.id = messages.conversation_id and c.user_id = auth.uid()))
  with check (exists (select 1 from public.conversations c where c.id = messages.conversation_id and c.user_id = auth.uid()));

drop policy if exists set_own on public.settings;
create policy set_own on public.settings
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists usage_own on public.usage_logs;
create policy usage_own on public.usage_logs
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists insights_own on public.insights;
create policy insights_own on public.insights
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

/* 管理员只读全站（写仍然只限本人） */
drop policy if exists conv_admin_read on public.conversations;
create policy conv_admin_read on public.conversations
  for select to authenticated using (public.is_admin());

drop policy if exists msg_admin_read on public.messages;
create policy msg_admin_read on public.messages
  for select to authenticated using (public.is_admin());

drop policy if exists usage_admin_read on public.usage_logs;
create policy usage_admin_read on public.usage_logs
  for select to authenticated using (public.is_admin());

drop policy if exists set_admin_read on public.settings;
create policy set_admin_read on public.settings
  for select to authenticated using (public.is_admin());

/* ---------- 6. 分享读取（匿名可用，只按 token 取一条） ---------- */
create or replace function public.get_shared_insight(tok text)
returns table (
  title text, question text, conclusion text,
  evidence text, disputes text, counter text, followup text,
  sources text[], tags text[], shared_at timestamptz
)
language sql
security definer
set search_path = public
stable
as $$
  select title, question, conclusion, evidence, disputes, counter, followup, sources, tags, shared_at
  from public.insights
  where share_token = tok and share_token is not null and share_token <> ''
$$;

/* ---------- 7. 登录时自愈建档 ----------
   neon_auth.user 是 Neon 托管表，我们没有 TRIGGER 权限，挂不了钩子。
   改为：前端每次登录成功后调用 ensure_my_profile()，
   如果 public.users 里还没有自己那行，就按 JWT 里的 name/email 补一行（默认 member）。
   用户名重名自动加 2、3… 幂等，重复调用无副作用。 */
create or replace function public.ensure_my_profile()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  uid  uuid := auth.uid();
  mail text := coalesce(auth.jwt() ->> 'email', '');
  base text;
  uname text;
  n    int := 1;
begin
  if uid is null then return; end if;
  if exists (select 1 from public.users where id = uid) then return; end if;

  base := coalesce(nullif(trim(auth.jwt() ->> 'name'), ''), split_part(mail, '@', 1), 'user');
  uname := base;
  while exists (select 1 from public.users where lower(username) = lower(uname)) loop
    n := n + 1;
    uname := base || n::text;
  end loop;

  insert into public.users (id, username, email, role)
  values (uid, uname, mail, 'member')
  on conflict (id) do nothing;
end $$;

revoke all on function public.ensure_my_profile() from public;
grant execute on function public.ensure_my_profile() to authenticated;

/* ---------- 7.1 回收站 ----------
   会话删除 = status 改成 'trashed'，updated_at 记删除时间；30 天内可恢复。
   过期清理由前端在进站 / 打开回收站时执行：
     DELETE FROM conversations WHERE status = 'trashed' AND updated_at < now() - interval '30 days'
   （RLS 保证只删得到自己的行；messages 靠外键 on delete cascade 一起清掉。）
   不写成 SQL 函数，是为了避免 Data API 的 schema 缓存要手动刷新。 */

/* ---------- 7.2 用量日志只留 90 天 ----------
   usage_logs 会随提问无限增长，前端进站时执行一次：
     DELETE FROM usage_logs WHERE created_at < now() - interval '90 days'
   （usage_own 策略是 for all + user_id = auth.uid()，所以普通用户删得到自己的行。）
   保留天数由前端常量 USAGE_KEEP_DAYS 控制，改天数只改代码、不用改库。
   同样不写 SQL 函数：避免 Data API 缓存问题，也免得 pg_cron 权限踩坑。 */

/* ---------- 8. 授权（Data API 用 authenticated / anonymous 角色） ---------- */
grant usage on schema public to authenticated, anonymous;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;
grant execute on function public.get_shared_insight(text) to authenticated, anonymous;
grant execute on function public.is_admin() to authenticated;

alter default privileges in schema public
  grant select, insert, update, delete on tables to authenticated;
alter default privileges in schema public
  grant usage, select on sequences to authenticated;

/* ---------- 9. 自检 ---------- */
select
  (select count(*) from information_schema.tables where table_schema = 'public') as public_tables,
  (select count(*) from pg_policies where schemaname = 'public') as policies,
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname in ('is_admin','get_shared_insight','touch_updated_at','ensure_my_profile')) as functions;
