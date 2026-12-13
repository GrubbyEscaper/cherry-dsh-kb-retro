#!/usr/bin/env node
/**
 * kb-curator — 科研文献知识库管理员（MCP stdio server）
 *
 * 实现《chat_export》里的更新逻辑：
 *   扫描源目录(只读) → SHA256 分类(new/changed/moved/missing/unchanged)
 *   → 只处理新增/变更 → 上传 RAGFlow → 轮询解析 → 校验 chunks>0
 *   → 先加后删（避免空窗）→ 快照版本 + CURRENT 指针（可回滚）
 *
 * 并按《知识库RAG配置》做双库路由：
 *   正文论文库 chunk 1024 / overlap 25%，补充材料SM 库 chunk 1792 / overlap 20%
 *   SM 文件（含 SM / Supplement / Supplementary / supp）进 SM 库，其余进正文库。
 *
 * 零依赖：Node 18+ 内置 fetch / FormData / Blob。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// ---------------------------------------------------------------- 配置

const SOURCE_DIR = process.env.KB_SOURCE_DIR || 'src';
const STORE_DIR = (() => {
  const want = process.env.KB_STORE_DIR;
  const fallback = 'kb_store';
  if (want && fs.existsSync(want)) return want;
  if (want) {
    process.stderr.write(`[store] ${want} 不存在，回退 ${fallback}\n`);
    return fs.existsSync(fallback) ? fallback : want;
  }
  return fallback;
})();
const RF_BASE = (process.env.RAGFLOW_BASE_URL || 'http://localhost:9380').replace(/\/+$/, '');
const RF_KEY = process.env.RAGFLOW_API_KEY || '';

const DATASETS = {
  main: { name: 'FULL-PMF10-E（正文+D公式）', id: process.env.KB_DATASET_MAIN || 'cad96b0108514aed9a26f3fbe73af137' },
  sm: { name: 'FULL-PMF10-FIG（图块）', id: process.env.KB_DATASET_SM || '3bc481735b4942289e6c1b4a73945989' }
};

const EXTS = new Set(['.pdf', '.md', '.docx', '.doc', '.txt']);
const SM_RE = /(^|[-_\s.])(sm|supp|supplement|supplementary|suppl)([-_\s.]|$)/i;
const SKIP_RE = /(^~\$|\.tmp$|\.crdownload$|^\.)/;

const MANIFEST = path.join(STORE_DIR, 'manifest.json');
const VERSIONS = path.join(STORE_DIR, 'versions');
const CURRENT = path.join(STORE_DIR, 'CURRENT.json');
const REPORTS = path.join(STORE_DIR, 'reports');
const LOCK = path.join(STORE_DIR, 'update.lock');

// ---------------------------------------------------------------- 基础工具

const nowISO = () => new Date().toISOString();
const log = (...a) => process.stderr.write(a.join(' ') + '\n');

function ensureStore() {
  for (const d of [STORE_DIR, VERSIONS, REPORTS]) fs.mkdirSync(d, { recursive: true });
}

function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(p, obj) {
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, p);
}

const loadManifest = () => readJson(MANIFEST, { version: 1, sources: {}, documents: {}, runs: [] });
const saveManifest = (m) => writeJson(MANIFEST, m);

function sha256File(file, chunk = 1 << 20) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(chunk);
  try {
    while (true) {
      const n = fs.readSync(fd, buf, 0, chunk, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function acquireLock(timeoutMs = 3600_000) {
  const start = Date.now();
  while (true) {
    try {
      fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
      return () => {
        try { fs.unlinkSync(LOCK); } catch {}
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const age = Date.now() - fs.statSync(LOCK).mtimeMs;
        if (age > 6 * 3600_000) { fs.unlinkSync(LOCK); continue; }
      } catch {}
      if (Date.now() - start > timeoutMs) throw new Error('等待文件锁超时：' + LOCK);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
  }
}

function targetOf(relPath) {
  const base = path.basename(relPath);
  return SM_RE.test(base) ? 'sm' : 'main';
}

// ---------------------------------------------------------------- 分库路由与提取层
// 路由**不看文件名，看文件ID**：
//   ① 该内容ID(sha256)在账本里已有归属库 → 沿用（改名/移动都不会改变归属，也不会重复入库）
//   ② 新内容 → 读文件头部按**内容**判定是否补充材料（SM 强特征）
//   ③ 内容无信号 → 才退回文件名规则，并把判定依据写进账本 target_via 以便审计
// SM 内容特征（仅用于"账本里没见过的新内容"）：
//   ① 标题位（前 12 行非空行内）有一行**本身就是** SM 声明/小节头（SUPPLEMENTARY FIGURES、Supplemental Material…），或
//   ② S 编号条目密集（>=3）且**没有主论文特征**（收稿日期行 / arXiv 号 / Abstract 小节）
// 不能只要"提到过 Supplementary"或只看密度 —— 正文论文普遍会引用自己的补充材料，
// 实测密度分布重叠（正文论文 4–26，真 SM 10–92），单靠阈值会把 31 篇正文论文误判成 sm。
const SM_TITLE_RE = /^(?:#{1,6}\s*)?\**\s*(?:supplement(?:al|ary)(?:\s+\w+){0,3}|supporting\s+information|in the format provided by the authors)\b/i;
const SM_ITEM_RE = /(?:(?:figure|fig\.|table|scheme|movie|video|note|section|equation)s?\s+s\d+|supplement(?:al|ary)\s+(?:figure|table|note|movie|video|section|equation|discussion)s?\s*\d+)/gi;
// 主论文特征：收稿/接受日期行（允许前面有 markdown 记号）、arXiv 号、版权声明、Abstract/Introduction 小节。
// 必须扫**全文**——日期行常在文末（实测只读前 64KB 时 11 篇正文论文全部漏判）。
const MAIN_PAPER_RE = /(?:\(|\r?\n)\s*(?:#{1,6}\s*)?\**\s*(?:Received|Accepted|Revised|Submitted|Published)\b[^)\r\n]{0,140}?(?:19|20)\d{2}|arXiv\s*[:.\s]?\s*\d{4}\.\d{4,5}|©\s*(?:\d{4}|The Author)|\r?\n\s*(?:#{1,6}\s*)?\**\s*(?:Abstract|Introduction)\b|\bDOI:\s*10\./i;
function smContentSignal(absPath) {
  try {
    const full = fs.readFileSync(absPath, 'utf8');
    const head = full.length > 65536 ? full.slice(0, 65536) : full;
    const lines = head.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 12);
    const titlePos = lines.some((l) => l.length <= 140 && SM_TITLE_RE.test(l));
    const sItems = (head.match(SM_ITEM_RE) || []).length;
    const mainSignal = MAIN_PAPER_RE.test(full);
    return { titlePos, sItems, mainSignal, sm: titlePos || (sItems >= 3 && !mainSignal) };
  } catch (e) { return { titlePos: false, sItems: 0, mainSignal: false, sm: false }; }
}
function resolveTarget(doc, absPath, relPath) {
  if (doc && doc.datasetId) {
    for (const [t, ds] of Object.entries(DATASETS)) if (ds.id === doc.datasetId) return { target: t, via: 'ledger-docid' };
  }
  const sig = smContentSignal(absPath);
  if (sig.sm) return { target: 'sm', via: sig.titlePos ? 'content:title' : 'content:s-items' };
  return { target: targetOf(relPath), via: 'filename-fallback' };
}

// 提取层（G:\kb_store\tools\normalize.js）：入库对象是它的结构化产物，不是源文件。
// 惰性 require，避免与 STORE_DIR 的初始化顺序耦合；缺失时回退旧行为并在报告里标注。
let NORM_MOD = null;
function normMod() {
  if (NORM_MOD === null) {
    try { NORM_MOD = require(path.join(STORE_DIR, 'tools', 'normalize.js')); }
    catch (e) { NORM_MOD = false; }
  }
  return NORM_MOD || null;
}

// ---------------------------------------------------------------- RAGFlow API

async function rf(pathname, { method = 'GET', body, query } = {}) {
  const url = new URL(RF_BASE + pathname);
  if (query) for (const [k, v] of Object.entries(query)) if (v != null && v !== '') url.searchParams.set(k, String(v));
  const headers = {};
  if (RF_KEY) headers.authorization = `Bearer ${RF_KEY}`;
  let payload;
  if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(url, { method, headers, body: payload });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { code: -1, message: text.slice(0, 500) }; }
  if (!res.ok || (typeof json.code === 'number' && json.code !== 0)) {
    const err = new Error(`RAGFlow ${method} ${pathname} -> HTTP ${res.status}: ${json.message || text.slice(0, 200)}`);
    err.payload = json;
    throw err;
  }
  return json;
}

async function listDocs(datasetId, page = 1, pageSize = 100) {
  return rf(`/api/v1/datasets/${datasetId}/documents`, { query: { page, page_size: pageSize } });
}

// name: 入库时使用的文档名。入库对象是归一化产物(document.md)，但库里的名字必须仍是源文献名，
// 否则检索结果无法追溯到文献（RAGFlow 不支持改名，传错就改不回来）。
async function uploadDoc(datasetId, filePath, name) {
  const buf = fs.readFileSync(filePath);
  const form = new FormData();
  form.append('file', new Blob([buf]), name || path.basename(filePath));
  const res = await fetch(`${RF_BASE}/api/v1/datasets/${datasetId}/documents`, {
    method: 'POST', headers: RF_KEY ? { authorization: `Bearer ${RF_KEY}` } : {}, body: form
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { code: -1, message: text.slice(0, 400) }; }
  if (!res.ok || json.code !== 0) throw new Error(`upload -> HTTP ${res.status}: ${json.message || text.slice(0, 200)}`);
  return json.data || [];
}

async function countChunks(datasetId, docId) {
  const r = await rf(`/api/v1/datasets/${datasetId}/documents/${docId}/chunks`, { query: { page: 1, page_size: 1 } });
  return r.total ?? r.data?.total ?? (Array.isArray(r.data?.chunks) ? r.data.chunks.length : 0);
}

const DONE = new Set(['done', 'success', 'succeeded', 'completed', 'finished']);
const FAILED = new Set(['failed', 'fail', 'cancel', 'cancelled', 'error']);

async function waitIndexed(datasetId, docId, timeoutMs = 600_000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const list = await listDocs(datasetId);
    const docs = list.data?.docs || (Array.isArray(list.data) ? list.data : []);
    const doc = docs.find((d) => d.id === docId);
    if (doc) {
      // RAGFlow 1.0(Go): ingestion_status + chunk_count + latest_ingestion_event
      // 兼容旧版: run + progress
      const st = String(doc.ingestion_status || doc.run || '').toLowerCase();
      const chunks = Number(doc.chunk_count || 0);
      last = `status=${st || '?'} chunks=${chunks}`;
      if (FAILED.has(st)) {
        const msg = doc.latest_ingestion_event?.message || doc.progress_msg || last;
        throw new Error('解析失败：' + String(msg).slice(0, 400));
      }
      if (chunks > 0) return { chunks, status: last };
      if (DONE.has(st)) {
        const c = await countChunks(datasetId, docId);
        if (c === 0) throw new Error('解析完成但 chunks=0，拒绝标记成功');
        return { chunks: c, status: last };
      }
      if (doc.progress != null && Number(doc.progress) >= 1) {
        const c = await countChunks(datasetId, docId);
        if (c === 0) throw new Error('解析完成但 chunks=0，拒绝标记成功');
        return { chunks: c, status: last };
      }
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error('解析超时：' + docId + ' ' + last);
}

// ---------------------------------------------------------------- 扫描与分类

function scanSource(dir) {
  const out = [];
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (SKIP_RE.test(e.name)) continue;
      if (!EXTS.has(path.extname(e.name).toLowerCase())) continue;
      out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

async function fetchExistingDocs() {
  // name -> { id, chunks, datasetId, target, status }，同名列以切片数最多的为准
  const map = new Map();
  for (const [key, ds] of Object.entries(DATASETS)) {
    let page = 1;
    for (;;) {
      let r;
      try {
        r = await listDocs(ds.id, page, 100);
      } catch (e) {
        log('[reconcile] 拉取 ' + ds.name + ' 文档列表失败: ' + e.message);
        break;
      }
      const docs = r.data?.docs || (Array.isArray(r.data) ? r.data : []);
      for (const d of docs) {
        const name = d.name || d.location;
        if (!name) continue;
        const chunks = Number(d.chunk_count || 0);
        const prev = map.get(name);
        if (!prev || chunks > prev.chunks) {
          map.set(name, {
            id: d.id, chunks, datasetId: ds.id, target: key,
            status: String(d.ingestion_status || d.run || '')
          });
        }
      }
      if (docs.length < 100 || page >= 20) break;
      page += 1;
    }
  }
  return map;
}

function classify(manifest, existing = new Map()) {
  const files = scanSource(SOURCE_DIR);
  const actions = [];
  const seen = new Set();

  for (const file of files) {
    const rel = path.relative(SOURCE_DIR, file);
    seen.add(file);
    const st = fs.statSync(file);
    const src = manifest.sources[file];
    const quickSame = src && src.size === st.size && src.mtimeMs === st.mtimeMs;
    const sha = quickSame ? src.sha256 : sha256File(file);

    if (src && src.sha256 === sha) {
      manifest.sources[file] = { ...src, status: 'active', lastSeen: nowISO(), size: st.size, mtimeMs: st.mtimeMs };
      actions.push({ kind: 'unchanged', file, rel, sha });
      continue;
    }
    if (!src && manifest.documents[sha] && manifest.documents[sha].status === 'done') {
      manifest.sources[file] = { sha256: sha, size: st.size, mtimeMs: st.mtimeMs, status: 'active', lastSeen: nowISO(), rel };
      actions.push({ kind: 'moved', file, rel, sha });
      continue;
    }
    if (src && src.sha256 !== sha) {
      manifest.sources[file] = { sha256: sha, size: st.size, mtimeMs: st.mtimeMs, status: 'active', lastSeen: nowISO(), rel };
      const prevSha = src.sha256;
      const stillReferenced = Object.values(manifest.sources).some((s) => s.sha256 === prevSha && s.status === 'active');
      if (!stillReferenced && manifest.documents[prevSha]) manifest.documents[prevSha].status = 'superseded';
      const rtChanged = resolveTarget(manifest.documents[sha], file, rel);
      manifest.documents[sha] = { title: path.basename(file), target: rtChanged.target, target_via: rtChanged.via, status: 'pending', updatedAt: nowISO() };
      actions.push({ kind: 'changed', file, rel, sha, prevSha });
      continue;
    }
    // 对账：RAGFlow 里已有同名且已切片的文档 → 直接采纳进账本，不重复上传。
    // 加一道防重：同一个 RAGFlow 文档不允许被两个不同文件名的条目同时认领（同文件改名不重复入库）。
    const hit = existing.get(path.basename(file));
    const alreadyClaimed = hit && Object.values(manifest.documents).some((d) => d && d.ragflowDocId === hit.id && d.status === 'done');
    if (hit && hit.chunks > 0 && !alreadyClaimed) {
      manifest.sources[file] = { sha256: sha, size: st.size, mtimeMs: st.mtimeMs, status: 'active', lastSeen: nowISO(), rel };
      const adoptedTarget = Object.keys(DATASETS).find((t) => DATASETS[t].id === hit.datasetId) || resolveTarget(null, file, rel).target;
      manifest.documents[sha] = {
        title: path.basename(file), target: adoptedTarget, target_via: 'ragflow-dataset', status: 'done',
        ragflowDocId: hit.id, datasetId: hit.datasetId, chunks: hit.chunks,
        adoptedAt: nowISO(), updatedAt: nowISO()
      };
      actions.push({ kind: 'adopted', file, rel, sha });
      continue;
    }

    manifest.sources[file] = { sha256: sha, size: st.size, mtimeMs: st.mtimeMs, status: 'active', lastSeen: nowISO(), rel };
    const rtNew = resolveTarget(manifest.documents[sha], file, rel);
    manifest.documents[sha] = { title: path.basename(file), target: rtNew.target, target_via: rtNew.via, status: 'pending', updatedAt: nowISO() };
    actions.push({ kind: 'new', file, rel, sha });
  }

  for (const [file, src] of Object.entries(manifest.sources)) {
    if (src.status === 'active' && !seen.has(file)) {
      src.status = 'missing';
      src.lastSeen = nowISO();
      const still = Object.values(manifest.sources).some((s) => s.sha256 === src.sha256 && s.status === 'active');
      if (!still && manifest.documents[src.sha256]?.status === 'done') manifest.documents[src.sha256].status = 'missing';
      actions.push({ kind: 'missing', file, rel: src.rel || file, sha: src.sha256 });
    }
  }

  const counts = { new: 0, changed: 0, moved: 0, adopted: 0, unchanged: 0, missing: 0 };
  for (const a of actions) if (counts[a.kind] !== undefined) counts[a.kind]++;
  return { actions, counts, total: files.length };
}

// ---------------------------------------------------------------- 增量更新

async function update({ dryRun = false } = {}) {
  ensureStore();
  const release = dryRun ? () => {} : acquireLock();
  try {
    const manifest = loadManifest();
    const existing = await fetchExistingDocs();
    const { actions, counts, total } = classify(manifest, existing);

    if (dryRun) {
      // FIX1: dry_run must never persist the manifest, otherwise new hashes are recorded as pending and the next real run classifies them unchanged and never ingests them.
      return { ok: true, dry_run: true, source: SOURCE_DIR, total_files: total, counts, actions: actions.filter((a) => a.kind !== 'unchanged').map((a) => ({ kind: a.kind, rel: a.rel })) };
    }

    const runId = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const errors = [];
    let indexed = 0;
    let skippedSame = 0;    // 内容ID未变、产物未变 → 幂等跳过，不重复入库
    const excludedDocs = [];  // 空壳文档（不算失败，不参与发布门禁）

    // 1) 新 / 变更文档：上传 → 解析 → 校验
    // FIX2: queue = new + changed + leftover pending + retryable error (max 3 tries)
    const todoMap = new Map();
    for (const a of actions) if (a.kind === 'new' || a.kind === 'changed' || a.kind === 'adopted') todoMap.set(a.sha, { file: a.file, rel: a.rel, sha: a.sha });
    let retried = 0;
    for (const [sha, d] of Object.entries(manifest.documents)) {
      if (!['pending', 'error'].includes(d.status)) continue;
      if ((d.retryCount || 0) >= 3) continue;
      if (todoMap.has(sha)) continue;
      const hit = Object.entries(manifest.sources).find(([, s]) => s.sha256 === sha && s.status === 'active');
      if (!hit) continue;
      todoMap.set(sha, { file: hit[0], rel: hit[1].rel || hit[0], sha });
      retried++;
    }
    counts.retried = retried;
    const todo = [...todoMap.values()];
    for (const a of todo) {
      const doc = manifest.documents[a.sha] || (manifest.documents[a.sha] = { title: path.basename(a.file), target: resolveTarget(null, a.file, a.rel).target, target_via: 'content', status: 'pending', updatedAt: nowISO() });
      // 分库：以"内容ID已记录的库"为准（不看文件名）；新内容按内容判定；都无信号才退回文件名规则
      const rt = resolveTarget(doc, a.file, a.rel);
      if (doc.target !== rt.target) doc.target = rt.target;
      doc.target_via = rt.via;
      const ds = DATASETS[doc.target];
      try {
        // 入库对象 = 归一化产物（已去参考文献/页眉页脚，并带 [meta] 书目行），不是源文件。
        // 库里的文档名仍用源文献名，保证检索结果可追溯到文献。
        const N = normMod();
        let uploadPath = a.file, artifactSha = null, normVer = null;
        if (N) {
          const nz = N.normalizeOne(a.file);
          normVer = nz.norm_ver;
          if (nz.excluded) {
            doc.status = 'excluded'; doc.excluded_reason = nz.excluded; doc.norm_ver = normVer;
            doc.updatedAt = nowISO();
            excludedDocs.push({ rel: a.rel, title: path.basename(a.file), reason: nz.excluded });
            saveManifest(manifest); continue;
          }
          // 内容ID幂等：同一文件ID的产物没变且已入库成功 → 不重复上传（改了文件名也一样跳过）
          if (doc.status === 'done' && doc.ragflowDocId && doc.artifact_sha === nz.artifactSha && doc.norm_ver === normVer) {
            skippedSame++; saveManifest(manifest); continue;
          }
          uploadPath = nz.artifactPath; artifactSha = nz.artifactSha;
        }
        const up = await uploadDoc(ds.id, uploadPath, path.basename(a.file));
        const docId = up?.[0]?.id || up?.id;
        if (!docId) throw new Error('上传未返回 document id');
        await rf(`/api/v1/datasets/${ds.id}/chunks`, { method: 'POST', body: { document_ids: [docId] } });
        const { chunks } = await waitIndexed(ds.id, docId);
        if (!(chunks > 0)) throw new Error('chunk_count=0 -> treated as failure');
        doc.status = 'done'; doc.ragflowDocId = docId; doc.datasetId = ds.id;
        doc.chunks = chunks; doc.error = null; doc.retryCount = 0; doc.updatedAt = nowISO();
        if (artifactSha) { doc.artifact = uploadPath; doc.artifact_sha = artifactSha; doc.norm_ver = normVer; }
        indexed++;
      } catch (e) {
        doc.status = 'error'; doc.error = String(e.message).slice(0, 500); doc.retryCount = (doc.retryCount || 0) + 1; doc.updatedAt = nowISO();
        errors.push({ rel: a.rel, error: doc.error });
      }
      saveManifest(manifest);
    }

    // 2) 先加后删：superseded / missing 的旧文档在新版成功后删除；
    //    excluded（空壳文档：清掉页眉页脚/水印后无正文）的旧副本直接清除，避免检索命中纯噪声。
    //    注意：只对 /datasets/{id}/documents 发 DELETE；对 /datasets/{id} 发 DELETE 是删整个库。
    for (const [sha, doc] of Object.entries(manifest.documents)) {
      const isExcluded = doc.status === 'excluded';
      if (!(['superseded', 'missing'].includes(doc.status) || isExcluded) || !doc.ragflowDocId || !doc.datasetId) continue;
      try {
        await rf(`/api/v1/datasets/${doc.datasetId}/documents`, { method: 'DELETE', body: { ids: [doc.ragflowDocId] } });
        doc.prevDocId = doc.ragflowDocId; doc.ragflowDocId = null;
        doc.status = isExcluded ? 'excluded' : 'disabled'; doc.updatedAt = nowISO();
      } catch (e) {
        errors.push({ sha, error: '删除旧文档失败: ' + String(e.message).slice(0, 200) });
      }
    }
    counts.skipped_same = skippedSame;
    counts.excluded = excludedDocs.length;

    // 3) 快照发布
    const snapshot = {
      runId, at: nowISO(),
      datasets: DATASETS,
      documents: Object.fromEntries(
        Object.entries(manifest.documents)
          .filter(([, d]) => d.status === 'done')
          .map(([sha, d]) => [sha, { ragflowDocId: d.ragflowDocId, datasetId: d.datasetId, target: d.target, title: d.title, chunks: d.chunks }])
      )
    };
    // FIX3: publish gate = zero failures this run AND at least one done doc with chunks>0; otherwise report only, CURRENT untouched
    const snapDocs = Object.entries(snapshot.documents).filter(([, d]) => Number(d.chunks || 0) > 0);
    const gate = errors.length === 0 && snapDocs.length > 0;
    let published = null;
    if (gate) {
      writeJson(path.join(VERSIONS, runId + '.json'), snapshot);
      writeJson(CURRENT, { runId, at: snapshot.at, docs: Object.keys(snapshot.documents).length });
      published = { runId, docs: Object.keys(snapshot.documents).length };
    }

    manifest.runs.push({ runId, at: nowISO(), counts, indexed, errors: errors.length, published: !!published });
    manifest.runs = manifest.runs.slice(-50);
    saveManifest(manifest);
    writeJson(path.join(REPORTS, `run_${runId}.json`), { runId, counts, indexed, errors, published, gate: gate ? 'pass' : (errors.length ? 'fail:errors' : 'fail:no-docs'), source: SOURCE_DIR, store: STORE_DIR });

    return { ok: gate, run_id: runId, source: SOURCE_DIR, store: STORE_DIR, total_files: total, counts, indexed, published, errors, current: readJson(CURRENT, null) };
  } finally {
    release();
  }
}

// ---------------------------------------------------------------- 查询 / 回滚 / 状态

async function query({ question, top_k = 12, page_size = 12, similarity_threshold = 0, dataset }) {
  const cur = readJson(CURRENT, null);
  let ids;
  if (dataset === 'main') ids = [DATASETS.main.id];
  else if (dataset === 'sm') ids = [DATASETS.sm.id];
  else if (dataset === 'all') ids = [DATASETS.main.id, DATASETS.sm.id];
  else {
    // 默认：按文件 2 的策略，先查正文库，SM 作为补充
    ids = [DATASETS.main.id, DATASETS.sm.id];
  }
  const body = {
    question,
    dataset_ids: ids,
    page: 1,
    page_size,
    top_k,
    similarity_threshold,
    vector_similarity_weight: 0.7
  };
  const r = await rf('/api/v1/retrieval', { method: 'POST', body });
  const chunks = (r.data?.chunks || []).map((c) => ({
    dataset: c.dataset_name || (c.dataset_id === DATASETS.sm.id ? DATASETS.sm.name : DATASETS.main.name),
    doc: c.document_keyword || c.docnm_kwd,
    chunk_id: c.id,
    score: Number(c.similarity ?? 0).toFixed(3),
    vector: Number(c.vector_similarity ?? 0).toFixed(3),
    term: Number(c.term_similarity ?? 0).toFixed(3),
    content: (c.content || '').slice(0, 1200)
  }));
  return { question, current_version: cur, datasets: ids.length, total: r.data?.total ?? chunks.length, chunks };
}

async function status() {
  ensureStore();
  const manifest = loadManifest();
  const files = scanSource(SOURCE_DIR);

  // RAGFlow 是唯一事实源，账本只是缓存
  let existing = new Map();
  const live = { docs: 0, chunks: 0, by_dataset: {}, reachable: true };
  try {
    existing = await fetchExistingDocs();
    for (const [key, ds] of Object.entries(DATASETS)) {
      let p = 1, docs = 0, chunks = 0;
      for (;;) {
        const r = await listDocs(ds.id, p, 100);
        const arr = r.data?.docs || (Array.isArray(r.data) ? r.data : []);
        docs += arr.length;
        for (const d of arr) chunks += Number(d.chunk_count || 0);
        if (arr.length < 100 || p >= 20) break;
        p += 1;
      }
      live.by_dataset[key] = { name: ds.name, docs, chunks };
      live.docs += docs;
      live.chunks += chunks;
    }
  } catch (e) {
    live.reachable = false;
    live.error = String(e.message).slice(0, 300);
  }

  // 与 kb_update_incremental 完全同口径（在副本上跑分类，不改真账本）
  const probe = JSON.parse(JSON.stringify(manifest));
  const { counts } = classify(probe, existing);
  const errDocs = Object.values(manifest.documents).filter((d) => d.status === 'error');
  return {
    source: SOURCE_DIR,
    source_files: files.length,
    pending_new: counts.new + counts.changed + counts.moved,
    pending_detail: counts,
    documents_indexed: live.docs,
    chunks_indexed: live.chunks,
    ledger_docs: Object.values(manifest.documents).filter((d) => d.status === 'done').length,
    ragflow: live,
    documents_error: errDocs.length,
    errors: errDocs.slice(0, 5).map((d) => ({ title: d.title, error: d.error })),
    last_runs: (manifest.runs || []).slice(-3),
    current: readJson(CURRENT, null),
    datasets: DATASETS,
    store: STORE_DIR
  };
}

function rollback({ to } = {}) {
  ensureStore();
  const files = fs.existsSync(VERSIONS) ? fs.readdirSync(VERSIONS).filter((f) => f.endsWith('.json')).sort() : [];
  if (files.length === 0) throw new Error('没有任何版本快照');
  const cur = readJson(CURRENT, null);
  let target = to;
  if (!target) {
    const idx = files.findIndex((f) => f === cur?.runId + '.json');
    target = idx > 0 ? files[idx - 1].replace('.json', '') : files[files.length - 1].replace('.json', '');
  }
  if (!files.includes(target + '.json')) throw new Error('版本不存在: ' + target);
  const snap = readJson(path.join(VERSIONS, target + '.json'), null);
  writeJson(CURRENT, { runId: target, at: nowISO(), restored_from: cur?.runId, docs: Object.keys(snap.documents || {}).length });
  return { ok: true, current: readJson(CURRENT, null), note: '指针已回滚；如 RAGFlow 侧文档已被删除，请再跑一次 kb_update_incremental 重建' };
}

// ---------------------------------------------------------------- MCP

const TOOLS = [
  {
    name: 'kb_status',
    description: '查看知识库状态：源目录文件数、待处理文件、已入库/失败文档、最近运行记录、当前版本。回答任何知识库问题前先调用它。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'kb_update_incremental',
    description: '按更新逻辑增量同步：扫描 G:\\Literature，只处理新增/变更/移动，幂等入库 RAGFlow（正文库/SM 库自动分流），校验 chunks 后快照发布。dry_run=true 只报告不写入。',
    inputSchema: {
      type: 'object',
      properties: { dry_run: { type: 'boolean', default: false } },
      additionalProperties: false
    }
  },
  {
    name: 'kb_query',
    description: '检索知识库。返回命中片段（含 chunk_id / 分数 / 所属库），回答必须引用 chunk_id，检索为空就说未找到，禁止编造。',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        top_k: { type: 'integer', minimum: 1, maximum: 1024, default: 12 },
        page_size: { type: 'integer', minimum: 1, maximum: 50, default: 12 },
        similarity_threshold: { type: 'number', minimum: 0, maximum: 1, default: 0 },
        dataset: { type: 'string', enum: ['all', 'main', 'sm'], default: 'all' }
      },
      required: ['question'],
      additionalProperties: false
    }
  },
  {
    name: 'kb_rollback',
    description: '把 CURRENT 指针回滚到上一个（或指定）版本快照。属于写操作，必须先向用户确认。',
    inputSchema: {
      type: 'object',
      properties: { to: { type: 'string', description: 'run_id，例如 20261207143000；省略则回滚到上一版' } },
      additionalProperties: false
    }
  }
];

const HANDLERS = {
  kb_status: () => status(),
  kb_update_incremental: (a) => update({ dryRun: !!a.dry_run }),
  kb_query: (a) => query(a),
  kb_rollback: (a) => rollback(a)
};

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'kb-curator', version: '1.0.0' }
    });
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const fn = HANDLERS[params?.name];
    if (!fn) return fail(id, -32602, 'unknown tool: ' + params?.name);
    try {
      const out = await fn(params?.arguments || {});
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
    } catch (e) {
      return reply(id, { content: [{ type: 'text', text: '调用失败：' + e.message }], isError: true });
    }
  }
  if (id !== undefined) fail(id, -32601, 'method not supported: ' + method);
}

// ---------------------------------------------------------------- 入口

async function selftest() {
  const out = [];
  try {
    const h = await (await fetch(`${RF_BASE}/api/v1/system/healthz`)).json();
    out.push('healthz -> ' + JSON.stringify(h));
  } catch (e) { out.push('healthz ERR ' + e.message); }
  try {
    const s = await status();
    out.push(`scan -> source_files=${s.source_files} pending=${s.pending_new} indexed=${s.documents_indexed}`);
  } catch (e) { out.push('scan ERR ' + e.message); }
  try {
    const r = await update({ dryRun: true });
    out.push('classify -> ' + JSON.stringify(r.counts) + ' total=' + r.total_files);
  } catch (e) { out.push('classify ERR ' + e.message); }
  process.stdout.write(out.join('\n') + '\n');
}

if (process.argv.includes('--once')) {
  update({})
    .then((r) => {
      process.stdout.write(JSON.stringify(r, null, 2) + '\n');
      process.exit(r.ok ? 0 : 1);
    })
    .catch((e) => {
      process.stderr.write(String((e && e.stack) || e) + '\n');
      process.exit(1);
    });
} else if (process.argv.includes('--selftest')) {
  selftest();
} else if (process.argv.includes('--list-tools')) {
  process.stdout.write(JSON.stringify(TOOLS.map((t) => t.name)) + '\n');
} else {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      handle(msg).catch((e) => { if (msg?.id !== undefined) fail(msg.id, -32603, String(e?.message || e)); });
    }
  });
}
