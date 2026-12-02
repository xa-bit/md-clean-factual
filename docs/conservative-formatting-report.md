# 保守格式化改造报告（md-clean-factual v2）

> 目标：让 MinerU 导出的 Markdown 读起来像一本正常排版的教科书，**只修排版，不改写、不删减内容**。
> 回归样本：`Peixoto-and-Oort__Physics of Climate.md`（MinerU，1.33 MB）。

---

## 1. 诊断：三份产物的对比

| 指标 | 原始 MinerU | 旧版深度清洗 | 新版保守格式化 |
|---|---:|---:|---:|
| 字符数 | 1,329,832 | 1,124,374（**−15.4%**） | 1,330,350（+0.04%） |
| 行数 | 18,060 | 10,128 | 18,059 |
| 非空行 | 12,209 | 6,269 | 12,208 |
| 标题（H1/H2/H3/H4/H5） | 12 / 365 / – / – / – | 1 / 21 / 94 / 180 / 23 | 1 / 90 / 86 / 177 / 23 |
| 行间公式块 | 936 | 936 | 936 |
| HTML 表格行（`<tr>`） | 200 | **0** | 200 |
| 管道表行 | 3,636 | **537**（−85%） | 3,636 |
| `<details>` OCR / flowchart 块 | 198 | **0** | 198 |
| 图片引用 | 268 | **0** | 268 |
| 列表项 | 54 | 38 | 54 |
| 行内公式 | 3,757 | 3,753 | 3,757 |
| 被改动的源行 | – | 2,867 / 5,727 长行消失 | **299 / 12,209，0 删除**（298 处标题标记 + 1 处断词合并） |

结论很直接：旧版默认逻辑把这本书**删掉了 15.4% 的字符**——198 个 OCR/flowchart 块、268 张图、
3,299 行表格内容、目录、索引与封底。对新任务的验收标准（"不删除内容"）来说，这是不可接受的默认行为；
而保留下来的文字，排版问题（层级混乱、断词被空行切断）一个都没修。

新版对同一份输入：**零删除**，只调整了 298 处标题的 `#` 数量，并合并 1 处被空行切断的断词（`Tradi-` / `tionally`）。
（12,209 个非空源行里，299 行的文本在输出中不再逐字出现：297 行来自标题标记调整——另有 1 处标题调整的旧文本在文末重复出现，
所以不计入"消失"；2 行来自断词合并的两端。没有任何一行被删除。）

---

## 2. 旧输出差在哪里（按任务的问题分类）

1. **内容被删**：`removeTableOfContents` / `removeIndexes` / `removeBackCover` / `removeImages` 默认开启，
   `<details>` 块整体丢弃。这正是"内容改变类操作"，不该出现在默认管线里。
2. **表格被丢**：HTML 单行表（`<table>…</table>` 压在一行）落在 `<details>` 里，随 OCR 块一起被删；
   能转换的也被"HTML→管道表"改写，行列结构丢失 85%。
3. **标题层级不一致**：MinerU 把书名、章、节都标成 `##`（源文件 H2 有 365 个）；
   正文中还有若干章标题是 `#`（如 `# Basic Equations for the Atmosphere and Oceans`），与书名同级。
4. **断词被空行切断**：`… Tradi-` / 空行 / `tionally, …`——这是 MinerU 分页时插入空行造成的，
   不修的话读者会在段中看到一个断开的词。
5. **段落换行**：本文档 MinerU 已按"一段一行"输出，因此段落重建命中极少（仅 1 处）；
   工具仍实现了块级段落重建，用于其它 MinerU 版本（见第 7 节用例 A/B/C）。

---

## 3. 架构

```
server/blocks.js    块级解析：标题 / 段落 / 行间公式 / 表格 / 列表 / 引用 / 代码块 /
                    HTML（<details>、<table>）/ 图片 / 分隔线
server/format.js    Stage 3-4：空白规范化、段落重建、断词修复、标题层级、块间空行
server/validate.js  Stage 5：词元多重集 + 结构计数保真校验（内容丢失即 FAILED）
server/changes.js   变更记录 / Markdown 报告 / JSON 输出
server/clean.js     模式分派：conservative（默认）/ legacy（旧深度清洗）
scripts/run-file.js 命令行单文件清洗（无需启动 Web 服务）
```

处理顺序（全部确定性，零 LLM）：

1. 统一换行 → 2. 块级解析 → 3. 段落重建（块内 + 跨空行的断词/逗号续句）
→ 4. 标题层级按编号深度归一 → 5. 块间恰好一个空行 → 6. 保真校验 → 7. 写变更报告。

### 规则边界

| 类别 | 行为 |
|---|---|
| 安全规范化 | 换行符、行尾空格、块间空行、标题前后空行、块尾空行、文件末尾单换行 |
| 上下文修复 | 段落重建（只在本段内）、断词连字符、标题层级、纯文本大纲的标题提升（仅当全文无 `#` 标题） |
| **不做** | 删除任何块、合并/拆分章节、改写句子、改动公式内容、重排表格、删除图注/索引/目录 |

断词判定是**偏保守的**（任一条证据成立就保留连字符）：

1. 该复合词在文档别处写作 `l-r` → 保留；
2. 拼接后的整词在文档别处出现过 → 判定为断词，合并；
3. 左侧是已知复合前缀（air / large / time / east …）→ 保留；
4. 左侧本身是独立词（land / read / work …）→ 保留；
5. 其余情况（`Tradi-`、`exter-`、`Switzer-`）→ 合并。

判定不了就保留原样——**宁可留一个连字符，也不猜错一个词**。

---

## 4. 本机真实回归（Physics of Climate）

- 输入 1,329,832 字符 / 18,060 行 → 输出 1,330,350 字符 / 18,059 行
- 变更：`heading_normalization` 298 处、`hyphenation_repair` 1 处
- 保真校验：**通过**（220,972 → 220,971 词元，差值恰为 1 处断词合并；结构块零减少）
- 幂等：`clean(clean(x)) === clean(x)`，二次清洗 0 变更
- 耗时：274 ms

---

## 5. 前后对比（15 组，均取自真实文档或验收用例）

### 5.1 书名提升为唯一 H1

```
修改前: ## PHYSICS OF CLIMATE
修改后: #  PHYSICS OF CLIMATE
```

### 5.2 节标题降为 H3

```
修改前: ## 1.1 SCOPE AND BACKGROUND
修改后: ### 1.1 SCOPE AND BACKGROUND
```

### 5.3 小节标题降为 H4

```
修改前: ## 2.2.1 State of a system, extensive and intensive properties
修改后: #### 2.2.1 State of a system, extensive and intensive properties
```

### 5.4 无编号章不再与书名同级

```
修改前: # Basic Equations for the Atmosphere and Oceans
修改后: ## Basic Equations for the Atmosphere and Oceans
```

### 5.5 前置内容标题保持在章级

```
修改前: # List of Symbols and Definitions
修改后: ## List of Symbols and Definitions
```

### 5.6 断词修复（跨空行）

```
修改前: … which affect the large-scale behavior of the atmosphere. Tradi-
        ［空行］
        tionally, the most important elements of the climate are considered to be …
修改后: … which affect the large-scale behavior of the atmosphere. Traditionally, the most important elements of the climate are considered to be …
```

### 5.7 目录条目原样保留（不再删除）

```
保留: ## 1. Introduction 1
      1.1 Scope and background 1
      1.2 Layout of the book 4
```

### 5.8 索引保留

```
保留: ## Name Index 509
      ## Subject Index 513
```

### 5.9 HTML 符号表保留（旧版整块删除）

```
保留: <table><tr><td rowspan="2"> $a_{\lambda}$ </td><td>absorptivity for radiation …</td></tr>…</table>
```

### 5.10 MinerU `<details>` flowchart 保留

```
保留: <details>
      <summary>flowchart</summary>
      ```mermaid
      graph TD …
      ```
      </details>
```

### 5.11 图注保留原位

```
保留: FIGURE 1.1. Schematic diagram showing the scope of the book.
```

### 5.12 行间公式逐字不动

```
保留: $$
      \frac {d \mathbf {c} _ {\mathrm{A}}}{d t} = \frac {d \mathbf {c}}{d t} + 2 \Omega \times \mathbf {c} + \Omega \times (\Omega \times \mathbf {r} _ {\mathrm{r}}).
      $$
```

### 5.13 行内公式不动

```
保留: … the latitude circle ( $|r|=R\cos\phi$ ), and it can also be written …
```

### 5.14 管道表原样保留

```
保留: | $F_{rad}^{sfc}$ | downward radiation flux at surface |
```

### 5.15 PDF 截断行不臆造补全

```
修改前: … namely, solar radiation and the action of gravity. Among these exter-
修改后: … namely, solar radiation and the action of gravity. Among these exter-
        （原文这里就断了；只报告为"疑似截断"，绝不猜测补词）
```

### 合成验收用例

| 用例 | 输入 | 输出 |
|---|---|---|
| A 段落重建 | `The atmosphere is a thermo-` / `dynamic system that interacts` / `with the ocean.` | `The atmosphere is a thermodynamic system that interacts with the ocean.` |
| B 复合词 | `The large-` / `scale circulation affects air-sea interactions.` | `The large-scale circulation affects air-sea interactions.` |
| C 独立段落 | 两段之间有空行 | 仍是两段（不合并） |
| D 标题层级 | `1. INTRODUCTION` / `1.1 Background` … | `# 1. INTRODUCTION` / `## 1.1 Background` … |

---

## 6. 保真校验与幂等

校验器（`server/validate.js`）做两件事：

1. **词元多重集**：把原文与输出的所有字母/数字词元去空白后比较；断词修复按记录（left + right → joined）
   扣除后再比。任何未记录的缺失 → `FAILED`。
2. **结构计数**：行间公式块、`<tr>`、`<details>`、标题、图片、代码围栏、列表项——只允许持平或增加。

本次真实文档：通过（0 缺失、0 结构减少）。

幂等：`formatMarkdown(formatMarkdown(x)) === formatMarkdown(x)`，二次运行 0 变更。

---

## 7. 测试

`npm test` → **197 passed, 0 failed, 2 skipped**（跳过项为需要外部 LLM 端点的用例）。

新增覆盖：保守模式用例 A–I、保真校验器（人为删词必须被判失败）、变更报告生成与分类计数一致性、
真实文档零删除与幂等。

---

## 8. 已知限制

1. **段落重建能力受输入形态限制**：本书 MinerU 已经是"一段一行"，因此只命中 1 处；
   真正的多行折行文档（用例 A/B）已验证可用。
2. **纯文本大纲的标题提升只在全文没有任何 `#` 标题时启用**，避免把目录条目误判成标题。
3. **目录与正文标题同为章级**：保守模式不删除目录，因此目录条目与正文章标题都可能是 H2；
   两者文字相同但位置不同，未做合并或去重（合并属于内容改写）。
4. **断词判定依赖文档自身的词汇表**：极短文档或生僻词可能判为"保留"，此时宁可不动。
5. **HTML 表格不转管道表**：保守模式保留原始 HTML（管道表也一样原样保留），
   因为转换会丢 `rowspan`/`colspan`；需要人读时由 Markdown 渲染器处理。
6. **6 处 PDF 截断行**（行尾断词但原文没有后续）只报告、不补全。

---

## 9. 复现

```bash
# Web 界面（默认即保守模式）
npm start                      # http://localhost:3213

# 命令行
node scripts/run-file.js "/path/to/book.md" --out /tmp/out
# 旧版深度清洗（仅用于对照）
node scripts/run-file.js "/path/to/book.md" --out /tmp/out --legacy
```

产物：

```
<out>/<stem>-cleaned/
├── <stem>-processed.md     格式化后的 Markdown
├── <stem>-changes.md       变更报告（逐条前后对比 + 保真结论）
├── <stem>-changes.json     变更记录（机器可读）
├── <stem>-preview.html     预览（KaTeX 渲染）
├── <stem>-tags.json        图书元数据 / 标签
```
