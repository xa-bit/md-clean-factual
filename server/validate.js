"use strict";

/**
 * 保真校验（Stage 5）。
 *
 * 保守格式化只允许改“排版”，因此校验的目标很直接：
 *   1. 词元（letter/number 串）多重集在扣除已记录的断词修复后必须完全一致；
 *   2. 结构块数量不得减少：行间公式、表格行、标题、<details> 块、图片、代码围栏。
 *
 * 任何一项不满足，就说明格式化过程动了内容，必须在报告里暴露出来。
 */

const TOKEN_RE = /[\p{L}\p{N}]+/gu;

function tokenCounts(text) {
  const map = new Map();
  const s = String(text == null ? "" : text);
  const re = new RegExp(TOKEN_RE.source, "gu");
  let m;
  while ((m = re.exec(s))) {
    const k = m[0].toLowerCase();
    map.set(k, (map.get(k) || 0) + 1);
  }
  return map;
}

/** 结构计数：这些数字只能持平或增加，减少即为内容丢失 */
function structuralCounts(text) {
  const s = String(text == null ? "" : text);
  const lines = s.split("\n");
  const count = (re) => (s.match(re) || []).length;
  return {
    displayMathBlocks: Math.floor(count(/\$\$/g) / 2),
    tableRows: lines.filter((l) => /^\s*\|/.test(l)).length,
    htmlTables: count(/<table\b/gi),
    headings: lines.filter((l) => /^#{1,6}\s+\S/.test(l)).length,
    detailsBlocks: count(/<details\b/gi),
    images: count(/!\[[^\]]*\]\([^)]*\)/g),
    codeFences: Math.floor(lines.filter((l) => /^\s*(```|~~~)/.test(l)).length / 2),
    listItems: lines.filter((l) => /^\s*(?:[-*+]|\d{1,3}[.)])\s+\S/.test(l)).length,
  };
}

/**
 * 校验格式化前后内容一致。
 * @param {string} original
 * @param {string} formatted
 * @param {Array} changes format 产生的变更记录
 * @returns {object} report
 */
function validatePreservation(original, formatted, changes = []) {
  const before = tokenCounts(original);
  const after = tokenCounts(formatted);

  // 扣除已记录的断词修复：left + right → joined
  const repaired = [];
  for (const c of changes) {
    if (c.category !== "hyphenation_repair") continue;
    if (!Array.isArray(c.parts) || c.parts.length !== 2) continue;
    const left = String(c.parts[0] || "").toLowerCase();
    const right = String(c.parts[1] || "").toLowerCase();
    const joined = String(c.joined || "").toLowerCase();
    if (!left || !right || !joined) continue;
    repaired.push({ left, right, joined });
  }

  // 期望值 = 原文词元 - (left, right) + joined
  const expected = new Map(before);
  for (const r of repaired) {
    decrement(expected, r.left);
    decrement(expected, r.right);
    increment(expected, r.joined);
  }

  const missing = [];
  for (const [tok, n] of expected) {
    const got = after.get(tok) || 0;
    if (got < n) missing.push({ token: tok, lost: n - got });
  }
  const extra = [];
  for (const [tok, n] of after) {
    const want = expected.get(tok) || 0;
    if (n > want) extra.push({ token: tok, added: n - want });
  }

  const sBefore = structuralCounts(original);
  const sAfter = structuralCounts(formatted);
  const structural = [];
  for (const key of Object.keys(sBefore)) {
    const b = sBefore[key];
    const a = sAfter[key];
    if (a < b) structural.push({ kind: key, before: b, after: a, lost: b - a });
  }

  // 行尾断词但没有续行 → 疑似 PDF 截断（只报告，不修改）
  const repairedLines = new Set(
    changes.filter((c) => c.category === "hyphenation_repair").map((c) => Number(c.line) || -1)
  );
  const truncated = String(original)
    .split("\n")
    .map((l, i) => ({ line: i + 1, text: l }))
    .filter((x) => /[\p{L}]-$/u.test(x.text))
    .filter((x) => {
      if (repairedLines.has(x.line)) return false; // 已修复
      const next = String(original).split("\n")[x.line] || "";
      return !/^[\p{Ll}]/u.test(next.trim());
    });

  missing.sort((a, b) => b.lost - a.lost);
  extra.sort((a, b) => b.added - a.added);

  return {
    ok: missing.length === 0 && structural.length === 0,
    tokensBefore: sum(before),
    tokensAfter: sum(after),
    hyphenRepairs: repaired.length,
    missingTokens: missing.slice(0, 50),
    extraTokens: extra.slice(0, 50),
    missingCount: missing.length,
    extraCount: extra.length,
    structural,
    structuralBefore: sBefore,
    structuralAfter: sAfter,
    truncatedLines: truncated.slice(0, 50),
    truncatedCount: truncated.length,
  };
}

function increment(map, k) {
  map.set(k, (map.get(k) || 0) + 1);
}
function decrement(map, k) {
  const n = (map.get(k) || 0) - 1;
  if (n <= 0) map.delete(k);
  else map.set(k, n);
}
function sum(map) {
  let n = 0;
  for (const v of map.values()) n += v;
  return n;
}

module.exports = { validatePreservation, tokenCounts, structuralCounts };
