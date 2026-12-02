import type { Attachment, ChatMsg, Minute, NetStatus } from './types'
import { attSummary, parseAtts } from './atts'
import { PROVIDERS } from '../config'

/* ================= 图片识别：模型判定与选择 =================
   不写死"视觉模型"名字（写死会导致中转站无该模型 → 403），
   而是先看当前模型是否本身就能看图，再从"你这个密钥实际可用的模型列表"里挑。 */

/** 名字里带这些特征的多半是多模态模型 */
const VISION_HINT = /(vision|4o\b|gpt-4\.1|gpt-5|gpt-6|gemini|claude|o3|o4|llava|pixtral|internvl|glm-4v|qwen[\w.-]*vl|yi-vision|doubao[\w.-]*vision)/i

export function looksVisionModel(model: string): boolean {
  return VISION_HINT.test(String(model || ''))
}

/**
 * 为带图片的请求挑一个能看图的模型。
 * @param available 该服务当前可选的模型（来自设置页"拉取模型列表"/默认列表）
 * @returns 可用的视觉模型名；返回 '' 表示没有任何可用的视觉模型
 */
export function pickVisionModel(provider: string, current: string, available?: string[]): string {
  const meta: any = PROVIDERS[provider] || {}
  const hintList: string[] = meta.visionModels || []
  const catalog: string[] = available && available.length ? available : (meta.models || [])

  /* 1) 当前模型本身就能看图 → 直接用它，不做任何替换（避免换成无权限的模型） */
  if (hintList.includes(current) || looksVisionModel(current)) return current

  /* 2) 配置里标注的视觉模型里，挑一个"你这个密钥确实能用"的 */
  const fromHint = hintList.find((m: string) => catalog.includes(m))
  if (fromHint) return fromHint

  /* 3) 再按名字特征在可用列表里找 */
  const guessed = catalog.find(looksVisionModel)
  return guessed || ''
}

/* ================= DeepSeek 官方搜索接口（其余各家统一联网数据源，¥0.005/次） ================= */
export async function deepseekWebSearch(query: string, apiKey: string, signal?: AbortSignal) {
  const res = await fetch('https://api.deepseek.com/v1/tools/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({ query: String(query).slice(0, 128), count: 8, need_content: false }),
    signal
  })
  if (!res.ok) throw new Error('搜索接口错误 HTTP ' + res.status)
  const data = await res.json()
  return (data.results || []).map((r: any) => ({
    title: r.title, url: r.url, summary: r.summary, date: r.date, site: r.site_name
  }))
}

/* ================= Kimi 官方原生联网搜索（联网搜索 Pro，按次计费） =================
   用 Kimi 自家的 /v1/tools/search_pro 接口，返回结构化正文片段。
   这样 Kimi 用的是它自己的联网能力，而不是被统一代搜。 */
export async function kimiWebSearch(query: string, apiKey: string, baseUrl: string, signal?: AbortSignal) {
  const res = await fetch((baseUrl || 'https://api.moonshot.cn/v1') + '/tools/search_pro', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({ text_query: String(query).slice(0, 200) }),
    signal
  })
  if (!res.ok) throw new Error('Kimi 搜索接口错误 HTTP ' + res.status)
  const data = await res.json()
  return (data.search_results || []).map((r: any) => ({
    title: r.title || '', url: r.url || '', date: r.date || '',
    site: r.site_name || (r.authority || ''),
    summary: (r.snippet || '').slice(0, 400)
  }))
}

/* ================= 单轮流式请求 ================= */
async function streamChatOnce(opts: {
  baseUrl: string; apiKey: string; model: string; messages: ChatMsg[]
  onDelta?: (delta: string, all: string) => void; signal: AbortSignal
  temperature?: number; reasoningEffort?: string
}) {
  const { baseUrl, apiKey, model, messages, onDelta, signal, temperature, reasoningEffort } = opts
  /* 采样/思考强度：只有显式传了才写进请求体，否则用服务商默认 */
  const extra: Record<string, any> = {}
  if (reasoningEffort) extra.reasoning_effort = reasoningEffort
  if (temperature !== undefined) extra.temperature = temperature
  const res = await fetch(baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({ model, messages, stream: true, ...extra }),
    signal
  })
  if (!res.ok) {
    /* 把中转站/服务商的原始说明带出来，否则界面上只剩一句"调用失败"，没法定位 */
    let detail = ''
    try {
      const raw = await res.text()
      let msg = ''
      try {
        const j = JSON.parse(raw)
        msg = j?.error?.message || j?.error || j?.message || ''
        if (typeof msg === 'object') msg = JSON.stringify(msg)
      } catch { msg = raw }
      detail = String(msg || raw || '').replace(/\s+/g, ' ').trim().slice(0, 240)
    } catch { /* ignore */ }
    throw new Error(`HTTP ${res.status}${detail ? '：' + detail : ''}`)
  }
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buf = '', content = '', usage: { pt: number; ct: number } | null = null
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') continue
      try {
        const json = JSON.parse(data)
        /* 个别中转站会在 200 的流里塞错误对象 */
        if (json.error) {
          const m2 = json.error.message || json.error
          throw new Error(typeof m2 === 'string' ? m2 : JSON.stringify(m2))
        }
        const ch = json.choices && json.choices[0]
        const d = ch && ch.delta && ch.delta.content
        if (d) {
          /* 少数中转站把 content 返回成 [{type:'text',text:'…'}] */
          const piece = Array.isArray(d) ? d.map((x: any) => (typeof x === 'string' ? x : (x?.text || ''))).join('') : String(d)
          if (piece) {
            content += piece
            onDelta && onDelta(piece, content)
          }
        }
        if (json.usage) usage = { pt: json.usage.prompt_tokens || 0, ct: json.usage.completion_tokens || 0 }
      } catch (e: any) {
        if (e && e.message && !/Unexpected|JSON/.test(e.message)) throw e
        /* 忽略不完整行 / 非 JSON 行 */
      }
    }
  }
  if (!content) throw new Error('模型没有返回任何内容（服务返回 200 但响应为空，常见于中转站拒绝了图片或该模型不可用）')
  return { content, usage }
}

/* ================= 为某个 AI 构造完整对话 =================
   系统提示 + 该 AI 视角的历史 + 当前消息。
   图片用 OpenAI 兼容的 image_url + dataURL 发送；
   历史里最近两条带图消息也保留图片，这样"这张图里……"这类追问才不会丢图。 */
/* 单次请求里图片 base64 的字符总量软上限。
   超过后不再带历史图片（历史里同一张图往往会重复出现，把请求体撑到几 MB，
   中转站会直接 413/400，表现就是"某一家失败"，但看图本身没问题）。 */
export const IMG_BODY_BUDGET = 5 * 1024 * 1024

function imgKey(u: string) { return u.length + '|' + u.slice(0, 40) + '|' + u.slice(-40) }

function imageParts(text: string, imgs: Attachment[], limit = 4, seen?: Set<string>): any[] {
  const parts: any[] = [{ type: 'text', text: text || '（见图片）' }]
  let n = 0
  for (const im of imgs) {
    if (n >= limit) break
    if (!im.dataUrl) continue
    const k = imgKey(im.dataUrl)
    if (seen) {
      if (seen.has(k)) continue   // 同一张图一次请求里只发一次
      seen.add(k)
    }
    parts.push({ type: 'image_url', image_url: { url: im.dataUrl, detail: 'auto' } })
    n++
  }
  return parts
}

/** 判断该用哪种语言回答：只看用户这条消息本身（附件标记与链接不参与判断） */
export function detectReplyLang(text: string): 'zh' | 'en' | '' {
  const t = String(text || '')
    .replace(/\[\[附件:[\s\S]*?\]\]/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
  const cjk = (t.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length
  const latin = (t.match(/[A-Za-z]/g) || []).length
  if (cjk > 0) return 'zh'
  if (latin >= 2) return 'en'
  return ''
}

/** 取一条消息里的文字部分（图片消息的 content 是数组） */
function lastUserText(messages: ChatMsg[]): string {
  const m = [...messages].reverse().find(x => x.role === 'user')
  if (!m) return ''
  if (typeof m.content === 'string') return m.content
  if (Array.isArray(m.content)) return (m.content.find((c: any) => c.type === 'text') || {}).text || ''
  return ''
}

/** 历史里最近一条用户消息的正文（当前消息只有图、没写字时，用它判断语言） */
function lastHistText(history: { sender: string; content: string }[]): string {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].sender !== 'user') continue
    const t = parseAtts(history[i].content).text
    if (t) return t
  }
  return ''
}

export function buildMessages(
  provider: string, model: string, history: { sender: string; provider?: string; status?: string; content: string }[],
  curText: string, curAtts: Attachment[]
): ChatMsg[] {
  const meta = PROVIDERS[provider] || { name: provider }
  /* 跟随用户提问的语言，而不是固定中文：英文模型对一句"用中文"往往不买账 */
  const lang = detectReplyLang(curText) || detectReplyLang(lastHistText(history))
  const langRule = lang === 'en'
    ? '【回答语言】Reply in English — always match the language of the user\'s latest message; if the user switches to another language, switch with them. Never answer in Chinese just because the system prompt, earlier context or searched material is Chinese.'
    : lang === 'zh'
      ? '【回答语言】用中文回答——用户这条消息用的是中文（简体回简体，繁体回繁体）。若用户改用英文或其它语言提问，就跟着切换；不要因为参考材料是英文就改答英文。'
      : '【回答语言】用与用户这条消息相同的语言回答；Always answer in the same language the user used in their latest message.'
  /* 时间锚点（北京时间 UTC+8）：每次回答前注入，让 AI 知道"今天"是几号，避免用过时资料 */
  const bj = new Date(Date.now() + (new Date().getTimezoneOffset() + 480) * 60000)
  const pad2 = (n: number) => String(n).padStart(2, '0')
  const todayBJ = `${bj.getFullYear()}-${pad2(bj.getMonth() + 1)}-${pad2(bj.getDate())}`
  const sys = `你是用户的 AI 助手 ${meta.name}（当前模型：${model}）。用户把同一条消息同时发给了多个 AI 助手，各 AI 彼此独立作答、互相看不到对方的回答。请独立、直接地回答用户，条理清晰。${langRule}若消息带有图片或文件附件，请结合附件内容回答（图片请先准确描述你看到的内容，再作分析）。

【时间锚点】当前日期：${todayBJ}（北京时间，UTC+8）。

【资料时效要求】请优先参考最近 12 个月内发布或更新的资料；较早的资料仅用于对照参考。分析这些资料后，再回答我。凡是涉及"现在/今天/最近/最新/今年/目前"等信息的问题，请以上述日期为准，不要拿明显过时的旧数据冒充最新。`
  const msgs: ChatMsg[] = [{ role: 'system', content: sys }]
  const hist = history.slice(0, -1).slice(-30)

  /* 本次消息的图片优先：与历史重复的图不再重发，请求体不至于翻倍 */
  const curImgs = curAtts.filter(a => a.kind === 'image').slice(0, 6)
  const curImgsChars = curImgs.reduce((s, im) => s + (im.dataUrl ? im.dataUrl.length : 0), 0)
  const seen = new Set(curImgs.filter(im => im.dataUrl).map(im => imgKey(im.dataUrl!)))
  const allowHistImgs = curImgsChars < IMG_BODY_BUDGET

  /* 最近 2 条带图的消息保留图片（每条最多 2 张），保证多轮追问可用 */
  const imgMsgs = hist.filter(m => m.sender === 'user' && parseAtts(m.content).atts.some(a => a.kind === 'image'))
  const keepImgs = allowHistImgs ? new Set(imgMsgs.slice(-2)) : new Set()
  /* 最近 1 条带文件的消息保留正文，保证"表格第三列什么意思"这类追问可用 */
  const fileMsgs = hist.filter(m => m.sender === 'user' && parseAtts(m.content).atts.some(a => a.kind === 'file'))
  const keepFile = fileMsgs[fileMsgs.length - 1]

  hist.forEach(m => {
    if (m.sender === 'user') {
      const { text, atts } = parseAtts(m.content)
      const imgs = atts.filter(a => a.kind === 'image')
      if (keepImgs.has(m) && imgs.length) {
        msgs.push({ role: 'user', content: imageParts(text, imgs, 2, seen) })
      } else if (m === keepFile) {
        let body = text || ''
        atts.filter(a => a.kind === 'file').forEach(f => {
          body += `\n\n【附件文件：${f.name}】\n${String(f.text || '').slice(0, 20000)}`
        })
        msgs.push({ role: 'user', content: body.slice(0, 30000) })
      } else {
        msgs.push({ role: 'user', content: attSummary(m.content) })
      }
    } else if (m.sender === 'assistant' && m.provider === provider && m.status !== 'error' && m.content) {
      msgs.push({ role: 'assistant', content: m.content })
    }
  })

  let txt = curText || ''
  curAtts.filter(a => a.kind === 'file').forEach(f => { txt += `\n\n【附件文件：${f.name}】\n${f.text}` })
  const content: any = curImgs.length ? imageParts(txt, curImgs, 6, new Set<string>()) : (txt || '（见附件）')
  msgs.push({ role: 'user', content })
  return msgs
}

/* ================= 调用一家 AI（始终先联网搜索，再流式回答） ================= */
/* ================= 借别家的眼睛：把图片转成文字描述 ================= */
export async function describeImages(opts: {
  provider: string; model: string; apiKey: string; baseUrl: string
  images: Attachment[]; signal: AbortSignal; lang?: 'zh' | 'en' | ''
}): Promise<string> {
  /* 转述语言跟着用户提问走：英文提问就用英文转述，别把中文转述塞给英文模型 */
  const prompt = opts.lang === 'en'
    ? 'Here are one or more images. Describe objectively and completely in English: what it is overall (screenshot / photo / table / chart / chat log), the text in it (as verbatim as you can), and the key numbers and how they relate. Describe only — do not analyse, do not evaluate, and do not use Markdown headings.'
    : '下面是一张或多张图片。请客观、完整地描述看到的内容：整体是什么（截图 / 照片 / 表格 / 图表 / 聊天记录）、画面中的文字（尽量逐字准确）、关键数字与它们之间的关系。只做描述，不要分析、不要评价、不要使用 Markdown 标题。'
  const msgs: ChatMsg[] = [{ role: 'user', content: imageParts(prompt, opts.images, 4) }]
  const r = await streamChatOnce({ baseUrl: opts.baseUrl, apiKey: opts.apiKey, model: opts.model, messages: msgs, signal: opts.signal })
  return String(r.content || '').trim()
}

function collectImages(messages: ChatMsg[]): Attachment[] {
  const out: Attachment[] = []
  messages.forEach(m => {
    if (!Array.isArray(m.content)) return
    m.content.forEach((c: any) => {
      if (c && c.type === 'image_url' && c.image_url && c.image_url.url) {
        out.push({ kind: 'image', name: '图片' + (out.length + 1), dataUrl: c.image_url.url })
      }
    })
  })
  return out
}

/** 把图片段替换成文字描述，交给不支持视觉的模型（否则它会因为收到图片而报错） */
function imagesToText(messages: ChatMsg[], desc: string): ChatMsg[] {
  const block = `\n\n【附图内容（由另一个 AI 转述，请据此回答；如需更精确的细节请直接说明）】\n${desc}`
  const out = messages.map(m => {
    if (!Array.isArray(m.content)) return m
    const text = m.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n')
    return { ...m, content: text || '（见附图）' }
  })
  const i = out.length - 1
  out[i] = { ...out[i], content: String(out[i].content || '') + block }
  return out
}

/* ================= 调用一家 AI（始终先联网搜索，再流式回答） ================= */
export async function callAI(opts: {
  provider: string; model: string; messages: ChatMsg[]
  apiKey: string; baseUrl: string
  availableModels?: string[]
  deepseekApiKey?: string | null
  kimiApiKey?: string | null   // Kimi 官方密钥，用于 Kimi 原生联网
  describeImages?: (imgs: Attachment[], lang?: 'zh' | 'en' | '') => Promise<{ text: string; by: string }>
  onDelta?: (delta: string, all: string) => void
  onNetStatus?: (s: NetStatus) => void   // 联网状态实时回调（搜索中/已联网/未搜到/后备…）
  signal: AbortSignal
  noSearch?: boolean        // 会议纪要这类"内部汇总"不需要联网，省一次搜索费用
  temperature?: number      // 传统温度（0~2），仅 temperature 型模型使用
  reasoningEffort?: string  // 思考强度（low/high/max），仅 DeepSeek effort 型使用
}): Promise<{ content: string; usage: { pt: number; ct: number }; model: string; note: string; netStatus: NetStatus }> {
  let { provider, model, messages } = opts
  const { apiKey, baseUrl, availableModels, deepseekApiKey, kimiApiKey, onDelta, onNetStatus, signal, noSearch, temperature, reasoningEffort } = opts
  let netStatus: NetStatus = ''

  /* 带图片时：能自己看图就用自己；不能看就借别家的眼睛转述成文字，绝不直接甩错误 */
  let note = ''
  let bridged = false
  const replyLang = detectReplyLang(lastUserText(messages))
  const hasImages = messages.some(m => Array.isArray(m.content) && m.content.some((c: any) => c.type === 'image_url'))
  if (hasImages) {
    const vision = pickVisionModel(provider, model, availableModels)
    if (vision) {
      model = vision
    } else {
      const imgs = collectImages(messages)
      let bridge: { text: string; by: string } | null = null
      try { bridge = opts.describeImages ? await opts.describeImages(imgs, replyLang) : null } catch { bridge = null }
      if (!bridge || !bridge.text) {
        throw new Error(`当前模型 ${model} 不支持图片识别，也没有其他可用的视觉模型可以代为转述。请在设置页为任意一家勾选支持图片的模型（名字含 vision / 4o / gemini / claude 等）。`)
      }
      messages = imagesToText(messages, bridge.text)
      note = `图片由 ${bridge.by} 转述`
      bridged = true
    }
  }

  /* ===== 联网：每家优先用自己的原生联网能力，失败/没搜到再回落 DeepSeek 后备 =====
     DeepSeek → 官方 deepseek_web_search（原生）
     Kimi     → 官方 search_pro（原生）
     ChatGPT/Gemini/Claude → 尝试各自平台原生联网（当前中转站密钥不支持，会失败）
                             → 自动回落 DeepSeek 后备搜索
     每家状态独立：搜索中 / 已联网 / 未搜到 / 后备搜索 / 后备已补 / 后备失败 */
  const setNet = (s: NetStatus) => { netStatus = s; onNetStatus && onNetStatus(s) }
  const injectBlock = (title: string, results: any[]) => {
    const bj = new Date(Date.now() + (new Date().getTimezoneOffset() + 480) * 60000)
    const p2 = (n: number) => String(n).padStart(2, '0')
    const ts = `${bj.getFullYear()}-${p2(bj.getMonth() + 1)}-${p2(bj.getDate())}`
    const block = `\n\n【${ts} 实时联网搜索结果（北京时间 UTC+8）${title}——优先参考最近 12 个月内发布或更新的资料，较早资料仅作对照；引用时注明来源与发布日期；若某条结果明显过时，请说明】\n`
      + results.map((r: any) => `• ${r.title}${r.site ? '（' + r.site + '）' : ''}${r.date ? ' ' + r.date : ''}\n  ${r.url}\n  ${r.summary || ''}`).join('\n')
    messages = messages.slice()
    const sysIdx = messages.findIndex(m => m.role === 'system')
    if (sysIdx >= 0) messages[sysIdx] = { ...messages[sysIdx], content: messages[sysIdx].content + block }
    else messages = [{ role: 'system', content: block.trim() }, ...messages]
  }
  const injectWarn = (text: string) => {
    messages = messages.slice()
    const sysIdx = messages.findIndex(m => m.role === 'system')
    const warn = `\n\n【联网说明】${text}`
    if (sysIdx >= 0) messages[sysIdx] = { ...messages[sysIdx], content: messages[sysIdx].content + warn }
    else messages = [{ role: 'system', content: warn.trim() }, ...messages]
  }

  {
    const q = String(lastUserText(messages)).replace(/\s+/g, ' ').trim().slice(0, 100)
    const shouldSearch = !noSearch && q && !/^（见(附件|图片)）$/.test(q)
    if (shouldSearch) {
      const isKimi = provider === 'kimi'
      const isDeepseek = provider === 'deepseek'
      const isNativeCandidate = isKimi || isDeepseek
      const nativeKey = isKimi ? kimiApiKey : isDeepseek ? deepseekApiKey : null

      if (nativeKey) {
        /* 有自家密钥：优先原生联网 */
        setNet('searching')
        try {
          const results = isKimi
            ? await kimiWebSearch(q, nativeKey, baseUrl, signal)
            : await deepseekWebSearch(q, nativeKey, signal)
          if (results && results.length) {
            injectBlock(isKimi ? '（Kimi 原生联网）' : '（DeepSeek 原生联网）', results)
            setNet('connected')
          } else {
            /* 原生联网成功但没搜到结果 → 回落后备 */
            setNet('fallback')
            await tryFallback(q, deepseekApiKey, isDeepseek)
          }
        } catch {
          /* 原生联网失败 → 回落后备（DeepSeek 原生失败则无后备，标记失败） */
          if (isDeepseek) {
            setNet('fallback_fail')
            injectWarn('本次未能联网核实最新信息，请基于你的知识回答，并明确告知用户"本次未能联网核实最新信息"。')
          } else {
            setNet('fallback')
            await tryFallback(q, deepseekApiKey, false)
          }
        }
      } else if (!isNativeCandidate) {
        /* ChatGPT/Gemini/Claude：中转站密钥，原生联网不可用 → 直接回落后备 */
        setNet('fallback')
        await tryFallback(q, deepseekApiKey, false)
      } else {
        /* DeepSeek/Kimi 但没配密钥：无联网能力，直接标记失败 */
        setNet('fallback_fail')
        injectWarn('本次未能联网核实最新信息，请基于你的知识回答，并明确告知用户"本次未能联网核实最新信息"。')
      }
    }
  }

  /* 后备搜索：用 DeepSeek 官方搜索兜底（交给当前这家 AI 继续回答） */
  async function tryFallback(q: string, dsKey: string | null | undefined, alreadyDeepseek: boolean) {
    if (alreadyDeepseek) {
      /* DeepSeek 本身就是后备数据源，它失败了就没有更底层的后备了 */
      setNet('fallback_fail')
      injectWarn('本次未能联网核实最新信息，请基于你的知识回答，并明确告知用户"本次未能联网核实最新信息"。')
      return
    }
    if (!dsKey) {
      setNet('fallback_fail')
      injectWarn('本次未能联网核实最新信息，请基于你的知识回答，并明确告知用户"本次未能联网核实最新信息"。')
      return
    }
    try {
      const results = await deepseekWebSearch(q, dsKey, signal)
      if (results && results.length) {
        injectBlock('（DeepSeek 后备搜索）', results)
        setNet('fallback_ok')
      } else {
        setNet('fallback_fail')
        injectWarn('后备搜索也未获取到资料，请基于你的知识回答，并明确告知用户"本次未能联网核实最新信息"。')
      }
    } catch {
      setNet('fallback_fail')
      injectWarn('后备搜索失败，请基于你的知识回答，并明确告知用户"本次未能联网核实最新信息"。')
    }
  }

  const send = () => streamChatOnce({ baseUrl, apiKey, model, messages, onDelta, signal, temperature, reasoningEffort })
  let r: Awaited<ReturnType<typeof send>>
  try {
    r = await send()
  } catch (e: any) {
    const aborted = e?.name === 'AbortError'
    /* 被上游安全策略拦了：换模型重试只会把"拒绝次数"继续累加，直接把原因抛给用户 */
    if (aborted || isSafetyBlock(shortErr(e))) throw e
    /* 自己看图失败（常见：中转站不给该模型传图、图太大被拒、该模型其实不支持视觉）
       → 自动降级：借别家的眼睛把图片转述成文字，再回答一次，而不是让这一列空着 */
    if (!hasImages || bridged || !opts.describeImages) throw e
    const imgs = collectImages(messages)
    let bridge: { text: string; by: string } | null = null
    try { bridge = await opts.describeImages(imgs, replyLang) } catch { bridge = null }
    if (!bridge || !bridge.text) throw e
    const first = shortErr(e)
    messages = imagesToText(messages, bridge.text)
    note = `图片由 ${bridge.by} 转述`
    onDelta && onDelta('', '')   // 清掉第一次可能已经流出的半截内容
    try {
      r = await send()
    } catch (e2: any) {
      throw new Error(`直传图片失败（${first}）；改用 ${bridge.by} 转述图片后仍失败（${shortErr(e2)}）`)
    }
  }
  const usage = r.usage || { pt: 0, ct: Math.round((r.content || '').length / 1.5) }
  return { content: r.content, usage, model, note, netStatus }
}

function shortErr(e: any): string {
  const m = String((e && e.message) || e || '未知错误').replace(/\s+/g, ' ')
  return m.length > 120 ? m.slice(0, 120) + '…' : m
}

/**
 * 是不是被上游"内容安全策略"拦截了。
 * 这类错误重试没有意义，而且上游会累计"拒绝次数"，反复重试可能延长封禁，
 * 所以不能走"换个模型再试一次"的兜底，也要在界面上把重试按钮藏掉。
 */
export function isSafetyBlock(text: string): boolean {
  return /(safety[_ ]policy|content[_ ]policy|general_harm|content safety|blocked by upstream|safety_violation|安全策略|安全审核|内容审核|违规内容|excessive content refusals)/i
    .test(String(text || ''))
}

/* ================= 连通测试：依次尝试候选模型，404 才换下一个 ================= */
export function friendlyTestError(status: number, body: string, name: string, providerKey: string): string {
  const detail = (body || '').slice(0, 200)
  if (status === 401 || status === 403) return `密钥无效或没有权限（HTTP ${status}）——请检查密钥是否复制完整、是否已过期`
  if (status === 402) return `账户余额不足（HTTP 402）——请到 ${name} 官网充值后再试`
  if (status === 404) {
    if (/not found the model|permission denied/i.test(body))
      return `该模型不存在或你的密钥没有它的使用权限（HTTP 404）——系统会自动尝试其他模型；若全部失败，请到服务商官网确认账号已开通模型权限`
    return `接口或模型不存在（HTTP 404）——${detail}`
  }
  if (status === 429) return `请求太频繁被限流（HTTP 429）——稍等片刻再试`
  if (status >= 500) return `${name} 服务器暂时故障（HTTP ${status}）——稍后再试`
  if (status === 400 && /valid api key/i.test(body)) {
    if (providerKey === 'gemini') return `密钥无效（HTTP 400）——Gemini 密钥通常以 AIza 开头（官方）或 sk- 开头（中转站），请确认粘贴正确`
    return `密钥无效（HTTP 400）——请确认粘贴的是 ${name} 官网生成的 API 密钥`
  }
  return `接口返回错误（HTTP ${status}）——${detail}`
}

export async function testProviderModel(opts: {
  baseUrl: string; apiKey: string; model: string; signal: AbortSignal
}): Promise<{ ok: boolean; status?: number; body?: string }> {
  const { baseUrl, apiKey, model, signal } = opts
  try {
    const res = await fetch(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ model, stream: false, max_tokens: 8, messages: [{ role: 'user', content: '回复"连通成功"四个字' }] }),
      signal
    })
    return { ok: res.ok, status: res.status, body: res.ok ? '' : await res.text().catch(() => '') }
  } catch (e: any) {
    return { ok: false, status: -1, body: e?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK' }
  }
}

/* 拉取服务商真实可用模型列表（GET /models） */
export async function fetchModels(baseUrl: string, apiKey: string): Promise<string[]> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 20000)
  try {
    const res = await fetch(baseUrl + '/models', { headers: { Authorization: 'Bearer ' + apiKey }, signal: ctrl.signal })
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text().catch(() => '')).slice(0, 120))
    const json = await res.json()
    const ids = (json.data || []).map((m: any) => m.id).filter(Boolean).sort()
    if (!ids.length) throw new Error('服务返回了空模型列表')
    return ids
  } finally {
    clearTimeout(timer)
  }
}


/* ================= 结论卡提炼（只有点按钮才调用，平时零成本） ================= */

export interface InsightDraft {
  title: string
  question: string
  conclusion: string
  evidence: string
  disputes: string
  counter: string
  followup: string
  sources: string[]
  tags: string[]
}

/**
 * 组提炼用的消息：用户问什么 + 各家答了什么（截断，控制成本）。
 * 只要求输出 JSON，方便直接落到表单里让你再改。
 */
export function buildInsightMessages(
  question: string,
  answers: { provider: string; name: string; content: string }[]
): ChatMsg[] {
  const list = answers
    .filter(a => a.content && a.content.trim())
    .map(a => `【${a.name}（${a.provider}）】\n${a.content.trim().slice(0, 2500)}`)
    .join('\n\n')
  const sys = [
    '你是严谨的信息分析助手。用户把同一个问题发给了多个 AI，现在要把它整理成一张「结论卡」。',
    '只输出一个 JSON 对象，不要 Markdown 代码块标记，不要任何解释文字。',
    'JSON 字段（全部为字符串，sources/tags 为字符串数组）：',
    '{"title":"12-20字标题","question":"用户的核心问题一句话","conclusion":"用户应形成的判断，2-4句，明确可执行；证据不足时写清取决于什么条件","evidence":"多家一致的要点，用；分隔，3-6条","disputes":"各家明显不一致之处，每条写成「分歧点：谁主张什么」，2-5条","counter":"最值得警惕的反例或风险，1-3条","followup":"还需要验证的问题，1-3条","sources":["主要采信哪几家，取值只能是 openai/gemini/deepseek/kimi/anthropic"],"tags":["2-4个中文标签，如 选品、广告投放、成本核算"]}',
    '要求：不要罗列各家原话，要压缩成判断；不要编造任何一家没说过的内容；分歧处必须点明是哪几家对立。'
  ].join('\n')
  const user = `用户的问题：\n${question || '（见下方各家回答）'}\n\n各家回答：\n${list || '（无）'}`
  return [
    { role: 'system', content: sys },
    { role: 'user', content: user }
  ]
}

/** 容忍代码块、前后废话、多余逗号的 JSON 解析 */
export function parseInsightJson(raw: string): InsightDraft | null {
  let t = String(raw || '').trim()
  t = t.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const s = t.indexOf('{')
  const e = t.lastIndexOf('}')
  if (s < 0 || e <= s) return null
  const body = t.slice(s, e + 1).replace(/,\s*([}\]])/g, '$1')
  let obj: any
  try { obj = JSON.parse(body) } catch { return null }
  if (!obj || typeof obj !== 'object') return null
  const str = (v: any) => (typeof v === 'string' ? v.trim() : '')
  const arr = (v: any, allow?: string[]) => {
    const list = Array.isArray(v) ? v : (typeof v === 'string' ? String(v).split(/[，,、\s]+/) : [])
    const out = list.map((x: any) => String(x).trim()).filter(Boolean)
    return allow ? out.filter((x: string) => allow.includes(x)) : out.slice(0, 6)
  }
  const d: InsightDraft = {
    title: str(obj.title), question: str(obj.question), conclusion: str(obj.conclusion),
    evidence: str(obj.evidence), disputes: str(obj.disputes), counter: str(obj.counter),
    followup: str(obj.followup),
    sources: arr(obj.sources, ['openai', 'gemini', 'deepseek', 'kimi', 'anthropic']),
    tags: arr(obj.tags)
  }
  /* 只要有一项实质内容就认为解析成功，避免模型少写字段就整张卡作废 */
  const hasAny = d.title || d.conclusion || d.evidence || d.disputes || d.question
  if (!hasAny) return null
  if (!d.title) d.title = d.question ? d.question.slice(0, 18) : '未命名结论'
  return d
}

/* ================= 小秘书：会议纪要（共识 / 分歧 / 下一步） ================= */

export type MinuteDraft = Pick<Minute, 'title' | 'overview' | 'consensus' | 'differences' | 'resolved' | 'blind' | 'next'>

/** 一次总结最多把多少字的对话喂给模型（够用又不至于爆 token） */
const MINUTE_BUDGET = 32000

function clipText(s: string, n: number) {
  const t = String(s || '').trim()
  return t.length > n ? t.slice(0, n) + '…（以下略）' : t
}

function prevMinuteText(m: Minute) {
  const parts: string[] = [`【上一次纪要（第 ${m.n} 次：${m.title}）】`]
  if (m.overview) parts.push('进展：' + m.overview)
  if (m.consensus?.length) parts.push('已达成的共识：\n' + m.consensus.map(c => `- ${c.point}${c.who?.length ? `（${c.who.join('、')}）` : ''}`).join('\n'))
  if (m.differences?.length) {
    parts.push('当时的分歧：\n' + m.differences.map(d => {
      const sides = (d.sides || []).map(sd => `${sd.who} 主张${sd.view}`).join('；')
      return `- ${d.topic}：${sides}${d.note ? `（${d.note}）` : ''}`
    }).join('\n'))
  }
  return clipText(parts.join('\n'), 2600)
}

/**
 * 组"让小秘书总结"的消息：把整场讨论（每轮问题 + 各家回答）按轮次铺开，
 * 附上上一次纪要，方便它标注哪些分歧这轮已经收敛。超出预算时保留开头与最近几轮。
 */
export function buildMinuteMessages(
  history: { sender: string; provider?: string; status?: string; content: string }[],
  opts: { prev?: Minute | null; lang?: 'zh' | 'en' | '' } = {}
): ChatMsg[] {
  const rounds: { q: string; answers: { name: string; text: string }[] }[] = []
  history.forEach(m => {
    if (m.sender === 'user') {
      rounds.push({ q: attSummary(m.content), answers: [] })
    } else if (m.sender === 'assistant' && m.status !== 'error' && m.content) {
      const r = rounds[rounds.length - 1]
      if (!r) return
      const name = (PROVIDERS[m.provider || ''] || { name: m.provider || 'AI' }).name
      r.answers.push({ name, text: m.content.trim() })
    }
  })

  const blocks = rounds.map((r, i) => {
    const head = `【第 ${i + 1} 轮】\n我：${clipText(r.q, 700) || '（见附件 / 图片）'}`
    const body = r.answers.length
      ? r.answers.map(a => `${a.name}：${clipText(a.text, 1600)}`).join('\n\n')
      : '（这一轮没有成功的回答）'
    return head + '\n\n' + body
  })

  /* 预算内：全带上；超预算：第一轮 + 最近若干轮，中间注明省略 */
  let transcript = ''
  if (blocks.reduce((s, b) => s + b.length, 0) <= MINUTE_BUDGET) {
    transcript = blocks.join('\n\n')
  } else {
    const picked: string[] = []
    let used = blocks[0] ? blocks[0].length : 0
    if (blocks[0]) picked.push(blocks[0])
    let cut = blocks.length
    for (let i = blocks.length - 1; i >= 1; i--) {
      if (used + blocks[i].length > MINUTE_BUDGET) { cut = i + 1; break }
      picked.splice(1, 0, blocks[i])
      used += blocks[i].length
      cut = i
    }
    const skipped = cut - 1
    transcript = picked.slice(0, 1).concat(
      skipped > 0 ? [`（中间 ${skipped} 轮对话较长，已省略）`] : [],
      picked.slice(1)
    ).join('\n\n')
  }

  const lang = opts.lang || 'zh'
  const prev = opts.prev ? '\n\n' + prevMinuteText(opts.prev) : ''

  const sys = lang === 'en'
    ? [
      'You are the meeting secretary of a multi-AI roundtable. Several AI assistants answered the same question independently and cannot see each other. The user now wants minutes that push the discussion forward.',
      'Rules:',
      '1. Use only the transcript below. Never invent opinions that no participant expressed, and never add your own new claims.',
      '2. Consensus = points at least two participants agree on without contradiction. Name them in "who". Merge differently-worded but equivalent points.',
      '3. Differences = places where participants reach different conclusions, causal explanations, priorities or premises. State exactly what each side claims. Never write vague "both have a point". If the difference is only about conditions, put the conditions in "note".',
      '4. Only substantive disagreements count; style or verbosity differences do not.',
      '5. "resolved": disagreements from the previous minutes that are now settled. Empty array if none.',
      '6. "blind": up to 3 important angles nobody mentioned. Empty array if none.',
      '7. "next": 3-5 concrete, verifiable questions that move the meeting forward. No generic "let us discuss deeper".',
      '8. Write everything in English.',
      '9. Output ONE JSON object only. No Markdown fences, no commentary.',
      'JSON shape:',
      '{"title":"8-16 words","overview":"2-3 sentences: where the discussion stands and what is blocking it","consensus":[{"point":"one sentence","who":["ChatGPT","Gemini"]}],"differences":[{"topic":"the disagreement","sides":[{"who":"ChatGPT","view":"claims ..."}],"note":"why they differ, or the conditions under which each holds"}],"resolved":["..."],"blind":["..."],"next":["..."]}'
    ].join('\n')
    : [
      '你是这场「多 AI 圆桌会议」的会议秘书。几位 AI 各自独立回答了用户的同一个问题，彼此看不到对方的回答。用户现在要你把这场讨论整理成一份能直接推动决策的会议纪要。',
      '要求：',
      '1. 只依据下面的对话内容，不补充你自己的观点，不编造任何一家没说过的话。',
      '2. 共识：至少两家说法一致、且互相不冲突的要点。在 who 里写清是哪几家（用对话里出现的名字）。措辞不同但意思相同的，合并成一条，不要重复。',
      '3. 分歧：对同一问题给出不同结论、不同因果解释、不同优先级或不同前提的地方。sides 里逐方写清「谁主张什么」，不要写成"各有道理"这种和稀泥的话。若只是适用条件不同，把各自成立的条件写进 note。',
      '4. 只写实质分歧：纯风格差异、一家多说一家少说，不算分歧。',
      '5. resolved：如果提供了上一次纪要，列出上次存在的分歧中这次已经收敛的；没有就空数组。',
      '6. blind：没人提到、但对结论有影响的盲区（最多 3 条）；没有就空数组。',
      '7. next：3-5 个能推动会议继续的问题，要具体、可验证、能落到下一步动作；不要"继续深入讨论"这类空话。',
      '8. 全部使用中文；如果用户最近一次提问是英文，则全部用英文。',
      '9. 只输出一个 JSON 对象，不要 Markdown 代码块，不要任何解释文字。',
      'JSON 结构：',
      '{"title":"8-16字，概括这次讨论推进到哪","overview":"2-3句话：目前的核心结论、卡在哪里","consensus":[{"point":"一句话","who":["ChatGPT","Gemini"]}],"differences":[{"topic":"分歧点","sides":[{"who":"ChatGPT","view":"主张…"}],"note":"为什么会分歧，或各自成立的条件"}],"resolved":["…"],"blind":["…"],"next":["…"]}'
    ].join('\n')

  const user = (lang === 'en' ? 'Transcript of the discussion:\n\n' : '本场讨论的完整对话：\n\n')
    + (transcript || (lang === 'en' ? '(empty)' : '（空）')) + prev

  return [
    { role: 'system', content: sys },
    { role: 'user', content: user }
  ]
}

/** 容忍代码块、前后废话、多余逗号；字段缺失时尽量补全而不是整份作废 */
export function parseMinuteJson(raw: string): MinuteDraft | null {
  let t = String(raw || '').trim()
  t = t.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const s = t.indexOf('{')
  const e = t.lastIndexOf('}')
  if (s < 0 || e <= s) return null
  const body = t.slice(s, e + 1).replace(/,\s*([}\]])/g, '$1')
  let obj: any
  try { obj = JSON.parse(body) } catch { return null }
  if (!obj || typeof obj !== 'object') return null

  const str = (v: any) => (typeof v === 'string' ? v.trim() : '')
  const strArr = (v: any, max = 8) => {
    const list = Array.isArray(v) ? v : (typeof v === 'string' && v.trim() ? String(v).split(/[，,、]/) : [])
    return list.map((x: any) => String(x || '').trim()).filter(Boolean).slice(0, max)
  }

  const consensus = (Array.isArray(obj.consensus) ? obj.consensus : [])
    .map((c: any) => {
      if (typeof c === 'string') return { point: c.trim(), who: [] }
      return { point: str(c?.point || c?.text || c?.opinion), who: strArr(c?.who || c?.by || c?.providers, 6) }
    })
    .filter((c: any) => c.point)

  const differences = (Array.isArray(obj.differences) ? obj.differences : [])
    .map((d: any) => {
      if (typeof d === 'string') return { topic: d.trim(), sides: [], note: '' }
      const sides = (Array.isArray(d?.sides) ? d.sides : [])
        .map((sd: any) => typeof sd === 'string'
          ? { who: '', view: sd.trim() }
          : { who: str(sd?.who || sd?.name || sd?.provider), view: str(sd?.view || sd?.claim || sd?.says || sd?.opinion) })
        .filter((sd: any) => sd.view || sd.who)
      return { topic: str(d?.topic || d?.point || d?.issue), sides, note: str(d?.note || d?.why) }
    })
    .filter((d: any) => d.topic)

  const d: MinuteDraft = {
    title: str(obj.title), overview: str(obj.overview),
    consensus, differences,
    resolved: strArr(obj.resolved), blind: strArr(obj.blind, 4), next: strArr(obj.next, 6)
  }
  if (!d.title && !d.overview && !consensus.length && !differences.length && !d.next.length) return null
  if (!d.title) d.title = d.overview ? d.overview.slice(0, 16) : '本次总结'
  return d
}
