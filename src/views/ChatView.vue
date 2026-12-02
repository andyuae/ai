<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { Close, Setting, Plus } from '@element-plus/icons-vue'
import { store, orderOf } from '../store'
import { userBubbleHtml, parseAtts } from '../lib/atts'
import { isSafetyBlock } from '../lib/ai'
import { mdToHtml } from '../lib/md'
import SecretaryDock from '../components/SecretaryDock.vue'
import type { DbMessage } from '../lib/types'

const state = store.state

/* 右上角用户头像：取用户名/邮箱首字母，绿色圆形 */
const avatarChar = computed(() => {
  const name = state.myProfile?.username || state.user?.email || ''
  return (name.trim()[0] || '?').toUpperCase()
})

const boxRef = ref<HTMLElement>()
const fileRef = ref<HTMLInputElement>()
let streamFollow = true

/* 气泡内就地编辑：记录正在编辑的消息 id 与编辑中的文本 */
const editingMsgId = ref<number | null>(null)
const editText = ref('')
function startEdit(m: DbMessage) {
  if (state.discussing) return
  editingMsgId.value = m.id
  editText.value = parseAtts(m.content).text || ''
  nextTick(() => {
    const ta = document.querySelector<HTMLTextAreaElement>('.bubble-edit textarea')
    ta?.focus()
    ta?.setSelectionRange(ta.value.length, ta.value.length)
  })
}
function cancelEdit() {
  editingMsgId.value = null
  editText.value = ''
}
async function submitEdit() {
  const id = editingMsgId.value
  const txt = editText.value
  if (id == null) return
  editingMsgId.value = null
  editText.value = ''
  await store.editAndResend(id, txt)
}
function onEditEnter(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitEdit() }
}

/* 分组渲染：用户消息独立气泡；连续的 assistant 消息合为一个并排分块网格 */
interface RenderItem { kind: 'user' | 'grid'; msg?: DbMessage; msgs?: DbMessage[] }
const renderList = computed<RenderItem[]>(() => {
  const list: RenderItem[] = []
  let grid: RenderItem | null = null
  state.currentMessages.forEach((m: DbMessage) => {
    if (m.sender === 'user') { grid = null; list.push({ kind: 'user', msg: m }) }
    else if (m.sender === 'assistant') {
      if (!grid) { grid = { kind: 'grid', msgs: [] }; list.push(grid) }
      grid.msgs!.push(m)
    }
  })
  /* 历史回答也按固定顺序排列：ChatGPT → Gemini → DeepSeek → Kimi */
  list.forEach(it => {
    if (it.kind === 'grid') it.msgs!.sort((a, b) => orderOf(a.provider) - orderOf(b.provider))
  })
  return list
})

const DOT: Record<string, string> = {
  openai: '#0C447C', gemini: '#639922', deepseek: '#378ADD', kimi: '#1D9E75', anthropic: '#C15F3C'
}
function dotColor(p?: string) { return DOT[p || ''] || '#888' }
function provName(key?: string) { return store.providerOf(key || '')?.name || key || '' }
function provLabel(provider: string | undefined, model?: string) {
  if (!model) return ''
  const p = store.providerOf(provider || '')
  return p?.modelLabel?.[model] || model
}

/* 联网状态 → 中文文案 + 样式 */
const NET_LABEL: Record<string, string> = {
  searching: '搜索中', connected: '已联网', empty: '未搜到',
  fallback: '后备搜索', fallback_ok: '后备已补', fallback_fail: '后备失败'
}
function netLabel(s?: string) { return s ? NET_LABEL[s] || '' : '' }
function netClass(s?: string) {
  if (!s) return ''
  if (s === 'connected' || s === 'fallback_ok') return 'net-ok'
  if (s === 'fallback_fail' || s === 'empty') return 'net-bad'
  return 'net-ing'
}

/* 状态栏：token 千分位 + 费用（人民币） */
function tokenLabel(n?: number) { return n ? Number(n).toLocaleString('en-US') : '' }
function costLabel(c?: number) {
  if (c == null) return ''
  return '¥' + (c < 0.01 ? c.toFixed(3) : c.toFixed(2))
}

/* 自动跟随滚动 */
async function followScroll(force = false) {
  if (!streamFollow && !force) return
  await nextTick()
  const box = boxRef.value
  if (box) box.scrollTop = box.scrollHeight
  /* 流式输出时，让每个进行中的框框 body 也滚到底，实时看到最新文字 */
  box?.querySelectorAll('.fast-col .fast-body').forEach(el => {
    el.scrollTop = el.scrollHeight
  })
}
watch(() => state.liveCols.map((c: any) => c.text).join('|'), () => followScroll())
function onScroll() {
  const box = boxRef.value
  if (box) streamFollow = box.scrollHeight - box.scrollTop - box.clientHeight < 250
}

/* 复制（带按钮反馈） */
async function doCopy(t: string, btn?: HTMLElement) {
  t = String(t || '')
  try { await navigator.clipboard.writeText(t) } catch {
    const ta = document.createElement('textarea')
    ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0'
    document.body.appendChild(ta); ta.select()
    try { document.execCommand('copy') } catch { /* ignore */ }
    ta.remove()
  }
  if (btn) {
    const orig = btn.dataset.orig || btn.textContent || '复制'
    btn.dataset.orig = orig
    btn.textContent = '已复制'; btn.classList.add('copied')
    setTimeout(() => { btn.textContent = orig; btn.classList.remove('copied') }, 1200)
  }
}
function copyUser(m: DbMessage, e: MouseEvent) {
  doCopy(parseAtts(m.content).text || '', e.currentTarget as HTMLElement)
}
function copyAi(t: string, e: MouseEvent) {
  doCopy(t, e.currentTarget as HTMLElement)
}

/* 菜单图标下拉命令 */
function onMenu(cmd: string) {
  if (cmd === 'export') store.exportCurrent()
  else if (cmd === 'delete') store.deleteCurrent()
  else if (cmd === 'settings') store.setView('settings')
  else if (cmd === 'trash') { store.setView('trash'); store.loadTrash() }
  else if (cmd === 'logout') store.logout()
}

/* 附件 */
function onPickFiles(e: Event) {
  const input = e.target as HTMLInputElement
  if (input.files) store.addFiles([...input.files])
  input.value = ''
}
function onPaste(e: ClipboardEvent) {
  const files = [...(e.clipboardData?.files || [])]
  if (files.length) { e.preventDefault(); store.addFiles(files) }
}
function onInputEnter(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); store.send() }
}

/* ===== 放大查看（抽屉）：点空白处或 Esc 关闭 ===== */
const zoomCol = ref<any>(null)            // 进行中的回答（流式，实时更新）
const zoomMsg = ref<DbMessage | null>(null) // 历史回答
const zoomOpen = computed(() => !!(zoomCol.value || zoomMsg.value))
const zoomText = computed(() => zoomCol.value ? zoomCol.value.text : (zoomMsg.value?.content || ''))
const zoomProvider = computed(() => zoomCol.value?.provider || zoomMsg.value?.provider)
const zoomModel = computed(() => zoomCol.value?.model || zoomMsg.value?.model)
function openZoom(p: { col?: any; msg?: DbMessage }) {
  zoomCol.value = p.col || null
  zoomMsg.value = p.msg || null
}
function closeZoom() { zoomCol.value = null; zoomMsg.value = null }
function onKeyDown(e: KeyboardEvent) { if (e.key === 'Escape') closeZoom() }

onMounted(() => {
  followScroll(true)
  window.addEventListener('keydown', onKeyDown)
})
onUnmounted(() => window.removeEventListener('keydown', onKeyDown))
</script>

<template>
  <div class="chat-layout">
    <!-- 单行工具栏：Chrome 式标签栏 + 右侧状态与设置 -->
    <nav class="session-bar">
      <div class="session-tabs">
        <!-- 真实会话 tab -->
        <template v-for="c in state.conversations" :key="'c' + c.id">
          <div class="s-tab" :class="{ current: c.id === state.currentConvId }"
            :title="c.title"
            @click="store.openConversation(c.id)">
            <span class="t-title">{{ c.title }}<i v-if="c.status === 'stopped'" class="st">（已停止）</i></span>
            <el-icon class="del-x" title="删除此会话" @click.stop="store.deleteConversation(c.id)"><Close /></el-icon>
          </div>
          <button v-if="c.id === state.currentConvId" class="tab-new" title="新建会话" @click="store.newDraft()">
            <el-icon :size="16"><Plus /></el-icon>
          </button>
        </template>

        <!-- 草稿 tab（点 + 新建的空白选项卡，发消息才落库） -->
        <template v-for="d in state.drafts" :key="'d' + d">
          <div class="s-tab" :class="{ current: d === state.activeDraftId }"
            title="新会话"
            @click="store.activateDraft(d)">
            <span class="t-title">新对话</span>
            <el-icon class="del-x" title="关闭此选项卡" @click.stop="store.closeDraft(d)"><Close /></el-icon>
          </div>
          <button v-if="d === state.activeDraftId" class="tab-new" title="新建会话" @click="store.newDraft()">
            <el-icon :size="16"><Plus /></el-icon>
          </button>
        </template>
      </div>

      <div class="bar-right">
        <span v-if="state.discussing" class="live-pill"><i></i>回答中</span>
        <span class="user-avatar" :title="state.user?.email">{{ avatarChar }}</span>
        <el-dropdown trigger="click" @command="onMenu">
          <span class="gear-btn" title="设置">
            <el-icon :size="17"><Setting /></el-icon>
          </span>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="settings">设置</el-dropdown-item>
              <el-dropdown-item command="trash">回收站</el-dropdown-item>
              <el-dropdown-item command="export" divided>导出当前对话</el-dropdown-item>
              <el-dropdown-item command="delete">删除当前对话</el-dropdown-item>
              <el-dropdown-item command="logout" divided>退出登录</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
      </div>
    </nav>

    <!-- 消息区 -->
    <div ref="boxRef" class="messages" @scroll="onScroll">
        <template v-for="(item, gi) in renderList" :key="item.msg?.id || 'g' + gi">
          <!-- 用户消息 -->
          <div v-if="item.kind === 'user'" class="msg mine">
            <div class="avatar av-me">我</div>
            <div class="bubble-wrap">
              <div class="sender">我</div>
              <!-- 就地编辑态：气泡内变 textarea + 取消/保存并重新发送 -->
              <div v-if="editingMsgId === item.msg!.id" class="bubble bubble-edit">
                <textarea v-model="editText" rows="3" @keydown="onEditEnter"
                  placeholder="编辑消息内容"></textarea>
                <div class="edit-actions">
                  <button class="act-btn" @click="cancelEdit">取消</button>
                  <button class="act-btn primary" :disabled="state.discussing" @click="submitEdit">保存并重新发送</button>
                </div>
              </div>
              <template v-else>
                <div class="bubble" v-html="userBubbleHtml(item.msg!.content)"></div>
                <div class="msg-actions">
                  <button class="act-btn" @click="copyUser(item.msg!, $event)">复制</button>
                  <button class="act-btn" :disabled="state.discussing" @click="startEdit(item.msg!)">编辑重发</button>
                </div>
              </template>
            </div>
          </div>

          <!-- AI 并排分块（历史） -->
          <div v-else class="fast-grid">
            <div v-for="m in item.msgs" :key="m.id" class="fast-col">
              <div class="fast-head">
                <span class="fdot" :style="{ background: dotColor(m.provider) }"></span>
                <span class="fname">{{ provName(m.provider) }}</span>
                <span class="fm">{{ provLabel(m.provider, m.model) }}</span>
                <button class="zoom-btn" title="放大查看" @click="openZoom({ msg: m })">
                  <svg viewBox="0 0 24 24" width="13" height="13"><path d="M9 3H3v6M15 3h6v6M9 21H3v-6M21 15v6h-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
                </button>
              </div>
              <div class="fast-body">
                <span v-if="state.retryingId === m.id" class="typing"><i></i><i></i><i></i></span>
                <span v-else-if="m.status === 'error'" class="err">{{ m.content || (provName(m.provider) + ' 本次调用失败') }}</span>
                <div v-else class="md" v-html="mdToHtml(m.content)"></div>
              </div>
              <div class="fast-foot">
                <span class="foot-left">
                  <span v-if="m.status === 'done'" class="done-mark"><i class="done-dot"></i>已完成</span>
                  <span v-else-if="m.status === 'error'" class="err-mark">{{ isSafetyBlock(m.content) ? '已被拦截' : '调用失败' }}</span>
                  <span v-if="m.status === 'done' && netLabel(m.netStatus)" class="foot-net" :class="netClass(m.netStatus)">• 网{{ netLabel(m.netStatus) }}</span>
                  <span v-else-if="m.status === 'done'" class="foot-net dim">• 有已回答</span>
                </span>
                <span class="foot-right">
                  <span v-if="m.status === 'done' && m.tokens" class="foot-meta">{{ tokenLabel(m.tokens) }} tokens<span v-if="m.cost != null"> · {{ costLabel(m.cost) }}</span></span>
                  <button class="fast-copy" @click="copyAi(m.content, $event)">复制</button>
                  <button v-if="m.status === 'error' && !state.discussing && !isSafetyBlock(m.content)" class="fast-copy retry"
                    title="只重试这一家" @click="store.retryOne(m)">重试</button>
                  <span v-else-if="m.status === 'error' && isSafetyBlock(m.content)" class="retry-hint">重试无意义</span>
                </span>
              </div>
            </div>
          </div>
        </template>

        <!-- 进行中的 AI 回答 -->
        <div v-if="state.liveCols.length" class="fast-grid">
          <div v-for="(c, i) in state.liveCols" :key="i" class="fast-col">
            <div class="fast-head">
              <span class="fdot" :style="{ background: dotColor(c.provider) }"></span>
              <span class="fname">{{ provName(c.provider) }}</span>
              <span v-if="c.note" class="fnote" :title="c.note">{{ c.note }}</span>
              <span class="fm">{{ provLabel(c.provider, c.model) }}</span>
              <button class="zoom-btn" title="放大查看" @click="openZoom({ col: c })">
                <svg viewBox="0 0 24 24" width="13" height="13"><path d="M9 3H3v6M15 3h6v6M9 21H3v-6M21 15v6h-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
              </button>
            </div>
            <div class="fast-body">
              <span v-if="c.state === 'error'" class="err">{{ provName(c.provider) }} 暂时离线：{{ c.error }}</span>
              <div v-else-if="c.text" class="md" v-html="mdToHtml(c.text)"></div>
              <span v-else class="typing"><i></i><i></i><i></i></span>
            </div>
            <div class="fast-foot">
              <span class="foot-left">
                <span v-if="c.state === 'done'" class="done-mark"><i class="done-dot"></i>已完成</span>
                <span v-else-if="c.state === 'error'" class="err-mark">调用失败</span>
                <span v-else class="running-mark"><i class="run-dot"></i>回答中</span>
                <span v-if="c.state === 'done' && netLabel(c.netStatus)" class="foot-net" :class="netClass(c.netStatus)">• 网{{ netLabel(c.netStatus) }}</span>
                <span v-else-if="c.state === 'done'" class="foot-net dim">• 有已回答</span>
              </span>
              <span class="foot-right">
                <span v-if="c.state === 'done' && c.tokens" class="foot-meta">{{ tokenLabel(c.tokens) }} tokens<span v-if="c.cost != null"> · {{ costLabel(c.cost) }}</span></span>
                <button class="fast-copy" @click="copyAi(c.text, $event)">复制</button>
              </span>
            </div>
          </div>
        </div>
      </div>

      <div class="composer">
        <div v-if="state.attachments.length" class="att-preview">
          <span v-for="(a, i) in state.attachments" :key="i" class="att-chip">
            <img v-if="a.kind === 'image'" :src="a.dataUrl">
            <span v-else>📄</span>
            <span class="nm">{{ a.name }}</span>
            <span class="rm" title="移除" @click="store.removeAttachment(i)">✕</span>
          </span>
        </div>
        <div class="input-row">
          <button class="btn-attach" title="添加图片或文件" @click="fileRef?.click()">
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
              <path d="M12 5v14M5 12h14" stroke="#5b6b80" stroke-width="2" stroke-linecap="round" />
            </svg>
          </button>
          <input ref="fileRef" type="file" multiple style="display:none" @change="onPickFiles">
          <el-input v-model="state.inputText" type="textarea" :rows="2" resize="none"
            placeholder="输入消息，同时发给所有 AI……（Enter 发送，Shift+Enter 换行；可点 ＋ 附图片 / Word / Excel / PPT / PDF）"
            @keydown="onInputEnter" @paste="onPaste" />
          <el-button v-if="!state.discussing" type="primary" class="btn-send" @click="store.send()">发 送</el-button>
          <el-button v-else type="danger" class="btn-send" @click="store.stopAnswer()">停 止</el-button>
        </div>
      </div>

    <!-- 放大查看：点空白处 / 关闭按钮 / Esc 退出 -->
    <teleport to="body">
      <div v-if="zoomOpen" class="zoom-mask" @click.self="closeZoom">
        <div class="zoom-card">
          <div class="zoom-head">
            <span class="fdot" :style="{ background: dotColor(zoomProvider) }"></span>
            <span class="fname">{{ provName(zoomProvider) }}</span>
            <span v-if="zoomCol?.note" class="fnote">{{ zoomCol.note }}</span>
            <span class="fm">{{ provLabel(zoomProvider, zoomModel) }}</span>
            <div class="zoom-actions">
              <button class="act-btn" @click="doCopy(zoomText, $event)">复制全文</button>
              <button class="act-btn" @click="closeZoom">关闭</button>
            </div>
          </div>
          <div class="zoom-body">
            <div v-if="zoomText" class="md zoom-md" v-html="mdToHtml(zoomText)"></div>
            <span v-else class="muted">（暂无内容）</span>
          </div>
          <div class="zoom-tip">点击空白处或按 Esc 关闭</div>
        </div>
      </div>
    </teleport>

    <!-- 小秘书：浮动入口 + 会议纪要（每次总结一个选项卡） -->
    <SecretaryDock />
  </div>
</template>
