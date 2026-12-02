"use strict";

/**
 * md-clean-factual self-test: node scripts/selftest.js (npm test)
 *
 * 覆盖：
 * - 教材结构：目录 / 前置内容 / 章层级 / 附录 / 索引 / 封底 / 跨页重复
 * - 科学内容保护：公式与 \tag 编号、图注、表格、参考文献、作者-年份引用
 * - 标题层级：H1/H2 混用、1 / 1.1 / 1.1.1、A1 / A4.1、缺章标题恢复
 * - 参考文献：保留 / 删除 / 原位规范化（分章不合并）
 * - 元数据：书名、作者、年份、ISBN 校验、出版社、版次、文档类型、provenance
 * - 提示词与 LLM 解析（不发起真实 API 调用；无凭据时明确输出 skipped）
 * - 真实 MinerU 教材样例（Physics of Climate）全流程检查
 */

const fs = require("fs");
const path = require("path");

const clean = require("../server/clean");
/** 旧版深度清洗（移除目录/索引/图片等）：显式走 legacy 模式 */
const legacyClean = (md, opts = {}) => clean.cleanMarkdown(md, { ...opts, mode: "legacy" });
const structure = require("../server/structure");
const citations = require("../server/citations");
const meta = require("../server/meta");
const prompts = require("../server/prompts");
const llm = require("../server/llm");
const preview = require("../server/preview");
const state = require("../server/state");
const serverExports = require("../server/index");

let passed = 0;
let failed = 0;
let skipped = 0;

function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log("  ✔ " + name);
  } else {
    failed++;
    console.log("  ✗ " + name + (extra ? "\n    " + String(extra).slice(0, 700) : ""));
  }
}

function skip(name, reason) {
  skipped++;
  console.log("  ○ SKIP " + name + (reason ? " — " + reason : ""));
}

function count(s, re) {
  return (String(s || "").match(re) || []).length;
}

// ---------------------------------------------------------------------------
// 合成教材样例
// ---------------------------------------------------------------------------

const BOOK = `# Principles of Atmospheric Science

Alice B. Turner and Chen D. Wu

## Contents
1. Introduction 1
1.1 Scope 1
2. Radiation 10
2.1 Solar radiation 10
3. Dynamics 25
3.1 Equations of motion 25
4. Data 40
4.1 Observations 40
5. Energetics 50
5.1 Energy balance 50
6. Summary 60
6.1 Outlook 60
Appendix A: Derivations 70
References 75

# 1. Introduction

The climate system is a complex physical system (Smith, 1990). It is studied with observations [1].

## 1.1 Scope

This book covers the physics of climate. See Eq. (1.1), Fig. 1.1 and Table 1.1.

$$
E = mc^2 \\tag{1.1}
$$

FIGURE 1.1. Schematic of the climate system.

TABLE • 1.1. Physical constants.

| Constant | Value |
| --- | --- |
| c | 3e8 |

### References

- Smith, J., 1990: "Climate." J. Climate 1, 1-10.

# 2. Radiation

Solar radiation drives the climate system.

## 2.1 Solar radiation

Planck's law describes blackbody radiation.

$$
B_\\lambda = \\frac{2hc^2}{\\lambda^5} \\frac{1}{e^{hc/\\lambda kT}-1} \\tag{2.1}
$$

## References

- Planck, M., 1901: "On the law of distribution." Ann. Phys. 4, 553-563.

# 3. Dynamics

The equations of motion are derived here.

# Appendix A: Derivations

## A1. INTRODUCTION

Derivation details.

## A4.1 Linear quantities

Linear algebra details.
`;

console.log("== 合成教材：结构识别与清洗 ==");
const book = legacyClean(BOOK, {});
const bt = book.text;

check("题名提取", book.title === "Principles of Atmospheric Science", book.title);
check("保留 H1 书名", bt.startsWith("# Principles of Atmospheric Science"), bt.slice(0, 80));
check("目录被移除（无点线页码）", !/\.\.\.\./.test(bt) && !/^## Contents/m.test(bt), bt.slice(0, 200));
check("目录条目数统计", book.stats.tocRemoved === 1 && book.stats.tocEntries >= 12, JSON.stringify(book.stats));
check("作者行在正文中移除", !bt.includes("Alice B. Turner") && !bt.includes("Chen D. Wu"));
check("章节 H2（原 H1 章标题修正）", /^## 1\. Introduction$/m.test(bt), bt.match(/^#{1,4} .*/gm));
check("节 H3（1.1）", /^### 1\.1 Scope$/m.test(bt));
check("章末参考文献保留且降为 H3", count(bt, /^### References$/gm) === 2 && !/^## References$/m.test(bt), bt.match(/^#{2,3} References$/gm));
check("章节之间保持顺序", bt.indexOf("## 1. Introduction") < bt.indexOf("## 2. Radiation") && bt.indexOf("## 2. Radiation") < bt.indexOf("## 3. Dynamics"));
check("附录 A 标题规范", /^## Appendix A\. Derivations$/m.test(bt), bt.match(/^#{1,3} Appendix.*/gm));
check("附录 A1 节 H3", /^### A1\. INTRODUCTION$/m.test(bt));
check("附录 A4.1 小节 H4", /^#### A4\.1 Linear quantities$/m.test(bt));
check("公式保持不变（\\tag 1.1）", bt.includes("E = mc^2 \\tag{1.1}"));
check("公式保持不变（\\tag 2.1）", bt.includes("B_\\lambda = \\frac{2hc^2}{\\lambda^5}"));
check("图注保留（Figure 1.1）", bt.includes("FIGURE 1.1. Schematic of the climate system."));
check("表注保留（TABLE 1.1）", bt.includes("TABLE • 1.1. Physical constants."));
check("表格内容保留", bt.includes("| Constant | Value |") && bt.includes("| c | 3e8 |"));
check("作者-年份引用保留", bt.includes("(Smith, 1990)"));
check("数字引用保留", bt.includes("[1]"));
check("参考文献条目保留", bt.includes("Smith, J., 1990"));
check("不伪造 Abstract", !/^#{1,6}\s+Abstract\b/im.test(bt));
check("章清单数量", (book.chapters || []).length === 4, JSON.stringify((book.chapters || []).map((c) => c.number)));
check("章清单 start/end section", book.chapters[0].start_section === "1.1" && book.chapters[0].end_section === "1.1", JSON.stringify(book.chapters[0]));

// 单选项
const noTable = legacyClean(BOOK, { removeTables: true });
check("removeTables: 表格与表注被移除", !noTable.text.includes("| Constant |") && !noTable.text.includes("TABLE • 1.1"));
check("removeTables: 表注引用也移除", !noTable.text.includes("Table 1.1"));
const noCap = legacyClean(BOOK, { keepFigureCaptions: false });
check("keepFigureCaptions=false: 图注移除", !noCap.text.includes("FIGURE 1.1.") && noCap.stats.captions === 1);
const noRefs = legacyClean(BOOK, { referenceMode: "remove" });
check("referenceMode=remove: 参考文献移除", !noRefs.text.includes("Smith, J., 1990") && !/^#{2,3} References$/m.test(noRefs.text));
check("referenceMode=remove: 正文引用默认保留", noRefs.text.includes("(Smith, 1990)"));
const noCite = legacyClean(BOOK, { removeInTextCitations: true });
check("removeInTextCitations: 括号引用移除", !noCite.text.includes("(Smith, 1990)"));
check("removeInTextCitations: 参考文献条目保留", noCite.text.includes("Smith, J., 1990"));

// 无页码目录兜底（MinerU 丢失页码）
const NOPAGE_TOC = `# Page-less Contents Book

Jane Doe

## Contents
1. Introduction
1.1 Scope
2. Radiation
2.1 Solar radiation
3. Dynamics
4. Data
5. Summary
6. Appendix A: Notes
References

# 1. Introduction

Text of the introduction.

## 1.1 Scope

Scope text.

# 2. Radiation

Radiation text.
`;
const np = legacyClean(NOPAGE_TOC, {});
check("无页码目录被识别并移除", !np.text.includes("## Contents") && !np.text.includes("1.1 Scope\n2. Radiation"), np.text.slice(0, 200));
check("无页码目录不吞掉正文首章", /^## 1\. Introduction$/m.test(np.text) && np.text.includes("Text of the introduction."), np.text.slice(0, 220));

// 目录不被正文吞掉（回归）
check("目录检测在正文首章前结束", (() => {
  const a = structure.analyzeStructure(BOOK.split("\n"));
  return a.toc && a.toc.end < BOOK.split("\n").findIndex((l) => l === "# 1. Introduction");
})(), JSON.stringify(structure.analyzeStructure(BOOK.split("\n")).toc && { start: structure.analyzeStructure(BOOK.split("\n")).toc.start, end: structure.analyzeStructure(BOOK.split("\n")).toc.end }));

// ---------------------------------------------------------------------------
// 前置内容 / 命名法 / 致谢
// ---------------------------------------------------------------------------

const FRONT = `# Physics of the Ocean

Jane Doe

## Preface

This book explains the ocean as a physical system.

## Acknowledgments

We thank the reviewers.

# List of Symbols

| Symbol | Meaning |
| --- | --- |
| T | temperature |
| S | salinity |

## Example of Nomenclature

The symbols are listed above.

# 1. Introduction

The ocean is a complex system.

## 1.1 Scope

Scope text.
`;

console.log("\n== 前置内容 / 命名法 ==");
const front = legacyClean(FRONT, {});
check("Preface 默认保留", front.text.includes("## Preface") && front.text.includes("This book explains the ocean"));
check("List of Symbols 默认保留", front.text.includes("## List of Symbols") && front.text.includes("| T | temperature |"));
check("Nomenclature 子标题降为 H3", /^### Example of Nomenclature$/m.test(front.text), front.text.match(/^#{1,4} .*/gm));
check("章标题补回", /^## 1\. Introduction$/m.test(front.text));
check("未删除致谢（默认保留）", front.text.includes("We thank the reviewers"));
const frontNoAck = legacyClean(FRONT, { removeAcknowledgments: true });
check("removeAcknowledgments 生效", !frontNoAck.text.includes("We thank the reviewers"));
const frontNoNom = legacyClean(FRONT, { keepNomenclature: false });
check("keepNomenclature=false 移除命名法", !frontNoNom.text.includes("List of Symbols") && !frontNoNom.text.includes("| T | temperature |"));
check("keepNomenclature=false 不影响正文", frontNoNom.text.includes("The ocean is a complex system."));

// ---------------------------------------------------------------------------
// 分章参考文献 + 规范化（不合并）
// ---------------------------------------------------------------------------

const CHAPTER_REFS = `# A Book of Climate

Jane Doe

## Contents
1. Introduction 1
2. Data 9
3. Methods 20
4. Results 30
5. Discussion 40
6. Conclusions 50
Appendix A: Notes 60
References 70

# 1. Introduction

The climate system (Smith, 1990) is complex.

### References

- Smith, J., 1990: "Climate." J. Climate 1, 1-10.
- Doe, A., 1995: "Data." Tellus 2, 20-30.

# 2. Data

Data were used [1]. See (Doe, 1995).

### References

- Doe, A., 1995: "Data." Tellus 2, 20-30.
`;

console.log("\n== 分章参考文献与规范化 ==");
const cr = legacyClean(CHAPTER_REFS, {});
check("保留两个章末参考文献章节", count(cr.text, /^### References$/gm) === 2, cr.text.match(/^#{1,4} References$/gm));
check("不同章书目未被合并", cr.text.indexOf("Smith, J., 1990") < cr.text.indexOf("## 2. Data") && cr.text.indexOf("## 2. Data") < cr.text.lastIndexOf("Doe, A., 1995"));
const crNorm = legacyClean(CHAPTER_REFS, { referenceMode: "normalize" });
check("规范化：两个文末列表仍在原位", count(crNorm.text, /^### References$/gm) === 2);
check("规范化：按章作用域生成 ref id", crNorm.text.includes('cite="ref-1-1"') && crNorm.text.includes('cite="ref-2-1"'), crNorm.text.match(/cite="[^"]+"/g));
check("规范化：条目统一格式", crNorm.text.includes('[ref-1-1] Smith J (1990) — "Climate." J. Climate 1, 1-10.'));
check("规范化：无法解析的数字引用原样保留", crNorm.text.includes("[1]"));
check("规范化：author-year 引用被标注", crNorm.text.includes('<span cite="ref-2-1">Doe A (1995)</span>'));

// ---------------------------------------------------------------------------
// MinerU 伪影与跨页重复
// ---------------------------------------------------------------------------

const ARTIFACTS = `# A Book of Climate

Jane Doe

## Contents
1. Introduction 1
2. Data 2
3. Methods 3
4. Results 4
5. Discussion 5
6. Conclusions 6
7. Appendix 7
8. References 8

# 1. Introduction

This is a long scientific paragraph that defines the climate system and explains that the atmosphere, ocean, and cryosphere interact through fluxes of mass, energy, and momentum over many time scales. It is important for factual question answering and must not be removed from the corpus.

![](images/fig1.jpg)

<details>
<summary>text_image</summary>

OCR junk from a figure
</details>

This is a long scientific paragraph that defines the climate system and explains that the atmosphere, ocean, and cryosphere interact through fluxes of mass, energy, and momentum over many time scales. It is important for factual question answering and must not be removed from the corpus.

## DRAFT

## 2. Data

Data text.

## Name Index

## A

Abramopoulos, F., 236

## B

Bacastow, R. B., 435

## C

Cane, M. A., 475

## D

Doe, A., 10

## E

Eady, E. T., 337

## F

Flohn, H., 12

## PHYSICS OF CLIMATE

Recent climatic studies have generated a maelstrom of political controversy. This book is ideal for graduate students.
`;

console.log("\n== MinerU 伪影与跨页重复 ==");
const art = legacyClean(ARTIFACTS, {});
check("图片行移除", !art.text.includes("images/fig1.jpg") && art.stats.images >= 1);
check("<details> OCR 块移除", !art.text.includes("OCR junk") && art.stats.detailBlocks === 1);
check("DRAFT 水印移除", !art.text.includes("DRAFT") && art.stats.watermarkLines >= 1);
check("索引移除", !art.text.includes("Name Index") && !art.text.includes("Abramopoulos"));
check("封底简介移除", !art.text.includes("Recent climatic studies"));
check("跨页重复段落去重", art.text.split("This is a long scientific paragraph").length - 1 === 1, art.stats.duplicateBlocks);
check("科学正文保留", art.text.includes("fluxes of mass, energy, and momentum"));

// 畸形 Markdown：未闭合的 <details> / <table> 不得吞掉后续正文
const MALFORMED = `# Malformed Book

<details>
OCR junk

# Real Chapter

Body text that must survive.

<table><tr><td>half a table
`;
const mal = legacyClean(MALFORMED, {});
check("未闭合 <details> 不吞正文", mal.text.includes("Body text that must survive") && mal.text.includes("# Real Chapter"), mal.text);
check("未闭合 HTML 表格不删除正文", mal.text.includes("half a table") && mal.text.includes("Real Chapter"));
check("畸形块计数", mal.stats.malformedBlocks >= 2, mal.stats.malformedBlocks);

// ---------------------------------------------------------------------------
// 元数据
// ---------------------------------------------------------------------------

const META_BOOK = `# A Textbook of Climate Physics

Jane Q. Scientist and John R. Doe

Copyright © 2014 by Example Press

ISBN 978-0-306-40615-7

First published 2014

Second edition

Published by Example Press

## Preface

This textbook is written for graduate students and includes exercises and worked examples.

## Contents
1. Introduction 1
2. Radiation 10
3. Dynamics 20
4. Data 30
5. Summary 40
6. Appendix 50
7. References 60

# 1. Introduction

The climate system is studied here.

# 2. Radiation

Radiation text.
`;

async function metadataTests() {
  console.log("\n== 元数据与 provenance ==");
  const cleaned = legacyClean(META_BOOK, {});
  const settings = state.sanitizeSettings({
    tags: { useCrossref: false, useLlmDocType: false, useLlmBibliographic: false, fields: { keywords: false } },
  });
  const r = await meta.buildBookMetadata({ md: META_BOOK, cleanResult: cleaned, filePath: "/tmp/A Textbook of Climate Physics.md", settings, log: () => {} });
  check("书名", r.fields.title === "A Textbook of Climate Physics", r.fields.title);
  check("作者解析", JSON.stringify(r.fields.authors) === JSON.stringify(["Jane Q. Scientist", "John R. Doe"]), JSON.stringify(r.fields.authors));
  check("出版年（版权行）", r.fields.publication_year === 2014, r.fields.publication_year);
  check("ISBN 校验通过", JSON.stringify(r.fields.isbn) === JSON.stringify(["9780306406157"]), JSON.stringify(r.fields.isbn));
  check("出版社", r.fields.publisher === "Example Press", r.fields.publisher);
  check("版次", /second edition/i.test(r.fields.edition), r.fields.edition);
  check("语言", r.fields.language === "en");
  check("provenance: title markdown", r.provenance.title === "markdown");
  check("provenance: year markdown", r.provenance.publication_year === "markdown");
  check("provenance: isbn markdown", r.provenance.isbn === "markdown");
  check("文档类型 textbook", r.document_type.document_type === "textbook", JSON.stringify(r.document_type));
  check("章节清单来自标题", r.chapters.length >= 2 && r.chapters[0].number === "1", JSON.stringify(r.chapters.map((c) => c.number)));

  const noMeta = await meta.buildBookMetadata({
    md: "# A Book Without Imprint\n\nJane Doe\n\n## 1. Introduction\n\nText.\n",
    cleanResult: legacyClean("# A Book Without Imprint\n\nJane Doe\n\n## 1. Introduction\n\nText.\n", {}),
    filePath: "/tmp/no-imprint.md",
    settings,
    log: () => {},
  });
  check("缺失出版社不编造", noMeta.fields.publisher === "" && noMeta.provenance.publisher === "not_found");
  check("缺失年份不编造", noMeta.fields.publication_year === null && noMeta.provenance.publication_year === "not_found");
  check("缺失 ISBN 不编造", Array.isArray(noMeta.fields.isbn) && noMeta.fields.isbn.length === 0);
  check("缺失 DOI 不编造", noMeta.fields.doi === "" && noMeta.provenance.doi === "not_found");

  check("ISBN 校验函数拒绝错误校验位", meta.validIsbn("9780306406158") === false);
  check("ISBN 校验函数接受合法 ISBN-13", meta.validIsbn("978-0-306-40615-7") === true);
  check("文档类型：教材", meta.classifyDocument({ title: "A Textbook of Climate", md: "exercises and worked examples for graduate students", chapters: [1, 2, 3] }).document_type === "textbook");
  check("文档类型：专著", meta.classifyDocument({ title: "A Research Monograph on Waves", md: "This monograph reports new research.", chapters: [1, 2, 3, 4, 5, 6] }).document_type === "scientific_monograph");
  check("文档类型：工具书", meta.classifyDocument({ title: "Handbook of Ocean Physics", md: "", chapters: [] }).document_type === "reference_book");
  check("文档类型：手册", meta.classifyDocument({ title: "User Manual for the Model", md: "", chapters: [] }).document_type === "manual");
  check("文档类型：编著", meta.classifyDocument({ title: "Ocean Physics", md: "Editors: A. Smith and B. Doe", chapters: [] }).document_type === "edited_volume");
  check("文档类型：章节", meta.classifyDocument({ title: "Chapter 3: Waves", md: "", chapters: [] }).document_type === "book_chapter");
  check("文档类型：未知", meta.classifyDocument({ title: "Notes", md: "short note", chapters: [] }).document_type === "unknown");
}

// ---------------------------------------------------------------------------
// 提示词 / LLM 解析
// ---------------------------------------------------------------------------

function promptTests() {
  console.log("\n== 提示词管理与 LLM 响应解析 ==");
  check("默认提示词为英文", /^You are a scientific terminology specialist/.test(prompts.DEFAULT_PROMPTS.keywords.system));
  check("关键词模板含必填占位符", prompts.validatePrompt("keywords", prompts.DEFAULT_PROMPTS.keywords).ok);
  check("缺少占位符可被检测", prompts.missingPlaceholders("Title: {title}", "keywords").includes("{num}"));
  const filled = prompts.fillTemplate('{"subject": "x"} {num} {title}', { num: 5, title: "T" });
  check("填充保留 JSON 花括号", filled === '{"subject": "x"} 5 T', filled);
  const reset = prompts.resetPrompt("keywords");
  reset.user = "changed";
  check("恢复默认返回副本", prompts.DEFAULT_PROMPTS.keywords.user !== "changed");
  check("未知任务报错", prompts.validatePrompt("nope", {}).ok === false);

  check("JSON 提取（围栏）", meta.parseJsonLoose('```json\n{"a":1}\n```').a === 1);
  check("JSON 提取（前后杂讯）", meta.parseJsonLoose('Result: {"a":2} done').a === 2);
  check("JSON 提取（数组）", Array.isArray(meta.parseJsonLoose('["a","b"]')));
  const kw = meta.parseKeywordList('["potential vorticity (PV)", "a very long sentence that should not be a keyword because it is far too long to be useful", "PV", "ocean heat transport"]', 5);
  check("关键词解析、去重与过滤", kw.length === 3 && kw[0].includes("potential vorticity"), JSON.stringify(kw));

  check("LLM content 提取", llm.extractContent({ choices: [{ message: { content: "answer" } }] }) === "answer");
  check("LLM reasoning 回退", llm.extractContent({ choices: [{ message: { content: "", reasoning_content: "thinking" } }] }) === "thinking");
  check("LLM reasoning 字段", llm.extractReasoning({ choices: [{ message: { reasoning: "why" } }] }) === "why");
  check("LLM finish_reason", llm.extractFinishReason({ choices: [{ finish_reason: "length" }] }) === "length");
  check("LLM usage", llm.extractUsage({ usage: { prompt_tokens: 3, completion_tokens: 4 } }).totalTokens === 7);
  const urls = llm.chatUrls("http://localhost:8080");
  check("endpoint 根路径补 /chat/completions 与 /v1", urls[0] === "http://localhost:8080/chat/completions" && urls[1] === "http://localhost:8080/v1/chat/completions", JSON.stringify(urls));
  check("endpoint /v1 不重复追加", llm.chatUrls("http://localhost:8080/v1").length === 1);
  check("模型列表解析（data）", JSON.stringify(llm.parseModelList({ data: [{ id: "a" }, { id: "b" }] })) === '["a","b"]');
  check("模型列表解析（裸数组）", JSON.stringify(llm.parseModelList(["x", "y"])) === '["x","y"]');
  check("prompt 变量含真实书目信息", (() => {
    const vars = meta.buildPromptVars({ md: META_BOOK, cleanResult: legacyClean(META_BOOK, {}), title: "A Textbook of Climate Physics" }, "keywords", { keywordCount: 6 });
    return vars.title.includes("Textbook") && vars.num === "6" && vars.headings.includes("Introduction");
  })());
  skip("真实 LLM API 调用（关键词 / 类型 / 主题）", "no endpoint or credentials configured in this test run");
}

// ---------------------------------------------------------------------------
// 预览高亮
// ---------------------------------------------------------------------------

function previewTests() {
  console.log("\n== 高亮预览 ==");
  const ann = clean.annotateMarkdown(BOOK, { mode: "legacy" });
  const stripped = ann.text.split(clean.RM_OPEN).join("").split(clean.RM_CLOSE).join("");
  check("标注模式无损（去标记 = 原文）", stripped === BOOK);
  check("标注模式标记配对", ann.text.split(clean.RM_OPEN).length === ann.text.split(clean.RM_CLOSE).length);
  check("目录行被标记删除", ann.text.includes(clean.RM_OPEN + "1. Introduction 1" + clean.RM_CLOSE));
  const html = preview.renderPreviewHtml({ annotated: ann.text, title: ann.title, stats: ann.stats, sourcePath: "/tmp/book.md", mode: "legacy" });
  check("预览 HTML 无内部标记", !html.includes(clean.RM_OPEN) && !html.includes(clean.RM_CLOSE));
  check("预览 HTML 含红色高亮", html.includes('<mark class="rm">') || html.includes('class="rm-block"'));
  check("预览 HTML 为英文界面", html.includes("Cleaning summary") && html.includes("Source file:") && !html.includes("清洗统计"));
  check("预览内嵌 KaTeX", html.includes("katex.min.js") && html.includes("renderMathInElement"));
  check("预览保留正文", html.includes("The climate system is a complex physical system"));
}

// ---------------------------------------------------------------------------
// 输出命名与标签 JSON
// ---------------------------------------------------------------------------

function outputContractTests() {
  console.log("\n== 输出命名与标签 JSON ==");
  check("去除下载器前缀的作者名", serverExports.deriveOutputStem("/tmp/Peixoto-and-Oort__Physics of Climate.md") === "Physics of Climate");
  check("普通文件名保持", serverExports.deriveOutputStem("/tmp/My Book.md") === "My Book");
  const paths = serverExports.outputPaths("/tmp/out", "Physics of Climate");
  check("输出文件夹命名", paths.dir === "/tmp/out/Physics of Climate-cleaned");
  check("processed 命名", paths.processed.endsWith("Physics of Climate-processed.md"));
  check("tags 命名", paths.tags.endsWith("Physics of Climate-tags.json"));
  check("preview 命名", paths.preview.endsWith("Physics of Climate-preview.html"));
}

// ---------------------------------------------------------------------------
// LLM 协议测试（本地 mock，不访问外网）
// ---------------------------------------------------------------------------

async function llmProtocolTests() {
  console.log("\n== LLM 协议（本地 mock 端点） ==");
  const http = require("http");
  const requests = [];
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      requests.push({ url: req.url, body });
      const send = (obj, code) => {
        res.writeHead(code || 200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (/\/models$/.test(req.url)) return send({ data: [{ id: "mock-model" }, { id: "mock-model-2" }] });
      if (/\/chat\/completions$/.test(req.url)) {
        const user = (body.messages || []).map((m) => m.content).join("\n");
        if (/Reply with exactly/i.test(user)) {
          return send({ choices: [{ message: { content: "OK" } }], usage: { prompt_tokens: 4, completion_tokens: 1 } });
        }
        if (/Extract exactly/i.test(user)) {
          return send({
            choices: [{ message: { content: '{"keywords": ["climate physics", "atmospheric radiation", "ocean heat transport", "entropy budget"]}' } }],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          });
        }
        if (/document type/i.test(user)) {
          return send({ choices: [{ message: { content: '{"document_type":"textbook","confidence":0.8,"evidence":["mock"]}' } }] });
        }
        // reasoning 模型：正文为空，思考内容单独返回
        return send({ choices: [{ message: { content: "", reasoning_content: "MOCK_REASONING" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } });
      }
      return send({ error: "not found" }, 404);
    });
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  const port = mock.address().port;
  const base = `http://127.0.0.1:${port}/v1`;
  const cfg = { endpoint: base, modelId: "mock-model", temperature: 0.2, maxTokens: 512, timeoutMs: 10000 };

  try {
    const models = await llm.listModels(cfg);
    check("mock /models 列表解析", models.ok && models.models.includes("mock-model"), JSON.stringify(models));
    const okTest = await llm.testModel(cfg);
    check("mock 连接测试", okTest.ok, JSON.stringify(okTest));
    const reasoning = await llm.chatCompletion(cfg, { user: "hello" });
    check("mock reasoning 模型正文回退", reasoning === "MOCK_REASONING", reasoning);
    const scan = await llm.scanReasoningLevels(cfg);
    check("mock 思考等级扫描（8 个候选）", scan.ok && scan.levels.length === 8, JSON.stringify({ ok: scan.ok, detail: scan.detail }));

    const settings = state.sanitizeSettings({
      tags: { useCrossref: false, useLlmDocType: false, useLlmBibliographic: false, fields: { keywords: true } },
      llm: { endpoint: base, modelId: "mock-model", apiKey: "", temperature: 0.2, maxTokens: 512, timeoutMs: 10000, tasks: { keywords: true, documentType: false, subject: false, bibliographic: false } },
    });
    const cleaned = legacyClean(META_BOOK, {});
    const kb = await meta.buildBookMetadata({ md: META_BOOK, cleanResult: cleaned, filePath: "/tmp/A Textbook of Climate Physics.md", settings, log: () => {} });
    check("mock 关键词任务完整链路", kb.keywords.source === "llm" && kb.keywords.keywords.length === 4, JSON.stringify(kb.keywords));
    check("mock 关键词使用实际文档提示词", kb.keywords.prompt && kb.keywords.prompt.user.includes("A Textbook of Climate Physics"), kb.keywords.prompt && kb.keywords.prompt.user.slice(0, 200));
    check("mock 请求确实发往 /v1/chat/completions", requests.some((r) => r.url === "/v1/chat/completions"));
    check("mock 请求体包含 model / temperature / max_tokens", requests.some((r) => r.body.model === "mock-model" && typeof r.body.temperature === "number" && typeof r.body.max_tokens === "number"));
  } finally {
    await new Promise((resolve) => mock.close(resolve));
  }
  skip("真实外部 LLM API 调用（非 mock）", "no external endpoint or credentials configured");
}

// ---------------------------------------------------------------------------
// 真实 MinerU 教材样例
// ---------------------------------------------------------------------------

const REAL_SAMPLE =
  process.env.MD_CLEAN_FACTUAL_SAMPLE ||
  [
    "/Users/xsc/d/try/Peixoto-and-Oort__Physics of Climate/Peixoto-and-Oort__Physics of Climate.md",
    "/Users/xsc/d/try/Peixoto-and-Oort__Physics of Climate.md",
  ].find((p) => fs.existsSync(p)) ||
  "/Users/xsc/d/try/Peixoto-and-Oort__Physics of Climate/Peixoto-and-Oort__Physics of Climate.md";

async function realTests() {
  if (!fs.existsSync(REAL_SAMPLE)) {
    skip("真实 Physics of Climate 样例", "file not found: " + REAL_SAMPLE);
    return;
  }
  console.log("\n== 真实教材样例：Peixoto & Oort, Physics of Climate ==");
  const md = fs.readFileSync(REAL_SAMPLE, "utf8");
  const r = legacyClean(md, {});
  const t = r.text;
  const s = r.stats;

  check("题名正确", r.title === "Physics of Climate", r.title);
  check("来源行数 > 17000", md.split("\n").length > 17000, md.split("\n").length);
  check("目录被识别并移除（299 条）", s.tocRemoved === 1 && s.tocEntries >= 250, JSON.stringify({ toc: s.tocEntries }));
  check("索引被移除", s.indexSections >= 1);
  check("封底简介被移除", s.backCoverRemoved === 1);
  check("图片移除", s.images >= 250 && !t.includes("![]("));
  check("MinerU <details> OCR/flowchart 块移除", s.detailBlocks >= 180 && !t.includes("<details>"));
  check("DRAFT 水印移除", s.watermarkLines >= 1 && !t.includes("DRAFT"));
  check("目录点线页码无残留", !/\.\.\.\./.test(t));
  check("Name Index / Subject Index 无残留", !t.includes("Name Index") && !t.includes("Subject Index"));
  check("封底营销文案无残留", !t.includes("Recent climatic studies"));
  check("跨页重复段落去重", s.duplicateBlocks >= 5, s.duplicateBlocks);
  check("章节数量 19（17 章 + 2 附录）", s.chapterCount === 19, s.chapterCount);
  check("丢失章编号恢复 >= 10", s.chapterNumbersRestored >= 10, s.chapterNumbersRestored);
  check("完全丢失的章标题补回 >= 3", s.chaptersInserted >= 3, s.chaptersInserted);
  check("章节层级 H2/H3/H4/H5 均存在", count(t, /^## /gm) >= 20 && count(t, /^### /gm) >= 90 && count(t, /^#### /gm) >= 170 && count(t, /^##### /gm) >= 20, JSON.stringify({ h2: count(t, /^## /gm), h3: count(t, /^### /gm), h4: count(t, /^#### /gm), h5: count(t, /^##### /gm) }));
  check("第 1 章标题补回且位于章导言之前", t.indexOf("## 1. Introduction") >= 0 && t.indexOf("## 1. Introduction") < t.indexOf("Historically, the study of the atmosphere"), t.indexOf("## 1. Introduction") + " / " + t.indexOf("Historically"));
  check("17 章 + 2 附录标题齐全", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17].every((n) => new RegExp("^## " + n + "\\. ", "m").test(t)) && t.includes("## Appendix A.") && t.includes("## Appendix B."));
  check("全书参考文献标题恢复", /^## References$/m.test(t));
  check("参考文献条目保留（24 条）", s.referenceEntries === 24 && t.includes("Abramopoulos") && t.includes("Boer, G. J."), s.referenceEntries);
  check("图注保留（>= 240 条）", s.captionsKept >= 240 && count(t, /^FIGURE /gm) >= 240, s.captionsKept);
  check("表注保留", s.tableCaptionsKept >= 10, s.tableCaptionsKept);
  check("HTML 表格转 md 管道表（10 个）", s.tablesConverted === 10 && count(t, /^\| /gm) >= 500, s.tablesConverted);
  check("公式 \\tag 编号全部保留", (() => {
    const tags = (x) => (x.match(/\\tag\s*\{[^}]*\}/g) || []).map((y) => y.replace(/\s+/g, ""));
    const a = tags(md), b = tags(t);
    return a.length === b.length && a.every((x) => b.includes(x));
  })());
  check("行间公式块全部保留（逐块完全一致）", (() => {
    const blocks = (x) => [...x.matchAll(/^\$\$\n([\s\S]*?)\n\$\$/gm)].map((m) => m[1].trim());
    const a = blocks(md), b = new Set(blocks(t));
    return a.length === b.size + (blocks(t).length - b.size) && a.every((x) => b.has(x));
  })());
  check("行内公式无新增/篡改", (() => {
    const inline = (x) => x.match(/\$[^$\n]+?\$/g) || [];
    const a = inline(md), b = inline(t);
    const ca = new Map(), cb = new Map();
    for (const x of a) ca.set(x, (ca.get(x) || 0) + 1);
    for (const x of b) cb.set(x, (cb.get(x) || 0) + 1);
    for (const [k, v] of cb) if (v > (ca.get(k) || 0)) return false;
    return true;
  })());
  check("作者-年份引用保留", t.includes("Lorenz (1963, 1969)") && t.includes("(Reif, 1965)"));
  check("科学内容探测：多章定义/机制保留", ["equation of continuity", "potential vorticity", "Planck", "planetary boundary layer", "Eliassen-Palm", "entropy", "Southern Oscillation", "Parseval", "empirical orthogonal", "absorptivity for radiation"].every((p) => t.includes(p)));
  check("正文长度保留 >= 80%", t.length / md.length >= 0.8, (t.length / md.length).toFixed(3));
  check("无空括号/空方括号残留（数学区域除外）", (() => {
    const masked = t.replace(/\$[^$\n]+?\$/g, "MATH");
    return !/\(\s*\)/.test(masked) && !/\[\s*\]/.test(masked);
  })());
  check("标注模式无损", (() => {
    const a = clean.annotateMarkdown(md, { mode: "legacy" });
    const stripped = a.text.split(clean.RM_OPEN).join("").split(clean.RM_CLOSE).join("");
    return stripped === md;
  })());

  // 元数据（确定性，不联网 / 不调用 LLM）
  const settings = state.sanitizeSettings({
    tags: { useCrossref: false, useLlmDocType: false, useLlmBibliographic: false, fields: { keywords: false, chapters: true } },
  });
  const mr = await meta.buildBookMetadata({ md, cleanResult: r, filePath: REAL_SAMPLE, settings, log: () => {} });
  check("元数据：书名", mr.fields.title === "Physics of Climate", mr.fields.title);
  check("元数据：作者", JSON.stringify(mr.fields.authors) === JSON.stringify(["José P. Peixoto", "Abraham H. Oort"]), JSON.stringify(mr.fields.authors));
  check("元数据：文档类型为教材/专著", ["textbook", "scientific_monograph"].includes(mr.document_type.document_type), mr.document_type.document_type);
  check("元数据：章节 19", mr.chapters.length === 19, mr.chapters.length);
  check("元数据：章节范围", mr.chapters[0].start_section === "1.1" && mr.chapters[18].number === "B", JSON.stringify([mr.chapters[0], mr.chapters[18]]));
  check("元数据：缺失出版社不编造", mr.fields.publisher === "" && mr.provenance.publisher === "not_found");
  check("元数据：缺失年份不编造", mr.fields.publication_year === null && mr.provenance.publication_year === "not_found");
  check("元数据：缺失 ISBN 不编造", mr.fields.isbn.length === 0 && mr.provenance.isbn === "not_found");
  check("元数据：provenance title=markdown", mr.provenance.title === "markdown");

  // 提示词变量（真实文档、长度受控）
  const vars = meta.buildPromptVars({ md, cleanResult: r, title: r.title }, "keywords", { keywordCount: 8 });
  check("提示词变量：真实书名/作者/章节", vars.title === "Physics of Climate" && vars.authors.includes("Peixoto") && vars.headings.includes("## 1. Introduction"));
  check("提示词变量：代表性采样长度受控", vars.text.length <= 6200 && vars.headings.length <= 4400 && vars.frontMatter.length <= 5400, JSON.stringify({ text: vars.text.length, headings: vars.headings.length, front: vars.frontMatter.length }));

  // 标签 JSON 契约
  const tagSettings = state.sanitizeSettings({ tags: { fields: { title: true, authors: true, publisher: true, publication_year: true, language: true, chapters: true, keywords: true, document_type: true } } });
  const tagSettingsFixed = { ...tagSettings, tags: { ...tagSettings.tags, fields: { ...tagSettings.tags.fields, keywords: false } } };
  const mr2 = await meta.buildBookMetadata({ md, cleanResult: r, filePath: REAL_SAMPLE, settings: { ...settings, tags: { ...settings.tags, fields: { ...settings.tags.fields, keywords: false } } }, log: () => {} });
  const payload = serverExports.buildTagsPayload({ settings: tagSettingsFixed, metaResult: mr2, cleanResult: r, sourcePath: REAL_SAMPLE });
  check("标签 JSON：schema 与来源", payload._schema === "md-clean-factual/book-tags/v1" && payload._source_file === REAL_SAMPLE);
  check("标签 JSON：只含勾选字段", !("subtitle" in payload) && !("isbn" in payload) && "title" in payload);
  check("标签 JSON：provenance", payload.title_source === "markdown" && payload.publisher_source === "not_found" && payload.publication_year_source === "not_found");
  check("标签 JSON：未知年份为 null", payload.publication_year === null);
  check("标签 JSON：章节完整", Array.isArray(payload.chapters) && payload.chapters.length === 19);

  // 高亮预览（真实文件）
  const ann = clean.annotateMarkdown(md, { mode: "legacy" });
  const html = preview.renderPreviewHtml({ annotated: ann.text, title: r.title, stats: ann.stats, sourcePath: REAL_SAMPLE, previewPath: "/tmp/preview.html", mode: "legacy" });
  check("真实预览：无内部标记", !html.includes(clean.RM_OPEN) && !html.includes(clean.RM_CLOSE));
  check("真实预览：含高亮", html.includes('<mark class="rm">') || html.includes('class="rm-block"'));
  check("真实预览：英文界面", html.includes("Cleaning summary") && html.includes("Red highlight"));

  console.log(`\n  真实样例统计: ${JSON.stringify(s)}`);
  console.log(`  长度: ${md.length} → ${t.length} 字符（保留 ${((t.length / md.length) * 100).toFixed(1)}%）`);
  fs.writeFileSync(path.join(__dirname, "selftest-real-output.md"), t, "utf8");
  console.log("  清洗结果已写入 scripts/selftest-real-output.md（可人工检查）");
}


// ---------------------------------------------------------------------------
// 保守格式化（默认模式）
// ---------------------------------------------------------------------------

function conservativeTests() {
  console.log("\n== 保守格式化（conservative，默认模式） ==");
  const fmt = require("../server/format");
  const { validatePreservation } = require("../server/validate");
  const changesMod = require("../server/changes");

  // A. 段落重建（断词跨行）
  const A = "The atmosphere is a thermo-\ndynamic system that interacts\nwith the ocean.";
  const a = fmt.formatMarkdown(A);
  check(
    "A 段落重建：断行合并为自然段",
    a.text.trim() === "The atmosphere is a thermodynamic system that interacts with the ocean.",
    a.text
  );

  // B. 合法复合词
  const B = "The large-\nscale circulation affects air-sea interactions.";
  const b = fmt.formatMarkdown(B);
  check("B 复合词：large-scale / air-sea 保留连字符", b.text.includes("large-scale") && b.text.includes("air-sea"), b.text);
  check("B 断行合并为一段", b.text.trim() === "The large-scale circulation affects air-sea interactions.", b.text);

  // C. 独立段落不被合并
  const C = "The first paragraph describes the atmosphere.\n\nThe second paragraph describes the ocean.";
  const c = fmt.formatMarkdown(C);
  check("C 两个独立段落不合并", c.text.trim().split(/\n\s*\n/).length === 2, c.text);

  // D. 纯文本大纲的标题层级
  const D = "1. INTRODUCTION\n\n1.1 Background\n\n2. THE CLIMATE SYSTEM\n\n2.1 Components";
  const d = fmt.formatMarkdown(D);
  check(
    "D 标题层级：章 H1 / 节 H2",
    /^# 1\. INTRODUCTION$/m.test(d.text) &&
      /^## 1\.1 Background$/m.test(d.text) &&
      /^# 2\. THE CLIMATE SYSTEM$/m.test(d.text) &&
      /^## 2\.1 Components$/m.test(d.text),
    d.text
  );

  // E. 公式保真
  const E = "The equation is given by\n\n$$\n\\frac{\\partial T}{\\partial t} = -u\\frac{\\partial T}{\\partial x}.\n\\tag{3.1}\n$$\n\nwhere $T$ denotes temperature.";
  const e = fmt.formatMarkdown(E);
  check("E 公式：LaTeX 命令与 \\tag 逐字保留", e.text.includes("\\frac{\\partial T}{\\partial t}") && e.text.includes("\\tag{3.1}") && e.text.includes("$T$"));
  check("E 行间公式独立成块", /\n\n\$\$\n/.test(e.text) && /\n\$\$\n\n/.test(e.text), e.text);

  // F. 表格
  const F = "| a | b |\n| --- | --- |\n| 1 | 2 |\n";
  check("F 表格：行列与内容不变", fmt.formatMarkdown(F).text.trim() === F.trim());

  // G. 列表
  const G = "1. First\n2. Second\n   - nested\n";
  check("G 列表：条目/顺序/缩进不变", fmt.formatMarkdown(G).text.trim() === G.trim());

  // H/I. 真实教材
  if (fs.existsSync(REAL_SAMPLE)) {
    const md = fs.readFileSync(REAL_SAMPLE, "utf8");
    const r = clean.cleanMarkdown(md, { mode: "conservative" });
    const v = r.validation;
    check("H 真实文档：保真校验通过（零词元丢失）", v.ok, JSON.stringify({ missing: v.missingTokens, structural: v.structural }));
    check(
      "H 真实文档：公式 / 表格 / OCR 块全部保留",
      v.structuralAfter.displayMathBlocks === v.structuralBefore.displayMathBlocks &&
        v.structuralAfter.htmlTables >= v.structuralBefore.htmlTables &&
        v.structuralAfter.detailsBlocks === v.structuralBefore.detailsBlocks
    );
    check("H 真实文档：目录 / 索引 / 前置内容未被删除", /## 1\. Introduction 1/.test(r.text) && /Name Index/.test(r.text) && /Subject Index/.test(r.text));
    check("H 真实文档：字符数不减少", r.text.length >= md.length, `${md.length} -> ${r.text.length}`);
    check("H 真实文档：断词修复可复现", r.stats.hyphenRepairs === 1 && /Traditionally, the most important/.test(r.text));

    const again = clean.cleanMarkdown(r.text, { mode: "conservative" });
    check("I 幂等：二次清洗文本完全一致", again.text === r.text);
    check("I 幂等：二次清洗无新变更", again.changes.length === 0, `${again.changes.length} changes`);

    // 变更报告
    const report = changesMod.renderChangeReport({
      sourcePath: REAL_SAMPLE,
      title: r.title,
      stats: r.blockStats || {},
      validation: r.validation,
      changes: r.changes,
    });
    const summary = changesMod.summarizeChanges(r.changes);
    check("变更报告：Markdown 可生成且含保真结论", report.includes("保真校验") && report.includes("通过"));
    check("变更报告：分类计数与记录一致", summary.hyphenation_repair === r.stats.hyphenRepairs && summary.heading_normalization === r.stats.headingLevelsFixed);

    // 校验器自身：人为删除内容必须被发现
    const broken = r.text.replace("thermodynamical", "dynamic");
    const badReport = validatePreservation(md, broken, []);
    check("校验器：内容被改动时判定失败", badReport.ok === false && badReport.missingCount > 0);
  } else {
    console.log("  - 真实样例不存在，跳过 H/I（可用 MD_CLEAN_FACTUAL_SAMPLE 指定）");
    skipped += 2;
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

(async () => {
  check("默认模式：保守格式化", clean.DEFAULT_OPTIONS.mode === "conservative");
  check("默认清洗选项：保留表格 / 图注 / 参考文献", clean.DEFAULT_OPTIONS.removeTables === false && clean.DEFAULT_OPTIONS.keepFigureCaptions === true && clean.DEFAULT_OPTIONS.referenceMode === "preserve");
  check("默认清洗选项：移除目录 / 索引 / 封底", clean.DEFAULT_OPTIONS.removeTableOfContents === true && clean.DEFAULT_OPTIONS.removeIndexes === true && clean.DEFAULT_OPTIONS.removeBackCover === true);
  outputContractTests();
  conservativeTests();
  promptTests();
  previewTests();
  await metadataTests();
  await llmProtocolTests();
  await realTests();

  console.log(`\n结果 / Result: ${passed} passed, ${failed} failed, ${skipped} skipped`);
  process.exit(failed ? 1 : 0);
})();
