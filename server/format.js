"use strict";

/**
 * 保守格式化（conservative formatting）。
 *
 * 目标：把 MinerU 导出的 Markdown 整理成“正常排版的书”，
 * 只修排版，不改写、不删除、不重排内容。
 *
 * 允许的操作（全部可记录、可回放）：
 *   - 行尾空白 / 换行符 / 空行数量的规范化
 *   - 段落重建：把 PDF 版面换行拼回自然段（只在本段内部）
 *   - 断词连字符修复：Tradi- / tionally → Traditionally（保守判定，疑似复合词保留连字符）
 *   - 标题层级按编号深度统一（不改标题文字）
 *   - 块间空白：标题、公式、表格、列表、代码块前后各一个空行
 *
 * 明确不做：删除任何块、合并/拆分章节、改写句子、改动公式内容、重排表格。
 */

const { parseBlocks } = require("./blocks");

/** 常见复合词前缀：命中即保留连字符（air-sea、thermo-hydrodynamical、time-dependent …） */
const COMPOUND_PREFIXES = new Set([
  "air", "sea", "land", "ice", "snow", "soil", "ocean", "atmos",
  "large", "small", "short", "long", "mid", "high", "low", "full", "half", "open", "closed",
  "time", "space", "scale", "density", "pressure", "temperature", "wind", "wave",
  "east", "west", "north", "south", "cross", "along", "across", "off",
  "non", "self", "semi", "quasi", "multi", "poly", "mono", "bi", "tri", "inter", "intra",
  "sub", "super", "infra", "ultra", "micro", "macro", "meta", "pseudo", "co", "pre", "post",
  "anti", "counter", "well", "ill", "ever", "one", "two", "three", "four", "five",
  "first", "second", "third", "order", "zero", "single", "double", "dual", "cross",
  "state", "phase", "mass", "energy", "flux", "eddy", "mean", "zonal", "meridional",
]);

const WORD_RE = /[\p{L}][\p{L}\p{M}'’-]*/gu;

function buildVocab(text) {
  const map = new Map();
  if (!text) return map;
  const re = new RegExp(WORD_RE.source, "gu");
  let m;
  while ((m = re.exec(text))) {
    const w = m[0].toLowerCase();
    map.set(w, (map.get(w) || 0) + 1);
  }
  return map;
}

function vocabHas(vocab, w) {
  return (vocab.get(w) || 0) > 0;
}

function isStandaloneWord(vocab, w) {
  return w.length >= 3 && (vocab.get(w) || 0) >= 2;
}

/**
 * 判断行尾连字符是否为 PDF 换行断词。
 * 保守原则：任何一条“可能是复合词”的证据都保留连字符。
 * @returns {"join"|"keep"}
 */
function decideHyphenJoin(left, right, vocab) {
  const l = String(left || "").toLowerCase();
  const r = String(right || "").toLowerCase();
  if (!/^[a-z]{2,}$/.test(l)) return "keep"; // 左侧不是字母词（数字/符号/单字母）
  if (!/^[a-z]/.test(r)) return "keep"; // 右侧大写：专名或新句
  // 作者在别处就写作 l-r（air-sea / large-scale / non-linear …）
  if (vocabHas(vocab, l + "-" + r)) return "keep";
  // 拼接后的整词在文档别处出现过 → 几乎肯定是断词
  if (vocabHas(vocab, l + r)) return "join";
  // 已知复合前缀
  if (COMPOUND_PREFIXES.has(l)) return "keep";
  // 左侧本身就是一个独立词（land / read / work …）：可能是复合词，保留
  if (isStandaloneWord(vocab, l)) return "keep";
  return "join";
}

/** 行尾是否“明显没写完”（可以接下一行） */
function endsOpen(line) {
  const s = String(line || "").replace(/[ \t]+$/, "");
  if (!s) return false;
  if (/[.!?]["'”’)\]]*$/.test(s)) return false; // 句子已结束
  if (/:$/.test(s)) return false; // 冒号后面通常是列表/公式，不合并
  if (/;$/.test(s)) return false; // 分号结尾多半是枚举项结束，保守不合并
  if (/,$/.test(s)) return true; // 逗号结尾：句子被版面换行切断
  // 数字结尾多为目录/索引条目（“..., 376–378”），保守不合并；
  // 行尾是字母时才是典型的分页/断行续句。
  return /[\p{L}]$/u.test(s);
}

/** 下一行是否像是本段的续行：必须是小写开头（或左括号），且不是目录/编号条目 */
function startsContinuation(line) {
  const s = String(line || "").replace(/^[ \t]+/, "");
  if (!s) return false;
  if (/^\d{1,3}(?:\.\d{1,3})*\.?[ \t]/.test(s)) return false; // 目录/编号条目
  if (/^[A-Z]{2,}/.test(s)) return false; // 全大写词开头：多半是新句
  if (/^\((?:(?:[ivx]+)|(?:\d+)|(?:[a-z]))\)/.test(s)) return false; // (i) (2) (a) 枚举项
  if (/^[a-z]\)[ \t]/.test(s)) return false; // a) b) 枚举项
  return /^[\p{Ll}([]/u.test(s);
}

/** 被合并的上一行至少要有这么长：太短的“行”通常是目录条目 / 表格残片 */
const MIN_PREV_FOR_MERGE = 40;
const MIN_PREV_FOR_HYPHEN = 4;

/**
 * 把段内两行合并。
 * @returns {{text:string, hyphenJoin:boolean}|null} null 表示不合并
 */
function joinTwoLines(prev, next, vocab) {
  const p = prev.replace(/[ \t]+$/, "");
  const n = next.replace(/^[ \t]+/, "");
  if (!p || !n) return null;

  // 断词连字符：… Tradi- / tionally …
  const hm = /([\p{L}]+)-$/u.exec(p);
  if (hm && p.length >= MIN_PREV_FOR_HYPHEN) {
    const leftWord = hm[1];
    const rightWord = (/^[\p{L}]+/u.exec(n) || [""])[0];
    if (rightWord && decideHyphenJoin(leftWord, rightWord, vocab) === "join") {
      return { text: p.slice(0, -1) + n, hyphenJoin: true, leftWord, rightWord };
    }
    // 保留连字符：直接拼接（不带空格），仍是同一个复合词
    if (rightWord) return { text: p + n, hyphenJoin: false, keepHyphen: true };
    return null;
  }

  if (p.length < MIN_PREV_FOR_MERGE) return null;
  if (!endsOpen(p) || !startsContinuation(n)) return null;
  return { text: p + " " + n.replace(/^[ \t]+/, ""), hyphenJoin: false };
}

/** 解析标题编号，返回编号深度（0 = 无编号） */
function headingDepth(text) {
  const t = String(text || "").trim();
  const m = /^(\d{1,3}(?:\.\d{1,3}){0,4})\.?(?:\s+|$)/.exec(t);
  if (m) return m[1].split(".").length;
  const a = /^([A-Z]\d*(?:\.\d{1,4}){0,4})\.(?:\s+|$)/.exec(t);
  if (a) return 1 + (a[1].match(/\.\d/g) || []).length;
  if (/^(chapter|appendix|part)\b/i.test(t)) return 1;
  return 0;
}

/** 标题文本（去掉 # 与结尾空白） */
function headingText(line) {
  return String(line || "").replace(/^#{1,6}[ \t]+/, "").replace(/[ \t]+$/, "");
}

const NUMBERED_LINE_RE = /^(\d{1,2}(?:\.\d{1,3}){0,3}|[A-Z]\d?(?:\.\d{1,3}){0,3})\.?[ \t]+(\S.*)$/;

/**
 * 纯文本大纲的保守标题提升：只处理“独占一行、带编号、无句末标点、
 * 不以页码结尾、长度较短”的段落行。任一条件不满足即保持原样。
 */
function promoteNumberedHeadings(blocks) {
  const out = [];
  for (const block of blocks) {
    // "1. INTRODUCTION" 会被解析器当成有序列表；只有全大写标题才认定为章标题
    if (block.type === "list" && block.lines.length === 1 && /^\d{1,2}\.[ \t]+[^a-z]*$/.test(block.lines[0].trim())) {
      const raw = block.lines[0].trim();
      out.push({ type: "heading", start: block.start, end: block.end, lines: ["# " + raw], promoted: true });
      continue;
    }
    if (block.type === "para" && block.lines.length === 1) {
      const raw = block.lines[0].trim();
      const m = NUMBERED_LINE_RE.exec(raw);
      if (
        m &&
        raw.length <= 100 &&
        m[2].length >= 2 &&
        !/[.!?,;:]$/.test(raw) &&
        !/[ \t]\d+$/.test(raw) &&
        /[A-Z]/.test(m[2])
      ) {
        out.push({ type: "heading", start: block.start, end: block.end, lines: ["#" + " " + raw], promoted: true });
        continue;
      }
    }
    out.push(block);
  }
  return out;
}

/** 识别文档标题：文首、无编号、且其后存在编号标题的那个标题 */
function detectTitle(blocks) {
  const heads = blocks.filter((b) => b.type === "heading");
  if (!heads.length) return { title: "", titleLevel: 0, titleBlock: null };
  const first = heads[0];
  const firstText = headingText(first.lines[0]);
  const numberedLater = heads.some((b) => headingDepth(headingText(b.lines[0])) > 0);
  if (headingDepth(firstText) === 0 && numberedLater) {
    return { title: firstText, titleLevel: 1, titleBlock: first };
  }
  return { title: firstText, titleLevel: 0, titleBlock: null };
}

function stripTrailing(line) {
  return String(line || "").replace(/[ \t]+$/, "");
}

/**
 * 渲染单个块。
 * @param {object} block parseBlocks 的块
 * @param {object} ctx {vocab, title, changed, stats, changes, titleBlock}
 */
function renderBlock(block, ctx) {
  const { vocab, changes, stats } = ctx;

  if (block.type === "heading") {
    const raw = block.lines[0];
    const text = headingText(raw);
    const origLevel = (raw.match(/^(#{1,6})/) || [, "1"])[1].length;
    let level = origLevel;
    if (ctx.titleStart !== null && block.start === ctx.titleStart) level = 1;
    else {
      const depth = headingDepth(text);
      if (depth > 0) {
        const base = ctx.titleLevel ? 1 : 0;
        level = Math.min(6, base + depth);
      } else if (ctx.titleLevel > 0 && origLevel <= ctx.titleLevel) {
        // 无编号标题：至少降为“章”级，避免与书名同为 H1 造成层级冲突
        level = Math.min(6, ctx.titleLevel + 1);
      }
    }
    const out = "#".repeat(level) + " " + text;
    if (out !== raw) {
      changes.push({
        category: "heading_normalization",
        line: block.start + 1,
        before: raw,
        after: out,
      });
      stats.headingNormalized++;
    }
    return [out];
  }

  if (block.type === "para") {
    const out = [];
    for (let i = 0; i < block.lines.length; i++) {
      const raw = stripTrailing(block.lines[i]);
      if (stats.trailingSpaceTrimmed && raw !== block.lines[i]) stats.trailingSpaceTrimmed++;
      if (out.length) {
        const prev = out[out.length - 1];
        const joined = joinTwoLines(prev, raw, vocab);
        if (joined) {
          const lineNo = block.start + i; // 被合并的下一行（0 基）
          if (joined.hyphenJoin) {
            changes.push({
              category: "hyphenation_repair",
              line: lineNo,
              before: prev + "\n" + raw,
              after: joined.text,
              joined: joined.leftWord + joined.rightWord,
              parts: [joined.leftWord, joined.rightWord],
            });
            stats.hyphenRepairs++;
          } else {
            changes.push({
              category: "paragraph_merge",
              line: lineNo,
              before: prev + "\n" + raw,
              after: joined.text,
            });
            stats.paragraphMerges++;
          }
          out[out.length - 1] = joined.text;
          continue;
        }
      }
      out.push(raw);
    }
    return out;
  }

  // 其余块：只裁行尾空白（代码块/HTML 块原样保留）
  if (block.type === "fence" || block.type === "html") return block.lines.slice();
  return block.lines.map(stripTrailing);
}

/**
 * 保守格式化主入口。
 * @param {string} md
 * @param {object} [options]
 * @returns {{text:string, changes:Array, stats:object, title:string, blocks:Array}}
 */
function formatMarkdown(md, options = {}) {
  const src = String(md == null ? "" : md).replace(/\r\n?/g, "\n");
  if (!src.trim()) {
    return { text: "", changes: [], stats: emptyStats(), title: "", blocks: [] };
  }

  const lines = src.split("\n");
  let blocks = parseBlocks(lines);
  // 纯文本大纲（整篇没有任何 # 标题）才尝试把编号短行提升为标题；
  // 已有标题的文档一律不动原有标题，避免和正文标题重复或误伤目录。
  if (!blocks.some((b) => b.type === "heading")) blocks = promoteNumberedHeadings(blocks);
  const vocab = buildVocab(src);
  const titleInfo = detectTitle(blocks);

  const stats = emptyStats();
  const changes = [];
  const ctx = {
    vocab,
    titleLevel: titleInfo.titleLevel,
    titleStart: titleInfo.titleBlock ? titleInfo.titleBlock.start : null,
    changes,
    stats,
  };

  const merged = mergeAcrossBlankLines(blocks, vocab, changes, stats);

  const out = [];
  for (const block of merged) {
    const rendered = renderBlock(block, ctx);
    if (!rendered.length) continue;
    stats.blocks++;
    if (out.length) out.push(""); // 块间恰好一个空行
    out.push(...rendered);
  }

  const text = out.join("\n") + "\n";

  stats.linesIn = lines.length;
  stats.linesOut = text.split("\n").length - 1;
  stats.charsIn = src.length;
  stats.charsOut = text.length;
  stats.displayMath = blocks.filter((b) => b.type === "math").length;
  stats.tables = blocks.filter((b) => b.type === "table").length;
  stats.tableRows = blocks.filter((b) => b.type === "table").reduce((n, b) => n + b.lines.length, 0);
  stats.lists = blocks.filter((b) => b.type === "list").length;
  stats.listItems = blocks
    .filter((b) => b.type === "list")
    .reduce((n, b) => n + b.lines.filter((l) => /^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+\S/.test(l)).length, 0);
  stats.htmlBlocks = blocks.filter((b) => b.type === "html").length;
  stats.detailsBlocks = blocks.filter((b) => b.type === "html" && /<details/i.test(b.lines[0])).length;
  stats.headings = blocks.filter((b) => b.type === "heading").length;
  stats.images = blocks.filter((b) => b.type === "image").length;
  stats.blankLinesCollapsed = 0; // 由块间统一空行隐式完成，统计见下
  stats.paragraphs = blocks.filter((b) => b.type === "para").length;

  return { text, changes, stats, title: titleInfo.title, blocks };
}

/**
 * 跨空行合并：MinerU 在 PDF 分页/断词处会插入空行。
 * 只处理两种强信号：
 *   1. 上一段以“词-”结尾、下一段以小写字母开头（断词被空行切断）
 *   2. 上一段以逗号结尾、下一段以小写字母开头（句子被空行切断）
 */
function mergeAcrossBlankLines(blocks, vocab, changes, stats) {
  const out = [];
  for (const block of blocks) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.type === "para" &&
      block.type === "para" &&
      prev.lines.length &&
      block.lines.length
    ) {
      const last = prev.lines[prev.lines.length - 1].replace(/[ \t]+$/, "");
      const first = block.lines[0].replace(/^[ \t]+/, "");
      const hyphenBreak = /[\p{L}]-$/u.test(last) && /^[\p{Ll}]/u.test(first);
      const commaBreak =
        /,$/.test(last) &&
        /^[\p{Ll}]/u.test(first) &&
        last.length >= 40 &&
        !looksLikeIndexEntry(last) &&
        !looksLikeIndexEntry(first);
      if ((hyphenBreak || commaBreak) && !startsContinuationBlock(first)) {
        prev.lines = prev.lines.concat(block.lines);
        prev.end = block.end;
        stats.blankLineMerges++;
        // 断词跨空行由块内合并记录（hyphenation_repair），这里只记真正的段落续接
        if (commaBreak && !hyphenBreak) {
          changes.push({
            category: "paragraph_merge",
            line: block.start + 1,
            before: last + "\n\n" + first,
            after: "(merged across blank line)",
            acrossBlank: true,
          });
        }
        continue;
      }
    }
    out.push({ type: block.type, start: block.start, end: block.end, lines: block.lines.slice() });
  }
  return out;
}

/** 目录/索引条目：包含多个页码数字、且整体较短 */
function looksLikeIndexEntry(line) {
  const s = String(line || "");
  const nums = (s.match(/\b\d{1,4}(?:[–-]\d{1,4})?\b/g) || []).length;
  return nums >= 2 && s.length < 200;
}

/** 跨空行合并的排除项：下一行本身是标题/列表/编号条目等 */
function startsContinuationBlock(line) {
  if (/^\d{1,3}(?:\.\d{1,3})*\.?[ \t]/.test(line)) return true;
  if (/^\((?:(?:[ivx]+)|(?:\d+)|(?:[a-z]))\)/.test(line)) return true;
  if (/^[a-z]\)[ \t]/.test(line)) return true;
  return false;
}

function emptyStats() {
  return {
    mode: "conservative",
    blocks: 0,
    headings: 0,
    paragraphs: 0,
    paragraphMerges: 0,
    hyphenRepairs: 0,
    headingNormalized: 0,
    trailingSpaceTrimmed: 0,
    blankLinesCollapsed: 0,
    blankLineMerges: 0,
    displayMath: 0,
    tables: 0,
    tableRows: 0,
    lists: 0,
    listItems: 0,
    htmlBlocks: 0,
    detailsBlocks: 0,
    images: 0,
    linesIn: 0,
    linesOut: 0,
    charsIn: 0,
    charsOut: 0,
  };
}

module.exports = {
  formatMarkdown,
  decideHyphenJoin,
  headingDepth,
  headingText,
  emptyStats,
  buildVocab,
  COMPOUND_PREFIXES,
};
