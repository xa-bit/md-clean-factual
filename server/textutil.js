"use strict";

/**
 * 文本与数学公式保护工具。
 *
 * 教材清洗中，公式与普通文字共享同一行（`... where $x$ is ... (Smith, 1990)`）。
 * 所有行内改写（引用、图表引用、标点收尾）都必须先屏蔽数学片段，
 * 避免把 `$10^{6}$`、`\tag{2.2}`、矩阵元素等误当引用或空格问题处理。
 */

const TOKEN_OPEN = "\u0001M";
const TOKEN_CLOSE = "\u0001";
const TOKEN_RE = /\u0001M(\d+)\u0001/g;

/**
 * 屏蔽一行中的数学片段（$$…$$ / \[…\] / \(…\) / $…$）。
 * @returns {{masked: string, restore: function(string): string, count: number}}
 */
function maskInlineMath(line) {
  const store = [];
  const push = (m) => {
    store.push(m);
    return TOKEN_OPEN + (store.length - 1) + TOKEN_CLOSE;
  };
  let s = String(line == null ? "" : line);
  s = s.replace(/\$\$[\s\S]+?\$\$/g, push);
  s = s.replace(/\\\[[\s\S]+?\\\]/g, push);
  s = s.replace(/\\\([\s\S]+?\\\)/g, push);
  s = s.replace(/\$[^$\n]+?\$/g, push);
  return {
    masked: s,
    count: store.length,
    restore: (text) => String(text == null ? "" : text).replace(TOKEN_RE, (m, i) => (store[Number(i)] !== undefined ? store[Number(i)] : m)),
  };
}

/** 该行是否包含数学片段 */
function hasMath(line) {
  const s = String(line || "");
  return /\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$[^$\n]+?\$/.test(s);
}

/**
 * 行级收尾清理：仅处理数学片段之外的空白与删除后残留的空括号。
 * 不碰数学内容，避免公式排版被“整理”破坏。
 */
function tidyLine(line) {
  const { masked, restore } = maskInlineMath(line);
  let s = masked;
  for (let i = 0; i < 2; i++) {
    const before = s;
    s = s.replace(/\(\s*\)/g, "").replace(/\[\s*\]/g, "");
    s = s.replace(/\(\s*,\s*/g, "(").replace(/,\s*\)/g, ")");
    if (s === before) break;
  }
  s = s.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+$/, "");
  s = s.replace(/\s+([,.;:!?）)])/g, "$1");
  s = s.replace(/([（(])\s+/g, "$1");
  s = s.replace(/,\s*,/g, ",").replace(/;\s*;/g, ";").replace(/：\s*：/g, "：").replace(/,\s*\./g, ".");
  s = s.replace(/\(\s*and\s*\)/g, "");
  s = s.replace(/\(\s*and\s+/g, "(");
  s = s.replace(/\(\s*or\s*\)/g, "");
  s = s.replace(/\bor\s*\)/g, ")");
  return restore(s);
}

module.exports = { maskInlineMath, hasMath, tidyLine };
