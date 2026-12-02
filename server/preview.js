"use strict";

/**
 * 高亮预览渲染：把 annotateMarkdown() 产出的标注文本（被清除内容以 RM_OPEN/RM_CLOSE 包裹）
 * 渲染为独立 HTML 页面。被删除的内容（目录、索引、封底、图片、OCR 块、重复页等）
 * 全部以红色高亮保留在页面中，便于人工逐项核查是否误删科学内容。
 *
 * - 数学公式由页面内嵌的 KaTeX（CDN）排版：$$…$$ / $…$ / \(…\) / \[…\]；
 *   离线打开时退化为原始 LaTeX 文本，不影响检查；
 * - 图片按“预览文件 → 原图”的相对路径引用，红色高亮框内可直接看到将被删除的图；
 * - 页面内生成文字全部为英文（预览属于输出产物）。
 */

const path = require("path");
const { pathToFileURL } = require("url");

const { RM_OPEN, RM_CLOSE } = require("./clean");

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** 把含标记的文本拆成 [{text, removed}] 片段（嵌套标记按已移除处理） */
function tokenize(annotated) {
  const chunks = [];
  let depth = 0;
  let buf = "";
  for (const ch of String(annotated || "")) {
    if (ch === RM_OPEN) {
      if (buf) chunks.push({ text: buf, removed: depth > 0 });
      buf = "";
      depth++;
    } else if (ch === RM_CLOSE) {
      if (buf) chunks.push({ text: buf, removed: depth > 0 });
      buf = "";
      depth = Math.max(0, depth - 1);
    } else {
      buf += ch;
    }
  }
  if (buf) chunks.push({ text: buf, removed: depth > 0 });
  return chunks;
}

function toLines(chunks) {
  const lines = [[]];
  for (const c of chunks) {
    const parts = c.text.split("\n");
    parts.forEach((p, i) => {
      if (i > 0) lines.push([]);
      if (p) lines[lines.length - 1].push({ text: p, removed: c.removed });
    });
  }
  return lines;
}

function dropPrefix(spans, n) {
  const out = [];
  let left = n;
  for (const s of spans) {
    if (left >= s.text.length) {
      left -= s.text.length;
      continue;
    }
    if (left > 0) {
      out.push({ text: s.text.slice(left), removed: s.removed });
      left = 0;
      continue;
    }
    out.push(s);
  }
  return out;
}

function imageSrc(url, ctx) {
  const u = String(url || "").trim();
  if (!u || /^(?:data|https?|file):/i.test(u)) return u;
  try {
    let p = u.split("#")[0];
    try {
      p = decodeURIComponent(p);
    } catch {
      /* 含非法百分号序列时按原样解析 */
    }
    const abs = /^[a-zA-Z]:[\\/]/.test(p) ? path.resolve(p) : ctx.baseDir ? path.resolve(ctx.baseDir, p) : null;
    if (!abs) return u;
    if (ctx.previewDir) {
      const rel = path.relative(ctx.previewDir, abs);
      if (rel && !path.isAbsolute(rel)) return encodeURI(rel.split(path.sep).join("/"));
    }
    return pathToFileURL(abs).href;
  } catch {
    return u;
  }
}

/** 行内 Markdown 渲染（先转义，再做轻量样式；数学公式保留原始定界符，交给 KaTeX） */
function inlineMd(s, ctx) {
  const imgs = [];
  const work = String(s).replace(/!\[([^\]]*)\]\(([^)]*)\)/g, (m, alt, url) => {
    imgs.push({ alt, url });
    return "\u0001IMG" + (imgs.length - 1) + "\u0001";
  });
  let h = escapeHtml(work);
  h = h.replace(/`([^`]+)`/g, "<code>$1</code>");
  h = h.replace(/\[([^\]]+)\]\(([^)]*)\)/g, '<span class="md-link">$1</span>');
  h = h.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  h = h.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  h = h.replace(/\$\$([^$]+)\$\$/g, (m, c) => `<span class="md-math">$$${c}$$</span>`);
  h = h.replace(/\$([^$\n]+)\$/g, (m, c) => `<span class="md-math">$${c}$</span>`);
  h = h.replace(/\u0001IMG(\d+)\u0001/g, (m, i) => {
    const im = imgs[Number(i)] || { alt: "", url: "" };
    return `<img class="md-img" src="${escapeHtml(imageSrc(im.url, ctx))}" alt="${escapeHtml(im.alt)}" />`;
  });
  return h;
}

function renderLine(spans, ctx) {
  const text = spans.map((s) => s.text).join("");
  const html = spans.map((s) => (s.removed ? `<mark class="rm">${inlineMd(s.text, ctx)}</mark>` : inlineMd(s.text, ctx))).join("");
  const allRm = text.trim().length > 0 && spans.every((s) => s.removed || !s.text.trim());
  return { text, html, allRm };
}

const cls = (allRm) => (allRm ? ' class="rm-block"' : "");

function renderBody(lines, ctx) {
  const out = [];
  let inFence = false;
  let fenceBuf = [];
  let fenceRm = false;
  let list = null;
  let para = null;
  let table = null;

  const flushFence = () => {
    if (!inFence) return;
    out.push(`<pre class="md-code"${cls(fenceRm)}><code>${fenceBuf.join("\n")}</code></pre>`);
    inFence = false;
    fenceBuf = [];
    fenceRm = false;
  };
  const flushList = () => {
    if (!list) return;
    out.push(`<${list.type}>${list.items.map((it) => `<li${cls(it.allRm)}>${it.html}</li>`).join("")}</${list.type}>`);
    list = null;
  };
  const flushPara = () => {
    if (!para) return;
    const tag = para.quote ? "blockquote" : "p";
    out.push(`<${tag}${cls(para.allRm)}>${para.lines.join(" ")}</${tag}>`);
    para = null;
  };
  const flushTable = () => {
    if (!table) return;
    const allRm = table.lines.every((l) => l.allRm);
    out.push(`<pre class="md-table"${cls(allRm)}>${table.lines.map((l) => l.html).join("\n")}</pre>`);
    table = null;
  };
  const flushAll = () => {
    flushFence();
    flushList();
    flushPara();
    flushTable();
  };

  for (const spans of lines) {
    const rawText = spans.map((s) => s.text).join("");
    const t = rawText;

    if (/^\s*```/.test(t)) {
      if (inFence) flushFence();
      else {
        flushAll();
        inFence = true;
        fenceRm = renderLine(spans, ctx).allRm;
      }
      continue;
    }
    if (inFence) {
      const L = renderLine(spans, ctx);
      if (!L.allRm) fenceRm = false;
      fenceBuf.push(L.html);
      continue;
    }
    if (!t.trim()) {
      flushAll();
      continue;
    }

    const hm = t.match(/^\s*(#{1,6})\s+/);
    if (hm) {
      flushAll();
      const L = renderLine(dropPrefix(spans, hm[0].length), ctx);
      const level = hm[1].length;
      out.push(`<h${level}${cls(L.allRm)}>${L.html}</h${level}>`);
      continue;
    }

    if (/^\s*\|/.test(t)) {
      flushList();
      flushPara();
      if (!table) table = { lines: [] };
      table.lines.push(renderLine(spans, ctx));
      continue;
    }

    const lm = t.match(/^\s*(?:[-*+]|\d+[.)])\s+/);
    if (lm) {
      flushPara();
      flushTable();
      const type = /^\s*\d/.test(t) ? "ol" : "ul";
      if (!list || list.type !== type) flushList();
      if (!list) list = { type, items: [] };
      const L = renderLine(dropPrefix(spans, lm[0].length), ctx);
      list.items.push({ html: L.html, allRm: L.allRm });
      continue;
    }

    const qm = t.match(/^\s*>\s?/);
    if (qm) {
      flushList();
      flushTable();
      const L = renderLine(dropPrefix(spans, qm[0].length), ctx);
      if (!para || !para.quote) flushPara();
      if (!para) para = { lines: [], allRm: true, quote: true };
      para.lines.push(L.html);
      if (!L.allRm) para.allRm = false;
      continue;
    }

    flushList();
    flushTable();
    if (para && para.quote) flushPara();
    if (!para) para = { lines: [], allRm: true };
    const L = renderLine(spans, ctx);
    para.lines.push(L.html);
    if (!L.allRm) para.allRm = false;
  }
  flushAll();
  return out.join("\n");
}

/** 统计摘要（英文：预览文件属于输出产物） */
function statsSummary(stats, conservative) {
  if (!stats) return "";
  if (conservative) {
    const parts = [
      ["Paragraphs rebuilt", stats.paragraphMerges],
      ["Hyphen repairs", stats.hyphenRepairs],
      ["Heading levels fixed", stats.headingLevelsFixed],
      ["Equations preserved", stats.mathBlocks],
      ["Tables preserved", stats.tables],
      ["Figure OCR blocks preserved", stats.detailBlocks],
      ["Images preserved", stats.images],
      ["Chapters", stats.chapterCount],
    ].filter(([, n]) => n !== "" && n !== 0 && n !== undefined);
    const v = stats.validationOk === false ? " · Preservation check FAILED" : " · Preservation check passed";
    return (parts.map(([k, n]) => `${k} ${n}`).join(" · ") || "No formatting changes needed") + v;
  }
  const parts = [
    ["TOC", stats.tocRemoved ? stats.tocEntries + " entries removed" : ""],
    ["Index sections", stats.indexSections],
    ["Back cover", stats.backCoverRemoved],
    ["Watermark lines", stats.watermarkLines],
    ["Copyright lines", stats.copyrightLines],
    ["Author/front-matter lines", stats.authorLines],
    ["Publisher junk lines", stats.junkLines],
    ["Images", stats.images],
    ["Figure OCR blocks", stats.detailBlocks],
    ["Figure captions kept", stats.captionsKept],
    ["Figure captions removed", stats.captions],
    ["Tables removed", stats.tables],
    ["HTML tables converted", stats.tablesConverted],
    ["Table captions kept", stats.tableCaptionsKept],
    ["Duplicate blocks", stats.duplicateBlocks],
    ["Duplicate captions", stats.duplicateCaptions],
    ["Reference sections", stats.referenceSections],
    ["Reference entries", stats.referenceEntries],
    ["Reference headings restored", stats.referenceHeadingsRestored],
    ["Citation tags", stats.citationTags],
    ["In-text citations removed", stats.citations],
    ["Chapter headings restored", stats.chapterNumbersRestored],
    ["Chapter headings inserted", stats.chaptersInserted],
    ["Heading levels fixed", stats.headingLevelsFixed],
  ].filter(([, n]) => n !== "" && n !== 0 && n !== undefined);
  return parts.map(([k, n]) => `${k} ${n}`).join(" · ") || "Nothing removed";
}

function renderPreviewHtml({ annotated, title, stats, sourcePath, previewPath, mode }) {
  const conservative = mode !== "legacy";
  const legend = conservative
    ? "Conservative mode: no content is removed. This preview shows the formatted output (paragraphs rebuilt, headings levelled, spacing normalised). See the -changes.md report for the exact before/after list."
    : "Red highlight = content that will be removed (TOC, indexes, back cover, images, OCR blocks, duplicate page overlaps, …). For review only — it does not affect the -processed.md output.";
  const ctx = {
    baseDir: sourcePath ? path.dirname(String(sourcePath)) : null,
    previewDir: previewPath ? path.dirname(String(previewPath)) : null,
  };
  const body = renderBody(toLines(tokenize(annotated)), ctx);
  const summary = statsSummary(stats, conservative);
  const escTitle = escapeHtml(title || "(no title extracted)");
  const escSrc = escapeHtml(sourcePath || "");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Cleaning Preview — ${escTitle}</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css" />
<script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js"></script>
<script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/auto-render.min.js" onload="window.renderMathInElement&&renderMathInElement(document.body,{delimiters:[{left:'$$',right:'$$',display:true},{left:'\\\\[',right:'\\\\]',display:true},{left:'\\\\(',right:'\\\\)',display:false},{left:'$',right:'$',display:false}],throwOnError:false,strict:false});"></script>
<style>
  :root { --rm-bg: rgba(231, 76, 60, 0.22); --rm-border: #e74c3c; }
  body { font-family: Georgia, "Times New Roman", "Songti SC", "SimSun", serif; max-width: 900px;
         margin: 0 auto; padding: 28px 32px 64px; line-height: 1.75; color: #1a1a1a; background: #fff; }
  .pv-header { border-bottom: 2px solid #ddd; margin-bottom: 24px; padding-bottom: 14px;
               font-family: -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  .pv-header h1 { font-size: 20px; margin: 0 0 6px; }
  .pv-meta { font-size: 12.5px; color: #666; word-break: break-all; }
  .pv-stats { font-size: 12.5px; color: #444; margin-top: 6px; }
  .pv-legend { display: inline-block; margin-top: 8px; font-size: 12.5px; background: var(--rm-bg);
               border-left: 3px solid var(--rm-border); padding: 2px 10px; border-radius: 2px; }
  mark.rm { background: var(--rm-bg); color: inherit; padding: 0 1px; border-radius: 2px; }
  .rm-block { background: var(--rm-bg); border-left: 3px solid var(--rm-border);
              padding-left: 10px; margin-left: -13px; border-radius: 2px; }
  h1, h2, h3, h4, h5, h6 { line-height: 1.35; margin: 1.2em 0 0.5em; }
  code { font-family: "SF Mono", Consolas, monospace; background: #f3f3f3; padding: 0 3px; border-radius: 3px; font-size: 0.92em; }
  .md-code, .md-table { font-family: "SF Mono", Consolas, monospace; font-size: 13px; background: #f7f7f7;
                        padding: 10px 14px; border-radius: 6px; overflow-x: auto; white-space: pre; }
  .md-code.rm-block, .md-table.rm-block { background: var(--rm-bg); }
  blockquote { border-left: 3px solid #ccc; margin-left: 0; padding-left: 12px; color: #555; }
  .md-link { color: #2456a6; text-decoration: underline; }
  .md-math { color: #7a3ea1; }
  .md-img { max-width: 100%; height: auto; border: 1px solid #eee; border-radius: 4px; margin: 4px 0; }
  @media print { body { max-width: none; } }
</style>
</head>
<body>
<div class="pv-header">
  <h1>${escTitle}</h1>
  <div class="pv-meta">Source file: ${escSrc}</div>
  <div class="pv-stats">${conservative ? "Formatting summary" : "Cleaning summary"}: ${escapeHtml(summary)}</div>
  <span class="pv-legend">${legend}</span>
</div>
${body}
</body>
</html>
`;
}

module.exports = { renderPreviewHtml };
