"use strict";

/**
 * 命令行单文件清洗（不启动 Web 服务）。
 *
 * 用法：
 *   node scripts/run-file.js <input.md> [--out <输出目录>] [--legacy] [--tags]
 *
 * 默认 conservative 模式：只修排版、不删内容，并写出变更报告。
 * 产物：<输出目录>/<stem>-cleaned/
 *   <stem>-processed.md   清洗后的 Markdown
 *   <stem>-changes.md     变更报告（逐条前后对比 + 保真校验）
 *   <stem>-changes.json   变更记录（机器可读）
 *   <stem>-preview.html   高亮预览（保守模式下即结果本身）
 */

const fs = require("fs");
const path = require("path");

const clean = require("../server/clean");
const preview = require("../server/preview");
const { renderChangeReport, changesToJson } = require("../server/changes");

function parseArgs(argv) {
  const out = { input: "", outDir: "", mode: "conservative", tags: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") out.outDir = argv[++i] || "";
    else if (a === "--legacy") out.mode = "legacy";
    else if (a === "--mode") out.mode = argv[++i] || "conservative";
    else if (a === "--tags") out.tags = true;
    else if (!a.startsWith("--")) out.input = a;
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.input) {
    console.log("usage: node scripts/run-file.js <input.md> [--out <dir>] [--legacy] [--mode <conservative|legacy>]");
    process.exit(1);
  }
  const input = path.resolve(args.input);
  if (!fs.existsSync(input)) {
    console.error("input not found: " + input);
    process.exit(1);
  }
  const stem = path.basename(input).replace(/\.(?:md|markdown)$/i, "").replace(/[\\/:*?"<>|]/g, "_");
  const outRoot = path.resolve(args.outDir || path.dirname(input));
  const dir = path.join(outRoot, stem + "-cleaned");
  fs.mkdirSync(dir, { recursive: true });

  const md = fs.readFileSync(input, "utf8");
  const started = Date.now();
  const r = clean.cleanMarkdown(md, { mode: args.mode });

  const processed = path.join(dir, stem + "-processed.md");
  fs.writeFileSync(processed, r.text, "utf8");
  console.log(`mode: ${args.mode}`);
  console.log(`input:  ${md.length.toLocaleString()} chars / ${md.split("\n").length.toLocaleString()} lines`);
  console.log(`output: ${r.text.length.toLocaleString()} chars -> ${processed}`);

  if (args.mode !== "legacy" && r.changes && r.validation) {
    const reportPath = path.join(dir, stem + "-changes.md");
    const jsonPath = path.join(dir, stem + "-changes.json");
    fs.writeFileSync(
      reportPath,
      renderChangeReport({
        sourcePath: input,
        title: r.title,
        stats: r.blockStats || {},
        validation: r.validation,
        changes: r.changes,
      }),
      "utf8"
    );
    fs.writeFileSync(
      jsonPath,
      JSON.stringify(
        changesToJson({ sourcePath: input, title: r.title, stats: r.blockStats || {}, validation: r.validation, changes: r.changes }),
        null,
        2
      ) + "\n",
      "utf8"
    );
    const byCat = r.changes.reduce((a, c) => ((a[c.category] = (a[c.category] || 0) + 1), a), {});
    console.log(`changes: ${JSON.stringify(byCat)} -> ${reportPath}`);
    console.log(`validation: ${r.validation.ok ? "PASSED (no content lost)" : "FAILED"}`);
  }

  const html = preview.renderPreviewHtml({
    annotated: r.text,
    title: r.title,
    stats: r.stats,
    sourcePath: input,
    previewPath: path.join(dir, stem + "-preview.html"),
    mode: args.mode,
  });
  const previewPath = path.join(dir, stem + "-preview.html");
  fs.writeFileSync(previewPath, html, "utf8");
  console.log(`preview: ${previewPath}`);
  console.log(`done in ${Date.now() - started} ms`);
}

main();
