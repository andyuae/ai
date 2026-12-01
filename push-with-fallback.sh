#!/usr/bin/env bash
# =============================================================================
# push-with-fallback.sh —— GitHub 推送三级降级脚本
#
# 策略（每级连续尝试 3 次，失败才降级）：
#   第 1 级：SSH   —— 用 SSH 远程地址推送（git@github.com:andyuae/ai.git）
#   第 2 级：HTTPS —— 用 HTTPS 远程地址推送（凭据管理器已存登录信息）
#   第 3 级：GitHub Desktop —— 唤起 GitHub Desktop 打开本仓库，由用户手动点 Push
#
# 用法：
#   bash push-with-fallback.sh "提交信息"
#   不传提交信息时，若工作区有改动则用默认信息「chore: update」提交。
#
# 说明：
#   - 当前账号若尚未在 GitHub 配置 SSH 公钥，第 1 级会快速失败并自动降级到第 2 级。
#   - 第 3 级依赖 GitHub Desktop 已安装且登录；GUI 的 Push 需人工点击。
# =============================================================================

set -u

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
HTTPS_REMOTE="https://github.com/andyuae/ai.git"
SSH_REMOTE="git@github.com:andyuae/ai.git"
BRANCH="main"
MAX_TRY=3

cd "$REPO_DIR" || { echo "[×] 无法进入仓库目录：$REPO_DIR"; exit 1; }

# 确认是 git 仓库
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "[×] 当前目录不是 git 仓库"; exit 1; }

# 提交信息
MSG="${1:-}"

# 有改动才提交
if ! git diff --quiet || ! git diff --cached --quiet || [ -n "$(git ls-files --others --exclude-standard)" ]; then
  if [ -z "$MSG" ]; then
    MSG="chore: update"
  fi
  git add -A
  git commit -m "$MSG" >/dev/null 2>&1 && echo "[✓] 已提交：$MSG" || echo "[!] 提交步骤未产生新提交（可能无改动）"
else
  echo "[i] 工作区干净，跳过提交，直接推送。"
fi

# 取当前远程地址（用于失败时恢复）
ORIGINAL_REMOTE="$(git remote get-url origin 2>/dev/null || echo "$HTTPS_REMOTE")"

set_url() { git remote set-url origin "$1"; }

# ---------------------------------------------------------------------------
# 通用推送尝试：$1=描述, $2=远程地址, $3=最大次数。成功返回 0，失败返回 1。
# ---------------------------------------------------------------------------
try_push() {
  local desc="$1" url="$2" max="$3"
  local i=0
  set_url "$url"
  for i in $(seq 1 "$max"); do
    if git push origin "$BRANCH" 2>&1; then
      echo "[✓] $desc 推送成功（第 $i 次）"
      return 0
    fi
    echo "[!] $desc 第 $i 次失败"
    if [ "$i" -lt "$max" ]; then sleep 2; fi
  done
  return 1
}

# ---------------------------------------------------------------------------
# 第 1 级：SSH
# ---------------------------------------------------------------------------
echo "== 第 1 级：尝试 SSH 推送 =="
if try_push "SSH" "$SSH_REMOTE" "$MAX_TRY"; then
  exit 0
fi
echo "[↓] SSH 连续 $MAX_TRY 次失败，降级到 HTTPS"

# ---------------------------------------------------------------------------
# 第 2 级：HTTPS
# ---------------------------------------------------------------------------
echo "== 第 2 级：尝试 HTTPS 推送 =="
if try_push "HTTPS" "$HTTPS_REMOTE" "$MAX_TRY"; then
  exit 0
fi
echo "[↓] HTTPS 连续 $MAX_TRY 次失败，降级到 GitHub Desktop"

# ---------------------------------------------------------------------------
# 第 3 级：GitHub Desktop
# ---------------------------------------------------------------------------
echo "== 第 3 级：唤起 GitHub Desktop =="
set_url "$ORIGINAL_REMOTE"
if command -v github >/dev/null 2>&1; then
  github "$REPO_DIR" >/dev/null 2>&1 || true
  echo "[i] 已唤起 GitHub Desktop 打开本仓库。"
  echo "[!] GitHub Desktop 的 Push 需手动点击界面上的「Push origin」按钮。"
  echo "[i] 请在弹出的 GitHub Desktop 里完成推送。"
else
  # 兜底：直接启动 GitHubDesktop.exe（已知安装路径）
  GD="/c/Users/Administrator/AppData/Local/GitHubDesktop/GitHubDesktop.exe"
  if [ -f "$GD" ]; then
    "$GD" "$REPO_DIR" >/dev/null 2>&1 || true
    echo "[i] 已启动 GitHub Desktop 打开本仓库，请手动点 Push。"
  else
    echo "[×] 未找到 GitHub Desktop，无法自动推送。请手动执行：git push origin $BRANCH"
    exit 1
  fi
fi

exit 0
