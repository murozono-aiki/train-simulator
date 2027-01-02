#!/usr/bin/env node
/**
 * コード保守性・アーキテクチャ規約の静的ガードレール検査（ゼロ外部依存）。
 * AIエージェントや開発者による肥大化・二重管理・ポップアウト破壊の再発を機械的に防ぐ。
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const errors = [];
const warnings = [];

function walkTsFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

function rel(p) {
  return path.relative(ROOT, p).replace(/\\/g, "/");
}

const clientFiles = walkTsFiles(path.join(ROOT, "src", "client"));
const coreFiles = walkTsFiles(path.join(ROOT, "src", "core"));
const workerFiles = walkTsFiles(path.join(ROOT, "worker"));
const allSourceFiles = [...clientFiles, ...coreFiles, ...workerFiles];

// 1. 型安全逸脱 (`as any`) の禁止
for (const file of allSourceFiles) {
  const content = fs.readFileSync(file, "utf8");
  const lines = content.split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (/\bas\s+any\b/.test(line)) {
      errors.push(`${rel(file)}:${idx + 1}: "as any" の使用は禁止されています。`);
    }
  });
}

// 2. 旧二重管理フィールド `bottomTab` の再導入禁止
for (const file of clientFiles) {
  const content = fs.readFileSync(file, "utf8");
  const lines = content.split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (/\bthis\.bottomTab\b|\btype\s+BottomTab\b/.test(line)) {
      errors.push(`${rel(file)}:${idx + 1}: 廃止された bottomTab を再導入しないでください（workspace.primaryView / secondaryView を使用）。`);
    }
  });
}

// 3. ポップアウト対象パネル内部を `this.root.querySelector` で直接検索するのを禁止
const POPOUT_INTERNAL_IDS = [
  "#diagram-svg",
  "#diagram-now-line",
  "#diagram-dynamic-layer",
  "#diagram-preview-layer",
  "#dispatch-detail-card",
  "#dispatch-manual-summary",
  "#tbody-train-list",
];
for (const file of clientFiles) {
  const content = fs.readFileSync(file, "utf8");
  const lines = content.split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (!line.includes("this.root.querySelector")) return;
    for (const id of POPOUT_INTERNAL_IDS) {
      if (line.includes(id)) {
        errors.push(`${rel(file)}:${idx + 1}: ポップアウト可能な要素 "${id}" は this.root.querySelector ではなく getPanelEl(...) 経由で参照してください。`);
      }
    }
  });
}

// 4. ファイル肥大化ガードレール（main.ts・ビューモジュール）
const mainPath = path.join(ROOT, "src", "client", "main.ts");
if (fs.existsSync(mainPath)) {
  const mainLines = fs.readFileSync(mainPath, "utf8").split(/\r?\n/).length;
  if (mainLines > 1500) {
    errors.push(`src/client/main.ts が ${mainLines} 行です（上限 1500 行）。新しい UI は src/client/views/ へ切り出してください。`);
  }
}

const viewsDir = path.join(ROOT, "src", "client", "views");
for (const file of walkTsFiles(viewsDir)) {
  const lineCount = fs.readFileSync(file, "utf8").split(/\r?\n/).length;
  if (lineCount > 900) {
    errors.push(`${rel(file)} が ${lineCount} 行です（上限 900 行）。責務ごとにサブモジュールへ分割してください。`);
  }
}

// 5. worker/index.ts のハードコードバージョン禁止
const workerIndexPath = path.join(ROOT, "worker", "index.ts");
if (fs.existsSync(workerIndexPath)) {
  const content = fs.readFileSync(workerIndexPath, "utf8");
  if (/version:\s*["']\d+\.\d+\.\d+["']/.test(content)) {
    errors.push(`worker/index.ts にバージョン文字列がハードコードされています。package.json から参照してください。`);
  }
}

// 6. package.json と CHANGELOG.md の最新バージョン同期チェック
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const changelogPath = path.join(ROOT, "docs", "records", "CHANGELOG.md");
if (fs.existsSync(changelogPath)) {
  const changelog = fs.readFileSync(changelogPath, "utf8");
  const match = changelog.match(/^## \[(\d+\.\d+\.\d+)\]/m);
  if (!match) {
    errors.push("docs/records/CHANGELOG.md に SemVer 見出し（## [x.y.z]）が見つかりません。");
  } else if (match[1] !== pkg.version) {
    errors.push(`バージョン不一致: package.json (${pkg.version}) !== docs/records/CHANGELOG.md (${match[1]})`);
  }
}

// 7. 既存コア大ファイルの上限監視（これ以上の肥大化を抑止）
const CORE_SOFT_LIMITS = {
  "src/core/simulation.ts": 2100,
  "src/core/simDispatch.ts": 1500,
  "src/core/simRouting.ts": 900,
  "src/core/autogen.ts": 100,
};
for (const [relPath, limit] of Object.entries(CORE_SOFT_LIMITS)) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) continue;
  const lineCount = fs.readFileSync(full, "utf8").split(/\r?\n/).length;
  if (lineCount > limit) {
    warnings.push(`${relPath} が ${lineCount} 行で目安（${limit} 行）を超えています。`);
  }
}

if (warnings.length > 0) {
  console.warn("Code health warnings:");
  for (const w of warnings) console.warn(`  [WARN] ${w}`);
}

if (errors.length > 0) {
  console.error("Code health check failed:");
  for (const e of errors) console.error(`  [ERROR] ${e}`);
  process.exit(1);
}

console.log(`Code health check passed (${allSourceFiles.length} TS files inspected).`);
