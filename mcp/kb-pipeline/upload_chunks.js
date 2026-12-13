#!/usr/bin/env node
/**
 * 试点上传：把自有切块写进 RAGFlow（不走它自带切块）
 *
 * 流程：建试点库 → 上传归一化文本建立文档记录 → 逐块 POST 自定义 chunk → 校验 → 检索验证
 * 用法: node upload_chunks.js <doc_id> [--limit N] [--query "..."]
 */
const fs = require('node:fs');
const path = require('node:path');

const BASE = process.env.RAGFLOW_BASE_URL || 'http://localhost:9380';
const KEY = process.env.RAGFLOW_API_KEY || '';
const STORE = 'kb_store';
const TARGET = (process.argv.find((a) => a.startsWith('--target=')) || '--target=main').split('=')[1];
const PDFNORM = path.join(STORE, 'staging', 'pdfnorm', TARGET);
const CHUNKS = path.join(process.env.KB_CHUNKS_DIR || path.join(STORE, 'staging', 'pdfchunks'), TARGET);
const DS_NAME = process.env.PILOT_DS || 'PILOT-PMF5';

const argv = process.argv.slice(2);
const docId = argv[0];
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const LIMIT = +(opt('limit', 0));
const QUERY = opt('query', 'Klein bottle acoustic');

async function rf(p, { method = 'GET', body } = {}) {
  const headers = KEY ? { authorization: `Bearer ${KEY}` } : {};
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text();
  let j; try { j = JSON.parse(t); } catch { j = { code: -1, message: t.slice(0, 400) }; }
  if (!res.ok || (typeof j.code === 'number' && j.code !== 0)) {
    const e = new Error(`${method} ${p} -> HTTP ${res.status}: ${j.message || t.slice(0, 200)}`);
    e.payload = j; throw e;
  }
  return j;
}

async function upload(dsId, filePath, name) {
  const buf = fs.readFileSync(filePath);
  const form = new FormData();
  form.append('file', new Blob([buf]), name);
  const res = await fetch(`${BASE}/api/v1/datasets/${dsId}/documents`, {
    method: 'POST', headers: KEY ? { authorization: `Bearer ${KEY}` } : {}, body: form
  });
  const t = await res.text();
  let j; try { j = JSON.parse(t); } catch { j = { code: -1, message: t.slice(0, 400) }; }
  if (!res.ok || j.code !== 0) throw new Error(`upload -> HTTP ${res.status}: ${j.message || t.slice(0, 300)}`);
  return j.data;
}

(async () => {
  // 1) 找或建试点库
  let dsId = null;
  const list = await rf('/api/v1/datasets?page=1&page_size=100');
  const existed = (list.data || []).find((d) => d.name === DS_NAME);
  if (existed) { dsId = existed.id; console.log(`复用试点库 ${DS_NAME} (${dsId})`); }
  else {
    const c = await rf('/api/v1/datasets', {
      method: 'POST',
      body: { name: DS_NAME, parse_type: 1, parser_id: 'general',
              embedding_model: 'text-embedding-v4@chatonline@Tongyi-Qianwen' }
    });
    dsId = c.data?.id || c.data;
    console.log(`新建试点库 ${DS_NAME} (${dsId})`);
  }

  // 2) 上传归一化文本，建立文档记录
  const mdPath = path.join(PDFNORM, docId, 'document.md');
  if (!fs.existsSync(mdPath)) throw new Error('找不到归一化文本: ' + mdPath);
  const title = (fs.readFileSync(mdPath, 'utf8').match(/\[doc:\s*(.+?)\s*\|/) || [, docId])[1];
  const up = await upload(dsId, mdPath, title + '.md');
  const doc = Array.isArray(up) ? up[0] : up;
  if (!doc?.id) throw new Error('上传未返回 id: ' + JSON.stringify(up).slice(0, 300));
  console.log(`文档记录: ${doc.id}  name=${doc.name}  chunks=${doc.chunk_count}`);

  // 3) 逐块写入自定义 chunk
  const jsonl = path.join(CHUNKS, docId + '.jsonl');
  const lines = fs.readFileSync(jsonl, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const todo = LIMIT ? lines.slice(0, LIMIT) : lines;
  console.log(`准备写入 ${todo.length} / ${lines.length} 块`);

  let ok = 0, fail = 0;
  const errs = [];
  for (const c of todo) {
    try {
      await rf(`/api/v1/datasets/${dsId}/documents/${doc.id}/chunks`, {
        method: 'POST',
        body: { content: c.content, important_keywords: [] }
      });
      ok++;
    } catch (e) {
      fail++;
      if (errs.length < 3) errs.push(String(e.message).slice(0, 300));
    }
  }
  console.log(`写入完成: 成功=${ok} 失败=${fail}`);
  if (errs.length) console.log('失败样例:\n  ' + errs.join('\n  '));

  // 4) 校验
  await new Promise((r) => setTimeout(r, 3000));
  const docs = await rf(`/api/v1/datasets/${dsId}/documents?page=1&page_size=100`);
  const me = (docs.data?.docs || []).find((d) => d.id === doc.id);
  console.log(`校验: chunk_count=${me?.chunk_count}  ingestion_status=${me?.ingestion_status}  token=${me?.token_count}`);

  // 5) 检索验证
  try {
    const r = await rf('/api/v1/retrieval', {
      method: 'POST',
      body: { question: QUERY, dataset_ids: [dsId], page: 1, page_size: 5,
              similarity_threshold: 0, vector_similarity_weight: 0.7 }
    });
    const chunks = r.data?.chunks || [];
    console.log(`\n检索 "${QUERY}" → 命中 ${chunks.length} 条`);
    for (const ch of chunks.slice(0, 3)) {
      console.log(`  [${Number(ch.similarity).toFixed(3)}] ${(ch.content || '').slice(0, 150).replace(/\n/g, ' ')}`);
    }
  } catch (e) {
    console.log('检索失败: ' + e.message);
  }

  fs.writeFileSync(path.join(STORE, 'reports', `pilot_upload_${Date.now()}.json`),
    JSON.stringify({ dsId, docId: doc.id, written: ok, failed: fail, errors: errs }, null, 2));
})().catch((e) => { console.error('FATAL ' + (e.message || e)); process.exit(1); });
