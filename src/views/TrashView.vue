<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { store, TRASH_KEEP_DAYS } from '../store'
import type { Conversation } from '../lib/types'

const state = store.state

/* 距离「自动彻底删除」还剩几天：删除当天算满 30 天，之后逐日递减 */
function daysLeft(d?: string | null) {
  if (!d) return TRASH_KEEP_DAYS
  const used = (Date.now() - new Date(d).getTime()) / 86400000
  return Math.max(0, Math.ceil(TRASH_KEEP_DAYS - used))
}
function cleanTip(c: Conversation) {
  const n = daysLeft(c.updated_at)
  return n > 0 ? `还剩 ${n} 天自动清理` : '即将自动清理'
}
function cleanClass(c: Conversation) {
  const n = daysLeft(c.updated_at)
  return { warn: n <= 3, note: n > 3 && n <= 7 }
}

function fmtTime(t?: string | null) {
  if (!t) return '–'
  const d = new Date(t)
  if (isNaN(d.getTime())) return '–'
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const count = computed(() => state.trash.length)
const soonest = computed(() => {
  const list = state.trash.filter(c => c.updated_at)
  if (!list.length) return null
  return list[list.length - 1]
})

onMounted(() => { store.loadTrash() })
</script>

<template>
  <div class="settings-wrap">
    <el-button text class="back-link" @click="store.setView('chat')">← 返回聊天</el-button>

    <div class="settings-card">
      <div class="card-head">
        <div>
          <h2>回收站 <el-tag v-if="count" size="small" type="info" effect="plain">{{ count }}</el-tag></h2>
          <div class="sub">
            删掉的会话先放这里，{{ TRASH_KEEP_DAYS }} 天内点「恢复」就回到聊天页；
            点「彻底删除」会立刻把会话和它的全部消息从数据库清除，无法恢复；
            一直不管，满 {{ TRASH_KEEP_DAYS }} 天后也会被自动彻底删除。
          </div>
        </div>
        <el-button :loading="state.trashBusy" @click="store.loadTrash()">刷新</el-button>
      </div>

      <div v-if="state.trashBusy && !state.trash.length" class="muted">加载中……</div>
      <div v-else-if="state.trashError" class="user-err">{{ state.trashError }}</div>
      <div v-else-if="!count" class="trash-empty">
        <div class="trash-empty-icon">🗑</div>
        <div class="trash-empty-title">回收站是空的</div>
        <div class="muted small">在聊天页删除的会话会先放到这里，再决定恢复还是彻底删除。</div>
      </div>
      <template v-else>
        <div class="usage-table-wrap">
          <table class="usage-table trash-table">
            <thead>
              <tr>
                <th>会话名称</th>
                <th>删除时间</th>
                <th>自动清理</th>
                <th class="tt-act">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in state.trash" :key="c.id">
                <td class="tt-title" :title="c.title">{{ c.title }}</td>
                <td class="tt-time">{{ fmtTime(c.updated_at) }}</td>
                <td class="tt-days" :class="cleanClass(c)">{{ cleanTip(c) }}</td>
                <td class="tt-act">
                  <el-button size="small" text type="primary" @click="store.restoreConversation(c.id)">恢复</el-button>
                  <el-button size="small" text type="danger" @click="store.purgeConversation(c)">彻底删除</el-button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="soonest" class="trash-foot">
          最早一条<template v-if="daysLeft(soonest.updated_at) > 0">会在 {{ daysLeft(soonest.updated_at) }} 天后</template><template v-else>很快会</template>被自动彻底删除。
        </div>
      </template>
    </div>
  </div>
</template>
