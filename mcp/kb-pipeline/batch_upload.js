#!/usr/bin/env node
/**
 * batch_upload.js — 批量把切块写入 RAGFlow（幂等：文档已有切片则跳过）
 * 用法: node batch_upload.js --target=main --from=0 --to=60 --dataset=名字
 */
const fs = require('node:fs');
const path = require('node:path');

const BASE = process.env.RAGFLOW_BASE_URL || 'http://localhost:9380';
const KEY = (() => {
  if (process.env.RAGFLOW_API_KEY) return process.env.RAGFLOW_API_KEY;
  try { return fs.readFileSync('kb_store\\.ragflow_key', 'utf8').trim(); } catch { return ''; }
})();
const STORE = 'kb_store';
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith('--' + k + '=')); return a ? a.split('=').slice(1).join('=') : d; };
const TARGET = arg('target', 'main');
const FROM = +arg('from', 0);
const TO = +arg('to', 1e9);
const DSNAME = arg('dataset', '拓扑声子晶体·正文论文v2');
const PDFNORM = path.join(STORE, 'staging', 'pdfnorm', TARGET);
const CHUNKS = path.join(STORE, 'staging', 'pdfchunks', TARGET);

async function rf(p, { method = 'GET', body } = {}) {
  const headers = KEY ? { authorization: `Bearer ${KEY}` } : {};
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text();
  let j; try { j = JSON.parse(t); } catch { j = { code: -1, message: t.slice(0, 300) }; }
  if (!res.ok || (typeof j.code === 'number' && j.code !== 0)) throw new Error(`${method} ${p}: ${j.message || t.slice(0, 160)}`);
  return j;
}

async function upload(dsId, filePath, name) {
  const form = new FormData();
  form.append('file', new Blob([fs.readFileSync(filePath)]), name);
  const res = await fetch(`${BASE}/api/v1/datasets/${dsId}/documents`, {
    method: 'POST', headers: KEY ? { authorization: `Bearer ${KEY}` } : {}, body: form
  });
  const t = await res.text();
  let j; try { j = JSON.parse(t); } catch { j = { code: -1, message: t.slice(0, 300) }; }
  if (!res.ok || j.code !== 0) throw new Error('upload: ' + (j.message || t.slice(0, 160)));
  return Array.isArray(j.data) ? j.data[0] : j.data;
}

(async () => {
  const list = await rf('/api/v1/datasets?page=1&page_size=100');
  const ds = (list.data || []).find((d) => d.name === DSNAME);
  if (!ds) throw new Error('数据集不存在: ' + DSNAME);
  const dsId = ds.id;

  const built = [];
  for (let page = 1; page <= 3; page++) {
    const r = await rf(`/api/v1/datasets/${dsId}/documents?page=${page}&page_size=100`);
    const arr = r.data?.docs || [];
    built.push(...arr);
    if (arr.length < 100) break;
  }
  const byName = new Map(built.map((d) => [d.name, d]));

  const ids = fs.readdirSync(CHUNKS).filter((f) => f.endsWith('.jsonl'))
    .map((f) => f.replace('.jsonl', '')).sort().slice(FROM, TO);
  console.log(`[${TARGET}] 目标数据集=${ds.name} 待处理 ${ids.length} 篇 (${FROM}~${TO})`);

  let docs = 0, chunks = 0, skipped = 0, failed = 0;
  const t0 = Date.now();
  for (const id of ids) {
    const mdPath = path.join(PDFNORM, id, 'document.md');
    if (!fs.existsSync(mdPath)) { failed++; console.log(`  MISS ${id}`); continue; }
    const title = (fs.readFileSync(mdPath, 'utf8').match(/\[doc:\s*(.+?)\s*\|/) || [, id])[1];
    const name = title + '.md';
    try {
      const jl = path.join(CHUNKS, id + '.jsonl');
      const lines = fs.readFileSync(jl, 'utf8').trim().split('\n').filter(Boolean);
      const expected = lines.length;
      let doc = byName.get(name);
      const have = Number(doc?.chunk_count || 0);
      if (doc && have === expected) { skipped++; continue; }
      if (doc && have > 0) {
        // 上次中断留下的半篇：整篇删掉重来，避免残缺文档被永久跳过
        await rf(`/api/v1/datasets/${dsId}/documents`, { method: 'DELETE', body: { ids: [doc.id] } });
        byName.delete(name);
        doc = null;
        console.log(`  REDO ${title.slice(0, 40)} 已有${have}/${expected}`);
      }
      if (!doc) {
        doc = await upload(dsId, mdPath, name);
        byName.set(name, doc);
      }
      for (const line of lines) {
        const c = JSON.parse(line);
        await rf(`/api/v1/datasets/${dsId}/documents/${doc.id}/chunks`, {
          method: 'POST', body: { content: c.content, important_keywords: [] }
        });
        chunks++;
      }
      docs++;
      if (docs % 5 === 0) {
        const el = Math.round((Date.now() - t0) / 1000);
        console.log(`  ...${docs} 篇 / ${chunks} 块 / ${el}s`);
      }
    } catch (e) {
      failed++;
      console.log(`  FAIL ${id.slice(0, 12)} ${String(e.message).slice(0, 120)}`);
    }
  }
  console.log(JSON.stringify({ target: TARGET, dataset: dsId, docs, chunks, skipped, failed,
    seconds: Math.round((Date.now() - t0) / 1000) }));
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
