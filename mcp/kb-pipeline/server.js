#!/usr/bin/env node
/**
 * kb-pipeline — 正文流水线 MCP（PDF → 文本 → 归一化 → 语义切块 → 自定义入库）
 *
 * 与 figure-curator 的分工：
 *   kb-pipeline 负责正文（图注剔出，交由图块承载）
 *   figure-curator 负责图（图注 + 引用句 + VLM 描述），产物同样以 chunk 格式输出
 *   → 两者分开跑，但同一篇的正文块与图块互补，不重复嵌入
 *
 * 工具：pipeline_status / pipeline_build / pipeline_upload
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const STORE = process.env.KB_STORE || 'kb_store';
const PDF_DIR = process.env.KB_PDF_DIR || 'papers';
const UV = process.env.KB_UV || 'path\\$AUTHOR\\.cherrystudio\\bin\\uv.exe';
const NODE_BIN = process.env.KB_NODE || 'nodejs\\node.exe';
const DIR = __dirname;
const NORM = path.join(STORE, 'staging', 'pdfnorm');
const CHUNKS = process.env.KB_CHUNKS_DIR || path.join(STORE, 'staging', 'pdfchunks');
const RAGFLOW_BASE_URL = process.env.RAGFLOW_BASE_URL || 'http://localhost:9380';
// key 优先取环境变量，其次读本地文件（避免把密钥写进 MCP 配置与日志）
const RAGFLOW_API_KEY = (() => {
  if (process.env.RAGFLOW_API_KEY) return process.env.RAGFLOW_API_KEY;
  try { return fs.readFileSync(path.join(STORE, '.ragflow_key'), 'utf8').trim(); } catch { return ''; }
})();
const log = (...a) => process.stderr.write(a.join(' ') + '\n');

function runUV(script, args, withPkg) {
  const a = ['run', '--offline', '--no-project'];
  if (withPkg) a.push('--with', withPkg);
  a.push('python', path.join(DIR, script), ...args);
  const env = {
    ...process.env,
    UV_CACHE_DIR: path.join(STORE, '.uv-cache'),
    UV_PYTHON_INSTALL_DIR: path.join(STORE, '.uv-python'),
    UV_LINK_MODE: 'copy'
  };
  const r = spawnSync(UV, a, { env, encoding: 'utf8', timeout: 30 * 60_000, maxBuffer: 64 << 20 });
  if (r.error) throw new Error('uv 启动失败: ' + r.error.message);
  const out = (r.stdout || '') + (r.stderr || '');
  return { code: r.status, out };
}

function lastJson(text) {
  const i = text.lastIndexOf('\n{');
  const start = text.trimStart().startsWith('{') ? 0 : (i >= 0 ? i + 1 : -1);
  if (start < 0) return null;
  try { return JSON.parse(text.slice(start, text.lastIndexOf('}') + 1)); } catch { return null; }
}

function countFiles(dir, ext) {
  try { return fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith(ext)).length; }
  catch { return 0; }
}

function status() {
  const datasets = [];
  return {
    store: STORE,
    pdf_dir: PDF_DIR,
    normalized_docs: countFiles(path.join(NORM, 'main'), '.md'),
    chunk_files: countFiles(CHUNKS, '.jsonl'),
    figure_chunks: countFiles(path.join(STORE, 'figchunks'), '.jsonl'),
    last_reports: (fs.existsSync(path.join(STORE, 'reports'))
      ? fs.readdirSync(path.join(STORE, 'reports')).filter((f) => /^(chunks_|figrun_|pilot_)/.test(f)).sort().slice(-3) : []),
    note: '正文块默认剔除图注（图注由图块承载），因此两者可分开跑且不重复嵌入'
  };
}

function build(args) {
  const pdfs = args.pdfs || [];
  let normOut = '';
  if (pdfs.length) {
    const r = runUV('pdf_norm.py', pdfs, 'pymupdf');
    normOut = r.out.slice(-1200);
    if (r.code !== 0) throw new Error('pdf_norm 失败:\n' + normOut);
  }
  const extra = [];
  if (args.keep_captions) extra.push('--keep-captions');
  const r2 = runUV('chunker.py', ['--norm', NORM, '--out', CHUNKS, ...extra]);
  if (r2.code !== 0) throw new Error('chunker 失败:\n' + r2.out.slice(-1200));
  const rep = lastJson(r2.out) || {};
  return { normalized: pdfs.length, norm_tail: normOut.split('\n').filter(Boolean).slice(-6), chunker: rep };
}

function upload(args) {
  const ds = args.dataset || 'PILOT-PMF5-v3';
  const files = fs.existsSync(CHUNKS)
    ? fs.readdirSync(CHUNKS, { recursive: true }).filter((f) => String(f).endsWith('.jsonl'))
    : [];
  const want = args.doc_ids && args.doc_ids.length ? files.filter((f) => args.doc_ids.some((d) => String(f).includes(d))) : files;
  const results = [];
  for (const f of want.slice(0, args.limit || 50)) {
    const r = spawnSync(NODE_BIN, [path.join(DIR, 'upload_chunks.js'), path.basename(String(f), '.jsonl')], {
      env: { ...process.env, PILOT_DS: ds, RAGFLOW_BASE_URL, RAGFLOW_API_KEY },
      encoding: 'utf8', timeout: 15 * 60_000, maxBuffer: 32 << 20
    });
    const out = (r.stdout || '') + (r.stderr || '');
    const ok = /成功=(\d+)/.exec(out);
    const fail = /失败=(\d+)/.exec(out);
    results.push({ file: String(f), written: ok ? +ok[1] : 0, failed: fail ? +fail[1] : 0,
                   tail: out.split('\n').filter(Boolean).slice(-2) });
  }
  return { dataset: ds, docs: results.length, written: results.reduce((s, x) => s + x.written, 0),
           failed: results.reduce((s, x) => s + x.failed, 0), results };
}

const TOOLS = [
  { name: 'pipeline_status',
    description: '正文流水线状态：已归一化文档数、切块文件数、图块文件数、最近报告。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'pipeline_build',
    description: '构建正文流水线：给定 PDF 绝对路径列表 → 抽取文本 → 归一化（去页眉页脚/截断参考文献/标小节）→ 语义切块（边界对齐、原子块不拆、默认剔除图注）。不传 pdfs 则只重跑切块。',
    inputSchema: { type: 'object', properties: {
      pdfs: { type: 'array', items: { type: 'string' }, description: 'PDF 绝对路径列表' },
      keep_captions: { type: 'boolean', default: false }
    }, additionalProperties: false } },
  { name: 'pipeline_upload',
    description: '把已切好的块写入 RAGFlow 指定数据集（走自定义 chunk 接口，不让 RAGFlow 重新切块）。',
    inputSchema: { type: 'object', properties: {
      dataset: { type: 'string', description: '目标数据集名称，默认 PILOT-PMF5-v3' },
      doc_ids: { type: 'array', items: { type: 'string' }, description: '限定文档 id（可选）' },
      limit: { type: 'integer', default: 50 }
    }, additionalProperties: false } }
];

const HANDLERS = {
  pipeline_status: () => status(),
  pipeline_build: (a) => build(a),
  pipeline_upload: (a) => upload(a)
};

function send(m) { process.stdout.write(JSON.stringify(m) + '\n'); }
const reply = (id, r) => send({ jsonrpc: '2.0', id, result: r });
const fail = (id, c, m) => send({ jsonrpc: '2.0', id, error: { code: c, message: m } });

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') return reply(id, {
    protocolVersion: params?.protocolVersion || '2024-11-05',
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: 'kb-pipeline', version: '1.0.0' } });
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

if (process.argv.includes('--selftest')) {
  process.stdout.write(JSON.stringify({ tools: TOOLS.map((t) => t.name), status: status() }, null, 2) + '\n');
} else if (process.argv.includes('--list-tools')) {
  process.stdout.write(JSON.stringify(TOOLS.map((t) => t.name)) + '\n');
} else {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      handle(msg).catch((e) => { if (msg?.id !== undefined) fail(msg.id, -32603, String(e?.message || e)); });
    }
  });
}
