"use strict";

/**
 * 教材 / 专著 Markdown 清洗引擎（纯函数，无副作用，可独立测试）。
 *
 * 设计原则（优先保留科学信息）：
 * - 只移除“提取伪影”和“出版包装”，不移除科学内容；
 * - 目录 / 索引 / 封底 / 版权页属于包装或结构信息，与正文科学内容分开处理；
 * - Preface / Foreword / List of Symbols / Nomenclature / Glossary / 习题 / 例题 / 表格 /
 *   图注 / 公式 / 参考文献默认全部保留（可逐项配置）；
 * - 所有行内改写（引用、图表引用、标点收尾）都先屏蔽数学公式，避免破坏公式与编号；
 * - annotateMarkdown() 不删除内容，而是用 RM 标记包裹本应删除的片段，供高亮预览人工核查。
 *
 * 管线顺序：
 *   结构识别（目录/索引/封底） → 行级移除（章节/伪影/图片/表格/图注）
 *   → 章节层级与编号规范化（编号深度优先，目录补编号/补缺失章标题）
 *   → 参考文献处理（保留 / 删除 / 原位规范化）
 *   → 行内引用与图表引用处理 → 去重与收尾。
 */

const structure = require("./structure");
const citations = require("./citations");
const { DEFAULT_OPTIONS } = require("./state");
const { formatMarkdown } = require("./format");
const { validatePreservation } = require("./validate");
const { maskInlineMath, tidyLine } = require("./textutil");

/** 高亮标注模式的删除标记（内部字符，不会出现在正常文本中） */
const RM_OPEN = "\u0002";
const RM_CLOSE = "\u0003";

function emptyStats() {
  return {
    // 结构
    tocRemoved: 0,
    tocEntries: 0,
    indexSections: 0,
    backCoverRemoved: 0,
    titleHeadingPromoted: 0,
    titleNormalized: 0,
    headingLevelsFixed: 0,
    chapterNumbersRestored: 0,
    chaptersInserted: 0,
    chapterCount: 0,
    // 前置 / 后置章节
    authorLines: 0,
    junkLines: 0,
    copyrightLines: 0,
    watermarkLines: 0,
    ackSections: 0,
    dataSections: 0,
    prefaceSections: 0,
    nomenclatureSections: 0,
    // 图片与图表
    detailBlocks: 0,
    images: 0,
    captions: 0,
    figureRefs: 0,
    tables: 0,
    tableCaptions: 0,
    tableRefs: 0,
    tablesConverted: 0,
    captionsKept: 0,
    tableCaptionsKept: 0,
    tablesCollected: 0,
    figRefsTagged: 0,
    tabRefsTagged: 0,
    eqRefsTagged: 0,
    // 引用
    referenceSections: 0,
    referenceEntries: 0,
    referencesRemoved: 0,
    referencesNormalized: 0,
    referenceHeadingsRestored: 0,
    citations: 0,
    citationTags: 0,
    citationUnresolved: 0,
    // 伪影
    duplicateBlocks: 0,
    duplicateCaptions: 0,
    malformedBlocks: 0,
    mathBlocks: 0,
  };
}

// ---------------------------------------------------------------------------
// 编号模式（教材按章编号：Figure 1.1 / Table 10.1 / Eq. (2.2) / Fig. B.1 / Fig. A1）
// ---------------------------------------------------------------------------

const REF_ID = "(?:[A-Z]{1,2}\\.?)?\\d+(?:\\.\\d+)*";

const FIG_CAPTION_RE = new RegExp(
  "^\\s*(?:\\*\\*)?\\s*(?:Supplementary\\s+|Supp\\.?\\s+)?Fig(?:ure)?s?\\.?\\s*(?:•\\s*)?(" + REF_ID + ")\\s*(?:\\([a-z]\\))?\\s*[.：:|—-]",
  "i"
);
const FIG_CAPTION_RE_ZH = new RegExp("^\\s*(?:\\*\\*)?\\s*图\\s*(" + REF_ID + ")\\s*(?:\\([a-z]\\))?\\s*[.：:、]");
const TABLE_CAPTION_RE = new RegExp(
  "^\\s*(?:\\*\\*)?\\s*(?:Supplementary\\s+|Supp\\.?\\s+)?Tables?\\.?\\s*(?:•\\s*)?(" + REF_ID + ")\\s*(?:\\([a-z]\\))?\\s*[.：:|—-]",
  "i"
);
const TABLE_CAPTION_RE_ZH = new RegExp("^\\s*(?:\\*\\*)?\\s*表\\s*(" + REF_ID + ")\\s*(?:\\([a-z]\\))?\\s*[.：:、]");

const FIG_INLINE_RE = new RegExp(
  "\\b(?:Supp(?:lementary)?\\.?\\s+)?Fig(?:ure)?s?\\.?\\s*(?:No\\.?\\s*)?" +
    REF_ID +
    "(?:\\s?[a-z]\\b)?(?:\\s*\\(\\s*[a-z]\\s*\\))?(?:(?:\\s*(?:[,;&–—-]|\\band\\b|\\bto\\b)\\s*(?:" +
    REF_ID +
    "(?:\\s?[a-z]\\b)?|[a-z]\\b))*)",
  "gi"
);
const FIG_INLINE_RE_ZH = new RegExp("图\\s*" + REF_ID + "\\s*[a-z]?(?:(?:\\s*[,、和及-]\\s*)(?:" + REF_ID + ")*\\s*[a-z]?)*", "g");
const TABLE_INLINE_RE = new RegExp(
  "\\b(?:Supp(?:lementary)?\\.?\\s+)?Tables?\\.?\\s*(?:No\\.?\\s*)?" +
    REF_ID +
    "\\s*[a-z]?(?:\\s*\\(\\s*[a-z]\\s*\\))?(?:(?:\\s*(?:[,;&–—-]|\\band\\b|\\bto\\b)\\s*(?:" +
    REF_ID +
    "(?:\\s?[a-z]\\b)?|[a-z]\\b))*)",
  "gi"
);
const TABLE_INLINE_RE_ZH = new RegExp("表\\s*" + REF_ID + "\\s*[a-z]?(?:(?:\\s*[,、和及-]\\s*)(?:" + REF_ID + ")*\\s*[a-z]?)*", "g");
const EQ_INLINE_RE = new RegExp(
  "\\b(?:equations?|eqs?)\\.?\\s*(?:\\(\\s*" +
    REF_ID +
    "\\s*\\)(?:\\s*(?:[,;–—-]|\\band\\b|\\bto\\b|&)\\s*\\(\\s*" +
    REF_ID +
    "\\s*\\))*|" +
    REF_ID +
    "(?:\\s*(?:[,;–—-]|\\band\\b|\\bto\\b|&)\\s*" +
    REF_ID +
    ")*)",
  "gi"
);

/** 从图表/公式引用文本提取全部编号（展开区间与列表，保留字母前缀） */
function refNumsFromMatch(m) {
  const nums = [];
  let rest = String(m || "");
  const rangeRe = new RegExp("(" + REF_ID + ")\\s*[-–—]\\s*(" + REF_ID + ")", "g");
  let rm;
  while ((rm = rangeRe.exec(rest))) {
    const aRaw = rm[1];
    const bRaw = rm[2];
    const prefix = (aRaw.match(/^[A-Z]{1,2}\.?/) || [""])[0];
    const a = Number(aRaw.slice(prefix.length));
    const b = Number(bRaw.replace(/^[A-Z]{1,2}\.?/, ""));
    if (b > a && b - a <= 30) for (let i = a; i <= b; i++) nums.push(prefix.replace(/\.$/, "") + i);
    else nums.push(aRaw, bRaw);
    rest = rest.replace(rm[0], " \u0001 ");
  }
  for (const t of rest.match(new RegExp(REF_ID, "g")) || []) nums.push(t);
  return [...new Set(nums)];
}

const PAREN_RE = /\(((?:[^()]|\[[^\]]*\])*)\)/g;

function isFigureParen(content) {
  if (content.length > 140) return false;
  if (!/\bfig/i.test(content) && !/^图/.test(content)) return false;
  if (/\btable\b|\btab\./i.test(content)) return false;
  return true;
}

function isTableParen(content) {
  if (content.length > 140) return false;
  if (!/\btables?\b|\btab\./i.test(content) && !/^表/.test(content)) return false;
  if (/\bfig/i.test(content)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// HTML 表格 → md 管道表（保留表格时使用）
// ---------------------------------------------------------------------------

function htmlTableToMd(html) {
  const decode = (s) =>
    String(s)
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(Number(d)));
  const cleanCell = (s) =>
    decode(String(s).replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, ""))
      .replace(/\|/g, "\\|")
      .replace(/\s+/g, " ")
      .trim();
  const rows = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let tr;
  while ((tr = trRe.exec(String(html)))) {
    const cells = [];
    const cellRe = /<(th|td)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
    let cell;
    while ((cell = cellRe.exec(tr[1]))) cells.push(cleanCell(cell[2]));
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r) => {
    const out = r.slice();
    while (out.length < width) out.push("");
    return "| " + out.join(" | ") + " |";
  };
  const lines = [pad(rows[0]), "| " + Array(width).fill("---").join(" | ") + " |"];
  for (let i = 1; i < rows.length; i++) lines.push(pad(rows[i]));
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 标题大小写与摘要类工具
// ---------------------------------------------------------------------------

const SMALL_WORDS = new Set(["a", "an", "and", "as", "at", "but", "by", "for", "from", "in", "into", "of", "on", "or", "the", "to", "with", "vs", "via"]);

/** 全大写书名 → 标题式大小写（保留 ≤4 字母缩写）；非全大写原样返回 */
function smartTitleCase(s) {
  const str = String(s || "").trim();
  if (!/[A-Za-z]/.test(str)) return str;
  const letters = str.replace(/[^A-Za-z]/g, "");
  if (!letters || letters !== letters.toUpperCase()) return str;
  const words = str.split(/\s+/);
  return words
    .map((w, i) => {
      const low0 = w.toLowerCase();
      if (i > 0 && i < words.length - 1 && SMALL_WORDS.has(low0)) return low0;
      if (/^[A-Z0-9&'’.-]{1,4}$/.test(w) && /^[A-Z]+$/.test(w)) return w; // GCM / EOF / CO2
      const parts = w.split(/([-–—/])/);
      return parts
        .map((p) => {
          if (!/[A-Za-z]/.test(p)) return p;
          const low = p.toLowerCase();
          if (i > 0 && i < words.length - 1 && SMALL_WORDS.has(low)) return low;
          return low.charAt(0).toUpperCase() + low.slice(1);
        })
        .join("");
    })
    .join(" ");
}

function mainHeadingLevel(text, fallback) {
  const all = [...String(text || "").matchAll(/^#{1,6}(?=\s)/gm)].slice(1);
  if (!all.length) return fallback || 2;
  const counts = {};
  for (const m of all) counts[m[0].length] = (counts[m[0].length] || 0) + 1;
  const repeated = Object.keys(counts).map(Number).filter((lv) => counts[lv] >= 2);
  if (repeated.length) return Math.min(...repeated);
  let level = fallback || 2;
  let best = 0;
  for (const [lv, n] of Object.entries(counts)) {
    if (n > best || (n === best && Number(lv) < level)) {
      level = Number(lv);
      best = n;
    }
  }
  return level;
}

function renderCaptionSections(text, figs, tabs) {
  const level = "#".repeat(Math.min(6, Math.max(1, mainHeadingLevel(text, 2))));
  let out = String(text || "").replace(/\s+$/, "\n");
  if (figs && figs.length) out += "\n" + level + " Figures\n\n" + figs.map((c) => "[fig-" + c.num + "] " + c.raw).join("\n\n") + "\n";
  if (tabs && tabs.length) {
    out += "\n" + level + " Tables\n\n" + tabs.map((c) => "[tab-" + c.num + "] " + c.raw + (c.content ? "\n\n" + c.content : "")).join("\n\n") + "\n";
  }
  return out;
}

// ---------------------------------------------------------------------------
// 作者 / 单位 / 出版伪影识别
// ---------------------------------------------------------------------------

const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;
const CORRESPONDING_RE = /^\s*(?:\*\*)?\s*(?:corresponding\s+author|correspondence(?:\s+to)?|reprint\s+requests|to\s+whom\s+correspondence)/i;
const AFFILIATION_RE =
  /(universit|institute|inst\.|department|dept\.|laborator|laboratoire|school\s+of|college|academy|faculty|observator|center\s+(?:for|on)|centre\s+(?:for|on)|research\s+(?:center|centre|council|institute)|co\.\b|corp\.|inc\.|ltd\.?|gmbh|cnrs|nasa|noaa|company|corporation|agency|bureau|commission|ministry|p\.\s?o\.\s?box|po\s+box|avenue|street,|road,)/i;

/** 作者名单行（支持 Unicode 姓名、逗号式姓名、缩写点）；不把正文句子当作者行 */
function looksLikeAuthorLine(line) {
  const s = String(line || "")
    .trim()
    .replace(/\\[*†‡§]/g, "")
    .replace(/[*†‡§]/g, "")
    .replace(/\$?\^\{?\d+\}?\$/g, "")
    .replace(/[,;]+$/, "");
  if (!s || s.length > 150) return false;
  if (/\d/.test(s)) return false;
  const tokens = s.replace(/[(),&$^{}]/g, " ").split(/\s+/).filter(Boolean);
  if (tokens.length < 2 || tokens.length > 16) return false;
  let cap = 0;
  let nameLike = 0;
  for (const t of tokens) {
    if (!/^[A-Za-zÀ-ÿ'’.-]+$/.test(t)) return false;
    if (/^(?:[A-ZÀ-ÿ]\.?|[A-ZÀ-ÿ][a-zÀ-ÿ'’.-]+)[.-]?$/.test(t)) {
      cap++;
      nameLike++;
    } else if (/^(?:and|of|the|del|van|von|de|der|da|di|du|jr|jr\.|ii|iii|with|by)$/i.test(t)) {
      nameLike++;
    } else return false;
  }
  return cap >= 2 && nameLike / tokens.length >= 0.9;
}

function isForewordCredit(line) {
  return /^\s*(?:with\s+)?(?:a\s+)?foreword\s+by\b/i.test(line) || /^\s*foreword\s*[:：]/i.test(line);
}

function isCopyrightLine(line) {
  const t = String(line || "").trim();
  if (!t || t.length > 300) return false;
  return (
    /^(?:copyright|©|\(c\))\b/i.test(t) ||
    /^all rights reserved/i.test(t) ||
    /^(?:isbn|issn)\b/i.test(t) ||
    /^(?:library of congress|british library|cip)\b/i.test(t) ||
    /^(?:printed in|typeset (?:by|in)|printed and bound|cover design|cover illustration|cover photograph)\b/i.test(t) ||
    /^(?:first published|published by|reprinted|this edition published|distributed by|sole distributor|published simultaneously)\b/i.test(t) ||
    /^no part of this (?:book|publication)/i.test(t) ||
    /^a catalogue record for this book/i.test(t) ||
    /^(?:publisher|publishing house)\s*[:：]/i.test(t) ||
    /^(?:doi|https?:\/\/doi\.org)\s*[:：]?\s*10\./i.test(t)
  );
}

const WATERMARK_RE =
  /^\s*(?:#{1,6}\s*)?(?:\*\*)?\s*(?:draft|proof|uncorrected proof|advanced uncorrected proof|confidential|preview|sample|for review|not for distribution|page\s+\d{1,4}|\d{1,4}\s*\|)\s*(?:\*\*)?\s*$/i;

const PUBLISHER_JUNK_RES = [
  /^\s*(?:paper\s+number|article\s+number)\s+[\w-]+/i,
  /^\s*check\s+for\s+updates\s*$/i,
  /^\s*(?:received|revised|accepted|published(?:\s+online)?|available\s+online|discussion\s+started)\s*[:：]/i,
  /^\(\s*received\b[^()]*\)\s*$/i,
  /^\s*(?:handling\s+editor|associate\s+editor|editor)\s*[:：]/i,
  /^\s*key\s+words?\s*[:：]/i,
  /^\s*citation\s*[:：]/i,
  /^\s*(?:submitted|manuscript\s+submitted|in\s+review|preprint)\b\.?\s*(?:to\b|\.)/i,
  /^\s*(?:orcid\s*[:：]|https?:\/\/orcid\.org\/)/i,
  /^\s*doi\s*[:：]\s*\[?\s*10\./i,
  /^\s*(?:permissions?|reprints?|reprint\s+requests)\s*[:：]/i,
];

// ---------------------------------------------------------------------------
// 行级结构移除
// ---------------------------------------------------------------------------

function isHeadingLine(line) {
  return /^\s*#{1,6}\s+/.test(line);
}

/** 从 start 找下一个任意标题（含 start 后的第一行） */
function nextHeading(lines, start) {
  for (let i = start + 1; i < lines.length; i++) if (isHeadingLine(lines[i])) return i;
  return lines.length;
}

/** 从 start 找下一个“章 / 节”标题（用于前置内容边界） */
function nextChapterOrSection(lines, start) {
  for (let i = start + 1; i < lines.length; i++) {
    if (!isHeadingLine(lines[i])) continue;
    const p = structure.parseHeadingNumber(lines[i]);
    if (p && (p.kind === "chapter" || p.kind === "roman-chapter" || p.kind === "appendix" || p.kind === "section")) return i;
  }
  return lines.length;
}

function markRange(remove, start, end) {
  for (let i = start; i < end; i++) remove[i] = 1;
}

const FRONT_RULES = [
  { kind: "preface", re: /^(?:preface|foreword|prologue)\b/i, enabled: (o) => !o.keepPreface, stat: "prefaceSections" },
  { kind: "nomenclature", re: /^(?:list of (?:symbols|abbreviations|figures|tables|contributors|maps|plates)|nomenclature|notation|glossary|abbreviations|symbols)\b/i, enabled: (o) => !o.keepNomenclature, stat: "nomenclatureSections", boundary: "chapter" },
  { kind: "ack", re: /^acknowledg(?:e)?ments?\b/i, enabled: (o) => o.removeAcknowledgments, stat: "ackSections" },
  { kind: "data", re: /^(?:data\s+(?:and\s+materials\s+)?availability|data\s+availability\s+and\s+accessibility|code\s+availability|open\s+research|availability\s+of\s+data)\b/i, enabled: (o) => o.removeDataAvailability, stat: "dataSections" },
  { kind: "copyright", re: /^(?:copyright|publication data|copyright page|imprint|publishing information)\b/i, enabled: (o) => o.removeCopyright, stat: "copyrightLines" },
];

/**
 * 标记需要删除的章节（前置/后置内容）。
 * 仅在用户显式关闭保留选项时删除 Preface / Nomenclature，默认全部保留。
 */
function markSections(lines, mask, remove, o, analysis, stats) {
  const headingIdx = [];
  for (let i = 0; i < lines.length; i++) {
    if (mask[i] || !isHeadingLine(lines[i])) continue;
    const text = structure.stripHeadingMarkup(lines[i]);
    headingIdx.push({ i, text });
  }
  for (const h of headingIdx) {
    for (const rule of FRONT_RULES) {
      if (!rule.enabled(o)) continue;
      if (!rule.re.test(h.text)) continue;
      const end = rule.boundary === "chapter" ? nextChapterOrSection(lines, h.i) : nextHeading(lines, h.i);
      markRange(remove, h.i, end);
      if (rule.stat === "copyrightLines") stats.copyrightLines += end - h.i;
      else stats[rule.stat] = (stats[rule.stat] || 0) + 1;
      break;
    }
  }
  // 段首式致谢：Acknowledgments. We thank …
  if (o.removeAcknowledgments) {
    for (let i = 0; i < lines.length; i++) {
      if (mask[i] || !/^\s*(?:\*\*)?\s*acknowledg(?:e)?ments?\s*[.：:—-]/i.test(lines[i])) continue;
      let j = i;
      while (j < lines.length && lines[j].trim()) {
        remove[j] = 1;
        j++;
      }
      stats.ackSections++;
      i = j;
    }
  }
}

/** 作者/单位/邮件/出版商前置行（书名页与版权页） */
function markFrontMatterAuthors(lines, mask, remove, o, analysis, stats) {
  if (!o.removeAuthorInfo) return;
  const titleLine = analysis.titleLine >= 0 ? analysis.titleLine : 0;
  let end = analysis.toc ? analysis.toc.start : -1;
  if (end < 0) {
    for (let i = titleLine + 1; i < Math.min(lines.length, titleLine + 80); i++) {
      if (!isHeadingLine(lines[i])) continue;
      const p = structure.parseHeadingNumber(lines[i]);
      if (p && (p.kind === "chapter" || p.kind === "section" || p.kind === "appendix")) {
        end = i;
        break;
      }
      if (structure.FRONT_MATTER_RE.test(structure.stripHeadingMarkup(lines[i]))) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) end = Math.min(lines.length, titleLine + 12);
  for (let i = titleLine + 1; i < end; i++) {
    if (mask[i] || remove[i]) continue;
    const raw = lines[i];
    const t = raw.trim();
    if (!t || isHeadingLine(raw)) continue;
    if (EMAIL_RE.test(raw) || CORRESPONDING_RE.test(raw) || isForewordCredit(raw)) {
      remove[i] = 1;
      stats.authorLines++;
      continue;
    }
    if (t.length > 180) continue;
    if (looksLikeAuthorLine(raw) || AFFILIATION_RE.test(raw)) {
      remove[i] = 1;
      stats.authorLines++;
    }
  }
}

/** 版权行、水印、出版杂项（跳过参考文献与表格/公式区域） */
function markArtifactLines(lines, mask, remove, o, analysis, stats, refRanges) {
  const inRef = (i) => (refRanges || []).some((r) => i >= r.start && i < r.end);
  for (let i = 0; i < lines.length; i++) {
    if (mask[i] || remove[i] || inRef(i)) continue;
    const raw = lines[i];
    const t = raw.trim();
    if (!t) continue;
    if (o.removeWatermarks && WATERMARK_RE.test(t)) {
      remove[i] = 1;
      stats.watermarkLines++;
      continue;
    }
    if (o.removeCopyright && isCopyrightLine(t)) {
      remove[i] = 1;
      stats.copyrightLines++;
      continue;
    }
    if (o.removePublisherJunk && PUBLISHER_JUNK_RES.some((re) => re.test(t))) {
      remove[i] = 1;
      stats.junkLines++;
    }
  }
}

/** 图片行与 MinerU <details> OCR / flowchart 块 */
function markImages(lines, mask, remove, o, stats) {
  if (!o.removeImages) return;
  for (let i = 0; i < lines.length; i++) {
    if (mask[i] || remove[i]) continue;
    const raw = lines[i];
    if (/^\s*<details[\s>]/i.test(raw)) {
      let end = i + 1;
      while (end < lines.length && !/<\/details\s*>/i.test(lines[end])) end++;
      if (end >= lines.length) {
        // 未闭合的 <details>：只移除开标签，不能把其后正文全部吞掉
        remove[i] = 1;
        stats.detailBlocks++;
        stats.malformedBlocks = (stats.malformedBlocks || 0) + 1;
        continue;
      }
      markRange(remove, i, end + 1);
      stats.detailBlocks++;
      i = end;
      continue;
    }
    if (/^\s*<img\b/i.test(raw) || /^\s*(?:!\[[^\]]*\]\([^)]*\)\s*)+$/.test(raw)) {
      remove[i] = 1;
      stats.images++;
    }
  }
}

/** HTML 表格与 md 管道表格：删除 / 转换 / 保留 */
function markTables(lines, mask, remove, o, stats, annotate) {
  for (let i = 0; i < lines.length; i++) {
    if (mask[i] || remove[i]) continue;
    if (/<table[\s>]/i.test(lines[i])) {
      let end = i;
      while (end < lines.length && !/<\/table\s*>/i.test(lines[end])) end++;
      if (end >= lines.length) {
        // 未闭合的 HTML 表格：保留原样，不转换也不删除后续内容
        stats.malformedBlocks = (stats.malformedBlocks || 0) + 1;
        continue;
      }
      if (o.removeTables && !o.keepCaptions) {
        markRange(remove, i, end + 1);
        stats.tables++;
      } else if (!annotate && !o.keepCaptions) {
        const block = lines.slice(i, end + 1).join("\n");
        const md = htmlTableToMd(block);
        if (md) {
          lines[i] = "\n" + md + "\n";
          markRange(remove, i + 1, end + 1);
          stats.tablesConverted++;
        }
      }
      i = end;
      continue;
    }
    if (/^\s*\|/.test(lines[i])) {
      let end = i;
      while (end + 1 < lines.length && /^\s*\|/.test(lines[end + 1])) end++;
      if (o.removeTables && !o.keepCaptions) {
        markRange(remove, i, end + 1);
        stats.tables++;
      }
      i = end;
    }
  }
}

/** 相邻非空行（最多回看/前看 2 行），用于表注与表格配对 */
function adjacentNonBlank(lines, idx, mask, dir) {
  for (let k = 1; k <= 2; k++) {
    const j = idx + dir * k;
    if (j < 0 || j >= lines.length) return -1;
    if (mask[j]) return -1;
    if (lines[j].trim()) return j;
  }
  return -1;
}

/**
 * 图注 / 表注处理：
 * - keepCaptions：图注/表注集中到文末 Figures/Tables（表格内容随表注移动）；
 * - 否则按 keepFigureCaptions / removeTables 决定保留或删除（默认保留）。
 */
function handleCaptions(lines, mask, remove, o, stats, annotate) {
  const figCaps = [];
  const tabCaps = [];
  const consumed = new Uint8Array(lines.length);
  const capMap = new Set();

  const parseCap = (i) => {
    const raw = lines[i];
    const f = raw.match(FIG_CAPTION_RE) || raw.match(FIG_CAPTION_RE_ZH);
    if (f) return { kind: "fig", num: f[1], raw: raw.trim() };
    const t = raw.match(TABLE_CAPTION_RE) || raw.match(TABLE_CAPTION_RE_ZH);
    if (t) return { kind: "tab", num: t[1], raw: raw.trim() };
    return null;
  };

  if (o.keepCaptions) {
    // 表格块与表注配对
    for (let i = 0; i < lines.length; i++) {
      if (mask[i] || remove[i] || !/^\s*\|/.test(lines[i])) continue;
      let end = i;
      while (end + 1 < lines.length && /^\s*\|/.test(lines[end + 1])) end++;
      let capIdx = -1;
      let cap = null;
      const before = adjacentNonBlank(lines, i, mask, -1);
      if (before >= 0) {
        const c = parseCap(before);
        if (c && c.kind === "tab") {
          capIdx = before;
          cap = c;
        }
      }
      if (!cap) {
        const after = adjacentNonBlank(lines, end, mask, +1);
        if (after >= 0) {
          const c = parseCap(after);
          if (c && c.kind === "tab") {
            capIdx = after;
            cap = c;
          }
        }
      }
      const content = lines.slice(i, end + 1).join("\n");
      if (cap) {
        tabCaps.push({ num: cap.num, raw: cap.raw, content });
        capMap.add("tab-" + cap.num);
        stats.tableCaptionsKept++;
        stats.tablesCollected++;
        if (!annotate) {
          markRange(remove, i, end + 1);
          remove[capIdx] = 1;
        }
        consumed[capIdx] = 1;
        for (let j = i; j <= end; j++) consumed[j] = 1;
      } else if (o.removeTables) {
        if (!annotate) markRange(remove, i, end + 1);
        stats.tables++;
        consumed[i] = 1;
      }
      i = end;
    }
    // 图注 / 无表格的表注
    for (let i = 0; i < lines.length; i++) {
      if (mask[i] || remove[i] || consumed[i]) continue;
      const c = parseCap(i);
      if (!c) continue;
      capMap.add(c.kind + "-" + c.num);
      if (c.kind === "fig") {
        if (!annotate) remove[i] = 1;
        if (!figCaps.some((x) => x.num === c.num)) {
          figCaps.push({ num: c.num, raw: c.raw });
          stats.captionsKept++;
        }
      } else {
        if (!annotate) remove[i] = 1;
        if (!tabCaps.some((x) => x.num === c.num)) {
          tabCaps.push({ num: c.num, raw: c.raw });
          stats.tableCaptionsKept++;
        }
      }
    }
    return { figCaps, tabCaps, capMap };
  }

  // 非集中模式：按开关保留或删除
  for (let i = 0; i < lines.length; i++) {
    if (mask[i] || remove[i]) continue;
    const c = parseCap(i);
    if (!c) continue;
    capMap.add(c.kind + "-" + c.num);
    if (c.kind === "fig") {
      if (o.removeImages && !o.keepFigureCaptions) {
        remove[i] = 1;
        stats.captions++;
      } else {
        stats.captionsKept++;
      }
    } else {
      if (o.removeTables) {
        remove[i] = 1;
        stats.tableCaptions++;
      } else {
        stats.tableCaptionsKept++;
      }
    }
  }
  return { figCaps, tabCaps, capMap };
}

/** 完全重复的长段落（MinerU 跨页重叠）与重复图注去重 */
function dedupeRepeats(lines, mask, remove, stats, refRanges) {
  const inRef = (i) => (refRanges || []).some((r) => i >= r.start && i < r.end);
  const seen = new Map();
  const recent = []; // { norm, idx }：用于跨页重叠的“段落尾部重复”识别
  let block = [];
  const flush = () => {
    if (!block.length) return;
    const first = block[0];
    const text = block.map((i) => lines[i]).join("\n").trim();
    const baseOk =
      text.length >= 150 &&
      !block.some((i) => mask[i] || isHeadingLine(lines[i])) &&
      !/^\s*(?:\||[-*+]\s|>|!\[|<)/.test(text) &&
      !inRef(first);
    if (baseOk) {
      const norm = text.replace(/\s+/g, " ");
      // 1) 完全相同段落（跨页整段重复）
      const prev = seen.get(norm);
      if (prev !== undefined && first - prev < 800) {
        for (const i of block) remove[i] = 1;
        stats.duplicateBlocks++;
      } else {
        // 2) 段落尾部重复：MinerU 下一页重复上一页末段的后半部分。
        //    仅当重复文本以小写字母开头（明显是半句）且长度 >=150 才处理，避免误删正常重复引用。
        if (/^[a-z]/.test(text) && text.length >= 150) {
          const hit = recent.find((r) => lastIndexWithin(r.norm, norm) >= 0 && r.norm.length > norm.length && first - r.idx < 800);
          if (hit) {
            for (const i of block) remove[i] = 1;
            stats.duplicateBlocks++;
          }
        }
        if (!remove[first]) seen.set(norm, first);
      }
      if (!remove[first] && !/\$[^$]+\$/.test(text)) recent.push({ norm, idx: first });
      if (recent.length > 80) recent.shift();
    }
    block = [];
  };
  for (let i = 0; i < lines.length; i++) {
    if (remove[i] || mask[i] || !lines[i].trim()) flush();
    else block.push(i);
  }
  flush();

  // 重复图注（同一图在相邻页被 OCR 两次）
  const seenCaption = new Map();
  for (let i = 0; i < lines.length; i++) {
    if (mask[i] || remove[i]) continue;
    const f = lines[i].match(FIG_CAPTION_RE) || lines[i].match(FIG_CAPTION_RE_ZH);
    const t = f ? null : lines[i].match(TABLE_CAPTION_RE) || lines[i].match(TABLE_CAPTION_RE_ZH);
    if (!f && !t) continue;
    const key = lines[i].trim().replace(/\s+/g, " ");
    const prev = seenCaption.get(key);
    if (prev !== undefined && i - prev < 800) {
      remove[i] = 1;
      stats.duplicateCaptions++;
    } else if (prev === undefined) {
      seenCaption.set(key, i);
    }
  }
}

// ---------------------------------------------------------------------------
// 行内处理
// ---------------------------------------------------------------------------

const rmInline = (s, annotate) => (annotate ? RM_OPEN + s + RM_CLOSE : "");

function removeInlineImages(line, stats, annotate) {
  return line.replace(/!\[[^\]]*\]\([^)]*\)/g, (m) => {
    stats.images++;
    return rmInline(m, annotate);
  });
}

/**
 * 图表引用：keepCaptions 时可对应文末条目 → span 标注；否则按删除开关移除或原样保留。
 */
function transformFigureTableRefs(line, kind, o, stats, capMap, annotate) {
  if (!o.keepCaptions) {
    const enabled = kind === "fig" ? o.removeFigureRefs : o.removeTables;
    if (!enabled) return line;
    // 先处理整个括号组，避免留下空括号
    line = line.replace(PAREN_RE, (m, inner) => {
      if (annotate && inner.includes(RM_OPEN)) return m;
      const hit = kind === "fig" ? isFigureParen(inner) : isTableParen(inner);
      if (!hit) return m;
      if (kind === "fig") stats.figureRefs++;
      else stats.tableRefs++;
      return rmInline(m, annotate);
    });
  }
  const re = kind === "fig" ? FIG_INLINE_RE : TABLE_INLINE_RE;
  const reZh = kind === "fig" ? FIG_INLINE_RE_ZH : TABLE_INLINE_RE_ZH;
  const tag = (m) => {
    const ids = refNumsFromMatch(m)
      .map((n) => kind + "-" + n)
      .filter((id) => capMap.has(id));
    if (o.keepCaptions && ids.length) {
      if (kind === "fig") stats.figRefsTagged++;
      else stats.tabRefsTagged++;
      return annotate ? m : `<span ${kind}="${ids.join(" ")}">${m.replace(/\s+$/, "")}</span>`;
    }
    const enabled = kind === "fig" ? o.removeFigureRefs : o.removeTables;
    if (enabled) {
      if (kind === "fig") stats.figureRefs++;
      else stats.tableRefs++;
      return rmInline(m, annotate);
    }
    return m;
  };
  line = line.replace(re, tag);
  line = line.replace(reZh, tag);
  return line;
}

/** 公式引用与行间公式编号锚点（keepCaptions 模式） */
function tagEquationRefs(line, stats, annotate) {
  if (annotate) return line;
  line = line.replace(/^(\s*\$\$[\s\S]+\$\$)\s*\(((?:[A-Z]{1,2}\.?\d+(?:\.\d+)*))[a-z]?\)\s*$/, (m, f, n) => {
    stats.eqRefsTagged++;
    return `${f} <span eq="eq-${n}">(${n})</span>`;
  });
  line = line.replace(EQ_INLINE_RE, (m) => {
    stats.eqRefsTagged++;
    const ids = refNumsFromMatch(m).map((n) => "eq-" + n);
    return `<span eq="${ids.join(" ")}">${m.replace(/\s+$/, "")}</span>`;
  });
  return line;
}

/** 计算按章作用域：每行最近的前置章 / 附录 */
function computeScopes(lines, mask) {
  const scopes = new Array(lines.length).fill("global");
  let current = "global";
  for (let i = 0; i < lines.length; i++) {
    if (!mask[i] && isHeadingLine(lines[i])) {
      const p = structure.parseHeadingNumber(lines[i]);
      if (p && (p.kind === "chapter" || p.kind === "roman-chapter" || p.kind === "appendix")) current = String(p.number);
    }
    scopes[i] = current;
  }
  return scopes;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function processMarkdown(md, options, annotate) {
  const o = { ...DEFAULT_OPTIONS, ...(options || {}) };
  if (o.referenceMode === "normalize") o.removeInTextCitations = false; // 规范化优先于删除
  if (!["preserve", "remove", "normalize"].includes(o.referenceMode)) o.referenceMode = "preserve";

  const stats = emptyStats();
  const source = String(md || "").replace(/\r\n?/g, "\n");
  let lines = source.split("\n");
  const mask = structure.protectedMask(lines);
  stats.mathBlocks = countDisplayMath(lines, mask);

  const analysis = structure.analyzeStructure(lines, o);
  const remove = new Uint8Array(lines.length);

  // 0) 参考文献预扫描：用于跳过书目行（不做版权/水印/去重误删）
  let refRanges = [];
  try {
    refRanges = citations.detectReferenceSections(lines, { mask, toc: analysis.toc }).map((s) => ({ start: s.start, end: s.end }));
  } catch {
    refRanges = [];
  }

  // 1) 目录 / 索引 / 封底（结构信息与出版包装，不是正文科学内容）
  if (o.removeTableOfContents && analysis.toc) {
    markRange(remove, analysis.toc.start, analysis.toc.end + 1);
    stats.tocRemoved = 1;
    stats.tocEntries = analysis.toc.count;
  }
  if (o.removeIndexes) {
    for (const ix of analysis.indexes || []) {
      markRange(remove, ix.start, ix.end);
      stats.indexSections++;
    }
  }
  if (o.removeBackCover && analysis.backCover) {
    markRange(remove, analysis.backCover.start, analysis.backCover.end);
    stats.backCoverRemoved = 1;
  }

  // 2) 章节级删除（默认不删 Preface / Nomenclature / 致谢）
  markSections(lines, mask, remove, o, analysis, stats);

  // 3) 前置作者信息 / 版权行 / 水印 / 出版杂项
  markFrontMatterAuthors(lines, mask, remove, o, analysis, stats);
  markArtifactLines(lines, mask, remove, o, analysis, stats, refRanges);

  // 4) 图片、<details> 块
  markImages(lines, mask, remove, o, stats);

  // 5) 表格（删除 / HTML→md）
  markTables(lines, mask, remove, o, stats, annotate);

  // 6) 图注 / 表注（保留、删除或集中文末）
  const capData = handleCaptions(lines, mask, remove, o, stats, annotate);

  // 7) 重复段落 / 重复图注
  if (o.dedupeRepeatedBlocks) dedupeRepeats(lines, mask, remove, stats, refRanges);

  // 8) 生成保留行（annotate：被删行加标记保留；clean：丢弃）
  let kept = [];
  for (let i = 0; i < lines.length; i++) {
    if (remove[i]) {
      if (annotate) kept.push(lines[i] === "" ? "" : RM_OPEN + lines[i] + RM_CLOSE);
      continue;
    }
    kept.push(lines[i]);
  }

  // 8b) 预览模式：只为统计做一次参考文献识别（不改写任何内容）
  if (annotate) {
    const rs = citations.detectReferenceSections(lines, { mask, toc: analysis.toc });
    stats.referenceSections = rs.length;
    stats.referenceEntries = rs.reduce((n, s2) => n + s2.entries.length, 0);
  }

  // 9) 标题层级与章编号规范化（clean 模式；预览保留原始排版）
  if (!annotate && o.normalizeHeadings) {
    kept = structure.normalizeHeadingStructure(kept, analysis, o, stats);
    kept = normalizeTitleHeading(kept, stats);
  }

  // 10) 参考文献：保留 / 删除 / 原位规范化
  let refSectionsFinal = [];
  let resolverSections = [];
  if (!annotate) {
    refSectionsFinal = citations.detectReferenceSections(kept, { mask: structure.protectedMask(kept), toc: analysis.toc });
    stats.referenceSections = refSectionsFinal.length;
    stats.referenceEntries = refSectionsFinal.reduce((n, s) => n + s.entries.length, 0);
    resolverSections = refSectionsFinal;
    // 恢复被 MinerU 丢失的 References 标题（preserve 模式）：只加标题行，不移动/不改写条目
    if (o.referenceMode === "preserve" && o.normalizeHeadings && refSectionsFinal.length) {
      const inserts = refSectionsFinal.filter((s) => s.insertHeading && !hasReferenceHeadingAbove(kept, s.start));
      for (let k = inserts.length - 1; k >= 0; k--) {
        const sec = inserts[k];
        kept.splice(sec.start, 0, "#".repeat(Math.min(6, sec.headingLevel || 2)) + " References", "");
        stats.referenceHeadingsRestored = (stats.referenceHeadingsRestored || 0) + 1;
      }
      if (inserts.length) refSectionsFinal = citations.detectReferenceSections(kept, { mask: structure.protectedMask(kept), toc: analysis.toc });
    }
    if (o.referenceMode === "remove" && refSectionsFinal.length) {
      const drop = new Uint8Array(kept.length);
      for (const s of refSectionsFinal) for (let i = s.start; i < s.end; i++) drop[i] = 1;
      kept = kept.filter((_l, i) => !drop[i]);
      stats.referencesRemoved = refSectionsFinal.length;
      refSectionsFinal = [];
    } else if (o.referenceMode === "normalize" && refSectionsFinal.length) {
      resolverSections = refSectionsFinal;
      for (let si = refSectionsFinal.length - 1; si >= 0; si--) {
        const sec = refSectionsFinal[si];
        const repl = [];
        if (sec.insertHeading) repl.push("#".repeat(Math.min(6, sec.headingLevel || 2)) + " References", "");
        else repl.push(kept[sec.start]);
        for (const e of sec.entries) repl.push(citations.formatNormalizedEntry(e));
        repl.push("");
        kept.splice(sec.start, sec.end - sec.start, ...repl);
      }
      stats.referencesNormalized = refSectionsFinal.length;
      // 文献表已原位改写；重新扫描一次只为“跳过书目行”得到行范围。
      // 解析索引（ref 条目 / 作者年份）必须继续使用改写前的 sections，否则 outId 会错位。
      refSectionsFinal = citations.detectReferenceSections(kept, { mask: structure.protectedMask(kept), toc: analysis.toc });
    }
  }

  // 11) 行内处理（数学 / 代码 / 表格区域跳过）
  const mask2 = structure.protectedMask(kept);
  const refLine = new Uint8Array(kept.length);
  for (const s of annotate ? [] : refSectionsFinal) for (let i = s.start; i < s.end; i++) refLine[i] = 1;

  const needCitations = !annotate && (o.referenceMode === "normalize" || o.removeInTextCitations);
  const resolver = needCitations && o.referenceMode === "normalize" ? citations.buildResolver(resolverSections) : null;
  const scopes = resolver ? computeScopes(kept, mask2) : null;

  const tableLines = markTableLines(kept);
  for (let i = 0; i < kept.length; i++) {
    if (mask2[i] || tableLines[i]) continue;
    if (!annotate && refLine[i]) continue;
    let line = kept[i];
    if (!line.trim()) continue;
    // 预览模式下整行已标记删除时，不再做行内二次标记（否则会嵌套/重复计数）
    if (annotate && line.startsWith(RM_OPEN) && line.endsWith(RM_CLOSE)) continue;
    if (resolver) resolver.setScope(scopes[i]);

    if (o.removeImages) line = removeInlineImages(line, stats, annotate);
    if (o.keepCaptions || o.removeFigureRefs) line = transformFigureTableRefs(line, "fig", o, stats, capData.capMap, annotate);
    if (o.keepCaptions || o.removeTables) line = transformFigureTableRefs(line, "tab", o, stats, capData.capMap, annotate);
    if (o.keepCaptions) line = tagEquationRefs(line, stats, annotate);
    if (!annotate && o.referenceMode === "normalize" && resolver && resolver.hasEntries()) {
      line = citations.normalizeCitationsInLine(line, resolver, stats);
    } else if (o.removeInTextCitations) {
      line = citations.removeCitationsInLine(line, stats, annotate).text;
    }
    kept[i] = line;
  }

  // 12) 收尾（clean）：标点/空白整理、图注集中
  if (!annotate) {
    const mask3 = structure.protectedMask(kept);
    const tableLines3 = markTableLines(kept);
    for (let i = 0; i < kept.length; i++) {
      if (mask3[i] || tableLines3[i]) kept[i] = kept[i].replace(/[ \t]+$/, "");
      else kept[i] = tidyLine(kept[i]);
    }
    let text = kept.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").replace(/\s+$/, "") + "\n";
    if (o.keepCaptions && (capData.figCaps.length || capData.tabCaps.length)) {
      text = renderCaptionSections(text, capData.figCaps, capData.tabCaps);
    }
    const finalLines = text.split("\n");
    const chapters = structure.extractChapters(finalLines, analysis.toc);
    stats.chapterCount = chapters.length;
    const title = extractTitleFromLines(finalLines);
    return { text, title, stats, analysis, chapters };
  }

  const title = analysis.title;
  return { text: kept.join("\n"), title, stats, analysis, chapters: structure.extractChapters(lines, analysis.toc) };
}

/** 参考文献段上方 3 行内是否已有 References 标题（避免重复插入） */
function hasReferenceHeadingAbove(lines, start) {
  for (let i = Math.max(0, start - 3); i < start; i++) {
    if (citations.REF_HEADING_RE.test(lines[i].trim())) return true;
  }
  return false;
}

/** prev 是否以 cur 结尾（且 cur 长度足够） */
function lastIndexWithin(prev, cur) {
  if (!prev || !cur || cur.length < 150) return -1;
  return prev.endsWith(cur) ? prev.length - cur.length : -1;
}

/** 表格行（HTML 表格块 / md 管道表）：行内引用与标点收尾不得改写表格 */
function markTableLines(lines) {
  const out = new Uint8Array(lines.length);
  let inHtml = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (inHtml) {
      out[i] = 1;
      if (/<\/table\s*>/i.test(l)) inHtml = false;
      continue;
    }
    if (/<table[\s>]/i.test(l)) {
      out[i] = 1;
      if (!/<\/table\s*>/i.test(l)) inHtml = true;
      continue;
    }
    if (/^\s*\|/.test(l)) out[i] = 1;
  }
  return out;
}

/** 统计行间公式块（用于报告“公式已保护”） */
function countDisplayMath(lines, mask) {
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!mask[i]) continue;
    if (/^\s*\$\$/.test(lines[i]) && !/\$\$[\s\S]+\$\$/.test(lines[i].trim())) count++;
  }
  return Math.max(count, Math.floor(mask.reduce((n, v) => n + (v ? 1 : 0), 0) / 8));
}

/** 首个标题即书名；全大写书名转为标题式大小写（源文本同一标题，仅大小写规范化） */
function normalizeTitleHeading(lines, stats) {
  for (let i = 0; i < lines.length; i++) {
    if (!isHeadingLine(lines[i])) continue;
    const h = structure.headingLineIndex(lines[i]);
    if (!h) return lines;
    const better = smartTitleCase(h.text);
    if (better !== h.text) {
      lines[i] = "#".repeat(h.level) + " " + better;
      stats.titleNormalized = 1;
    }
    return lines;
  }
  return lines;
}

function extractTitleFromLines(lines) {
  for (const l of lines) {
    const h = structure.headingLineIndex(l);
    if (h) return h.text;
    const t = l.trim();
    if (!t) continue;
    if (/^(?:```|!\[|<|\|)/.test(t)) continue; // 代码围栏 / 图片 / HTML / 表格不是书名
    return structure.stripHeadingMarkup(t);
  }
  return "";
}

// ---------------------------------------------------------------------------
// 导出
// ---------------------------------------------------------------------------

/**
 * 清洗 Markdown 文本。
 * @returns {{text: string, title: string, stats: object, analysis: object}}
 */
function cleanMode(options) {
  return options && options.mode === "legacy" ? "legacy" : "conservative";
}

/**
 * 保守格式化：只修排版，不删内容（默认模式）。
 * 返回结构与 processMarkdown 对齐，附带 changes / validation 供变更报告使用。
 */
function conservativeClean(md, options) {
  const fmt = formatMarkdown(md, options || {});
  const validation = validatePreservation(md, fmt.text, fmt.changes);
  const stats = emptyStats();
  stats.mode = "conservative";
  stats.headingLevelsFixed = fmt.stats.headingNormalized;
  stats.chapterCount = countChapterHeadings(fmt.text);
  stats.mathBlocks = fmt.stats.displayMath;
  stats.tables = fmt.stats.tables;
  stats.images = fmt.stats.images;
  stats.detailBlocks = fmt.stats.detailsBlocks;
  stats.tocRemoved = 0;
  stats.tocEntries = 0;
  stats.paragraphMerges = fmt.stats.paragraphMerges;
  stats.hyphenRepairs = fmt.stats.hyphenRepairs;
  stats.validationOk = validation.ok;
  stats.validationMissing = validation.missingTokens.length;
  return {
    text: fmt.text,
    title: fmt.title,
    stats,
    changes: fmt.changes,
    validation,
    blocks: fmt.blocks,
    blockStats: fmt.stats,
  };
}

/** 章级标题数（H2 且带数字编号） */
function countChapterHeadings(text) {
  return String(text || "")
    .split("\n")
    .filter((l) => /^##\s+\d{1,3}\.?\s+\S/.test(l)).length;
}

function cleanMarkdown(md, options) {
  if (cleanMode(options) === "conservative") return conservativeClean(md, options);
  return processMarkdown(md, options, false);
}

/**
 * 高亮标注：不删除内容，用 RM_OPEN/RM_CLOSE 包裹本应删除的片段（保留原始排版）。
 */
function annotateMarkdown(md, options) {
  if (cleanMode(options) === "conservative") {
    const r = conservativeClean(md, options);
    return { text: r.text, title: r.title, stats: r.stats, changes: r.changes, validation: r.validation };
  }
  return processMarkdown(md, options, true);
}

module.exports = {
  DEFAULT_OPTIONS,
  RM_OPEN,
  RM_CLOSE,
  cleanMarkdown,
  annotateMarkdown,
  conservativeClean,
  emptyStats,
  htmlTableToMd,
  renderCaptionSections,
  refNumsFromMatch,
  isFigureParen,
  isTableParen,
  looksLikeAuthorLine,
  smartTitleCase,
  mainHeadingLevel,
  REF_ID,
  FIG_CAPTION_RE,
  TABLE_CAPTION_RE,
};
