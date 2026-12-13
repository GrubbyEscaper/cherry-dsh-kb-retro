#!/usr/bin/env node
/**
 * upload_set.js — 把一个切块目录整体灌进 RAGFlow 指定数据集（自定义 chunk 接口）
 *
 * 与 upload_chunks.js 的区别：不自己找库、不写死目录，一次处理整个目录的若干 doc，
 * 并且把每个 doc 的写入结果汇总到 reports/upload_set_<run>.json，便于事后核对。
 *
 * 用法:
 *   node upload_set.js --dataset PILOT-PMF9-E   --dir G:\kb_store\staging\pdfchunks_fixed_D\main --source pdfnorm
 *   node upload_set.js --dataset PILOT-PMF9-FIG --dir G:\kb_store\staging\figchunks\main          --source derived
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STORE = 'kb_store';
const LOG = path.join(process.cwd(), '_upload_log.txt');
fs.writeFileSync(LOG, '');
function say(...a) {
  const line = a.join(' ');
  try { fs.appendFileSync(LOG, line + '\n'); } catch { /* ignore */ }
  try { process.stdout.write(line + '\n'); } catch { /* ignore */ }
}
const BASE = process.env.RAGFLOW_BASE_URL || 'http://localhost:9380';
const KEY = (() => {
  if (process.env.RAGFLOW_API_KEY) return process.env.RAGFLOW_API_KEY;
  try { return fs.readFileSync(path.join(STORE, '.ragflow_key'), 'utf8').trim(); } catch { return ''; }
})();
if (!KEY) throw new Error('没有 RAGFlow key（G:\\kb_store\\.ragflow_key 缺失）');

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const DS_NAME = opt('dataset', 'PILOT-PMF9');
const DIR = opt('dir', path.join(STORE, 'staging', 'pdfchunks_fixed_D', 'main'));
const SOURCE = opt('source', 'pdfnorm');
const ONLY = (opt('docs', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
const EMB = 'text-embedding-v4@chatonline@Tongyi-Qianwen';

async function rf(p, { method = 'GET', body } = {}) {
  const headers = { authorization: `Bearer ${KEY}` };
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text();
  let j; try { j = JSON.parse(t); } catch { j = { code: -1, message: t.slice(0, 400) }; }
  if (!res.ok || (typeof j.code === 'number' && j.code !== 0)) {
    throw new Error(`${method} ${p} -> HTTP ${res.status}: ${j.message || t.slice(0, 200)}`);
  }
  return j;
}

async function ensureDataset(reset) {
  const list = await rf('/api/v1/datasets?page=1&page_size=100');
  const hit = (list.data || []).find((d) => d.name === DS_NAME);
  if (hit && reset) {
    await rf('/api/v1/datasets', { method: 'DELETE', body: { ids: [hit.id] } });
    say(`已删除旧数据集 ${DS_NAME} (${hit.id})，重建中`);
    const c = await rf('/api/v1/datasets', {
      method: 'POST',
      body: { name: DS_NAME, parse_type: 1, parser_id: 'general', embedding_model: EMB }
    });
    return { id: c.data?.id || c.data, created: true };
  }
  if (hit) return { id: hit.id, created: false };
  const c = await rf('/api/v1/datasets', {
    method: 'POST',
    body: { name: DS_NAME, parse_type: 1, parser_id: 'general', embedding_model: EMB }
  });
  return { id: c.data?.id || c.data, created: true };
}

async function uploadDoc(dsId, filePath, name) {
  const buf = fs.readFileSync(filePath);
  const form = new FormData();
  form.append('file', new Blob([buf]), name);
  const res = await fetch(`${BASE}/api/v1/datasets/${dsId}/documents`, {
    method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: form
  });
  const t = await res.text();
  let j; try { j = JSON.parse(t); } catch { j = { code: -1, message: t.slice(0, 300) }; }
  if (!res.ok || j.code !== 0) throw new Error(`upload -> HTTP ${res.status}: ${j.message || t.slice(0, 200)}`);
  const d = Array.isArray(j.data) ? j.data[0] : j.data;
  if (!d?.id) throw new Error('上传未返回 id');
  return d;
}

function sourceFile(docId) {
  if (SOURCE === 'derived') {
    // figchunks 的 doc_id = sha256(pdf 基名)[:16]，反查 derived/*.figures.md
    const files = fs.readdirSync(path.join(STORE, 'derived')).filter((f) => f.endsWith('.figures.md'));
    for (const f of files) {
      const base = f.replace(/\.figures\.md$/, '');
      if (crypto.createHash('sha256').update(base, 'utf8').digest('hex').slice(0, 16) === docId) {
        return { path: path.join(STORE, 'derived', f), name: base.slice(0, 80) + '.figures.md' };
      }
    }
    return null;
  }
  const cands = [
    path.join(STORE, 'staging', 'pdfnorm', 'main', docId, 'document.md'),
    path.join(STORE, 'staging', 'pdfnorm', 'sm', docId, 'document.md'),
    path.join(STORE, 'staging', 'pdfnorm', docId, 'document.md'),
    path.join(STORE, 'staging', 'pdfnorm', docId + '.md')
  ];
  for (const p of cands) if (fs.existsSync(p)) return { path: p, name: docId + '.md' };
  return null;
}

(async () => {
  const ds = await ensureDataset(argv.includes('--reset'));
  say(`数据集 ${DS_NAME} = ${ds.id}${ds.created ? '（新建）' : '（复用）'}`);
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.jsonl'))
    .filter((f) => !ONLY.length || ONLY.includes(path.basename(f, '.jsonl')));
  const rows = [];
  for (const f of files) {
    const docId = path.basename(f, '.jsonl');
    const chunks = fs.readFileSync(path.join(DIR, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const src = sourceFile(docId);
    if (!src) { rows.push({ doc_id: docId, error: '找不到文档来源文件' }); say(`  ${docId} 跳过：无来源 md`); continue; }
    try {
      const doc = await uploadDoc(ds.id, src.path, src.name);
      let ok = 0, fail = 0; const errs = [];
      for (const c of chunks) {
        try {
          await rf(`/api/v1/datasets/${ds.id}/documents/${doc.id}/chunks`, {
            method: 'POST', body: { content: c.content, important_keywords: [] }
          });
          ok++;
        } catch (e) {
          fail++; if (errs.length < 2) errs.push(String(e.message).slice(0, 200));
        }
      }
      rows.push({ doc_id: docId, rf_doc: doc.id, name: src.name, chunks: chunks.length, written: ok, failed: fail, errors: errs });
      say(`  ${docId} -> ${ok}/${chunks.length} 块${fail ? ` (失败 ${fail})` : ''}`);
    } catch (e) {
      rows.push({ doc_id: docId, error: String(e.message).slice(0, 300) });
      say(`  ${docId} 失败: ${String(e.message).slice(0, 160)}`);
    }
  }
  const out = path.join(STORE, 'reports', `upload_set_${Date.now()}.json`);
  fs.writeFileSync(out, JSON.stringify({ dataset: DS_NAME, dsId: ds.id, dir: DIR, created: ds.created, rows }, null, 2));
  const tot = rows.reduce((s, r) => s + (r.written || 0), 0);
  fs.writeFileSync(path.join(process.cwd(), '_upload_' + DS_NAME + '.json'),
    JSON.stringify({ dataset: DS_NAME, dsId: ds.id, created: ds.created, rows, total_written: tot }, null, 2));
  say(`合计写入 ${tot} 块 → ${DS_NAME}`);
})().catch((e) => { say('FATAL ' + (e.message || e)); process.exit(1); });

