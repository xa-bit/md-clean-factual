"use strict";

/**
 * 教材 / 专著结构识别（纯确定性解析，无 LLM、无副作用）。
 *
 * 负责：
 * - 识别目录（Table of Contents）：目录是结构信息，不是正文科学内容；
 * - 从目录提取章 / 附录清单，用于恢复正文丢失的章编号与章标题；
 * - 识别前置内容（Preface / Foreword / List of Symbols / Nomenclature / Glossary）；
 * - 识别后置索引（Name Index / Subject Index）与封底简介（出版包装）；
 * - 识别标题层级：编号深度优先（1 / 1.1 / 1.1.1 / A1 / A4.1），
 *   修正 MinerU 把章、节、小节拍平成同一级的问题；不新造编号、不改写标题文字；
 * - 输出章节清单（chapter metadata 的确定性来源）。
 */

// ---------------------------------------------------------------------------
// 通用文本工具
// ---------------------------------------------------------------------------

function stripHeadingMarkup(s) {
  return String(s || "")
    .replace(/^\s*#{1,6}\s*/, "")
    .replace(/^\s*\*\*(.*?)\*\*\s*$/, "$1")
    .replace(/\s+$/, "")
    .trim();
}

/** 归一化标题用于相似度匹配：去编号、去标点、小写 */
function normTitle(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/^\s*#{1,6}\s*/, "")
    .replace(/^\s*(?:chapter|part)\s+[ivxlcdm\d]+\s*[.:]?\s*/i, "")
    .replace(/^\s*appendix\s+[a-z]\s*[.:]?\s*/i, "")
    .replace(/^\s*\d+(?:\.\d+)*[.]?\s+/, "")
    .replace(/^\s*[a-z]\d+(?:\.\d+)?[.]?\s+/i, "")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
    .trim();
}

/** 标题词集合 Dice 相似度（0-1） */
function titleSim(a, b) {
  const ta = new Set(normTitle(a).split(/\s+/).filter(Boolean));
  const tb = new Set(normTitle(b).split(/\s+/).filter(Boolean));
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return (2 * inter) / (ta.size + tb.size);
}

const ROMAN_RE = /^[IVXLC]{1,7}$/;

/**
 * 解析标题的编号：
 * - 章：`1. Introduction` / `Chapter 1. Introduction` / `1 Introduction`
 * - 罗马章：`I. INTRODUCTION`
 * - 节：`2.1 Introduction`（depth 2）、`2.2.1 ...`（depth 3）
 * - 附录章：`Appendix A: Title`
 * - 附录节：`A1. INTRODUCTION`（depth 2）、`A4.1 Linear quantities`（depth 3）
 * @returns {null|{kind:string, number:string, depth:number, title:string, letter?:string}}
 */
function cleanParsedTitle(s) {
  return String(s || "")
    .replace(/\s+[.·]\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseHeadingNumber(text) {
  const t = stripHeadingMarkup(text);
  let m;

  m = t.match(/^Chapter\s+(\d{1,3})\b\s*[.:]?\s*(.*)$/i);
  if (m) return { kind: "chapter", number: m[1], depth: 1, title: cleanParsedTitle(m[2]) };

  m = t.match(/^Appendix\s+([A-Z])\b\s*[:.]?\s*(.*)$/i);
  if (m) return { kind: "appendix", number: m[1].toUpperCase(), depth: 1, title: cleanParsedTitle(m[2]), letter: m[1].toUpperCase() };

  m = t.match(/^([A-Z])(\d+)(?:\.(\d+))?[.]?\s+(.+)$/);
  if (m) {
    const number = m[1] + m[2] + (m[3] ? "." + m[3] : "");
    return { kind: "appendix-section", number, depth: m[3] ? 3 : 2, title: cleanParsedTitle(m[4]), letter: m[1] };
  }

  m = t.match(/^(\d+(?:\.\d+)+)[.]?\s+(.+)$/);
  if (m) {
    const num = m[1].replace(/\.$/, "");
    return { kind: "section", number: num, depth: num.split(".").length, title: cleanParsedTitle(m[2]) };
  }

  m = t.match(/^(\d{1,3})[.]\s+(.+)$/);
  if (m) return { kind: "chapter", number: m[1], depth: 1, title: cleanParsedTitle(m[2]) };

  m = t.match(/^(\d{1,3})\s+([A-Z][A-Za-z\u4e00-\u9fff].*)$/);
  if (m) return { kind: "chapter", number: m[1], depth: 1, title: cleanParsedTitle(m[2]) };

  m = t.match(/^([IVXLC]{1,7})[.]\s+(.+)$/);
  if (m && ROMAN_RE.test(m[1])) return { kind: "roman-chapter", number: m[1], depth: 1, title: cleanParsedTitle(m[2]) };

  return null;
}

function headingLineIndex(line) {
  const m = String(line || "").match(/^\s*(#{1,6})\s+(.+?)\s*$/);
  return m ? { level: m[1].length, text: stripHeadingMarkup(m[2]) } : null;
}

/** 受保护行：代码围栏、行间公式、HTML 表格。这些行绝不做标题识别或文本改写。 */
function protectedMask(lines) {
  const mask = new Uint8Array(lines.length);
  let inFence = false;
  let inDisplay = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*```/.test(l)) {
      mask[i] = 1;
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      mask[i] = 1;
      continue;
    }
    if (inDisplay) {
      mask[i] = 1;
      if (/\$\$/.test(l) || /\\\]/.test(l)) inDisplay = false;
      continue;
    }
    if (/^\s*\$\$/.test(l)) {
      mask[i] = 1;
      if ((l.match(/\$\$/g) || []).length % 2 === 0) inDisplay = false;
      else inDisplay = true;
      continue;
    }
    if (/^\s*\\\[/.test(l)) {
      mask[i] = 1;
      if (!/\\\]/.test(l)) inDisplay = true;
      continue;
    }
  }
  return mask;
}

function collectHeadings(lines, mask) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (mask && mask[i]) continue;
    const h = headingLineIndex(lines[i]);
    if (!h) continue;
    out.push({ idx: i, level: h.level, text: h.text, parsed: parseHeadingNumber(h.text) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 目录识别
// ---------------------------------------------------------------------------

const FRONT_MATTER_RE =
  /^(?:preface|foreword|prologue|acknowledg(?:e)?ments?|about the authors?|contents|table of contents|list of (?:figures|tables|contributors|symbols|maps|plates|abbreviations)|nomenclature|notation|glossary|abbreviations|symbols)\b/i;

const BACK_MATTER_RE =
  /^(?:references?|bibliography|literature cited|works cited|further reading|suggested reading|references and notes|name index|subject index|author index|index|appendices|appendix)\b/i;

const INDEX_HEADING_RE = /^(?:(?:name|subject|author|place|topic|general)\s+)?index$/i;

function isTocSubEntry(line) {
  const t = stripHeadingMarkup(line);
  if (!t) return false;
  if (/^Appendix\s+[A-Z]\b/i.test(t)) return t.length <= 200;
  return /^(?:\d+(?:\.\d+)+|\d{1,2}\.|[A-Z]\d+(?:\.\d+)?\.?)\s+\S/.test(t) && t.length <= 160;
}

/** 单行目录项的页码（点线 / 多空格 / 编号后单空格 / 附录项） */
function parseTocLine(line) {
  const raw = stripHeadingMarkup(line);
  if (!raw) return null;
  let m = raw.match(/^(.+?)\s*(?:\.{3,}|…{2,}|·{2,}|\.\s\.\s\.)\s*([ivxlcdm]+|\d{1,4})$/i);
  if (m) return { text: m[1].trim(), page: m[2], dotted: true };
  m = raw.match(/^(.+?)\s{2,}([ivxlcdm]+|\d{1,4})$/i);
  if (m) return { text: m[1].trim(), page: m[2], spaced: true };
  m = raw.match(/^((?:\d+(?:\.\d+)*\.?|[A-Z]\d+(?:\.\d+)?\.?)\s+.+?)\s+(\d{1,4})$/);
  if (m) return { text: m[1].trim(), page: m[2], numbered: true };
  m = raw.match(/^(Appendix\s+[A-Z]\b.*?)\s+(\d{1,4})$/i);
  if (m) return { text: m[1].trim(), page: m[2], appendix: true };
  m = raw.match(/^(Foreword|Preface|Acknowledg(?:e)?ments?|Contents|List of [A-Za-z ]+|References|Bibliography|Name Index|Subject Index|Author Index|Appendix [A-Z])\s+([ivxlcdm]+|\d{1,4})$/i);
  if (m) return { text: m[1].trim(), page: m[2] };
  return null;
}

/**
 * 无页码目录兜底：标题 "Contents" / "Table of Contents" 后紧跟 ≥5 个编号章节条目。
 * 仅用于 MinerU 输出丢失页码的目录；条目文字与编号保持不变，只用于结构识别与移除。
 */
function detectTocWithoutPages(lines, mask) {
  const limit = Math.min(lines.length, Math.max(200, Math.floor(lines.length * 0.25)));
  let start = -1;
  for (let i = 0; i < limit; i++) {
    if (mask && mask[i]) continue;
    const h = headingLineIndex(lines[i]);
    if (h && /^(?:table of )?contents$/i.test(h.text.trim())) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;
  let end = start;
  let count = 0;
  let nonBlank = 0;
  const seenNumbers = new Set();
  for (let i = start + 1; i < lines.length; i++) {
    if (mask && mask[i]) break;
    const line = lines[i];
    if (!line.trim()) continue;
    nonBlank++;
    const t = stripHeadingMarkup(line).replace(/^[-*•]\s+/, "");
    const parsed = parseHeadingNumber(t);
    const isEntry = !!parsed || FRONT_MATTER_RE.test(t) || /^(?:references?|bibliography|name index|subject index|index)$/i.test(t);
    if (!isEntry) break;
    // 同一编号再次出现 = 正文标题重复了目录项，目录结束（无页码目录无法用页码判断边界）
    if (parsed && parsed.number) {
      const key = parsed.kind + ":" + parsed.number;
      if (seenNumbers.has(key)) break;
      seenNumbers.add(key);
    }
    count++;
    end = i;
    if (count > 500) break;
  }
  if (count < 5 || nonBlank < 5) return null;
  const entries = [];
  for (let j = start + 1; j <= end; j++) {
    const line = lines[j];
    if (!line.trim()) continue;
    const t = stripHeadingMarkup(line).replace(/^[-*•]\s+/, "");
    const parsed = parseHeadingNumber(t);
    let kind = "unknown";
    if (parsed) {
      if (parsed.kind === "chapter" || parsed.kind === "roman-chapter") kind = "chapter";
      else if (parsed.kind === "appendix") kind = "appendix";
      else if (parsed.kind === "section" || parsed.kind === "appendix-section") kind = "section";
    } else if (FRONT_MATTER_RE.test(t)) kind = "frontmatter";
    else if (INDEX_HEADING_RE.test(t) || /^(?:references?|bibliography)$/i.test(t)) kind = "backmatter";
    entries.push({ line: j, kind, number: parsed ? parsed.number : "", title: parsed ? parsed.title : t, page: "", raw: line.trim() });
  }
  const chapters = [];
  const frontMatter = [];
  for (const e of entries) {
    if ((e.kind === "chapter" || e.kind === "appendix") && !chapters.some((c) => c.number === e.number)) {
      chapters.push({ number: e.number, title: e.title, page: "", kind: e.kind, titleNorm: normTitle(e.title) });
    } else if (e.kind === "frontmatter" && !frontMatter.some((f) => normTitle(f.title) === normTitle(e.title))) {
      frontMatter.push({ title: e.title, page: "" });
    }
  }
  return { start, end, entries, chapters, frontMatter, count, noPageNumbers: true };
}

/**
 * 识别目录区域。
 * 条件：前 25% 内出现 ≥8 个带页码的目录项；区域一直到第一个非目录标题/长正文段落。
 * @returns {null|{start:number,end:number,entries:object[],chapters:object[],frontMatter:object[],count:number}}
 */
function detectToc(lines, mask) {
  const limit = Math.min(lines.length, Math.max(400, Math.floor(lines.length * 0.25)));
  let start = -1;
  for (let i = 0; i < limit; i++) {
    if (mask && mask[i]) continue;
    if (parseTocLine(lines[i])) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;

  // 目录标题（"Contents" / "Table of Contents"）紧邻在首个目录项之前时，一并纳入目录区
  for (let j = start - 1; j >= Math.max(0, start - 4); j--) {
    const h = headingLineIndex(lines[j]);
    if (h && /^(?:table of )?contents$/i.test(h.text.trim())) {
      start = j;
      break;
    }
  }

  let last = start;
  let pageEntries = 0;
  let lastPageEntry = -1;
  const pageEntryTitles = new Set(); // 带页码目录项的标题（用于识别正文中重复的章标题）
  let i = start;
  for (; i < lines.length; i++) {
    if (mask && mask[i]) break;
    const line = lines[i];
    if (!line.trim()) continue;
    if (i === start && /^(?:table of )?contents$/i.test(stripHeadingMarkup(line))) {
      last = i;
      continue;
    }
    const toc = parseTocLine(line);
    if (toc) {
      if (toc.page) {
        pageEntries++;
        lastPageEntry = i;
        const t = parseHeadingNumber(toc.text);
        pageEntryTitles.add(normTitle(t ? t.title : toc.text));
      }
      last = i;
      continue;
    }

    const isHeading = /^\s*#{1,6}\s+/.test(line);
    const sub = isTocSubEntry(line);

    // 无页码的标题行：若是某个“带页码目录项”在正文中的重复（如 # 1. Introduction），
    // 说明目录已经结束；否则（如 Appendix B 无页码、Contents）在目录区内视为目录条目。
    if (isHeading) {
      if (sub) {
        const t = parseHeadingNumber(stripHeadingMarkup(line));
        const key = normTitle(t ? t.title : stripHeadingMarkup(line));
        if (pageEntryTitles.has(key)) break; // 正文章标题重复了目录项 → 目录结束
        if (lastPageEntry >= 0 && i - lastPageEntry <= 40) {
          last = i;
          continue;
        }
        break;
      }
      break; // 非编号标题（List of Symbols / Preface …）→ 目录结束
    }

    if (sub) {
      if (lastPageEntry >= 0 && i - lastPageEntry <= 25) {
        last = i;
        continue;
      }
      break;
    }
    // 非目录行：正文段落即视为目录结束；短行只在紧邻目录项时容忍
    if (line.trim().length > 120) break;
    if (lastPageEntry >= 0 && i - lastPageEntry <= 6) continue;
    break;
  }
  if (pageEntries < 8) return null;

  const entries = [];
  for (let j = start; j <= last && j < lines.length; j++) {
    const line = lines[j];
    if (!line.trim()) continue;
    const toc = parseTocLine(line);
    const text = toc ? toc.text : stripHeadingMarkup(line);
    if (!text) continue;
    const parsed = parseHeadingNumber(text);
    let kind = "unknown";
    if (parsed) {
      if (parsed.kind === "chapter" || parsed.kind === "roman-chapter") kind = "chapter";
      else if (parsed.kind === "appendix") kind = "appendix";
      else if (parsed.kind === "section" || parsed.kind === "appendix-section") kind = "section";
    } else if (FRONT_MATTER_RE.test(text)) {
      kind = "frontmatter";
    } else if (INDEX_HEADING_RE.test(text) || /^(?:references?|bibliography|further reading|suggested reading)$/i.test(text)) {
      kind = "backmatter";
    }
    entries.push({
      line: j,
      kind,
      number: parsed ? parsed.number : "",
      title: parsed ? parsed.title : text,
      page: toc ? toc.page : "",
      raw: line.trim(),
    });
  }

  const chapters = [];
  const frontMatter = [];
  for (const e of entries) {
    if (e.kind === "chapter" || e.kind === "appendix") {
      if (!chapters.some((c) => c.number === e.number)) {
        chapters.push({ number: e.number, title: e.title, page: e.page, kind: e.kind, titleNorm: normTitle(e.title) });
      }
    } else if (e.kind === "frontmatter") {
      if (!frontMatter.some((f) => normTitle(f.title) === normTitle(e.title))) {
        frontMatter.push({ title: e.title, page: e.page });
      }
    }
  }
  return { start, end: last, entries, chapters, frontMatter, count: entries.length };
}

// ---------------------------------------------------------------------------
// 索引识别（Name Index / Subject Index）
// ---------------------------------------------------------------------------

function letterHeading(line) {
  const h = headingLineIndex(line);
  if (!h) return null;
  const t = h.text.trim();
  if (/^[A-Za-z]$/.test(t)) return t.toUpperCase();
  // MinerU 常把索引字母标题 O / I 识别成数字 0 / 1
  if (t === "0") return "O";
  if (t === "1") return "I";
  return null;
}

function isAlphabetRestart(prev, cur) {
  if (!prev || !cur) return false;
  const p = prev.charCodeAt(0);
  const c = cur.charCodeAt(0);
  return c <= p && p >= 87; // W / X / Y / Z 之后重新从 A 开始 = 新索引
}

/**
 * 识别索引区域：优先识别 "Name Index"/"Subject Index"/"Index" 标题（删到下一个非索引标题），
 * 无标题时按“单字母标题连续段 + 字母表重启”识别（MinerU 常丢失索引标题）。
 * 只在文档后 45% 生效，避免误删正文中的 A/B/C 小节标题。
 */
function detectIndexes(lines, backCoverStart) {
  const limit = backCoverStart == null ? lines.length : backCoverStart;
  const floor = Math.floor(lines.length * 0.45);

  let headed = -1;
  let headedKind = "";
  for (let i = floor; i < limit; i++) {
    const h = headingLineIndex(lines[i]);
    if (!h) continue;
    if (INDEX_HEADING_RE.test(h.text.trim())) {
      headed = i;
      headedKind = /name/i.test(h.text) ? "name" : /subject/i.test(h.text) ? "subject" : "index";
      break;
    }
  }
  if (headed >= 0) {
    // 删到下一个非索引、非单字母标题（如 Glossary）或封底
    let end = limit;
    for (let i = headed + 1; i < limit; i++) {
      const h = headingLineIndex(lines[i]);
      if (!h) continue;
      if (letterHeading(lines[i])) continue;
      if (INDEX_HEADING_RE.test(h.text.trim())) continue;
      end = i;
      break;
    }
    return [{ start: headed, end, kind: headedKind, heading: stripHeadingMarkup(lines[headed]), letters: 0 }];
  }

  // 无标题：找单字母标题连续段
  const letters = [];
  for (let i = floor; i < limit; i++) {
    const L = letterHeading(lines[i]);
    if (L) letters.push({ idx: i, letter: L });
  }
  if (letters.length < 6) return [];
  const runs = [];
  let cur = [];
  for (const item of letters) {
    if (cur.length && isAlphabetRestart(cur[cur.length - 1].letter, item.letter)) {
      runs.push(cur);
      cur = [];
    }
    cur.push(item);
  }
  if (cur.length) runs.push(cur);
  const out = [];
  for (let r = 0; r < runs.length; r++) {
    const run = runs[r];
    if (run.length < 5) continue;
    const start = run[0].idx;
    const end = r + 1 < runs.length ? runs[r + 1][0].idx : limit;
    if (end - start < 10) continue;
    out.push({ start, end, kind: "index", heading: "", letters: run.length });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 封底 / 作者简介
// ---------------------------------------------------------------------------

const BACK_COVER_CUE_RE =
  /(?:\bis (?:a\s+)?(?:professor|senior|director|reader|lecturer|research)|university of|institute of|ph\.?\s?d\b|is the author of|has (?:taught|published|written)|recent .{0,40}studies|this (?:book|volume|work)|in this (?:book|volume)|about the authors?)/i;
const BACK_COVER_CUE_GLOBAL = new RegExp(BACK_COVER_CUE_RE.source, "gi");

/**
 * 识别封底简介：文档后 20% 内、标题与书名相同的标题行，其后文本含作者简介/营销文案特征。
 * 也识别 "About the Author(s)" 尾节。
 */
function detectBackCover(lines, title) {
  const n = lines.length;
  const nt = normTitle(title);
  for (let i = n - 1; i >= Math.floor(n * 0.8); i--) {
    const h = headingLineIndex(lines[i]);
    if (!h) continue;
    const t = h.text.trim();
    if (/^about the authors?$/i.test(t)) {
      return { start: i, end: n, kind: "about-authors", heading: t };
    }
    if (nt && normTitle(t) === nt && i > Math.floor(n * 0.85)) {
      const tail = lines.slice(i + 1, Math.min(n, i + 40)).join(" ");
      if (BACK_COVER_CUE_RE.test(tail)) return { start: i, end: n, kind: "back-cover", heading: t };
    }
  }
  // 通用兜底：文档最后 15% 的短尾节，含 2 处以上营销 / 作者简介特征（标题不必重复书名）
  for (let i = n - 1; i >= Math.floor(n * 0.85); i--) {
    const h = headingLineIndex(lines[i]);
    if (!h) continue;
    const tail = lines.slice(i + 1, n).join(" ").trim();
    if (!tail || tail.length > 4000) continue;
    const cues = (tail.match(BACK_COVER_CUE_GLOBAL) || []).length;
    if (cues >= 2) return { start: i, end: n, kind: "back-cover-blurb", heading: h.text.trim() };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 标题结构规范化
// ---------------------------------------------------------------------------

const FRONT_MATTER_LEVEL2_RE =
  /^(?:preface|foreword|prologue|acknowledg(?:e)?ments?|about the authors?|contents|table of contents|list of (?:figures|tables|contributors|symbols|maps|plates|abbreviations)|nomenclature|notation|glossary|abbreviations|symbols)\b/i;

/**
 * 标题层级与章编号规范化。
 * - 首个标题（书名）统一为 H1；
 * - 章 / 附录章 = H2，节 = H3，小节 = H4 …（编号深度优先，修正 MinerU 拍平）；
 * - 丢失编号的章标题按本书目录恢复编号（仅当标题与目录条目匹配）；
 * - 章标题完全丢失时，在该章首个 `N.M` 节前补回 `## N. 目录标题`；
 * - 附录标题统一为 `Appendix A. 目录标题`；
 * - 不重排编号、不改写标题文字。
 *
 * @param {string[]} lines
 * @param {object} analysis {toc}
 * @param {object} options
 * @param {object} stats 累加 book* 统计
 * @returns {string[]}
 */
function normalizeHeadingStructure(lines, analysis, options, stats) {
  const o = options || {};
  const mask = protectedMask(lines);
  const heads = collectHeadings(lines, mask);
  if (!heads.length) return lines;

  const tocChapters = (analysis && analysis.toc && analysis.toc.chapters) || [];
  const titleHead = heads[0];
  const out = lines.slice();
  // 最后一个章 / 附录标题的位置：用于区分“章末参考文献”（H3）与“全书参考文献”（H2）
  let lastChapterIdx = -1;
  for (const h of heads) {
    if (h.parsed && (h.parsed.kind === "chapter" || h.parsed.kind === "roman-chapter" || h.parsed.kind === "appendix")) {
      lastChapterIdx = h.idx;
    }
  }

  // 1) 书名提升为 H1
  if (titleHead.level !== 1) {
    out[titleHead.idx] = "#".repeat(1) + " " + titleHead.text;
    titleHead.level = 1;
    if (stats) stats.titleHeadingPromoted = (stats.titleHeadingPromoted || 0) + 1;
  }

  const changed = new Set();
  let currentFrontMatter = false;

  for (let k = 1; k < heads.length; k++) {
    const h = heads[k];
    const parsed = h.parsed;
    let newLevel = h.level;

    if (parsed) {
      currentFrontMatter = false;
      if (parsed.kind === "chapter" || parsed.kind === "roman-chapter" || parsed.kind === "appendix") {
        newLevel = 2;
      } else if (parsed.kind === "section" || parsed.kind === "appendix-section") {
        newLevel = Math.min(6, parsed.depth + 1);
      }
    } else {
      // 无编号标题
      const fm = FRONT_MATTER_LEVEL2_RE.test(h.text);
      if (fm) {
        newLevel = 2;
        currentFrontMatter = true;
      } else if (currentFrontMatter && h.level >= 2) {
        // 前置内容（如 List of Symbols）下的子标题
        newLevel = 3;
      } else if (/^Part\s+[IVXLC\d]+/i.test(h.text)) {
        newLevel = 2;
        currentFrontMatter = false;
      } else if (BACK_MATTER_RE.test(h.text)) {
        // 章末 References / Further Reading 作为该章下级（H3）；全书文末参考文献为 H2
        newLevel = h.idx < lastChapterIdx || h.level >= 3 ? 3 : 2;
        currentFrontMatter = false;
      } else {
        // 尝试按目录恢复章编号（仅章级标题）
        const match = tocChapters.find((c) => titleSim(c.title, h.text) >= 0.86);
        if (match && o.restoreChapterNumbers) {
          const prefix =
            match.kind === "appendix" ? `Appendix ${match.number}. ` : `${match.number}. `;
          // 标题文字取本书目录条目（同一标题，仅修正 MinerU 的空格/大小写伪影）
          out[h.idx] = "#".repeat(2) + " " + prefix + match.title;
          newLevel = 2;
          currentFrontMatter = false;
          if (stats) stats.chapterNumbersRestored = (stats.chapterNumbersRestored || 0) + 1;
        } else {
          // 无编号、无目录对应：按原层级下移一级（H1→H2、H2→H3…），保留相对层次
          newLevel = Math.min(6, Math.max(2, h.level + 1));
        }
      }
    }

    if (newLevel !== h.level) {
      const text = stripHeadingMarkup(out[h.idx]);
      out[h.idx] = "#".repeat(newLevel) + " " + text;
      changed.add(h.idx);
    }
  }

  if (stats) stats.headingLevelsFixed = (stats.headingLevelsFixed || 0) + changed.size;

  // 1b) 附录标题统一为 "Appendix A. Title"（保留原标题文字，仅规范标点）
  for (let k = 1; k < heads.length; k++) {
    const h = heads[k];
    if (h.parsed && h.parsed.kind === "appendix" && h.parsed.title) {
      const canonical = `Appendix ${h.parsed.number}. ${h.parsed.title}`;
      const current = stripHeadingMarkup(out[h.idx]);
      if (current !== canonical) {
        out[h.idx] = "#".repeat(2) + " " + canonical;
        if (stats) stats.appendixHeadingsNormalized = (stats.appendixHeadingsNormalized || 0) + 1;
      }
    }
  }

  // 2) 章标题完全丢失时按目录补回
  if (o.insertMissingChapterHeadings && tocChapters.length) {
    insertMissingChapters(out, tocChapters, stats);
  }
  return out;
}

/** 从 1.1 节向前回退连续长正文段落，返回章导言起始行（仅用于第 1 章缺失标题） */
function chapterIntroStart(lines, target) {
  let j = target - 1;
  let candidate = target;
  while (j > 0) {
    while (j > 0 && !lines[j].trim()) j--;
    if (j <= 0) break;
    let k = j;
    while (k > 0 && lines[k - 1].trim()) k--;
    const first = lines[k].trim();
    const text = lines.slice(k, j + 1).join(" ");
    const prose =
      text.length >= 200 &&
      !/^#{1,6}\s/.test(first) &&
      !/^(?:\||\$|!\[|<|[-*+]\s|>)/.test(first) &&
      !/\$[^$]+\$/.test(first);
    if (!prose) break;
    candidate = k;
    j = k - 1;
  }
  return candidate;
}

/** 在 `N.M` / `A1` 首个节标题之前插入缺失的章标题（标题与编号均来自本书目录） */
function insertMissingChapters(lines, tocChapters, stats) {
  const mask = protectedMask(lines);
  const heads = collectHeadings(lines, mask);
  const existingNumbers = new Set();
  const existingTitles = [];
  for (const h of heads) {
    if (h.parsed && (h.parsed.kind === "chapter" || h.parsed.kind === "roman-chapter" || h.parsed.kind === "appendix")) {
      existingNumbers.add(String(h.parsed.number).toUpperCase());
      existingTitles.push(h.parsed.title);
    } else if (!h.parsed) {
      // 只把“无编号标题”当作可能的章标题；节标题（如 2.1 INTRODUCTION）不能证明第 1 章存在
      existingTitles.push(h.text);
    }
  }

  const inserts = [];
  for (const c of tocChapters) {
    const num = String(c.number).toUpperCase();
    if (existingNumbers.has(num)) continue;
    if (existingTitles.some((t) => titleSim(t, c.title) >= 0.9)) continue;
    // 该章的第一个节
    let target = -1;
    for (const h of heads) {
      if (!h.parsed) continue;
      if (c.kind === "appendix" || /^[A-Z]$/.test(num)) {
        if (h.parsed.kind === "appendix-section" && String(h.parsed.letter).toUpperCase() === num) {
          target = h.idx;
          break;
        }
      } else if (h.parsed.kind === "section" && String(h.parsed.number).startsWith(num + ".")) {
        target = h.idx;
        break;
      }
    }
    if (target < 0) continue;
    // 第 1 章的特殊处理：章标题完全丢失时，正文前通常还有一段无标题的章导言。
    // 从 1.1 向前回退连续的“长正文段落”，把章标题插在导言之前（不回退到前置内容的短定义/公式行）。
    let at = target;
    if (num === "1") at = chapterIntroStart(lines, target);
    const heading = c.kind === "appendix" || /^[A-Z]$/.test(num) ? `Appendix ${num}. ${c.title}` : `${num}. ${c.title}`;
    inserts.push({ idx: at, line: "## " + heading });
  }
  if (!inserts.length) return;
  // 从后往前插入，避免行号偏移
  inserts.sort((a, b) => b.idx - a.idx);
  for (const ins of inserts) {
    // 插到目标节前的空行之后（保持排版：标题前留空行）
    let at = ins.idx;
    while (at > 0 && !lines[at - 1].trim()) at--;
    lines.splice(at, 0, "", ins.line, "");
    if (stats) stats.chaptersInserted = (stats.chaptersInserted || 0) + 1;
  }
}

// ---------------------------------------------------------------------------
// 章节清单（chapter metadata）
// ---------------------------------------------------------------------------

/**
 * 从规范化后的 Markdown 提取章节清单（确定性，供 tags.json 使用）。
 * 只输出实际存在的章节：章标题 + 该章首个/末个节编号 + 行号。
 * @returns {object[]}
 */
function extractChapters(lines, toc) {
  const mask = protectedMask(lines);
  const heads = collectHeadings(lines, mask);
  const tocMap = new Map(((toc && toc.chapters) || []).map((c) => [String(c.number).toUpperCase(), c]));
  const chapters = [];
  let current = null;

  const pushCurrent = (endLine) => {
    if (!current) return;
    const { sections, ...rest } = current;
    // 顶层节（1.1 / A1）表达章的跨度；更深的小节不改变 end_section
    const top = sections.filter((s) => /^\d+\.\d+$/.test(s) || /^[A-Z]\d+$/.test(s));
    const span = top.length ? top : sections;
    chapters.push({
      ...rest,
      start_section: span.length ? span[0] : "",
      end_section: span.length ? span[span.length - 1] : "",
      end_line: endLine,
    });
    current = null;
  };

  for (let k = 0; k < heads.length; k++) {
    const h = heads[k];
    const p = h.parsed;
    if (!p) {
      // 全书 References / Bibliography / Index 是章边界（章末 H3 References 仍属于该章）
      if (current && h.level <= 2) {
        const txt = stripHeadingMarkup(lines[h.idx]).trim();
        if (BACK_MATTER_RE.test(txt) || INDEX_HEADING_RE.test(txt)) pushCurrent(h.idx);
      }
      continue;
    }
    if (p.kind === "chapter" || p.kind === "roman-chapter" || p.kind === "appendix") {
      pushCurrent(h.idx);
      const isAppendix = p.kind === "appendix" || /^[A-Z]$/.test(p.number);
      const tocEntry = tocMap.get(String(p.number).toUpperCase());
      const number = String(p.number);
      current = {
        chapter_id: isAppendix ? "appendix-" + number.toLowerCase() : "chapter-" + number,
        number,
        title: p.title || (tocEntry ? tocEntry.title : ""),
        start_line: h.idx + 1,
        level: h.level,
        kind: isAppendix ? "appendix" : "chapter",
        source: p.title ? "markdown" : tocEntry ? "toc" : "markdown",
        sections: [],
      };
      continue;
    }
    if ((p.kind === "section" || p.kind === "appendix-section") && current) {
      current.sections.push(p.number);
    }
  }
  pushCurrent(lines.length);

  // 容错：目录中存在、但正文既无章标题也无节标题的章不输出（不编造）
  return chapters.filter((c) => c.number);
}

// ---------------------------------------------------------------------------
// 文档级分析
// ---------------------------------------------------------------------------

/**
 * 文档结构分析（在清洗前对原始行调用）。
 * @returns {object} {title, titleLine, toc, indexes, backCover, headings, chapters}
 */
function analyzeStructure(lines, options) {
  const mask = protectedMask(lines);
  const headings = collectHeadings(lines, mask);

  let title = "";
  let titleLine = -1;
  if (headings.length && headings[0].idx < 60) {
    title = headings[0].text;
    titleLine = headings[0].idx;
  } else {
    for (let i = 0; i < Math.min(lines.length, 30); i++) {
      const t = lines[i].trim();
      if (t) {
        title = stripHeadingMarkup(t);
        titleLine = i;
        break;
      }
    }
  }

  const toc = detectToc(lines, mask) || detectTocWithoutPages(lines, mask);
  const backCover = detectBackCover(lines, title);
  const indexes = detectIndexes(lines, backCover ? backCover.start : null);
  return { title, titleLine, toc, indexes, backCover, headings, chapters: toc ? toc.chapters : [] };
}

module.exports = {
  FRONT_MATTER_RE,
  BACK_MATTER_RE,
  INDEX_HEADING_RE,
  stripHeadingMarkup,
  normTitle,
  titleSim,
  parseHeadingNumber,
  headingLineIndex,
  protectedMask,
  collectHeadings,
  parseTocLine,
  isTocSubEntry,
  detectToc,
  detectTocWithoutPages,
  detectIndexes,
  detectBackCover,
  normalizeHeadingStructure,
  insertMissingChapters,
  extractChapters,
  analyzeStructure,
};
