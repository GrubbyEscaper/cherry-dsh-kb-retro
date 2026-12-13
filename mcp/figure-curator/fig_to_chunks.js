#!/usr/bin/env node
/**
 * fig_to_chunks.js — 把 figure pipeline 的 derived/<论文>.figures.md 转成 RAGFlow 原子块
 *
 * 一个图 = 一个块（原子块不拆）：图注 + 正文引用句 + VLM 描述 + 图片路径
 * 输出：<store>/staging/figchunks/<target>/<doc_id>.jsonl
 *   doc_id = sha256(pdf基名)[:16]，与正文流水线同一命名，便于同库对齐
 *
 * 用法: node fig_to_chunks.js [--store G:\kb_store] [--target main] [--docs id1,id2,...]
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const arg = (k, d) => {
  const i = process.argv.indexOf('--' + k);
  return i >= 0 ? process.argv[i + 1] : d;
};
const STORE = arg('store', 'kb_store');
const TARGET = arg('target', 'main');
const ONLY = (arg('docs', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
const DERIVED = path.join(STORE, 'derived');
const OUT = path.join(STORE, 'staging', 'figchunks', TARGET);

function docIdOf(base) {
  return crypto.createHash('sha256').update(base, 'utf8').digest('hex').slice(0, 16);
}

function parse(file) {
  const base = path.basename(file, '.figures.md');
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  const blocks = [];
  let cur = null;
  for (const ln of lines) {
    const h = ln.match(/^##\s*Figure\s*(\d+)[（(]第?\s*(\d+)\s*页[）)]?/);
    if (h) {
      if (cur) blocks.push(cur);
      cur = { n: +h[1], page: +h[2], caption: '', refs: [], desc: '', img: '' };
      continue;
    }
    if (!cur) continue;
    const cap = ln.match(/^\*\*图注（原文）\*\*[：:]\s*(.+)$/);
    if (cap) { cur.caption = cap[1].trim(); continue; }
    const desc = ln.match(/^\*\*图像内容\*\*[：:]\s*(.+)$/);
    if (desc) { cur.desc = desc[1].trim(); continue; }
    const img = ln.match(/^\*\*图片文件\*\*[：:]\s*(.+)$/);
    if (img) { cur.img = img[1].trim(); continue; }
    const ref = ln.match(/^-\s+(.+)$/);
    if (ref) cur.refs.push(ref[1].trim());
  }
  if (cur) blocks.push(cur);
  return { base, blocks };
}

function toChunk(base, b) {
  const head = `[${base} · Fig. ${b.n} · p${b.page}]`;
  const parts = [head];
  if (b.caption) parts.push('图注：' + b.caption);
  if (b.refs.length) parts.push('正文引用：' + b.refs.slice(0, 3).map((r) => r.replace(/\s+/g, ' ')).join(' ／ '));
  if (b.desc) parts.push('图像内容：' + b.desc);
  if (b.img) parts.push('图片路径：' + b.img);
  const content = parts.join('\n');
  return { content, tokens: Math.max(1, Math.floor(content.length / 4)), figure: b.n, page: b.page,
           has_caption: !!b.caption, n_refs: b.refs.length, has_desc: !!b.desc, image: b.img };
}

function main() {
  if (!fs.existsSync(DERIVED)) throw new Error('derived 目录不存在: ' + DERIVED);
  fs.mkdirSync(OUT, { recursive: true });
  const files = fs.readdirSync(DERIVED).filter((f) => f.endsWith('.figures.md'));
  const report = [];
  for (const f of files) {
    const { base, blocks } = parse(path.join(DERIVED, f));
    const id = docIdOf(base);
    if (ONLY.length && !ONLY.includes(id)) continue;
    const usable = blocks.filter((b) => b.caption || b.desc);
    if (!usable.length) { report.push({ base, id, figures: blocks.length, written: 0, note: '无可用图块' }); continue; }
    const dst = path.join(OUT, id + '.jsonl');
    const fh = fs.openSync(dst, 'w');
    for (const b of usable) fs.writeSync(fh, JSON.stringify(toChunk(base, b)) + '\n');
    fs.closeSync(fh);
    report.push({ base, id, figures: blocks.length, written: usable.length,
                  fully: usable.filter((b) => b.caption && b.desc && b.img).length,
                  out: dst });
  }
  console.log(JSON.stringify({ target: TARGET, files: report.length,
    written: report.reduce((s, r) => s + (r.written || 0), 0), report }, null, 2));
}

main();
