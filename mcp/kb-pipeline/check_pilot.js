#!/usr/bin/env node
/** 核对试点库结果：文档数、切片数、检索抽样 */
const BASE = process.env.RAGFLOW_BASE_URL || 'http://localhost:9380';
const KEY = process.env.RAGFLOW_API_KEY || '';
const DS = process.env.PILOT_DS_ID || '254d70579f1f4d868db53cc19758e830';

async function rf(p, { method = 'GET', body } = {}) {
  const headers = KEY ? { authorization: `Bearer ${KEY}` } : {};
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text();
  let j; try { j = JSON.parse(t); } catch { j = { code: -1, message: t.slice(0, 300) }; }
  if (!res.ok || (typeof j.code === 'number' && j.code !== 0)) throw new Error(`${p}: ${j.message || t.slice(0, 200)}`);
  return j;
}

(async () => {
  const list = await rf('/api/v1/datasets?page=1&page_size=100');
  const wantName = process.env.PILOT_DS || 'PILOT-PMF5-v2';
  // 名称优先，避免旧的 id 环境变量串到新库
  const ds = (list.data || []).find((d) => d.name === wantName) || (list.data || []).find((d) => d.id === DS);
  if (!ds) throw new Error('找不到试点库: ' + wantName);
  const DSID = ds.id;
  console.log(`试点库: ${ds?.name} (${DSID})  文档=${ds?.document_count}  切片=${ds?.chunk_count}  embedding=${ds?.embedding_model}`);

  const docs = await rf(`/api/v1/datasets/${DSID}/documents?page=1&page_size=100`);
  console.log('\n各文档切片数:');
  let sum = 0;
  for (const d of docs.data?.docs || []) {
    sum += Number(d.chunk_count || 0);
    console.log(`  ${String(d.chunk_count).padStart(3)}  ${d.name.slice(0, 62)}`);
  }
  console.log(`  合计 ${sum}`);

  for (const q of ['pseudomagnetic field from strain', 'Dirac point merging square lattice', 'edge state nonlocal twist']) {
    const r = await rf('/api/v1/retrieval', {
      method: 'POST',
      body: { question: q, dataset_ids: [DSID], page: 1, page_size: 3, similarity_threshold: 0, vector_similarity_weight: 0.7 }
    });
    const cs = r.data?.chunks || [];
    console.log(`\n检索「${q}」→ ${cs.length} 条`);
    for (const c of cs.slice(0, 2)) {
      console.log(`  [${Number(c.similarity).toFixed(3)}] ${(c.content || '').slice(0, 130).replace(/\n/g, ' ')}`);
    }
  }
})().catch((e) => { console.error('ERR ' + e.message); process.exit(1); });
