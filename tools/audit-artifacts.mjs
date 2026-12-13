#!/usr/bin/env node
/**
 * audit-artifacts.mjs — 从本地产物复核 README 里每一个数字（v2）
 * 用法: node audit-artifacts.mjs <KB_STORE> <out.json>
 *
 * 复核对象（README §5）：正文 115 篇/1633 块、图块 796、公式 128 篇/2093 条、回填 1452 处、图表 130 篇/851 图
 * 口径说明：公式有两条产物线
 *   - <doc>.json   全量口径（只有 9 篇做过全量抽取）
 *   - <doc>.d.json D 判据口径（128 篇，全量跑用这一条）
 */
import fs from 'node:fs';
import path from 'node:path';

const KB = process.argv[2] || 'kb_store';
const OUT = process.argv[3] || 'audit.json';
const p = (...x) => path.join(KB, ...x);
const ls = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []);
const names = (d) => ls(d).filter((e) => e.isFile()).map((e) => e.name);
const dirs = (d) => ls(d).filter((e) => e.isDirectory()).map((e) => e.name);
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const countLines = (f) => fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).length;

const out = { checkedAt: new Date().toISOString(), kbStore: KB };

// ---------- 1. 语料 ----------
const norm = { main: dirs(p('staging', 'pdfnorm', 'main')), sm: dirs(p('staging', 'pdfnorm', 'sm')) };
out.corpus = {
  normMain: norm.main.length,
  normSm: norm.sm.length,
  normTotal: norm.main.length + norm.sm.length,
  manifestSources: Object.keys(readJSON(p('manifest.json')).sources || {}).length,
};

// ---------- 2. 正文块 ----------
const blocksOf = (dir) => {
  const d = p(...dir.split('/'));
  let docs = 0, chunks = 0;
  for (const f of names(d)) { docs++; chunks += countLines(path.join(d, f)); }
  return { docs, chunks };
};
out.blocks = {
  chunks_main: blocksOf('staging/pdfchunks/main'),
  chunks_sm: blocksOf('staging/pdfchunks/sm'),
  fixedD_main: blocksOf('staging/pdfchunks_fixed_D/main'),
  fixed_full_main: blocksOf('staging/pdfchunks_fixed/main'),
  figchunks_main: blocksOf('staging/figchunks/main'),
};

// ---------- 3. 公式（两条线分开算） ----------
const fdir = p('formulas');
const all = names(fdir);
function tally(filterFn) {
  const list = all.filter(filterFn);
  const st = { docs: list.length, items: 0, inline: 0, display: 0, merged: 0, bySrc: {}, emptyDocs: [], perDoc: {} };
  for (const n of list) {
    const j = readJSON(path.join(fdir, n));
    const items = j.items || [];
    const doc = n.replace(/\.(d\.)?json$/, '');
    st.perDoc[doc] = items.length;
    if (!items.length) st.emptyDocs.push(doc);
    for (const it of items) {
      st.items++;
      if (it.kind === 'display') st.display++; else st.inline++;
      if (it.merged) st.merged++;
      st.bySrc[it.src || '?'] = (st.bySrc[it.src || '?'] || 0) + 1;
    }
  }
  return st;
}
out.formulas = {
  full: tally((n) => n.endsWith('.json') && !n.endsWith('.d.json')),
  d: tally((n) => n.endsWith('.d.json')),
};
delete out.formulas.full.perDoc;
out.formulas.d.perDoc = Object.fromEntries(Object.entries(out.formulas.d.perDoc).sort((a, b) => b[1] - a[1]).slice(0, 8));

// ---------- 4. 图表 ----------
const ddir = p('derived');
const dmd = names(ddir).filter((n) => n.endsWith('.figures.md'));
const perPaper = {};
let figs = 0;
for (const n of dmd) {
  const c = (fs.readFileSync(path.join(ddir, n), 'utf8').match(/<!-- FIGURE /g) || []).length;
  perPaper[n.replace(/\.figures\.md$/, '')] = c;
  figs += c;
}
// figrun 报告（含历史重跑，可能重复计数）
const rdir = p('reports');
const figruns = names(rdir).filter((n) => n.startsWith('figrun_'));
let runFigSum = 0;
const runPdfs = new Set();
for (const n of figruns) {
  try {
    const j = readJSON(path.join(rdir, n));
    runFigSum += j.figures || 0;
    if (j.pdf) runPdfs.add(j.pdf);
  } catch { /* 半截报告 */ }
}
out.figures = {
  derivedPapers: dmd.length,
  derivedFigures: figs,
  figrunReports: figruns.length,
  figrunFiguresSum: runFigSum,
  figrunUniquePdfs: runPdfs.size,
  zeroFigurePapers: Object.entries(perPaper).filter(([, v]) => v === 0).map(([k]) => k),
  pngFiles: names(p('staging', 'figures')).length,
  figlabels: names(p('staging', 'figlabels')).length,
};

// ---------- 5. 上传报告（远端账） ----------
const ups = names(rdir).filter((n) => n.startsWith('upload_set_')).sort();
const byDs = {};
for (const n of ups) {
  try {
    const j = readJSON(path.join(rdir, n));
    const rows = j.rows || [];
    const key = j.dataset;
    const sum = rows.reduce((s, r) => s + (r.written || 0), 0);
    byDs[key] = byDs[key] || { reports: 0, docs: 0, chunks: 0, failed: 0 };
    byDs[key].reports++;
    byDs[key].docs += rows.length;
    byDs[key].chunks += sum;
    byDs[key].failed += rows.reduce((s, r) => s + (r.failed || 0), 0);
  } catch { /* ignore */ }
}
out.uploads = byDs;

// ---------- 6. 回填量 ----------
const base = p('staging', 'pdfchunks', 'main');
const fix = p('staging', 'pdfchunks_fixed_D', 'main');
let compared = 0, changed = 0, dollarDelta = 0, chunksWithNew = 0;
for (const f of names(fix)) {
  const a = path.join(base, f);
  if (!fs.existsSync(a)) continue;
  const al = fs.readFileSync(a, 'utf8').split('\n').filter(Boolean);
  const bl = fs.readFileSync(path.join(fix, f), 'utf8').split('\n').filter(Boolean);
  const n = Math.min(al.length, bl.length);
  for (let i = 0; i < n; i++) {
    compared++;
    if (al[i] !== bl[i]) changed++;
    const d = (bl[i].match(/\$/g) || []).length - (al[i].match(/\$/g) || []).length;
    if (d > 0) chunksWithNew++;
    dollarDelta += d;
  }
}
out.backfill = { compared, changed, chunksWithNew, dollarDelta, latexSpansAdded: Math.floor(dollarDelta / 2) };

// ---------- 7. 差集（按子目录各自比） ----------
const setOf = (dir) => new Set(names(p(...dir.split('/'))).map((n) => n.split('.')[0]));
const minus = (a, b) => [...a].filter((x) => !b.has(x));
const mainChunks = setOf('staging/pdfchunks/main');
const mainFixedD = setOf('staging/pdfchunks_fixed_D/main');
const mainFig = setOf('staging/figchunks/main');
const formulaSet = new Set(all.filter((n) => n.endsWith('.d.json')).map((n) => n.replace(/\.d\.json$/, '')));
const normAll = new Set([...norm.main, ...norm.sm]);
out.gaps = {
  normMainWithoutChunks: minus(new Set(norm.main), mainChunks),
  normMainWithoutFixedD: minus(new Set(norm.main), mainFixedD),
  normMainWithoutFormula: minus(new Set(norm.main), formulaSet),
  normMainWithoutFigChunks: minus(new Set(norm.main), mainFig),
  figChunksNotInNorm: minus(mainFig, normAll), // doc_id 漂移：图流水线与正文流水线算了不同的 id
};

fs.writeFileSync(OUT, JSON.stringify(out, null, 1), 'utf8');
console.log('ok →', OUT);
