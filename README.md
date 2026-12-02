# md-clean-factual

**语言 / Language: [中文](#中文) · [English](#english)**

---

## 中文

### 1. 项目定位

`md-clean-factual` 是 [`md-clean`](../md-clean) 的独立姊妹项目，面向**教材、学术专著、科学图书与书章**（而不是期刊论文）。它复用 `md-clean` 的零依赖 Node Web 架构、浏览器界面、KaTeX 高亮预览与自测基础设施，但把清洗逻辑、结构识别、元数据与标签 schema 重新设计为“事实型科学图书”版本。

核心原则：**优先保留科学信息，其次才是“干净”。** 默认模式（`conservative`）只修排版、不删内容：
段落重建、断词连字符修复、标题层级与空白规范化，并输出逐条可核查的变更报告。
旧版的深度清洗（移除目录 / 索引 / 封底 / 图片 / OCR 块）保留为 `legacy` 模式，仅用于对照或特殊需求。

保守模式的硬性边界：**不删除任何块、不改写句子、不动公式内容、不重排表格**；
章节、公式、定义、表格、数值、图注、例题/习题、术语表、参考文献、目录、索引全部保留。
每次运行都会做词元级保真校验（内容有丢失即 `FAILED`），并保证幂等（`clean(clean(x)) === clean(x)`）。

启动（默认端口 **3213**，与 `md-clean` 的 3212 不冲突）：

```bash
npm start        # http://localhost:3213
npm test         # 合成用例 + 真实教材样例（Physics of Climate）

# 命令行（不启动 Web 服务）
node scripts/run-file.js "/path/to/book.md" --out /tmp/out          # 保守模式（默认）
node scripts/run-file.js "/path/to/book.md" --out /tmp/out --legacy # 旧深度清洗
```

零依赖：不需要 `npm install`。原始 `md-clean` 未被修改，可同时运行。

### 2. 单文件工作流（无目录 / 批量模式）

已**完全移除** `md-clean` 的“模式二：文件夹输入（期刊 / 卷 / 文献目录）”：递归扫描、期刊/卷/文章目录识别、MinerU 输出目录发现、待处理/已处理清单、批量控制、文件夹模式 JSON 导出、文献间检索间隔、文件夹进度与状态 API/UI 全部删除，没有禁用残留。

界面按 A–F 组织：

| 区块 | 内容 |
|---|---|
| A 输入 | 单个 `.md` / `.markdown`；服务端图形化文件浏览器，或浏览器原生文件选择器（复制到 `server/inbox/` 后使用）；文件信息与校验 |
| B 输出 | 独立输出目录；默认输入文件父目录；可写性校验；输出命名预览；覆盖开关 |
| C 清洗选项 | 前置/后置内容、文档结构、图表、公式、参考文献与引用、出版伪影六组 |
| D 元数据与标签 | 19 个可选字段、章节清单、关键词、Crossref、LLM 兜底、仅标签模式 |
| E LLM 与提示词 | 供应商/接口/Key/模型扫描/思考等级/温度/max tokens/超时/连接测试；4 个任务的 system+user 提示词编辑、真实文档预览、恢复默认 |
| F 处理 | 清洗预览、异步任务进度、逐行日志、输出文件链接、打开输出目录 |

输出命名（输入 `Peixoto-and-Oort__Physics of Climate.md` 时自动去掉下载器作者前缀）：

```text
<输出目录>/
└── Physics of Climate-cleaned/
    ├── Physics of Climate-processed.md      # 格式化结果（保守模式：内容零删除）
    ├── Physics of Climate-changes.md       # 变更报告（逐条前后对比 + 保真结论）
    ├── Physics of Climate-changes.json     # 变更记录（机器可读）
    ├── Physics of Climate-tags.json        # 图书元数据 / 标签
    └── Physics of Climate-preview.html     # 预览（KaTeX）
```

变更记录的分类：`whitespace_normalization` / `paragraph_merge` / `hyphenation_repair` /
`heading_normalization` / `list_formatting` / `table_formatting` / `math_spacing`；
每条含原文、结果、分类与源行号（`automatic: true` 表示确定性规则，未经人工复核）。

“仅标签文件”模式只写 `-tags.json`（仍在内存中执行确定性清洗以提取章节与统计）。已存在的输出默认不覆盖；服务端返回 409 与已存在文件列表，界面确认后才覆盖。

### 3. 教材清洗管线

**保守模式（默认）** 的管线（`server/blocks.js` → `server/format.js` → `server/validate.js`）：

```text
块级解析（标题 / 段落 / 公式 / 表格 / 列表 / 引用 / 代码 / HTML / 图片 / 分隔线）
  → 空白规范化（换行、行尾空格、块间空行、文件末尾单换行）
  → 段落重建（块内折行 + 跨空行断词 / 逗号续句）
  → 断词连字符修复（保守判定，疑似复合词保留连字符）
  → 标题层级按编号深度归一（书名 H1 / 章 H2 / 节 H3 / 小节 H4）
  → 保真校验（词元多重集 + 结构计数）
  → 变更报告（-changes.md / -changes.json）
```

**旧深度清洗（`legacy` 模式）** 的管线（仅用于对照）：

管线顺序（确定性解析优先，全部可独立测试）：

```text
结构识别（目录 / 索引 / 封底 / 章节）
  → 行级移除（前置内容 / 图片 / OCR 块 / 表格 / 图注 / 水印 / 版权行）
  → 章节层级与编号规范化（编号深度优先；目录补编号 / 补缺失章标题）
  → 参考文献处理（保留 / 删除 / 原位规范化）
  → 行内引用与图表引用处理（先屏蔽数学片段）
  → 跨页重复去重 → 标点与空白收尾
```

关键行为：

- **目录**是结构信息：默认从正文移除，但用于恢复丢失的章编号与补回完全丢失的章标题；支持有页码与无页码目录。目录条目的标题/编号只取自本书自身目录，不新造。
- **索引**（Name Index / Subject Index，含 MinerU 常见丢失标题、只剩 A–Z 单字母标题的情况）与**封底简介/作者简介**默认移除；Preface / Foreword / List of Symbols / Nomenclature / Glossary 默认保留。
- **章节层级**：书名 H1；章/附录 H2；节 `1.1`/`A1` H3；小节 `1.1.1`/`A4.1` H4；更深编号 H5。以编号深度为准，修正 MinerU 把 H1/H2 混用、把章/节拍平的问题；章末 `References` / `Further Reading` 作为该章 H3，全书文末参考文献 H2。
- **公式**：行内/行间 LaTeX、`\tag{2.2}`、`(2.1)` 编号与公式引用一律保留；所有行内改写先屏蔽 `$…$` / `$$…$$` / `\(…\)` / `\[…\]`，不改写公式。预览用 KaTeX 渲染。
- **图表**：图片行与 MinerU `<details>` OCR/flowchart 块默认移除（图片内容无法进入语料）；图注 `FIGURE 1.1.` / `Table 10.1` 默认保留原位；表格默认保留，HTML `<table>` 自动转 md 管道表（rowspan/colspan 不展开）。
- **参考文献**：默认 `preserve`，分章保留、绝不合并；`remove` 删除参考文献章节；`normalize` 在每个原章节位置就地改写为 `[ref-N] Surname I (Year) — 题目/期刊/卷页`，并按章作用域把文中引用标为 `<span cite="ref-N">`；无法解析的引用原样保留。
- **伪影去重**：MinerU 跨页重复的完全一致长段落与重复图注会去重（同时高亮预览可逐项核查）。

清洗选项与默认值：

| 选项 | 默认 | 说明 |
|---|---|---|
| `mode` | `conservative` | 清洗模式：`conservative`（只修排版，默认）/ `legacy`（旧深度清洗） |
| `removeTableOfContents` | 开 | 移除目录（用于结构识别；**仅 legacy**） |
| `removeCopyright` | 开 | 版权页 / ISBN / 出版社行（元数据另行提取） |
| `removeIndexes` | 开 | Name Index / Subject Index |
| `removeBackCover` | 开 | 封底简介 / 作者简介 |
| `keepPreface` | 开 | 保留 Preface / Foreword |
| `keepNomenclature` | 开 | 保留 List of Symbols / Nomenclature / Glossary |
| `removeAcknowledgments` | 关 | 致谢（无语料价值，默认保留） |
| `removeDataAvailability` | 关 | 教材中极少相关 |
| `removeAuthorInfo` | 开 | 书名页作者 / 单位 / 邮箱 / 出版行（元数据另行提取） |
| `normalizeHeadings` | 开 | 章节层级与编号规范化 |
| `restoreChapterNumbers` | 开 | 按本书目录恢复丢失章编号 |
| `insertMissingChapterHeadings` | 开 | 补回完全丢失的章标题（标题/编号来自目录） |
| `dedupeRepeatedBlocks` | 开 | 跨页重复长段落 / 重复图注去重 |
| `removeImages` | 开 | 图片行与 `<details>` OCR 块 |
| `keepFigureCaptions` | 开 | 图注保留原位 |
| `removeTables` | 关 | 表格（默认保留数值数据） |
| `removeFigureRefs` | 关 | 文中图表引用（默认保留） |
| `keepCaptions` | 关 | 图注/表注集中文末（可选，md-clean 旧模式） |
| `referenceMode` | `preserve` | `preserve` / `remove` / `normalize` |
| `removeInTextCitations` | 关 | 删除文中引用（作者-年份信息默认保留） |
| `removeWatermarks` | 开 | DRAFT / PROOF / 页码行 |
| `removePublisherJunk` | 开 | DOI / ISSN / 收稿日期 / 版权页脚等 |

### 4. 元数据与标签 schema

确定性解析优先（书名、作者、编者、版次、出版社、年份、ISBN、DOI、语言）；Crossref 仅在题名高度匹配且类型确为图书类时采用；缺失字段保持空值，**绝不编造**。来源写入 `*_source`：

```json
{
  "_schema": "md-clean-factual/book-tags/v1",
  "document_type": "textbook",
  "document_type_source": "rules:pedagogical",
  "title": "Physics of Climate",
  "title_source": "markdown",
  "authors": ["José P. Peixoto", "Abraham H. Oort"],
  "authors_source": "markdown",
  "publication_year": null,
  "publication_year_source": "not_found",
  "publisher": "",
  "publisher_source": "not_found",
  "isbn": [],
  "isbn_source": "not_found",
  "chapters": [
    {
      "chapter_id": "chapter-1",
      "number": "1",
      "title": "Introduction",
      "start_section": "1.1",
      "end_section": "1.2",
      "kind": "chapter",
      "start_line": 460,
      "end_line": 526,
      "source": "markdown"
    }
  ],
  "chapters_source": "markdown-headings",
  "keywords": [],
  "keywords_source": "not_found",
  "keywords_error": "LLM endpoint is not configured; keywords were not generated"
}
```

- 文档类型：`textbook` / `scientific_monograph` / `edited_volume` / `book_chapter` / `reference_book` / `manual` / `unknown`；规则优先，低置信度时才调用 LLM。
- 章节清单由规范化后的 Markdown 标题确定性生成，不用 LLM 重建。
- 关键词：LLM 基于“书名 + 副题名 + 作者 + 章节大纲 + 前言/导言 + 跨章代表性采样”生成；不发送整本书；缩写格式 `full term (ABBR)`。
- 可选字段：`document_type`、`title`、`subtitle`、`authors`、`editors`、`edition`、`publication_year`、`publication_date`、`publisher`、`place_of_publication`、`isbn`、`doi`、`url`、`language`、`total_pages`、`chapters`、`keywords`、`subject`、`statistics`；只写勾选字段。
- LLM 推断的书目字段（可选）标记为 `llm`，明确区分于 Crossref 验证记录。

### 5. LLM 设置与提示词管理（复用 q-a-factual / qa-r 约定）

- OpenAI 兼容接口：`http://host:port`、`http://host:port/v1`、完整 `/chat/completions` 三种写法自动尝试；内置 DeepSeek / OpenAI / Ollama / llama-server / SiliconFlow / 智谱 / Moonshot / OpenRouter / ModelScope 供应商预设。
- 模型扫描（`GET /models`）、连接测试、温度、max tokens、请求超时。
- Reasoning 模型：读取 `reasoning_content` / `reasoning`；正文为空时回退思考内容；思考等级参数支持 `reasoning_effort`、`thinking.type`、`chat_template_kwargs.enable_thinking`，并可扫描端点实际接受哪些写法（含“疑似被忽略”的 canary 判定）。
- 4 个提示词任务：`keywords`、`documentType`、`subject`、`bibliographic`；每个任务 system + user 可编辑、显示必填/可选占位符、**用当前文档真实数据填充后预览**、一键恢复英文默认。
- 提示词只用于语义任务；章节、目录、索引、参考文献、公式识别全部确定性解析。LLM 失败只记录错误，不中断清洗与确定性元数据输出。

### 6. 项目结构

```text
md-clean-factual/
├── package.json             # 零依赖；npm start / npm test
├── server/
│   ├── index.js             # Web 服务（3213）：单文件 API、目录浏览、异步任务、输出
│   ├── clean.js             # 教材清洗引擎（纯函数；含 annotateMarkdown 高亮标注）
│   ├── structure.js         # 目录/索引/封底/章节层级识别与标题规范化
│   ├── citations.js         # 参考文献识别、按章规范化、引用解析
│   ├── textutil.js          # 数学片段屏蔽与安全收尾
│   ├── meta.js              # 图书元数据、provenance、文档类型、章节、提示词变量
│   ├── llm.js               # OpenAI 兼容客户端、模型/思考等级扫描
│   ├── prompts.js           # 提示词默认值与校验
│   ├── preview.js           # 高亮预览 HTML（KaTeX）
│   └── state.js             # 设置持久化（state.json 运行时生成）
├── scripts/
│   └── selftest.js          # 合成用例 + 本地 mock LLM 协议 + 真实教材样例
├── docs/
│   └── implementation-report.md   # 实施报告、测试报告、验收清单
└── web/
    ├── index.html           # A–F 单文件工作流
    ├── app.js
    ├── i18n.js              # 中文 / English
    └── style.css
```

### 7. 真实样例验证（Physics of Climate）

输入：`/Users/xsc/d/try/Peixoto-and-Oort__Physics of Climate.md`（MinerU 生成，18,060 行）。

本轮实际输出：

```text
/Users/xsc/d/try/Physics of Climate-cleaned/
├── Physics of Climate-processed.md     （1,124,374 字符，保留 84.6%）
├── Physics of Climate-tags.json        （全部 19 个字段的完整 schema）
└── Physics of Climate-preview.html     （被删内容红色高亮 + KaTeX）
```

关键统计：目录 299 条移除；索引 1 个区域移除；封底移除；图片 267、`<details>` OCR 块 197 移除；10 个 HTML 表格转 md；图注 256 条、表注 22 条保留；24 条参考文献保留；7 个跨页重复块 + 1 条重复图注去除；19 章（17 章 + 2 附录）；15 个章编号恢复、4 个完全丢失的章标题补回；公式 `\tag` 578 个与行间公式块 932 个逐一比对无缺失。

`npm test`：**177 passed, 0 failed, 2 skipped**。跳过项为真实外部 LLM API（本机未配置 endpoint / 凭据）；LLM 协议、reasoning 回退、关键词任务链路已用本地 mock 端点验证通过。

### 8. 已知限制

- 目录/章标题恢复依赖本书自身目录；目录缺失时不会编造章标题或编号。
- MinerU 跨页重复仅去除完全一致的长段落/重复图注；行末断词（如 `Tradi-\ntionally`）保留原样，不做词典级去连字符。
- HTML 表格转换是尽力而为：`rowspan`/`colspan` 不展开，合并单元格可能丢失表格结构，但文字与公式尽量保留。
- 参考文献规范化是启发式：本书 MinerU 书目只保留了 A–B 开头的 24 条，因此大量文中作者-年份引用无法解析；未解析引用原样保留，不编造对应关系。
- `<details>` 中的 OCR/flowchart 文本会被移除；仅存在于图片内部的文字无法进入语料（图片本身也不进入语料）。
- Crossref 只接受图书类型且题名高度匹配的记录；本书未找到可采纳记录，因此出版社/年份/ISBN 均为 `not_found`，未使用模型世界知识补造。
- 关键词/主题等 LLM 任务需要配置真实端点；未配置时标签文件记录 `keywords_error`，其余输出照常生成。
- 仅支持单文件；目录/批量模式按需求已删除，不提供兼容入口。

### 9. 与 md-clean 的差异摘要

**删除的期刊功能**：文件夹/期刊/卷/文章目录扫描、MinerU 输出目录发现、待处理/已处理清单、批量处理、文件夹 JSON 导出、文献间检索间隔、文件夹进度 API/UI、期刊作者/单位/通讯作者清理、期刊文章类别（文献/综述/书）、Google Scholar 引用量、SerpAPI、信息文件（下载器 `.txt`）融合。

**新增的教材功能**：目录作为结构信息、按目录恢复章编号/补缺失章标题、索引/封底识别、编号深度优先的章-节-小节层级、章末参考文献保序不合并、分章引用作用域、公式数学区域保护、板书式编号（Figure 1.1 / Table 10.1 / Fig. B.1 / A4.1）、`<details>` OCR 去噪、跨页重复去重、19 字段图书标签 schema、字段级 provenance、文档类型分类、确定性章节清单、图书级关键词采样与提示词任务、reasoning 模型兼容、模型/思考等级扫描。

---

## English

### 1. What it is

`md-clean-factual` is an independent sibling of [`md-clean`](../md-clean) aimed at **textbooks, scientific monographs, academic books and book chapters**, not journal papers. It reuses md-clean's zero-dependency Node web architecture, browser UI, KaTeX highlight preview and self-test harness, while redesigning cleaning, structure recognition, metadata and tag schema for factual scientific books.

Guiding principle: **preserve scientific information first; “clean” second.** Only MinerU extraction artifacts and publisher packaging are removed. Chapters, equations, definitions, tables, numerical data, captions, examples/exercises, glossaries and references are kept by default.

Startup (default port **3213**, alongside md-clean's 3212):

```bash
npm start        # http://localhost:3213
npm test         # synthetic cases + the real Physics of Climate sample

# CLI (no web server)
node scripts/run-file.js "/path/to/book.md" --out /tmp/out          # conservative (default)
node scripts/run-file.js "/path/to/book.md" --out /tmp/out --legacy # legacy deep clean
```

No dependencies and no `npm install`. The original `md-clean` is untouched and still runs independently.

### 2. Single-file workflow (no folder/batch mode)

md-clean's folder mode has been **removed completely** — recursive scans, journal/volume/article layout recognition, MinerU output discovery, pending/processed lists, batch controls, folder-mode JSON export, inter-paper intervals and folder progress APIs/UI are all gone, with no disabled remnants.

The UI has six sections:

| Section | Contents |
|---|---|
| A Input | one `.md` / `.markdown`; server-side graphical browser or the browser-native file picker (imports a copy into `server/inbox/`); file info + validation |
| B Output | independent output directory; defaults to the input's parent; writability check; naming preview; overwrite switch |
| C Cleaning | front/back matter, document structure, figures/tables, equations, references/citations, publisher artifacts |
| D Metadata & tags | 19 selectable fields, chapter list, keywords, Crossref, LLM fallback, tags-only mode |
| E LLM & prompts | provider/endpoint/key/model scan/reasoning level/temperature/max tokens/timeout/connection test; 4 editable system+user prompt tasks with real-document preview and reset |
| F Processing | cleaning preview, async progress, per-step log, output links, open output folder |

Output naming (the downloader prefix `Author__` is stripped):

```text
<output-dir>/
└── Physics of Climate-cleaned/
    ├── Physics of Climate-processed.md      # formatted markdown (nothing removed in conservative mode)
    ├── Physics of Climate-changes.md       # change report (before/after + preservation verdict)
    ├── Physics of Climate-changes.json     # machine-readable change log
    ├── Physics of Climate-tags.json        # book metadata / tags
    └── Physics of Climate-preview.html     # preview (KaTeX)
```

Change categories: `whitespace_normalization` / `paragraph_merge` / `hyphenation_repair` /
`heading_normalization` / `list_formatting` / `table_formatting` / `math_spacing`;
each record carries the original text, the result, the category and the source line
(`automatic: true` means a deterministic rule, not a human review).

Tags-only mode writes just `-tags.json` (deterministic cleaning still runs in memory for chapters/statistics). Existing outputs are never overwritten silently: the server returns 409 with the existing file list and the UI asks for confirmation.

### 3. Textbook cleaning pipeline

```text
structure recognition (TOC / index / back cover / chapters)
  → line-level removals (front matter / images / OCR blocks / tables / captions / watermarks / copyright)
  → heading hierarchy + chapter numbering normalization
  → references (preserve / remove / normalize in place)
  → inline citation and figure/table reference handling (math masked first)
  → page-overlap dedupe → punctuation/whitespace tidy
```

Highlights:

- The **TOC is structural information**: removed from the body by default, but used to restore lost chapter numbers and missing chapter headings. Numbered and page-less TOCs are both supported. Titles/numbers come only from the book's own TOC; nothing is invented.
- **Indexes** (including MinerU cases where the "Name Index"/"Subject Index" headings are lost and only A–Z letter headings remain) and **back-cover blurbs/author bios** are removed by default. Preface/Foreword/List of Symbols/Nomenclature/Glossary are preserved.
- **Hierarchy**: book title H1; chapter/appendix H2; `1.1`/`A1` H3; `1.1.1`/`A4.1` H4; deeper H5. Numbering depth wins over MinerU's flattened/mixed H1/H2 levels. Chapter-end `References`/`Further Reading` become H3 under that chapter; the global bibliography stays H2.
- **Equations**: inline/display LaTeX, `\tag{2.2}`, `(2.1)` numbers and equation references are preserved; all inline rewrites mask `$…$` / `$$…$$` / `\(…\)` / `\[…\]` first. The preview renders them with KaTeX.
- **Figures/tables**: image lines and `<details>` OCR/flowchart blocks are removed by default (image content cannot enter the corpus); captions such as `FIGURE 1.1.` / `Table 10.1` stay in place; tables are kept by default and HTML `<table>` is converted to a Markdown pipe table (rowspan/colspan not expanded).
- **References**: default `preserve`, per chapter, never merged; `remove` deletes reference sections; `normalize` rewrites each section in place as `[ref-N] Surname I (Year) — title/journal/volume/pages` and tags in-text citations as `<span cite="ref-N">` with chapter-scoped resolution; unresolved citations stay untouched.
- **Artifacts**: exact page-overlap duplicate paragraphs and duplicate captions are removed and highlighted in the preview for manual verification.

All options and defaults are listed in the Chinese section above. The default profile is deliberately preservation-first: tables on, captions on, references on, citations on, only images/OCR blocks/TOC/index/back cover/watermarks removed.

### 4. Metadata and tag schema

Deterministic parsing first (title, authors, editors, edition, publisher, year, ISBN, DOI, language); Crossref is adopted only for book-type records with a high title similarity; missing values remain empty and are **never fabricated**. Provenance is written per field as `*_source` (`markdown` / `filename` / `crossref` / `llm` / `not_found`).

The full schema and example are in the Chinese section. Field list: `document_type`, `title`, `subtitle`, `authors`, `editors`, `edition`, `publication_year`, `publication_date`, `publisher`, `place_of_publication`, `isbn`, `doi`, `url`, `language`, `total_pages`, `chapters`, `keywords`, `subject`, `statistics`. Only checked fields are written.

Document types: `textbook`, `scientific_monograph`, `edited_volume`, `book_chapter`, `reference_book`, `manual`, `unknown` (rules first, optional LLM fallback). The chapter list is generated deterministically from normalized headings, not reconstructed by an LLM. Keywords are generated by the LLM from title + subtitle + authors + outline + preface + passages sampled across chapters (never the whole book), with `full term (ABBR)` expansions that do not count toward the keyword limit.

### 5. LLM settings and prompt management (q-a-factual / qa-r conventions)

- OpenAI-compatible endpoints in three forms (`http://host:port`, `…/v1`, full `/chat/completions`) with provider presets (DeepSeek, OpenAI, Ollama, llama-server, SiliconFlow, Zhipu, Moonshot, OpenRouter, ModelScope).
- Model scanning (`GET /models`), connection test, temperature, max tokens and request timeout.
- Reasoning models: reads `reasoning_content` / `reasoning`, falls back to thinking content when the body is empty; reasoning-level probes for `reasoning_effort`, `thinking.type` and `chat_template_kwargs.enable_thinking`, including a canary check for silently ignored families.
- Four prompt tasks (`keywords`, `documentType`, `subject`, `bibliographic`), each with editable system + user text, required/optional placeholder documentation, **preview filled with the actual document**, persistent settings and one-click English default restore.
- LLMs are used only for semantic tasks; structure, TOC, index, references and equations are deterministic. LLM failures are logged and never interrupt deterministic cleaning/metadata.

### 6. Project structure

See the tree in the Chinese section. All modules are plain CommonJS with no third-party dependencies.

### 7. Real-sample validation

Input: `/Users/xsc/d/try/Peixoto-and-Oort__Physics of Climate.md` (18,060 lines, MinerU).

Actual outputs this round:

```text
/Users/xsc/d/try/Physics of Climate-cleaned/
├── Physics of Climate-processed.md     (1,124,374 chars, 84.6% retained)
├── Physics of Climate-tags.json        (full 19-field schema)
└── Physics of Climate-preview.html     (red highlights + KaTeX)
```

Statistics: 299 TOC entries removed; one index region and the back cover removed; 267 images and 197 `<details>` OCR blocks removed; 10 HTML tables converted; 256 figure captions and 22 table captions kept; 24 references kept; 7 duplicate blocks + 1 duplicate caption removed; 19 chapters (17 + 2 appendices); 15 chapter numbers restored and 4 completely missing chapter headings inserted; all 578 `\tag` numbers and all 932 display-math blocks verified identical.

`npm test`: **177 passed, 0 failed, 2 skipped**. The skipped items are real external LLM API calls (no endpoint/credentials configured). LLM protocol, reasoning fallback and the keyword-task chain were verified against a local mock endpoint.

### 8. Known limitations

- TOC/chapter restoration depends on the book's own TOC; without one, no titles or numbers are invented.
- Page-overlap dedupe only removes exact long paragraphs/duplicate captions; line-end hyphenation (`Tradi-\ntionally`) is preserved as-is.
- HTML table conversion is best-effort: rowspan/colspan are not expanded, so merged-cell structure can be lost while text/math is kept.
- Reference normalization is heuristic: this MinerU output only retained 24 A–B entries of the bibliography, so many author-year citations remain unresolved and are kept unchanged rather than guessed.
- OCR/flowchart text inside `<details>` is removed; text that exists only inside figures cannot enter the corpus (images themselves are out of scope).
- Crossref is conservative: no acceptable book record was found for this book, so publisher/year/ISBN remain `not_found` instead of being filled from model world knowledge.
- LLM keyword/subject tasks need a real endpoint; without one the tag file records `keywords_error` and all other outputs are still produced.
- Single-file only; folder/batch mode is intentionally absent.

### 9. Differences from md-clean

**Removed journal features**: folder/journal/volume/article scanning, MinerU output discovery, pending/processed lists, batch processing, folder JSON export, inter-paper intervals, folder progress API/UI, journal author/affiliation/corresponding-author cleanup, journal article category (research/review/book), Google Scholar citation counts, SerpAPI, downloader info-file (`.txt`) fusion.

**New textbook features**: TOC as structural information, TOC-driven chapter-number/heading restoration, index/back-cover detection, numbering-depth chapter/section hierarchy, chapter-end bibliographies preserved in place (never merged), chapter-scoped citation resolution, math-region protection, book numbering patterns (Figure 1.1 / Table 10.1 / Fig. B.1 / A4.1), `<details>` OCR denoising, page-overlap dedupe, 19-field book tag schema with per-field provenance, document-type classification, deterministic chapter metadata, book-level keyword sampling and prompt tasks, reasoning-model compatibility, model/reasoning-level scanning.

---

## License

[MIT](LICENSE)
