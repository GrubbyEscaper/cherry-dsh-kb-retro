#!/usr/bin/env node
/**
 * scrub-paths.mjs — 发布前把「个性化信息」换成占位符
 *
 * 处理对象：本机绝对路径、用户名、真名、邮箱。
 * 两类文件两套策略：
 *   文档（.md/.txt/.json…）→ `$KB_STORE` / `$MCP_DIR` 这类占位符，读起来语义清楚；
 *   代码（.py/.js/.mjs/.ps1）→ **只替换被引号包住的路径字面量**，改成相对路径。
 *     （不能对代码用宽松兜底正则：`/\[doc:\s*(.+?)\s*\|/` 里的 `c:\s*(` 会被当成盘符路径，实测把正则改坏过。）
 *
 * 用法：
 *   node tools/scrub-paths.mjs --dir . --check     # 只报告，有命中 exit 1
 *   node tools/scrub-paths.mjs --dir . --write     # 实际改写
 *   node tools/scrub-paths.mjs --dir . --check --include .md,.py
 */

import fs from 'node:fs';
import path from 'node:path';

const CODE_EXT = new Set(['.py', '.js', '.mjs', '.cjs', '.ps1', '.sh']);
const TEXT_EXT = new Set(['.md', '.json', '.yml', '.yaml', '.txt']);
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'out']);

// 盘符后允许 1~2 个反斜杠：文档里写 `G:\kb_store`，JS 源码里写 `'kb_store'`
const SEP = '\\\\{1,2}';
const drive = (name) => `[A-Za-z]:${SEP}${name}`;

/** 文档用：宽松，直接换占位符 */
const DOC_RULES = [
  { name: 'user-profile', pattern: `[A-Za-z]:${SEP}Users${SEP}[^\\\\\\s"']+`, to: '%USERPROFILE%' },
  { name: 'cherry-data', pattern: `[A-Za-z]:${SEP}CherryStudio\\u00a0?AppData`, to: '$CHERRY_DATA' },
  { name: 'kb-store', pattern: drive('kb_store'), to: '$KB_STORE' },
  { name: 'mcp-dir', pattern: drive('mcp') + `(?=${SEP}|["'\\s)]|$)`, to: '$MCP_DIR' },
  { name: 'ragflow-dir', pattern: drive('ragflow'), to: '$RAGFLOW_DIR' },
  { name: 'src-dir', pattern: drive('Literature'), to: '$SRC_DIR' },
  { name: 'paper-lib', pattern: drive('\\u6587\\u732e'), to: '$PAPER_LIB' },
  { name: 'node-bin', pattern: drive('Nodejs') + `${SEP}node\\.exe`, to: '$NODE_BIN' },
  { name: 'uv-bin', pattern: drive('\\.cherrystudio') + `${SEP}bin${SEP}uv\\.exe`, to: '$UV_BIN' },
  { name: 'email', pattern: '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}', to: '$EMAIL' },
  { name: 'realname-cn', pattern: '\\u5f90\\u5fd7\\u4f1f', to: '$AUTHOR' },
  { name: 'realname-en', pattern: 'Xu\\s+Zhiwei', to: '$AUTHOR' },
  { name: 'any-drive-path', pattern: `[A-Za-z]:${SEP}[^\\s"'\`)<>]{2,80}`, to: '$PATH' },
];

// 代码用：只认「引号包住的绝对路径」，映射首段目录到相对名
const ROOT_MAP = [
  [/^kb_store/i, 'kb_store'],
  [/^mcp$/i, 'mcp'],
  [/^ragflow$/i, 'ragflow'],
  [/^Literature$/i, 'src'],
  [/^文献$/, 'papers'],
  [/^CherryStudio\u00a0?AppData$/i, 'cherry_data'],
  [/^Nodejs$/i, 'nodejs'],
];
function codeRelPath(rest) {
  const segs = rest.split(/(\\{1,2})/); // 保留分隔符
  const head = segs[0] || '';
  for (const [re, to] of ROOT_MAP) {
    if (re.test(head)) {
      segs[0] = to;
      return segs.join('');
    }
  }
  return 'path' + rest.replace(/^[^\\]*/, '');
}

const CODE_RULES = [
  {
    name: 'code-quoted-path',
    // 前置引号 + 盘符 + 路径 + 同种引号；不支持跨行
    pattern: `(['"])([A-Za-z]):${SEP}([^'"\\r\\n]{1,120})\\1`,
    replace: (m, q, drv, rest) => q + codeRelPath(rest) + q,
  },
  { name: 'code-email', pattern: '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}', to: '$EMAIL' },
  { name: 'code-realname-cn', pattern: '\\u5f90\\u5fd7\\u4f1f', to: '$AUTHOR' },
  { name: 'code-realname-en', pattern: 'Xu\\s+Zhiwei', to: '$AUTHOR' },
];

function parseArgs(argv) {
  const a = { dir: process.cwd(), check: false, write: false, exclude: ['.git'], include: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === '--dir') a.dir = path.resolve(v());
    else if (k === '--check') a.check = true;
    else if (k === '--write') a.write = true;
    else if (k === '--exclude') a.exclude.push(...v().split(',').map((s) => s.trim()).filter(Boolean));
    else if (k === '--include') a.include = v().split(',').map((s) => s.trim()).filter(Boolean);
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`未知参数: ${k}`);
  }
  if (!a.check && !a.write) a.check = true;
  return a;
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

const toRe = (r) => new RegExp(r.pattern, 'g');

function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help) {
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]);
    return;
  }

  const files = walk(a.dir).filter((p) => {
    const base = path.basename(p);
    if (a.exclude.some((x) => base === x || p.includes(`${path.sep}${x}${path.sep}`))) return false;
    const ext = path.extname(p).toLowerCase();
    if (a.include) return a.include.some((x) => x === ext || x === base);
    return CODE_EXT.has(ext) || TEXT_EXT.has(ext) || base === '.gitignore';
  });

  const hits = [];
  const changed = [];
  for (const f of files) {
    const ext = path.extname(f).toLowerCase();
    const isCode = CODE_EXT.has(ext);
    const rules = isCode ? CODE_RULES : DOC_RULES;
    const before = fs.readFileSync(f, 'utf8');
    let text = before;
    for (const r of rules) {
      const re = toRe(r);
      const ms = [...text.matchAll(re)];
      if (!ms.length) continue;
      hits.push({
        file: path.relative(a.dir, f),
        rule: r.name,
        count: ms.length,
        mode: isCode ? 'code' : 'doc',
        samples: [...new Set(ms.map((m) => m[0]))].slice(0, 3),
      });
      text = r.replace ? text.replace(re, r.replace) : text.replace(re, r.to);
    }
    if (text !== before) changed.push({ file: f, text });
  }

  const total = hits.reduce((s, h) => s + h.count, 0);
  const byRule = {};
  for (const h of hits) byRule[h.rule] = (byRule[h.rule] || 0) + h.count;

  console.log(`扫描 ${files.length} 个文件，命中 ${total} 处，涉及 ${new Set(hits.map((h) => h.file)).size} 个文件`);
  if (total) {
    console.log('\n按规则：');
    for (const [k, v] of Object.entries(byRule).sort((x, y) => y[1] - x[1])) console.log(`  ${String(v).padStart(4)}  ${k}`);
    console.log('\n按文件：');
    for (const h of hits) console.log(`  ${String(h.count).padStart(3)} × ${h.rule.padEnd(18)} [${h.mode}] ${h.file}\n        例: ${h.samples.join('  |  ')}`);
  }

  if (a.write) {
    for (const c of changed) fs.writeFileSync(c.file, c.text, 'utf8');
    console.log(`\n已改写 ${changed.length} 个文件。`);
  } else if (total) {
    console.log('\n（--check 模式，未改动；确认后用 --write）');
    process.exitCode = 1;
  }
}

main();
