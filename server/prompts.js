"use strict";

/**
 * 提示词管理（教材 / 专著事实型文档）。
 *
 * - 默认提示词为英文（输出文件的字段与溯源说明统一英文）；
 * - 每个任务含 system 与 user 两部分，均可在界面编辑、预览（真实文档替换占位符）与恢复默认；
 * - 占位符为单大括号形式（与 md-clean 一致），提交前校验必填占位符；
 * - 提示词只用于语义任务（关键词、文档类型兜底、主题识别、书目字段兜底），
 *   章节边界、目录、索引、参考文献识别等全部走确定性解析。
 */

/** 任务定义与必填占位符 */
const TASK_DEFS = {
  keywords: {
    label: "Document keywords",
    labelZh: "文档关键词",
    placeholders: ["{num}", "{title}", "{headings}", "{text}"],
    optional: ["{subtitle}", "{authors}", "{preface}"],
    description:
      "Extract document-level keywords from representative content (title, chapter outline, preface and sampled passages).",
    descriptionZh:
      "从代表性内容（题名、章节大纲、前言与跨章采样段落）提取文档级关键词。",
  },
  documentType: {
    label: "Document type",
    labelZh: "文档类型",
    placeholders: ["{title}", "{headings}", "{text}"],
    optional: ["{frontMatter}"],
    description: "Classify the document as textbook / monograph / edited volume / chapter / reference book / manual.",
    descriptionZh: "判定文档类型：教材 / 专著 / 编著 / 章节 / 工具书 / 手册。",
  },
  subject: {
    label: "Book subject",
    labelZh: "图书主题",
    placeholders: ["{title}", "{headings}", "{text}"],
    optional: [],
    description: "Identify the book-level scientific subject and its main topics.",
    descriptionZh: "识别全书层面的科学主题与主要议题。",
  },
  bibliographic: {
    label: "Bibliographic fallback",
    labelZh: "书目字段兜底",
    placeholders: ["{frontMatter}", "{title}"],
    optional: ["{headings}"],
    description:
      "Optional: read publisher / year / ISBN / edition from supplied front matter only. Never inferred from world knowledge.",
    descriptionZh:
      "可选：仅从提供的前置页文本读取出版社、年份、ISBN、版次，不依赖模型的世界知识。",
  },
};

const DEFAULT_PROMPTS = {
  keywords: {
    system: `You are a scientific terminology specialist building keyword indexes for textbooks and monographs in physics, climate science, oceanography, meteorology and geophysics.
Rules:
- Use only the supplied title, outline, preface and passages. Do not import outside knowledge about the book.
- Prefer specific scientific terms, mechanisms, quantities and named phenomena that actually occur in the supplied text.
- Write keywords in the main language of the book (usually English).
- Each keyword is 1-5 words. Do not output sentence-long phrases.
- When a keyword uses a professional abbreviation, append its expanded form in parentheses, e.g. "potential vorticity (PV)". The parenthetical expansion does not count toward the requested keyword count.
- Do not invent terminology that does not appear in the supplied text.
- Return ONLY a JSON array of strings, with no prose and no code fence.`,
    user: `Extract exactly {num} document-level keywords that best represent the scientific content of this book.

Book title: {title}
Book subtitle: {subtitle}
Authors / editors: {authors}

Chapter and section outline (the book's own headings):
{headings}

Preface / introduction excerpt:
{preface}

Representative passages sampled across chapters:
{text}

Return a JSON array such as ["keyword one", "keyword two (ABBR)", "keyword three"].`,
  },

  documentType: {
    system: `You classify scientific documents for a document-processing pipeline.
Allowed document types:
- textbook
- scientific_monograph
- edited_volume
- book_chapter
- reference_book
- manual
- unknown
Ground the decision only in the supplied title, headings and text. A textbook typically has pedagogical apparatus (chapters, worked examples, exercises, problems, summaries); a scientific monograph is a research-level single- or few-author treatment; an edited volume has multiple editors and contributed chapters; a book chapter is one chapter extracted from a larger book; a reference book is a handbook, encyclopedia or dictionary; a manual is a user or technical manual.
Return ONLY JSON: {"document_type": "textbook", "confidence": 0.0, "evidence": ["short quoted cue"]}.`,
    user: `Title: {title}

Front matter excerpt:
{frontMatter}

Outline:
{headings}

Representative text:
{text}`,
  },

  subject: {
    system: `You identify the book-level scientific subject of a textbook or monograph.
Use only the supplied title, outline and text. Do not invent a field that is not represented there.
Return ONLY JSON: {"subject": "short subject phrase", "topics": ["topic 1", "topic 2", "topic 3"]}.
Keep the subject to at most 12 words and each topic to at most 6 words.`,
    user: `Title: {title}

Outline:
{headings}

Representative text:
{text}`,
  },

  bibliographic: {
    system: `You read bibliographic fields from the supplied front-matter text of a book.
Rules:
- Only report a value if it is explicitly written in the supplied text.
- Never use world knowledge to fill publisher, year, ISBN, edition or place of publication.
- If a field is absent, return null (or [] for isbn / authors / editors).
- Copy names, ISBNs and edition statements verbatim; do not normalize them into new values.
Return ONLY JSON:
{"title": null, "subtitle": null, "authors": [], "editors": [], "edition": null, "publication_year": null, "publisher": null, "place_of_publication": null, "isbn": [], "doi": null, "language": null, "evidence": {"publisher": "quoted line"}}`,
    user: `Book title from Markdown: {title}

Front-matter text (copyright page, title page, preface header, etc.):
{frontMatter}

Outline (context only):
{headings}`,
  },
};

const DEFAULT_TASK_FLAGS = {
  keywords: true,
  documentType: true,
  subject: false,
  bibliographic: false,
};

/** 单遍替换已知占位符（保留提示词中的 JSON 花括号） */
function fillTemplate(template, vars) {
  let out = String(template || "");
  for (const [k, v] of Object.entries(vars || {})) {
    out = out.split("{" + k + "}").join(String(v == null ? "" : v));
  }
  return out;
}

/** 必填占位符缺失列表（只检查任务契约中的占位符，不误判 JSON 花括号） */
function missingPlaceholders(template, task) {
  const def = TASK_DEFS[task];
  if (!def) return [];
  const text = String(template || "");
  return def.placeholders.filter((ph) => !text.includes(ph));
}

/**
 * 校验提示词模板。
 * @returns {{ok: boolean, missing: string[], message: string}}
 */
function validatePrompt(task, prompt) {
  const def = TASK_DEFS[task];
  if (!def) return { ok: false, missing: [], message: "Unknown prompt task: " + task };
  if (!prompt || typeof prompt !== "object") return { ok: false, missing: def.placeholders, message: "Prompt must contain system and user text" };
  const missing = [];
  if (!String(prompt.system || "").trim()) missing.push("system");
  for (const ph of missingPlaceholders(prompt.user, task)) missing.push(ph);
  return {
    ok: missing.length === 0,
    missing,
    message: missing.length ? "Missing: " + missing.join(", ") : "OK",
  };
}

/** 组装最终 system / user 提示词（vars 由 meta.buildPromptVars 用真实文档生成） */
function buildPrompt(task, prompt, vars) {
  const def = TASK_DEFS[task];
  if (!def) throw new Error("Unknown prompt task: " + task);
  return {
    system: fillTemplate(prompt && prompt.system, vars),
    user: fillTemplate(prompt && prompt.user, vars),
  };
}

/** 恢复默认提示词（返回副本） */
function resetPrompt(task) {
  if (!DEFAULT_PROMPTS[task]) throw new Error("Unknown prompt task: " + task);
  return JSON.parse(JSON.stringify(DEFAULT_PROMPTS[task]));
}

/** 占位符说明（界面展示用，英文；界面另有中文说明键） */
function placeholderDocs() {
  const out = {};
  for (const [task, def] of Object.entries(TASK_DEFS)) {
    out[task] = { required: def.placeholders, optional: def.optional };
  }
  return out;
}

module.exports = {
  TASK_DEFS,
  DEFAULT_PROMPTS,
  DEFAULT_TASK_FLAGS,
  fillTemplate,
  missingPlaceholders,
  validatePrompt,
  buildPrompt,
  resetPrompt,
  placeholderDocs,
};
