"use strict";

/**
 * 教材 / 专著元数据模块（确定性优先，LLM 只做语义兜底）。
 *
 * - 题名 / 副题名 / 作者 / 编者 / 版次 / 出版社 / 年份 / ISBN / DOI / 语言：本地 Markdown 解析；
 * - 外部书目（Crossref）：仅在题名匹配且类型确为图书类时采用，不把期刊论文当年鉴；
 * - 每个字段记录 provenance：markdown / filename / crossref / llm / not_found；
 *   查不到就留空（"" / [] / null），绝不编造；
 * - 章节清单由清洗后的 Markdown 标题结构确定性生成（不是 LLM 重建）；
 * - 关键词 / 文档类型兜底 / 主题 / 书目字段兜底使用 LLM，输入是代表性采样，不发送整本书。
 */

const fs = require("fs");
const path = require("path");

const structure = require("./structure");
const citations = require("./citations");
const llm = require("./llm");
const { buildPrompt, validatePrompt } = require("./prompts");

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function stripMdInline(s) {
  return String(s || "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isHeading(line) {
  return /^\s*#{1,6}\s+/.test(line);
}

function headingOf(line) {
  return structure.headingLineIndex(line);
}

function isAllCaps(s) {
  const letters = String(s || "").replace(/[^A-Za-z]/g, "");
  return letters.length >= 3 && letters === letters.toUpperCase();
}

/** 从文件名推导书名（"Author__Book Title.md" → "Book Title"）；仅作兜底与大小写参考 */
function titleFromFilename(filePath) {
  if (!filePath) return "";
  const base = path.basename(String(filePath)).replace(/\.(?:md|markdown)$/i, "");
  const tail = base.includes("__") ? base.slice(base.lastIndexOf("__") + 2) : base;
  return tail.replace(/[_]+/g, " ").replace(/\s+/g, " ").trim();
}

function languageOf(text) {
  const s = String(text || "").slice(0, 200000);
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  if (cjk > 200 && cjk / (cjk + latin + 1) > 0.05) return "zh";
  if (latin > 200) return "en";
  return "";
}

/** ISBN-10 / ISBN-13 校验（只接受校验通过的 ISBN，避免把数字串当书号） */
function validIsbn(raw) {
  const s = String(raw || "").replace(/[^0-9Xx]/g, "").toUpperCase();
  if (s.length === 10) {
    let sum = 0;
    for (let i = 0; i < 10; i++) {
      const v = s[i] === "X" ? 10 : Number(s[i]);
      if (!Number.isFinite(v)) return false;
      sum += (10 - i) * v;
    }
    return sum % 11 === 0;
  }
  if (s.length === 13) {
    if (!/^\d{13}$/.test(s)) return false;
    let sum = 0;
    for (let i = 0; i < 13; i++) sum += Number(s[i]) * (i % 2 === 0 ? 1 : 3);
    return sum % 10 === 0;
  }
  return false;
}

/** 宽松 JSON 提取（容忍 ```json 围栏、前后说明、思考标签、截断） */
function parseJsonLoose(text) {
  const s = String(text || "");
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1] : s;
  const first = Math.min(...[body.indexOf("{"), body.indexOf("[")].filter((x) => x >= 0));
  const lastC = body.lastIndexOf("}");
  const lastS = body.lastIndexOf("]");
  const last = Math.max(lastC, lastS);
  const candidates = [body.trim()];
  if (first >= 0 && last > first) candidates.push(body.slice(first, last + 1));
  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
      /* 继续 */
    }
  }
  // 轻量修复：去掉未闭合的尾随片段后重试
  if (first >= 0) {
    const slice = body.slice(first);
    for (let cut = slice.length; cut > 0; cut--) {
      try {
        return JSON.parse(slice.slice(0, cut));
      } catch {
        /* 继续 */
      }
    }
  }
  return null;
}

function parseKeywordList(payload, max) {
  let arr = [];
  if (typeof payload === "string") {
    const parsed = parseJsonLoose(payload);
    if (Array.isArray(parsed)) arr = parsed;
    else if (parsed && Array.isArray(parsed.keywords)) arr = parsed.keywords;
    else arr = String(payload).split(/[\n,;，；、]+/).map((x) => x.replace(/^[\s\d.*-]+/, "").trim()).filter(Boolean);
  } else if (Array.isArray(payload)) arr = payload;
  else if (payload && Array.isArray(payload.keywords)) arr = payload.keywords;
  const sane = (s) => {
    let t = stripMdInline(String(s || "")).replace(/^["'“”]+|["'“”]+$/g, "").trim();
    t = t.replace(/^\d+[.)]\s*/, "");
    return t && t.length <= 120 && t.split(/\s+/).length <= 14 ? t : "";
  };
  return [...new Set(arr.map(sane).filter(Boolean))].slice(0, max);
}

// ---------------------------------------------------------------------------
// 本地 Markdown 解析：题名 / 作者 / 书目字段
// ---------------------------------------------------------------------------

function firstTitleLine(lines) {
  for (let i = 0; i < Math.min(lines.length, 80); i++) {
    const h = headingOf(lines[i]);
    if (h) return { idx: i, text: h.text };
  }
  for (let i = 0; i < Math.min(lines.length, 40); i++) {
    if (lines[i].trim()) return { idx: i, text: stripMdInline(lines[i]) };
  }
  return { idx: -1, text: "" };
}

/** 前置区范围：书名行之后到目录 / Preface / 第一章之前 */
function frontRegion(lines) {
  const t = firstTitleLine(lines);
  if (t.idx < 0) return { start: 0, end: Math.min(lines.length, 40), titleIdx: -1 };
  let end = Math.min(lines.length, t.idx + 60);
  for (let i = t.idx + 1; i < Math.min(lines.length, t.idx + 200); i++) {
    const l = lines[i];
    if (!isHeading(l)) continue;
    const h = headingOf(l);
    const p = structure.parseHeadingNumber(h.text);
    if (p && (p.kind === "chapter" || p.kind === "appendix" || p.kind === "section")) {
      end = i;
      break;
    }
    if (structure.FRONT_MATTER_RE.test(h.text)) {
      end = i;
      break;
    }
    if (structure.parseTocLine(l)) {
      end = i;
      break;
    }
  }
  return { start: t.idx + 1, end, titleIdx: t.idx };
}

function cleanPersonName(raw) {
  return String(raw || "")
    .replace(/\\[*†‡§]/g, "")
    .replace(/[*†‡§]/g, "")
    .replace(/\$?\^\{?\d+\}?\$/g, "")
    .replace(/\([^)]*\)/g, "")
    .replace(/[\w.+-]+@[\w.-]+/g, "")
    .replace(/^(?:by|edited by|editors?)\s+/i, "")
    .replace(/\s+/g, " ")
    .replace(/[,;:.]+$/, "")
    .trim();
}

function plausiblePersonName(name) {
  const s = cleanPersonName(name);
  if (!s || s.length < 3 || s.length > 80) return false;
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 8) return false;
  if (/\d|@|https?:/i.test(s)) return false;
  return words.every((w) => /^[A-ZÀ-ÿ][A-Za-zÀ-ÿ'’.-]*$/.test(w) || /^(?:van|von|de|der|del|da|di|du|bin|ibn|al|and|of|the)$/i.test(w));
}

/** 解析作者行：José P. Peixoto / Abraham H. Oort / "A. B. Smith and C. D. Jones" */
function extractAuthorsFromLines(lines, region) {
  const out = [];
  for (let i = region.start; i < region.end; i++) {
    const raw = lines[i];
    const t = raw.trim();
    if (!t || isHeading(raw)) continue;
    if (structure.parseTocLine(raw)) continue;
    if (/^foreword\b|^with\s+(?:a\s+)?foreword/i.test(t)) continue;
    if (/correspond|@|universit|institute|department|press\b/i.test(t)) continue;
    let candidate = t;
    const by = candidate.match(/^(?:written\s+)?by\s+(.+)$/i);
    if (by) candidate = by[1];
    const parts = candidate.split(/\s+(?:and|&)\s+/i);
    for (const part of parts) {
      if (plausiblePersonName(part)) {
        const name = cleanPersonName(part);
        if (!out.some((x) => x.toLowerCase() === name.toLowerCase())) out.push(name);
      }
    }
  }
  return out;
}

function extractEditorsFromLines(lines, region) {
  const out = [];
  for (let i = region.start; i < region.end; i++) {
    const t = lines[i].trim();
    const m = t.match(/^(?:edited\s+by|editors?\s*[:：]\s*)(.+)$/i);
    if (!m) continue;
    for (const part of m[1].split(/\s+(?:and|&)\s+|,\s*/)) {
      const name = cleanPersonName(part);
      if (plausiblePersonName(name) && !out.some((x) => x.toLowerCase() === name.toLowerCase())) out.push(name);
    }
  }
  return out;
}

function extractIsbns(md) {
  const out = [];
  const re = /\bISBN(?:-1[03])?\s*[:：]?\s*((?:97[89][\s-]?)?\d[\d\s-]{8,16}[\dXx])\b/gi;
  let m;
  while ((m = re.exec(String(md || "")))) {
    const digits = m[1].replace(/[^0-9Xx]/g, "");
    if (validIsbn(digits) && !out.includes(digits)) out.push(digits);
  }
  return out;
}

function extractYear(md) {
  const text = String(md || "").slice(0, 30000);
  const patterns = [
    /(?:©|copyright\s*(?:©)?|\(c\))\s*((?:19|20)\d{2})/i,
    /(?:first\s+published|published|printed)\s+(?:in\s+)?((?:19|20)\d{2})/i,
    /((?:19|20)\d{2})\s+by\s+[A-Z][A-Za-z&.' -]+/,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) return m[1];
  }
  return "";
}

function extractPublisher(md) {
  const text = String(md || "").slice(0, 30000);
  const lines = text.split(/\r?\n/);
  const known =
    /^(?:Academic Press|Springer(?:-Verlag)?|Elsevier|Cambridge University Press|Oxford University Press|Wiley(?:-Blackwell)?|World Scientific|CRC Press|Princeton University Press|MIT Press|Harvard University Press|University of Chicago Press|American Meteorological Society|American Geophysical Union|Dover Publications|Pergamon Press|Kluwer Academic(?: Publishers)?|Chapman (?:&|and) Hall|Routledge|Taylor (?:&|and) Francis|Addison-Wesley|Benjamin Cummings|Pearson|McGraw-Hill|Macmillan|Palgrave Macmillan|De Gruyter|Brill|Birkh[äa]user)\b/i;
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.length > 160) continue;
    const m = t.match(/^(?:published\s+by|publisher\s*[:：])\s*(.+)$/i);
    if (m) return stripMdInline(m[1]).replace(/[.,;]$/, "");
    if (known.test(t)) return t.replace(/[.,;]$/, "");
  }
  return "";
}

function extractEdition(md) {
  const text = String(md || "").slice(0, 30000);
  const m = text.match(/\b((?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|\d{1,2}(?:st|nd|rd|th))\s+edition)\b/i);
  if (m) return m[1].replace(/\s+/g, " ");
  const n = text.match(/\b(\d{1,2}(?:st|nd|rd|th))\s+ed\.\b/i);
  return n ? n[1] + " edition" : "";
}

function extractDoi(md) {
  const m = String(md || "").match(/\b10\.\d{4,9}\/[^\s"'<>（）），。；]+/i);
  return m ? m[0].replace(/[.,;)\]}]+$/, "") : "";
}

function extractSubtitle(lines, title) {
  if (!title) return "";
  if (title.includes(":")) {
    const parts = title.split(":");
    return parts.slice(1).join(":").trim();
  }
  const region = frontRegion(lines);
  for (let i = region.titleIdx + 1; i < Math.min(region.end, region.titleIdx + 8); i++) {
    const t = lines[i].trim();
    if (!t || isHeading(lines[i])) continue;
    if (plausiblePersonName(t) || structure.parseTocLine(lines[i])) continue;
    if (/foreword|edited by|press\b|universit|©|copyright/i.test(t)) continue;
    if (t.length >= 4 && t.length <= 140 && !/[.!?]$/.test(t)) return stripMdInline(t);
  }
  return "";
}

function extractPrefaceText(md) {
  const lines = String(md || "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!isHeading(lines[i])) continue;
    const h = headingOf(lines[i]);
    if (!/^(?:preface|foreword|prologue)\b/i.test(h.text)) continue;
    const buf = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (isHeading(lines[j])) break;
      buf.push(lines[j]);
      if (buf.join("\n").length > 2200) break;
    }
    const text = buf.join("\n").trim();
    if (text) return text.slice(0, 2200);
  }
  // 无 Preface 标题：取第一章第一个长导言段落（1.1 之前的正文）
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!isHeading(lines[i])) continue;
    const p = structure.parseHeadingNumber(lines[i]);
    if (p && (p.kind === "section" || p.kind === "chapter") && /(?:^|[^A-Z])1(?:\.1)?\b/.test(p.number)) {
      start = i;
      break;
    }
  }
  if (start > 0) {
    for (let i = start - 1; i >= Math.max(0, start - 80); i--) {
      const t = lines[i].trim();
      if (t.length > 250 && !isHeading(lines[i]) && !/^\$|^\|/.test(t)) return t.slice(0, 2200);
    }
  }
  return "";
}

/** 章节/小节标题大纲（只含本书自身标题，不改写） */
function extractOutline(md, maxChars = 4200) {
  const lines = String(md || "").split("\n");
  const out = [];
  let size = 0;
  for (const l of lines) {
    const h = headingOf(l);
    if (!h) continue;
    if (/^(?:references?|bibliography|name index|subject index|index)\b/i.test(h.text)) continue;
    const line = "#".repeat(h.level) + " " + h.text;
    out.push(line);
    size += line.length + 1;
    if (size > maxChars) break;
  }
  return out.join("\n");
}

/** 代表性正文采样：跨章均匀取长段落（跳过公式/图表/表格/参考文献），不发送整本书 */
function samplePassages(md, maxChars = 6000, chapters = 6) {
  const lines = String(md || "").split("\n");
  const headingIdx = [];
  for (let i = 0; i < lines.length; i++) {
    if (!isHeading(lines[i])) continue;
    const p = structure.parseHeadingNumber(lines[i]);
    if (p && (p.kind === "chapter" || p.kind === "appendix")) headingIdx.push(i);
  }
  const picked = [];
  if (headingIdx.length >= 2) {
    const step = Math.max(1, Math.floor(headingIdx.length / chapters));
    for (let k = 0; k < headingIdx.length && picked.length < chapters; k += step) {
      const start = headingIdx[k];
      const end = headingIdx[k + 1] || lines.length;
      let buf = [];
      for (let i = start + 1; i < end && buf.join(" ").length < 900; i++) {
        const t = lines[i].trim();
        if (!t) {
          if (buf.length) break;
          continue;
        }
        if (isHeading(lines[i]) || /^\$|^\||^<|^!\[|^[-*+]\s/.test(t)) continue;
        if (t.length < 120) continue;
        if (/^FIGURE|^TABLE/i.test(t)) continue;
        buf.push(t);
      }
      if (buf.length) picked.push(buf.join(" "));
    }
  }
  if (!picked.length) {
    let buf = [];
    for (let i = 0; i < lines.length && picked.join(" ").length < maxChars; i++) {
      const t = lines[i].trim();
      if (t.length > 250 && !isHeading(lines[i]) && !/^\$|^\||^<|^!\[/.test(t)) {
        buf.push(t);
        if (buf.length >= 4) {
          picked.push(buf.join(" "));
          buf = [];
        }
      }
    }
  }
  return picked.join("\n\n").slice(0, maxChars);
}

/** 前置页原文（版权页 / 书名页 / 前言头），去掉目录行，供书目 LLM 兜底 */
function frontMatterText(md, maxChars = 5200) {
  const lines = String(md || "").split("\n");
  const region = frontRegion(lines);
  const out = [];
  let size = 0;
  for (let i = 0; i < Math.min(lines.length, region.end + 120); i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (structure.parseTocLine(lines[i])) continue; // 目录条目（点线页码）
    if (/!\[|<img|^<table/i.test(t)) continue;
    if (t.length > 400) continue;
    out.push(t);
    size += t.length + 1;
    if (size > maxChars) break;
  }
  return out.join("\n").slice(0, maxChars);
}

// ---------------------------------------------------------------------------
// 文档类型判定（规则优先）
// ---------------------------------------------------------------------------

const DOC_TYPES = [
  "textbook",
  "scientific_monograph",
  "edited_volume",
  "book_chapter",
  "reference_book",
  "manual",
  "unknown",
];

const CROSSREF_BOOK_TYPES = new Set([
  "book",
  "monograph",
  "edited-book",
  "reference-book",
  "book-chapter",
  "book-part",
  "book-section",
  "book-series",
  "book-set",
  "book-track",
  "reference-entry",
]);

function classifyDocument({ title = "", md = "", chapters = [], crossrefType = "", toc = null } = {}) {
  const t = String(title || "");
  const text = String(md || "").slice(0, 60000);
  const lower = text.toLowerCase();
  const chapterCount = chapters.length || (toc ? toc.chapters.length : 0);
  const evidence = [];

  const out = (type, source, confidence) => ({ document_type: type, document_type_source: source, document_type_confidence: confidence, document_type_evidence: evidence });

  if (crossrefType && CROSSREF_BOOK_TYPES.has(String(crossrefType).toLowerCase())) {
    const map = {
      monograph: "scientific_monograph",
      "edited-book": "edited_volume",
      "reference-book": "reference_book",
      "book-chapter": "book_chapter",
      "book-part": "book_chapter",
      "book-section": "book_chapter",
    };
    evidence.push("Crossref type: " + crossrefType);
    return out(map[String(crossrefType).toLowerCase()] || "scientific_monograph", "crossref:" + crossrefType, 0.9);
  }

  if (/\b(?:user'?s?\s+manual|technical\s+manual|operation\s+manual|instruction\s+manual)\b/i.test(t)) {
    evidence.push("title contains a manual cue");
    return out("manual", "rules:title-manual", 0.85);
  }
  if (/\b(?:handbook|encyclopa?edia|dictionary|reference\s+(?:book|work|guide))\b/i.test(t)) {
    evidence.push("title contains a reference-book cue");
    return out("reference_book", "rules:title-reference", 0.8);
  }
  if (/(?:\bedited\s+(?:volume|collection)\b|\beditors?\s*[:：])/i.test(text.slice(0, 12000))) {
    evidence.push("front matter mentions editors / edited volume");
    return out("edited_volume", "rules:edited-volume", 0.7);
  }
  if (/\bchapter\s+\d{1,2}\b/i.test(t) && chapterCount <= 1) {
    evidence.push("title is a single chapter");
    return out("book_chapter", "rules:chapter-title", 0.8);
  }

  const pedagogical =
    /\b(?:textbook|undergraduate|graduate\s+students?|students?|exercises?|problems?\s+(?:and|at\s+the\s+end)|worked\s+examples?|solutions?|chapter\s+summar(?:y|ies)|learning\s+objectives?|further\s+reading)\b/i.test(text) ||
    /\b(?:introduction\s+to|fundamentals?\s+of|principles?\s+of|essentials?\s+of|a\s+course\s+in)\b/i.test(t);
  const monographCue = /\b(?:monograph|research\s+monograph)\b/i.test(text);
  const prefaceCue = /\b(?:preface|foreword)\b/i.test(text.slice(0, 40000));

  const explicitTextbook = /\btextbook\b/i.test(text) || /\b(?:worked\s+examples?|exercises?)\b/i.test(text);
  if (pedagogical && (chapterCount >= 3 || explicitTextbook)) {
    evidence.push("pedagogical cues" + (prefaceCue ? " and a preface" : "") + (chapterCount ? `; ${chapterCount} chapters` : ""));
    return out("textbook", "rules:pedagogical", 0.78);
  }
  if (monographCue) {
    evidence.push("the text describes itself as a monograph");
    return out("scientific_monograph", "rules:monograph", 0.72);
  }
  if (chapterCount >= 5) {
    evidence.push(`${chapterCount} chapters with a book-level title`);
    return out(/\b(?:physics|climate|ocean|atmosphere|meteorolog)\b/i.test(t) ? "scientific_monograph" : "textbook", "rules:chapters", 0.6);
  }
  evidence.push("no reliable book-type cue");
  return out("unknown", "rules:none", 0.2);
}

// ---------------------------------------------------------------------------
// Crossref（仅在确为图书类记录时采用）
// ---------------------------------------------------------------------------

async function crossrefByDoi(doi) {
  const res = await llm.requestJson("https://api.crossref.org/works/" + encodeURIComponent(doi), { timeoutMs: 12000 });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json && res.json.message ? res.json.message : null;
}

async function crossrefByTitle(title) {
  const url = "https://api.crossref.org/works?rows=10&query.bibliographic=" + encodeURIComponent(title);
  const res = await llm.requestJson(url, { timeoutMs: 15000 });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const items = (res.json && res.json.message && res.json.message.items) || [];
  let best = null;
  let bestScore = 0;
  for (const it of items) {
    const t = (it.title && it.title[0]) || "";
    const score = structure.titleSim(t, title);
    if (score > bestScore) {
      bestScore = score;
      best = it;
    }
  }
  return { item: best, score: bestScore, items };
}

function crossrefYear(item) {
  const parts =
    (item && item.issued && item.issued["date-parts"] && item.issued["date-parts"][0]) ||
    (item && item["published-print"] && item["published-print"]["date-parts"] && item["published-print"]["date-parts"][0]) ||
    [];
  return parts[0] ? String(parts[0]) : "";
}

function crossrefNames(item) {
  return (item.author || []).map((a) => [a.given, a.family].filter(Boolean).join(" ").trim()).filter(Boolean);
}

function crossrefEditors(item) {
  return (item.editor || []).map((a) => [a.given, a.family].filter(Boolean).join(" ").trim()).filter(Boolean);
}

// ---------------------------------------------------------------------------
// 章节清单（确定性）
// ---------------------------------------------------------------------------

function chaptersFromClean(cleanResult, toc) {
  if (cleanResult && Array.isArray(cleanResult.chapters) && cleanResult.chapters.length) {
    return cleanResult.chapters.map((c, i) => ({
      chapter_id: c.chapter_id || "chapter-" + (i + 1),
      number: c.number || "",
      title: c.title || "",
      start_section: c.start_section || "",
      end_section: c.end_section || "",
      kind: c.kind || "chapter",
      start_line: c.start_line || null,
      end_line: c.end_line || null,
      source: c.source || "markdown",
    }));
  }
  const lines = String((cleanResult && cleanResult.text) || "").split("\n");
  const chapters = structure.extractChapters(lines, toc);
  return chapters.map((c) => ({
    chapter_id: c.chapter_id,
    number: c.number,
    title: c.title,
    start_section: c.start_section,
    end_section: c.end_section,
    kind: c.kind,
    start_line: c.start_line,
    end_line: c.end_line,
    source: c.source,
  }));
}

// ---------------------------------------------------------------------------
// Prompt 变量（真实文档填充，供预览与调用共用）
// ---------------------------------------------------------------------------

/**
 * 构造真实文档的提示词变量。
 * @param {object} doc {md, cleanResult, title, chapters, tags}
 * @param {string} task
 * @param {object} tags
 */
function buildPromptVars(doc, task, tags) {
  const md = String(doc.md || "");
  const cleanText = doc.cleanResult && doc.cleanResult.text ? doc.cleanResult.text : md;
  const lines = md.split("\n");
  const title = doc.title || (doc.cleanResult && doc.cleanResult.title) || firstTitleLine(lines).text;
  const region = frontRegion(lines);
  const authors = doc.authors && doc.authors.length ? doc.authors : extractAuthorsFromLines(lines, region);
  const subtitle = doc.subtitle || extractSubtitle(lines, title);
  const headings = extractOutline(cleanText || md);
  const preface = extractPrefaceText(md);
  const sample = samplePassages(cleanText || md);
  const front = frontMatterText(md);
  const vars = {
    title: title || "（未识别题名 / title not found）",
    subtitle: subtitle || "",
    authors: authors.join("; "),
    headings: headings || "（未识别章节标题 / no headings found）",
    preface: preface || "",
    text: sample,
    frontMatter: front,
    num: tags && tags.keywordCount ? String(tags.keywordCount) : "8",
  };
  return vars;
}

// ---------------------------------------------------------------------------
// LLM 任务
// ---------------------------------------------------------------------------

function llmCfg(settings) {
  const l = (settings && settings.llm) || {};
  return {
    endpoint: String(l.endpoint || "").trim(),
    apiKey: String(l.apiKey || "").trim(),
    modelId: String(l.modelId || "").trim(),
    modelName: String(l.modelName || "").trim(),
    temperature: Number(l.temperature),
    maxTokens: Number(l.maxTokens) || 4096,
    timeoutMs: Number(l.timeoutMs) || 180000,
    reasoningId: String(l.reasoningId || "").trim(),
  };
}

function configured(settings) {
  return !!(settings && settings.llm && String(settings.llm.endpoint || "").trim());
}

async function callTask(task, settings, vars, log) {
  const prompt = settings.prompts && settings.prompts[task];
  const check = validatePrompt(task, prompt);
  if (!check.ok) throw new Error(`Prompt template invalid (${task}): ${check.message}`);
  const built = buildPrompt(task, prompt, vars);
  if (log) log(`LLM task "${task}" → ${settings.llm.endpoint} (${settings.llm.modelId || settings.llm.modelName || "default"})`);
  const content = await llm.chatCompletion(llmCfg(settings), { system: built.system, user: built.user, timeoutMs: llmCfg(settings).timeoutMs });
  return { content, prompt: built };
}

async function extractKeywords({ settings, vars, log }) {
  const num = Math.max(1, Math.min(40, Number(settings.tags.keywordCount) || 8));
  const v = { ...vars, num: String(num) };
  const out = { keywords: [], model: settings.llm.modelId || settings.llm.modelName || "", prompt: null, error: "", source: "not_found" };
  for (let attempt = 0; attempt < 2 && !out.keywords.length; attempt++) {
    try {
      const r = await callTask("keywords", settings, v, log);
      out.prompt = r.prompt;
      const parsed = parseJsonLoose(r.content);
      out.keywords = parseKeywordList(parsed, num);
      if (!out.keywords.length) out.error = "Failed to parse keywords from the LLM output";
      else {
        out.source = "llm";
        out.error = "";
      }
    } catch (e) {
      out.error = e.message;
    }
    if (!out.keywords.length && attempt === 0) v.text = v.text + "\n\nReturn the JSON array only, with no thinking text.";
  }
  return out;
}

async function extractSubject({ settings, vars, log }) {
  const out = { subject: "", topics: [], model: settings.llm.modelId || "", prompt: null, error: "", source: "not_found" };
  try {
    const r = await callTask("subject", settings, vars, log);
    out.prompt = r.prompt;
    const parsed = parseJsonLoose(r.content);
    if (parsed && typeof parsed === "object") {
      out.subject = String(parsed.subject || "").trim().slice(0, 200);
      out.topics = Array.isArray(parsed.topics) ? parsed.topics.map((x) => String(x).trim()).filter(Boolean).slice(0, 12) : [];
      if (out.subject) out.source = "llm";
    } else out.error = "Failed to parse subject JSON from the LLM output";
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

async function classifyWithLlm({ settings, vars, log }) {
  try {
    const r = await callTask("documentType", settings, vars, log);
    const parsed = parseJsonLoose(r.content);
    if (!parsed || !DOC_TYPES.includes(parsed.document_type)) return { error: "Invalid document_type from LLM", prompt: r.prompt };
    return {
      document_type: parsed.document_type,
      document_type_source: "llm",
      document_type_confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0.5)),
      document_type_evidence: Array.isArray(parsed.evidence) ? parsed.evidence.map(String).slice(0, 5) : [],
      prompt: r.prompt,
    };
  } catch (e) {
    return { error: e.message };
  }
}

async function bibliographicWithLlm({ settings, vars, log }) {
  try {
    const r = await callTask("bibliographic", settings, vars, log);
    const parsed = parseJsonLoose(r.content);
    if (!parsed || typeof parsed !== "object") return { error: "Invalid bibliographic JSON from LLM", prompt: r.prompt };
    return { fields: parsed, prompt: r.prompt };
  } catch (e) {
    return { error: e.message };
  }
}

// ---------------------------------------------------------------------------
// 元数据编排
// ---------------------------------------------------------------------------

const EMPTY_FIELDS = {
  title: "",
  subtitle: "",
  authors: [],
  editors: [],
  edition: "",
  publication_year: null,
  publication_date: "",
  publisher: "",
  place_of_publication: "",
  isbn: [],
  doi: "",
  url: "",
  language: "",
  total_pages: null,
};

function noteSet(notes, msg) {
  if (msg && !notes.includes(msg)) notes.push(msg);
}

/**
 * 生成教材元数据（确定性 + 可选 Crossref + 可选 LLM）。
 * @param {object} p {md, cleanResult, filePath, settings, log}
 * @returns {Promise<object>} {fields, provenance, notes, document_type, chapters, keywords, subject, prompts}
 */
async function buildBookMetadata({ md, cleanResult, filePath, settings, log = () => {} }) {
  const lines = String(md || "").split("\n");
  const region = frontRegion(lines);
  const titleInfo = firstTitleLine(lines);
  const titleFromMd = (cleanResult && cleanResult.title) || titleInfo.text || "";
  const fileTitle = titleFromFilename(filePath);
  const notes = [];

  let title = titleFromMd;
  let titleSource = title ? "markdown" : "not_found";
  if (!title && fileTitle) {
    title = fileTitle;
    titleSource = "filename";
  }
  // 全大写书名且文件名提供同一书名时，采用文件名的正常大小写
  if (title && isAllCaps(title) && fileTitle && structure.normTitle(fileTitle) === structure.normTitle(title)) {
    title = fileTitle;
    titleSource = "filename";
  }
  if (!title && fileTitle) {
    title = fileTitle;
    titleSource = "filename";
  }

  const fields = { ...EMPTY_FIELDS, title };
  const provenance = {};
  for (const k of Object.keys(EMPTY_FIELDS)) provenance[k] = k === "title" ? titleSource : "not_found";

  fields.subtitle = extractSubtitle(lines, title);
  if (fields.subtitle) provenance.subtitle = "markdown";

  fields.authors = extractAuthorsFromLines(lines, region);
  if (fields.authors.length) provenance.authors = "markdown";

  fields.editors = extractEditorsFromLines(lines, region);
  if (fields.editors.length) provenance.editors = "markdown";

  fields.edition = extractEdition(md);
  if (fields.edition) provenance.edition = "markdown";

  const year = extractYear(md);
  if (year) {
    fields.publication_year = Number(year);
    provenance.publication_year = "markdown";
  }

  fields.publisher = extractPublisher(md);
  if (fields.publisher) provenance.publisher = "markdown";

  fields.isbn = extractIsbns(String(md || "").slice(0, 40000));
  if (fields.isbn.length) provenance.isbn = "markdown";

  fields.doi = extractDoi(String(md || "").slice(0, 40000));
  if (fields.doi) {
    provenance.doi = "markdown";
    fields.url = "https://doi.org/" + fields.doi;
    provenance.url = "markdown";
  }

  fields.language = languageOf(md);
  if (fields.language) provenance.language = "markdown";

  // ---- Crossref（只在图书类型记录且题名高度匹配时采用） ----
  const useCrossref = !!(settings && settings.tags && settings.tags.useCrossref);
  let crossrefItem = null;
  if (useCrossref) {
    let item = null;
    let score = 0;
    try {
      if (fields.doi) {
        const byDoi = await crossrefByDoi(fields.doi);
        if (byDoi && CROSSREF_BOOK_TYPES.has(String(byDoi.type || "").toLowerCase())) {
          item = byDoi;
          score = structure.titleSim((byDoi.title && byDoi.title[0]) || "", title);
        }
      }
      if (!item && title) {
        const r = await crossrefByTitle(title);
        if (r.item && CROSSREF_BOOK_TYPES.has(String(r.item.type || "").toLowerCase()) && r.score >= 0.86) {
          item = r.item;
          score = r.score;
        } else if (r.item) {
          noteSet(notes, `Crossref: best match "${((r.item.title && r.item.title[0]) || "").slice(0, 120)}" is type ${r.item.type || "unknown"} (similarity ${r.score.toFixed(2)}); not adopted`);
        }
      }
    } catch (e) {
      noteSet(notes, "Crossref lookup failed: " + e.message);
    }
    if (item) {
      crossrefItem = item;
      notes.push(`Crossref book record adopted (title similarity ${score.toFixed(2)})`);
      const crTitle = (item.title && item.title[0]) || "";
      if (!fields.title && crTitle) {
        fields.title = crTitle;
        provenance.title = "crossref";
      }
      if (!fields.authors.length) {
        const names = crossrefNames(item);
        if (names.length) {
          fields.authors = names;
          provenance.authors = "crossref";
        }
      }
      if (!fields.editors.length) {
        const names = crossrefEditors(item);
        if (names.length) {
          fields.editors = names;
          provenance.editors = "crossref";
        }
      }
      if (!fields.publisher && item.publisher) {
        fields.publisher = item.publisher;
        provenance.publisher = "crossref";
      }
      if (fields.publication_year == null && crossrefYear(item)) {
        fields.publication_year = Number(crossrefYear(item));
        provenance.publication_year = "crossref";
      }
      if (!fields.isbn.length && Array.isArray(item.ISBN)) {
        fields.isbn = item.ISBN.map((x) => String(x).replace(/[^0-9Xx]/g, "")).filter(validIsbn);
        if (fields.isbn.length) provenance.isbn = "crossref";
      }
      if (!fields.doi && item.DOI) {
        fields.doi = String(item.DOI).toLowerCase();
        provenance.doi = "crossref";
      }
      if (!fields.url && item.URL) {
        fields.url = item.URL;
        provenance.url = "crossref";
      }
      if (!fields.edition && item["edition-number"]) {
        fields.edition = String(item["edition-number"]);
        provenance.edition = "crossref";
      }
    }
  }

  // ---- 章节（确定性） ----
  const chapters = chaptersFromClean(cleanResult, cleanResult && cleanResult.analysis ? cleanResult.analysis.toc : null);
  const chaptersSource = chapters.length ? "markdown-headings" : "not_found";

  // ---- 文档类型（规则优先；低置信度时 LLM 兜底） ----
  const crossrefType = (crossrefItem && crossrefItem.type) || "";
  let docType = classifyDocument({ title: fields.title, md, chapters, crossrefType, toc: cleanResult && cleanResult.analysis ? cleanResult.analysis.toc : null });
  let docTypePrompt = null;
  if (configured(settings) && settings.tags && settings.tags.useLlmDocType !== false && (docType.document_type === "unknown" || docType.document_type_confidence < 0.6)) {
    const vars = buildPromptVars({ md, cleanResult, title: fields.title, chapters, authors: fields.authors, subtitle: fields.subtitle }, "documentType", settings.tags);
    const r = await classifyWithLlm({ settings, vars, log });
    docTypePrompt = r.prompt || null;
    if (!r.error) {
      docType = {
        document_type: r.document_type,
        document_type_source: r.document_type_source,
        document_type_confidence: r.document_type_confidence,
        document_type_evidence: r.document_type_evidence,
      };
    } else noteSet(notes, "LLM document-type fallback failed: " + r.error);
  }

  // ---- 关键词 ----
  let keywordsOut = { keywords: [], model: settings && settings.llm ? settings.llm.modelId || settings.llm.modelName || "" : "", prompt: null, error: "", source: "not_found" };
  if (settings && settings.tags && settings.tags.fields && settings.tags.fields.keywords) {
    if (!configured(settings)) {
      keywordsOut.error = "LLM endpoint is not configured; keywords were not generated";
    } else {
      const vars = buildPromptVars({ md, cleanResult, title: fields.title, chapters, authors: fields.authors, subtitle: fields.subtitle }, "keywords", settings.tags);
      keywordsOut = await extractKeywords({ settings, vars, log });
    }
  }

  // ---- 主题（可选） ----
  let subjectOut = { subject: "", topics: [], source: "not_found", prompt: null, error: "" };
  if (settings && settings.tags && settings.tags.fields && settings.tags.fields.subject && configured(settings)) {
    const vars = buildPromptVars({ md, cleanResult, title: fields.title, chapters, authors: fields.authors, subtitle: fields.subtitle }, "subject", settings.tags);
    subjectOut = await extractSubject({ settings, vars, log });
  }

  // ---- 书目字段 LLM 兜底（可选；只填空字段，标记未验证） ----
  let biblioPrompt = null;
  if (configured(settings) && settings.tags && settings.tags.useLlmBibliographic) {
    const vars = buildPromptVars({ md, cleanResult, title: fields.title, chapters, authors: fields.authors, subtitle: fields.subtitle }, "bibliographic", settings.tags);
    const r = await bibliographicWithLlm({ settings, vars, log });
    biblioPrompt = r.prompt || null;
    if (r.error) noteSet(notes, "LLM bibliographic fallback failed: " + r.error);
    else if (r.fields) {
      const f = r.fields;
      const fill = (key, value, validator) => {
        const current = fields[key];
        const empty = Array.isArray(current) ? current.length === 0 : current === "" || current === null;
        if (!empty) return;
        let v = value;
        if (typeof v === "string") v = v.trim();
        if (v == null || v === "" || (Array.isArray(v) && !v.length)) return;
        if (validator && !validator(v)) return;
        fields[key] = v;
        provenance[key] = "llm"; // LLM 推断：未外部验证
      };
      fill("subtitle", f.subtitle, (v) => String(v).length <= 200);
      fill("edition", f.edition, (v) => String(v).length <= 80);
      fill("publisher", f.publisher, (v) => String(v).length <= 160);
      fill("place_of_publication", f.place_of_publication, (v) => String(v).length <= 120);
      fill("publication_year", f.publication_year == null ? null : Number(f.publication_year), (v) => v >= 1400 && v <= 2100);
      fill("isbn", Array.isArray(f.isbn) ? f.isbn.map((x) => String(x).replace(/[^0-9Xx]/g, "")).filter(validIsbn) : [], (v) => v.length > 0);
      fill("doi", f.doi, (v) => /^10\.\d{4,9}\//.test(String(v)));
      fill("language", f.language, (v) => /^[a-z]{2}(?:-[A-Za-z]{2,})?$/.test(String(v)));
      if (Array.isArray(f.authors) && f.authors.length && !fields.authors.length) {
        const names = f.authors.map(cleanPersonName).filter(plausiblePersonName).slice(0, 20);
        if (names.length) {
          fields.authors = names;
          provenance.authors = "llm";
        }
      }
      if (Array.isArray(f.editors) && f.editors.length && !fields.editors.length) {
        const names = f.editors.map(cleanPersonName).filter(plausiblePersonName).slice(0, 20);
        if (names.length) {
          fields.editors = names;
          provenance.editors = "llm";
        }
      }
      if (provenance.publisher === "llm" || provenance.publication_year === "llm") {
        noteSet(notes, "Some bibliographic fields were inferred by the LLM from the supplied front matter and are marked as unverified (source: llm)");
      }
    }
  }

  // ---- 统计 ----
  const stats = computeStatistics(md, cleanResult, chapters, cleanResult && cleanResult.stats);

  return {
    fields,
    provenance,
    notes,
    document_type: docType,
    chapters,
    chapters_source: chaptersSource,
    keywords: keywordsOut,
    subject: subjectOut,
    statistics: stats,
    prompts: {
      documentType: docTypePrompt,
      keywords: keywordsOut.prompt || null,
      subject: subjectOut.prompt || null,
      bibliographic: biblioPrompt,
    },
  };
}

function computeStatistics(md, cleanResult, chapters, cleanStats) {
  const src = String(md || "");
  const outText = cleanResult && cleanResult.text ? cleanResult.text : src;
  const count = (re) => (src.match(re) || []).length;
  return {
    source_chars: src.length,
    cleaned_chars: outText.length,
    source_lines: src.split("\n").length,
    cleaned_lines: outText.split("\n").length,
    chapters: chapters.length,
    equations: count(/\\tag\s*\{/g),
    figures: count(/^FIGURE\s+[0-9A-Z.]+\./gmi),
    tables: count(/^TABLE\s+•?\s*[0-9A-Z.]+/gmi),
    references: cleanResult && cleanResult.stats ? cleanResult.stats.referenceEntries : 0,
    citations: (src.match(/\([A-Z][^()]{1,80}(?:19|20)\d{2}[a-z]?[^()]*\)/g) || []).length,
    cleaned_stats: cleanStats || null,
  };
}

/** 只做确定性元数据（不联网、不调 LLM）；供界面“提取元数据预览”使用 */
async function previewMetadata({ md, cleanResult, filePath, settings }) {
  const lines = String(md || "").split("\n");
  const region = frontRegion(lines);
  const titleInfo = firstTitleLine(lines);
  const cleanTitle = (cleanResult && cleanResult.title) || titleInfo.text || "";
  const fileTitle = titleFromFilename(filePath);
  const title = cleanTitle || fileTitle;
  const fields = {
    title,
    subtitle: extractSubtitle(lines, title),
    authors: extractAuthorsFromLines(lines, region),
    editors: extractEditorsFromLines(lines, region),
    edition: extractEdition(md),
    publication_year: extractYear(md) ? Number(extractYear(md)) : null,
    publisher: extractPublisher(md),
    isbn: extractIsbns(md),
    doi: extractDoi(md),
    language: languageOf(md),
  };
  const chapters = chaptersFromClean(cleanResult, cleanResult && cleanResult.analysis ? cleanResult.analysis.toc : null);
  const docType = classifyDocument({ title, md, chapters, toc: cleanResult && cleanResult.analysis ? cleanResult.analysis.toc : null });
  return { fields, chapters, document_type: docType, statistics: computeStatistics(md, cleanResult, chapters, cleanResult && cleanResult.stats) };
}

module.exports = {
  DOC_TYPES,
  CROSSREF_BOOK_TYPES,
  validIsbn,
  parseJsonLoose,
  parseKeywordList,
  titleFromFilename,
  languageOf,
  firstTitleLine,
  frontRegion,
  extractAuthorsFromLines,
  extractEditorsFromLines,
  extractIsbns,
  extractYear,
  extractPublisher,
  extractEdition,
  extractDoi,
  extractSubtitle,
  extractPrefaceText,
  extractOutline,
  samplePassages,
  frontMatterText,
  classifyDocument,
  crossrefByDoi,
  crossrefByTitle,
  chaptersFromClean,
  buildPromptVars,
  buildBookMetadata,
  previewMetadata,
  computeStatistics,
  extractKeywords,
  extractSubject,
  configured,
  llmCfg,
};
