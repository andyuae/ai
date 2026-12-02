# Markdown 渲染 · 标准复刻指令（丢给 Codex 直接照做）

> 用途：让 Codex 把「AI 回答的 Markdown 渲染」做到和本站一样好。整段复制下面的提示词给 Codex，配一份你自己的 `md.ts` 现有实现一起丢给它。

---

## 一键提示词（直接复制给 Codex）

> 你是一名资深前端工程师。请用 **TypeScript** 实现一个「AI 回答的 Markdown → HTML」渲染函数，供 Vue 3 项目里 `v-html` 使用。不要只给思路，直接产出可运行的完整代码。
>
> **一、基础**：用 `marked`（GFM + `breaks: true`）+ `DOMPurify`。`breaks:true` 是为了让模型常写出的「一句话一换行」按聊天习惯断行，而不是并成一段。
>
> **二、必须处理的三个坑（重点，缺一个效果就比不过别人）**：
>
> 1. **AI 输出是不可信内容**。`marked.parse` 的结果必须先过 `DOMPurify.sanitize`（`USE_PROFILES: { html: true }, ADD_ATTR: ['target','rel']`），清掉 `<script>`、`<img onerror>`、`javascript:` 链接；再把所有 `<a` 统一替换成 `<a target="_blank" rel="noopener noreferrer" `，让外链新窗口打开。
>
> 2. **中文全角标点会让加粗失效**。模型常写出 `**“自然排名”**`（星号紧贴全角引号）或 `** 流量占比 **`（星号内侧带空格），按 CommonMark 定界符规则这两种都**不构成强调**，页面上会直接露出 `**` 原文。解法：在交给 marked 之前做一遍预处理 `repairEmphasis`，规则如下：
>    - 先把**行内代码 `\`...\`` 和围栏代码块 `\`\`\`...\`\`\`` 用占位符保护起来**（里面的星号绝不能动）；
>    - 先处理三星号 `***...***`（加粗+斜体），再处理成对双星号 `**...**`：内侧允许空格和全角引号，把 `inner.trim()` 转成 `<strong>...`，内容里的 `<` 要转义；
>    - 不跨行匹配（内容用 `[^\n]+?`）；
>    - 剩下没配对的 `**`：如果整行只是符号（`^[\s*_-]+$`）保持原样（可能是分隔线），否则中文行直接抹掉残留星号；
>    - 最后把占位符还原。
>
> 3. **五列并排时表格显示不全**。每列只有 300 多像素，真表格必然只露出前两列。解法：渲染后遍历 HTML 里的 `<table>`，把表头文字写进每个单元格的 `data-label`、首列加 `data-rowhead`，再用**容器查询**在窄容器里把表格每行摊成一张「键-值」小卡片；容器宽时仍是正常表格。CSS 关键：
>    ```css
>    .fast-body { container-type: inline-size }
>    @container (max-width: 520px) {
>      .md table, .md tbody, .md tr, .md td { display: block; width: 100% }
>      .md thead { display: none }
>      .md tr { border: 1px solid #e3e9f2; border-radius: 8px; padding: 7px 9px; margin: 7px 0 }
>      .md td { display: grid; grid-template-columns: minmax(4em, 40%) 1fr; gap: 8px }
>      .md td::before { content: attr(data-label); color: #8a94a6; font-weight: 600 }
>      .md td[data-rowhead] { display: block; font-weight: 650; border-bottom: 1px dashed #e8eef7 }
>    }
>    ```
>
> **三、健壮性**：
> - `marked.parse` 抛异常时，退回 `escHtml(text).replace(/\n/g,'<br>')`，**绝不把原始 HTML 标签直接注入页面**（防 XSS）；
> - 加一个 120 条上限的 `Map` 结果缓存（流式输出每帧都重渲染，不缓存会掉帧），超上限就 `clear()`。
>
> **四、交付**：输出完整 `md.ts`（含 `mdToHtml(src: string): string` 导出），并说明在 Vue 里怎么用（`<div class="md" v-html="mdToHtml(text)"></div>`，外层容器要设 `container-type: inline-size`）。

---

## 三个坑的「为什么」速查（给 Codex 讲原理用）

| # | 坑 | 为什么 | 不处理的后果 |
|---|---|---|---|
| 1 | 直接 `v-html` AI 输出 | AI 输出=不可信内容，可能夹 `<script>`/`onerror` | XSS 注入，页面被劫持 |
| 2 | 中文加粗 `**“xx”**` 不生效 | CommonMark 要求星号紧贴正文，全角引号/内侧空格让它"不构成强调" | 页面上露出一堆 `**`，很业余 |
| 3 | 五列并排表格挤爆 | 每列仅 ~300px，真表格放不下多列 | 只露出前两列，后面内容看不见 |

---

## 与本站现有实现的对应关系

| 指令里的模块 | 本站文件/函数 | 说明 |
|---|---|---|
| marked + DOMPurify | `src/lib/md.ts` | 主力解析 + 净化 |
| 中文加粗修复 | `repairEmphasis()` | 预处理，含代码块占位保护、三星号优先、残留星号清理 |
| 窄列表格转卡片 | `decorateTables()` + `style.css` 容器查询 | 表头写 `data-label`，窄容器摊成卡片 |
| 兜底 + 缓存 | `mdToHtml()` | 异常退纯文本 + 120 条 `Map` 缓存 |

> 说明：本站 `decorateTables` 用 `DOMParser` 后处理 HTML 注入 `data-label`，而旧版文档里写的是「CSS 容器查询 + `td::before`」。两者等价、效果一致，Codex 用哪种都行——只要「窄容器摊卡片、宽容器正常表格」这条达成即可。
