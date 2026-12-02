"use strict";

/**
 * 变更追踪与报告（Stage 6 的附带产物）。
 *
 * 保守格式化只做“排版类”改动，因此每条变更都可归类、可定位、可回放：
 *   whitespace_normalization / paragraph_merge / hyphenation_repair /
 *   heading_normalization / list_formatting / table_formatting / math_spacing / other
 */

const CATEGORY_LABELS = {
  whitespace_normalization: "空白规范化",
  paragraph_merge: "段落重建",
  hyphenation_repair: "断词连字符修复",
  heading_normalization: "标题层级规范化",
  list_formatting: "列表排版",
  table_formatting: "表格排版",
  math_spacing: "公式间距",
  other_safe_formatting: "其他安全排版",
};

function summarizeChanges(changes = []) {
  const out = {};
  for (const c of changes) out[c.category] = (out[c.category] || 0) + 1;
  return out;
}

function clip(s, n = 160) {
  const t = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

/**
 * 生成 Markdown 变更报告。
 * @param {object} p
 * @returns {string}
 */
function renderChangeReport(p) {
  const {
    sourcePath = "",
    title = "",
    stats = {},
    validation = null,
    changes = [],
    maxExamplesPerCategory = 12,
  } = p;

  const summary = summarizeChanges(changes);
  const lines = [];
  lines.push("# 保守格式化报告");
  lines.push("");
  lines.push(`- 源文件：\`${sourcePath}\``);
  if (title) lines.push(`- 文档标题：${title}`);
  lines.push(`- 模式：conservative（只修排版，不删内容）`);
  lines.push(`- 输入：${stats.charsIn || 0} 字符 / ${stats.linesIn || 0} 行`);
  lines.push(`- 输出：${stats.charsOut || 0} 字符 / ${stats.linesOut || 0} 行`);
  lines.push("");

  lines.push("## 1. 结构块（全部保留）");
  lines.push("");
  lines.push("| 类型 | 数量 |");
  lines.push("|---|---|");
  lines.push(`| 标题 | ${stats.headings || 0} |`);
  lines.push(`| 段落 | ${stats.paragraphs || 0} |`);
  lines.push(`| 行间公式 | ${stats.displayMath || 0} |`);
  lines.push(`| 表格 | ${stats.tables || 0}（${stats.tableRows || 0} 行） |`);
  lines.push(`| 列表 | ${stats.lists || 0}（${stats.listItems || 0} 项） |`);
  lines.push(`| <details> 块 | ${stats.detailsBlocks || 0} |`);
  lines.push(`| 图片 | ${stats.images || 0} |`);
  lines.push("");

  lines.push("## 2. 变更统计");
  lines.push("");
  if (!changes.length) {
    lines.push("未产生任何变更（文档已是规范排版）。");
  } else {
    lines.push("| 类别 | 数量 |");
    lines.push("|---|---|");
    for (const [k, n] of Object.entries(summary)) {
      lines.push(`| ${CATEGORY_LABELS[k] || k} | ${n} |`);
    }
  }
  lines.push("");

  if (validation) {
    lines.push("## 3. 保真校验");
    lines.push("");
    lines.push(`- 结论：${validation.ok ? "✅ 通过（内容零丢失）" : "❌ 失败（存在未记录的内容变化）"}`);
    lines.push(`- 词元：${validation.tokensBefore} → ${validation.tokensAfter}（含 ${validation.hyphenRepairs} 处断词合并）`);
    if (validation.missingTokens.length) {
      lines.push(`- 缺失词元：${validation.missingTokens.map((t) => `${t.token}×${t.lost}`).join("、")}`);
    }
    if (validation.structural.length) {
      lines.push(`- 结构块减少：${validation.structural.map((s) => `${s.kind} ${s.before}→${s.after}`).join("、")}`);
    }
    if (validation.truncatedCount) {
      lines.push(
        `- 疑似 PDF 截断行（行尾断词但无续行，原样保留）：${validation.truncatedCount} 处，如第 ${validation.truncatedLines
          .slice(0, 5)
          .map((t) => t.line)
          .join("、")} 行`
      );
    }
    lines.push("");
  }

  lines.push("## 4. 代表性前后对比");
  lines.push("");
  const byCat = new Map();
  for (const c of changes) {
    if (!byCat.has(c.category)) byCat.set(c.category, []);
    if (byCat.get(c.category).length < maxExamplesPerCategory) byCat.get(c.category).push(c);
  }
  if (!byCat.size) {
    lines.push("（无）");
    lines.push("");
  }
  for (const [cat, items] of byCat) {
    lines.push(`### ${CATEGORY_LABELS[cat] || cat}（共 ${summary[cat]} 处）`);
    lines.push("");
    for (const c of items) {
      lines.push(`- 第 ${c.line} 行`);
      lines.push("");
      lines.push("  ```text");
      lines.push("  修改前: " + clip(c.before));
      lines.push("  修改后: " + clip(c.after));
      lines.push("  ```");
      lines.push("");
    }
  }
  return lines.join("\n");
}

/** 变更记录的 JSON 形态（供下游或人工复核） */
function changesToJson({ sourcePath, title, stats, validation, changes }) {
  return {
    _schema: "md-clean-factual/changes/v1",
    mode: "conservative",
    source: sourcePath || "",
    title: title || "",
    stats: {
      charsIn: stats.charsIn || 0,
      charsOut: stats.charsOut || 0,
      linesIn: stats.linesIn || 0,
      linesOut: stats.linesOut || 0,
      blocks: stats.blocks || 0,
    },
    summary: summarizeChanges(changes),
    validation: validation
      ? {
          ok: validation.ok,
          tokensBefore: validation.tokensBefore,
          tokensAfter: validation.tokensAfter,
          missingTokens: validation.missingTokens,
          extraTokens: validation.extraTokens,
          structural: validation.structural,
          truncatedCount: validation.truncatedCount,
          truncatedLines: validation.truncatedLines,
        }
      : null,
    changes: changes.map((c) => ({
      category: c.category,
      line: c.line,
      before: c.before,
      after: c.after,
      automatic: true,
    })),
  };
}

module.exports = { summarizeChanges, renderChangeReport, changesToJson, CATEGORY_LABELS };
