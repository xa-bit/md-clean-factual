"use strict";

/**
 * 块级 Markdown 解析（保守格式化专用）。
 *
 * 设计原则：只识别结构，不改写内容；任何不认识的结构一律降级为普通段落，
 * 保证“不能确定就原样保留”。解析结果供 format.js 做块内修复与块间空白规范化。
 *
 * 块类型：
 *   heading   标题行（# …）
 *   para      普通段落（可能含 MinerU 的排版换行）
 *   fence     围栏代码块（``` / ~~~）
 *   math      行间公式（$$ … $$）
 *   table     管道表（连续的 | 行）
 *   list      列表（连续的列表项及其缩进续行）
 *   quote     引用块（连续的 > 行）
 *   html      HTML 块（<details> / <table> / <div> 等）
 *   image     独占一行的图片
 *   hr        分隔线
 *
 * 行号约定：start / end 为 0 基、左闭右开，对应 splitLines() 的结果。
 */

const HEADING_RE = /^(#{1,6})[ \t]+(\S.*?)[ \t]*$/;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const DISPLAY_MATH_RE = /^[ \t]*\$\$/;
const DETAILS_OPEN_RE = /^[ \t]*<details\b/i;
const DETAILS_CLOSE_RE = /<\/details\s*>/i;
const HTML_OPEN_RE = /^[ \t]*<(?:table|div|figure|figcaption|p|ul|ol|pre|section|aside)\b/i;
const HTML_CLOSE_RE = /<\/(?:table|div|figure|figcaption|p|ul|ol|pre|section|aside)\s*>/i;
const TABLE_ROW_RE = /^[ \t]*\|/;
const LIST_RE = /^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+\S/;
const QUOTE_RE = /^[ \t]*>/;
const HR_RE = /^[ \t]{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const IMAGE_LINE_RE = /^[ \t]*!\[[^\]]*\]\([^)]*\)[ \t]*$/;
const BLANK_RE = /^[ \t]*$/;

function splitLines(text) {
  return String(text == null ? "" : text).replace(/\r\n?/g, "\n").split("\n");
}

/** 判断一行是否开启一个新的结构块（用于段落边界判定） */
function startsBlock(line) {
  if (BLANK_RE.test(line)) return true;
  return (
    HEADING_RE.test(line) ||
    FENCE_RE.test(line) ||
    DISPLAY_MATH_RE.test(line) ||
    DETAILS_OPEN_RE.test(line) ||
    HTML_OPEN_RE.test(line) ||
    HR_RE.test(line) ||
    QUOTE_RE.test(line) ||
    TABLE_ROW_RE.test(line) ||
    LIST_RE.test(line) ||
    IMAGE_LINE_RE.test(line)
  );
}

/** 行内是否含有未闭合的数学定界符（用于避免在公式内部做断词修复） */
function mathParity(line) {
  let n = 0;
  const s = String(line || "");
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "$" && s[i - 1] !== "\\") n++;
  }
  return n % 2;
}

/**
 * 解析为块序列（不返回 blank 块）。
 * @param {string[]} lines
 * @returns {Array<{type:string,start:number,end:number,lines:string[]}>}
 */
function parseBlocks(lines) {
  const blocks = [];
  const push = (type, start, end) => {
    blocks.push({ type, start, end, lines: lines.slice(start, end) });
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (BLANK_RE.test(line)) {
      i++;
      continue;
    }

    // 围栏代码块：整块原样保留
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1][0];
      const size = fence[1].length;
      let j = i + 1;
      while (j < lines.length) {
        const m = FENCE_RE.exec(lines[j]);
        if (m && m[1][0] === marker && m[1].length >= size) {
          j++;
          break;
        }
        j++;
      }
      push("fence", i, j);
      i = j;
      continue;
    }

    // 行间公式
    if (DISPLAY_MATH_RE.test(line)) {
      const oneLine = /^[ \t]*\$\$[\s\S]*?\$\$[ \t]*$/.test(line);
      let j = i + 1;
      if (!oneLine) {
        while (j < lines.length) {
          const closed = /^[ \t]*\$\$[ \t]*$/.test(lines[j]) || /\$\$[ \t]*$/.test(lines[j]);
          j++;
          if (closed) break;
        }
      }
      push("math", i, j);
      i = j;
      continue;
    }

    // MinerU 的 <details> 块（OCR / flowchart）：整体保留
    if (DETAILS_OPEN_RE.test(line)) {
      let j = i;
      while (j < lines.length && !DETAILS_CLOSE_RE.test(lines[j])) j++;
      j = j < lines.length ? j + 1 : lines.length; // 未闭合时保留到文末，绝不丢弃
      push("html", i, j);
      i = j;
      continue;
    }

    if (HTML_OPEN_RE.test(line)) {
      // 单行 HTML（MinerU 常见：一整张 <table>…</table> 压在一行）
      if (HTML_CLOSE_RE.test(line)) {
        push("html", i, i + 1);
        i++;
        continue;
      }
      let j = i + 1;
      while (j < lines.length && !HTML_CLOSE_RE.test(lines[j])) j++;
      j = j < lines.length ? j + 1 : lines.length; // 未闭合时保留到文末，绝不丢弃
      push("html", i, j);
      i = j;
      continue;
    }

    if (HEADING_RE.test(line)) {
      push("heading", i, i + 1);
      i++;
      continue;
    }

    if (HR_RE.test(line)) {
      push("hr", i, i + 1);
      i++;
      continue;
    }

    if (IMAGE_LINE_RE.test(line)) {
      push("image", i, i + 1);
      i++;
      continue;
    }

    if (TABLE_ROW_RE.test(line)) {
      let j = i;
      while (j < lines.length && TABLE_ROW_RE.test(lines[j])) j++;
      push("table", i, j);
      i = j;
      continue;
    }

    if (LIST_RE.test(line)) {
      let j = i;
      let lastWasBlank = false;
      while (j < lines.length) {
        const l = lines[j];
        if (LIST_RE.test(l)) {
          lastWasBlank = false;
          j++;
          continue;
        }
        if (BLANK_RE.test(l)) {
          lastWasBlank = true;
          j++;
          continue;
        }
        // 缩进续行（续段/子项）保留在列表块内
        if (/^[ \t]{2,}\S/.test(l) && !lastWasBlank) {
          j++;
          continue;
        }
        break;
      }
      // 回退末尾的空行
      while (j > i && BLANK_RE.test(lines[j - 1])) j--;
      push("list", i, j);
      i = j;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      let j = i;
      while (j < lines.length && QUOTE_RE.test(lines[j])) j++;
      push("quote", i, j);
      i = j;
      continue;
    }

    // 普通段落：连续的非空、且不开启新块的行
    let j = i + 1;
    while (j < lines.length && !BLANK_RE.test(lines[j]) && !startsBlock(lines[j])) j++;
    push("para", i, j);
    i = j;
  }
  return blocks;
}

module.exports = {
  splitLines,
  parseBlocks,
  startsBlock,
  mathParity,
  HEADING_RE,
  LIST_RE,
  TABLE_ROW_RE,
  BLANK_RE,
};
