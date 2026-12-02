export type AttKind = 'image' | 'file'
export interface Attachment { kind: AttKind; name: string; dataUrl?: string; text?: string }
export type Role = 'system' | 'user' | 'assistant' | 'tool'
export interface ChatMsg { role: Role; content: any }

export interface Conversation {
  id: number
  title: string
  mode: string
  participants: { provider: string; model: string }[]
  /** active / completed / stopped / trashed；trashed = 已进回收站 */
  status: string
  /** 最后活动时间；进回收站后它就是「删除时间」，回收站保留期也按它算 */
  updated_at: string
}

export interface DbMessage {
  id: number
  conversation_id: number
  sender: 'user' | 'assistant' | 'host'
  provider?: string
  model?: string
  content: string
  tokens: number
  status: string
  created_at?: string
  /** 本次回答的联网状态（仅内存，不落库；刷新后丢失） */
  netStatus?: NetStatus
  /** 本次回答的估算费用（人民币，仅内存，不落库） */
  cost?: number
}

export interface ProviderState {
  key: string
  name: string
  models: string[]
  modelLabel: Record<string, string>
  oversea: boolean
  configured: boolean
  enabled: boolean
  apiKey: string | null
  /** 采样/思考强度控件类型：'effort' | 'temperature' | 无 */
  temp?: 'effort' | 'temperature'
}

export interface LiveCol {
  provider: string
  model: string
  text: string
  state: 'running' | 'done' | 'error'
  error?: string
  note?: string        // 例如"图片由 Gemini 转述"
  /** 本次回答总 token 数（pt+ct） */
  tokens?: number
  /** 联网状态：'searching' 搜索中 | 'connected' 已联网 | 'empty' 未搜到 | 'fallback' 后备搜索 | 'fallback_ok' 后备已补 | 'fallback_fail' 后备失败 | '' 未涉及联网 */
  netStatus?: NetStatus
  /** 本次回答的估算费用（人民币） */
  cost?: number
}

/** 联网状态枚举（每家 AI 独立记录） */
export type NetStatus = 'searching' | 'connected' | 'empty' | 'fallback' | 'fallback_ok' | 'fallback_fail' | ''

export interface SettingsData {
  default_participants?: unknown[]
  baseUrls?: Record<string, string>
  relayModels?: Record<string, string[]>
  selModels?: Record<string, string[]>   // 每家勾选的模型（第一个为发送时使用的模型）
  secretary?: SecretaryConf              // 小秘书用哪家的哪个模型做总结
  /** 每个模型的热度/思考强度：key 为 `${provider}:${model}`，
   *  值：'effort' 类型 → 'low'|'high'|'max'；'temperature' 类型 → number(0~2)。缺省 = 用服务商默认 */
  modelTemp?: Record<string, string | number>
}

/* ===== 小秘书 · 会议纪要 ===== */
export interface SecretaryConf { provider: string; model: string }

export interface MinutePoint { point: string; who: string[] }
export interface MinuteDiffSide { who: string; view: string }
export interface MinuteDiff { topic: string; sides: MinuteDiffSide[]; note?: string }

/** 一次总结 = 一个选项卡；存在 messages 表里（sender='host'），不额外建表 */
export interface Minute {
  id: number
  n: number
  title: string
  overview: string
  consensus: MinutePoint[]
  differences: MinuteDiff[]
  resolved: string[]     // 上次有分歧、这次已收敛
  blind: string[]        // 没人提到但关键的盲区
  next: string[]         // 下一步可以直接问的问题
  raw?: string           // 模型没按 JSON 返回时，原文兜底
  models: string[]       // 参与这场讨论的 AI 名字
  secProvider?: string
  secModel?: string
  rangeTo?: number       // 总结覆盖到哪条消息
  created_at?: string
}

/* 结论卡：把一次多 AI 对比压缩成"我自己的判断"，可搜索、可分享 */
export interface Insight {
  id?: number
  conversation_id?: number | null
  title: string
  question: string
  conclusion: string      // 我的判断
  evidence: string        // 多家一致的依据
  disputes: string        // 分歧点
  counter: string         // 反例 / 风险
  followup: string        // 待验证
  sources: string[]       // 最终采信了哪几家
  tags: string[]
  share_token?: string | null
  shared_at?: string | null
  created_at?: string
  updated_at?: string
}

/* 分享页读到的只读结论（无 id / 无 user_id） */
export type SharedInsight = Omit<Insight, 'id' | 'conversation_id' | 'share_token' | 'created_at' | 'updated_at'>

