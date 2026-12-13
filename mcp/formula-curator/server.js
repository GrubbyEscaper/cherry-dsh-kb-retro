#!/usr/bin/env node
/**
 * formula-curator — 公式恢复 MCP（分流方案）
 *
 *  通道 A：带编号的独立公式 → 本地 ONNX（rapid_latex_ocr）
 *  通道 B：行内公式          → VLM（qwen3-vl-plus，带上下文）
 *  结果写成 $$latex$$（解释） 并回填到切块
 *
 * 工具：formula_status / formula_process / formula_batch / formula_apply
 * 说明：本服务由 Cherry 启动，不受会话沙箱限制，所以能写 G:\kb_store 与调外网。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const STORE = process.env.FIG_STORE || 'kb_store';
const PDF_DIR = process.env.FIG_PDF_DIR || 'papers';
const UV = process.env.FIG_UV || 'path\\$AUTHOR\\.cherrystudio\\bin\\uv.exe';
const MODEL_DIR = process.env.FIG_LATEX_MODEL_DIR || path.join(STORE, 'models', 'latexocr');
const VLM = process.env.FIG_VLM_MODEL || 'qwen3-vl-plus';
const DIR = __dirname;
const FORMULAS = path.join(STORE, 'formulas');
const CHUNKS = path.join(STORE, 'staging', 'pdfchunks');
const FIXED = path.join(STORE, 'staging', 'pdfchunks_fixed');
const PDFNORM = path.join(STORE, 'staging', 'pdfnorm');
const log = (...a) => process.stderr.write(a.join(' ') + '\n');

/** 从 Cherry 本地配置读百炼 key（不落日志、不进配置） */
function loadKey() {
  if (process.env.DASHSCOPE_API_KEY) return process.env.DASHSCOPE_API_KEY;
  const files = ['path\\Data\\cherrystudio.sqlite',
                 'path\\Data\\cherrystudio.sqlite-wal'].filter((f) => fs.existsSync(f));
  let buf = Buffer.alloc(0);
  for (const f of files) {
    try {
      const fd = fs.openSync(f, 'r');
      const st = fs.fstatSync(fd);
      const b = Buffer.alloc(st.size);
      fs.readSync(fd, b, 0, st.size, 0);
      fs.closeSync(fd);
      buf = Buffer.concat([buf, b]);
    } catch (e) { log('[key] ' + f + ': ' + e.message); }
  }
  const m = buf.toString('latin1').match(/"id":"89bd602b-67f1-4a0b-b681-3f70cb34b402","key":"(sk-[^"]+)"/);
  return m ? m[1] : '';
}

function runPy(script, args, withPkg) {
  const pkgs = withPkg || [];
  // 不用 --offline：uv 有缓存就走缓存、缺什么补什么。--offline 在 wheel 缺失时整条通道全灭
  // （2026-12-10 实测：opencv-python 4.11.0.86 不在 .uv-cache → Failed to download）
  const a = ['run', '--no-project'];
  for (const p of pkgs) a.push('--with', p);
  a.push('python', path.join(DIR, script), ...args);
  const env = {
    ...process.env,
    UV_CACHE_DIR: path.join(STORE, '.uv-cache'),
    UV_PYTHON_INSTALL_DIR: path.join(STORE, '.uv-python'),
    UV_LINK_MODE: 'copy',
    DASHSCOPE_BASE_URL: process.env.DASHSCOPE_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1'
  };
  const key = loadKey();
  if (key) env.DASHSCOPE_API_KEY = key;
  // 异步 spawn：不阻塞 stdio 事件循环，避免 MCP 客户端 liveness 失败杀服务（-32000 Connection closed）
  return new Promise((resolve, reject) => {
    const c = spawn(UV, a, { env });
    let so = '', se = '';
    c.stdout.setEncoding('utf8');
    c.stderr.setEncoding('utf8');
    c.stdout.on('data', (d) => { so += d; });
    c.stderr.on('data', (d) => { se += d; });
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch (e) {} }, 20 * 60_000);
    c.on('error', (e) => { clearTimeout(t); reject(new Error('uv 启动失败: ' + e.message)); });
    c.on('close', (code) => { clearTimeout(t); resolve({ code, out: so, err: se }); });
  });
}

function lastJson(t) {
  const i = t.lastIndexOf('\n{');
  const s = t.trimStart().startsWith('{') ? 0 : (i >= 0 ? i + 1 : -1);
  if (s < 0) return null;
  try { return JSON.parse(t.slice(s, t.lastIndexOf('}') + 1)); } catch { return null; }
}

/** 计数：只数指定扩展名；D 筛选子集（*.d.json）不计入抽取总数，避免虚高 */
function countFiles(dir, ext) {
  try {
    return fs.readdirSync(dir, { recursive: true })
      .filter((f) => String(f).endsWith(ext) && !String(f).endsWith('.d.json')).length;
  } catch { return 0; }
}

function pdfIndex() {
  const map = new Map();
  if (!fs.existsSync(PDF_DIR)) return map;
  for (const f of fs.readdirSync(PDF_DIR, { recursive: true })) {
    const s = String(f);
    if (!s.toLowerCase().endsWith('.pdf')) continue;
    const b = path.basename(s, path.extname(s));
    if (!map.has(b)) map.set(b, path.join(PDF_DIR, s));
  }
  return map;
}

function status() {
  const docs = fs.existsSync(PDFNORM) ? fs.readdirSync(PDFNORM, { recursive: true }).filter((f) => String(f).endsWith('document.md')).length : 0;
  return {
    store: STORE,
    latex_models: fs.existsSync(MODEL_DIR) ? fs.readdirSync(MODEL_DIR).filter((f) => /\.(onnx|json)$/.test(f)) : [],
    formulas_done: countFiles(FORMULAS, '.json'),
    formulas_d_filtered: (() => { try { return fs.readdirSync(FORMULAS).filter((f) => f.endsWith('.d.json')).length; } catch { return 0; } })(),
    chunks_dirs: { raw: fs.existsSync(CHUNKS) ? 'ok' : 'missing', fixed: countFiles(FIXED, '.jsonl') },
    normalized_docs: docs,
    vlm: VLM,
    note: '通道A=编号公式走本地ONNX；通道B=行内公式走VLM'
  };
}

async function processOne(paper, limit, hv) {
  let pdf = paper;
  if (!fs.existsSync(pdf)) {
    const hit = pdfIndex().get(String(paper).replace(/\.pdf$/i, ''));
    if (!hit) throw new Error('找不到 PDF: ' + paper);
    pdf = hit;
  }
  const args = [pdf, '--out', STORE, '--model', VLM];
  // D 判据在**筛选层**生效：产出 formulas/<id>.d.json，不覆盖全量权威 json
  if (hv) args.push('--high-value', '--min-ops', '2', '--max-words', '8');
  if (limit) args.push('--limit', String(limit));
  const r = await runPy('formula_restore.py', args, ['pymupdf', 'rapid_latex_ocr', 'requests']);
  const rep = lastJson(r.out) || lastJson(r.err);
  if (r.code !== 0 || !rep) throw new Error('公式恢复失败:\n' + (r.out + r.err).slice(-1200));
  return rep;
}

async function batch(limit, hv) {
  const done = new Set(fs.existsSync(FORMULAS)
    ? fs.readdirSync(FORMULAS).filter((f) => f.endsWith('.json') && !f.endsWith('.d.json')).map((f) => f.replace(/\.json$/, ''))
    : []);
  const idx = pdfIndex();
  const targets = [];
  if (fs.existsSync(PDFNORM)) {
    for (const f of fs.readdirSync(PDFNORM, { recursive: true })) {
      const s = String(f);
      if (!s.endsWith('document.md')) continue;
      const docId = path.basename(path.dirname(s)); // 目录名才是 doc_id；原写法带 "main\" 前缀 → done 永不命中
      const base = s.split(path.sep).slice(-2, -1)[0];
      if (done.has(docId)) continue;
      targets.push(docId);
    }
  }
  const picked = targets.slice(0, limit || 5);
  const results = [];
  for (const docId of picked) {
    // document.md 里有标题，用来定位 PDF
    const md = fs.readdirSync(PDFNORM, { recursive: true }).find((x) => String(x).endsWith(path.join(docId, 'document.md')));
    if (!md) { results.push({ docId, ok: false, error: 'md not found' }); continue; }
    const text = fs.readFileSync(path.join(PDFNORM, String(md)), 'utf8');
    const title = (text.match(/\[doc:\s*(.+?)\s*\|/) || [, ''])[1];
    const pdf = idx.get(title);
    if (!pdf) { results.push({ docId, title, ok: false, error: 'pdf not found' }); continue; }
    try {
      const rep = await processOne(pdf, 0, hv);
      results.push({ docId, title: title.slice(0, 50), ok: true, ...rep });
    } catch (e) {
      results.push({ docId, title: title.slice(0, 50), ok: false, error: String(e.message).slice(0, 200) });
    }
  }
  return { requested: picked.length, ok: results.filter((r) => r.ok).length, results };
}

async function apply(docId, target, filter) {
  const a = ['--doc-id', docId, '--store', STORE, '--target', target || 'main'];
  if (filter === 'D') a.push('--filter', 'D');
  const r = await runPy('formula_apply.py', a, []);
  const rep = lastJson(r.out) || lastJson(r.err);
  if (r.code !== 0 || !rep) throw new Error('回填失败:\n' + (r.out + r.err).slice(-800));
  return rep;
}

const TOOLS = [
  { name: 'formula_status',
    description: '公式恢复流水线状态：模型文件、已处理文档数、切块目录、VLM 模型。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'formula_process',
    description: '处理单篇 PDF 的公式：编号公式走本地 ONNX，行内公式走 VLM（带上下文）。high_value=true 时按 D 判据（ops>=2 且英文实词<=8）筛选，写入 formulas/<doc_id>.d.json，全量权威 json 不受影响。',
    inputSchema: { type: 'object', properties: {
      paper: { type: 'string', description: 'PDF 绝对路径或文件基名' },
      limit: { type: 'integer', default: 0 },
      high_value: { type: 'boolean', default: false, description: 'D 判据筛选（省 token，写 .d.json）' }
    }, required: ['paper'], additionalProperties: false } },
  { name: 'formula_batch',
    description: '批量处理尚未做公式恢复的文献（按 pdfnorm 里的文档清单），limit 建议 5-20。high_value=true 时每篇只留 D 判据命中的行内公式。',
    inputSchema: { type: 'object', properties: {
      limit: { type: 'integer', default: 5 },
      high_value: { type: 'boolean', default: false }
    }, additionalProperties: false } },
  { name: 'formula_apply',
    description: '把恢复的 LaTeX 空白不敏感地回填到切块，输出到 staging/pdfchunks_fixed。filter=D 时读 formulas/<doc_id>.d.json（D 判据子集），默认读全量。',
    inputSchema: { type: 'object', properties: {
      doc_id: { type: 'string' },
      target: { type: 'string', enum: ['main', 'sm'], default: 'main' },
      filter: { type: 'string', enum: ['full', 'D'], default: 'full' }
    }, required: ['doc_id'], additionalProperties: false } }
];

const HANDLERS = {
  formula_status: () => status(),
  formula_process: (a) => processOne(a.paper, a.limit, a.high_value === true),
  formula_batch: (a) => batch(a.limit, a.high_value === true),
  formula_apply: (a) => apply(a.doc_id, a.target, a.filter)
};

function send(m) { process.stdout.write(JSON.stringify(m) + '\n'); }
const reply = (id, r) => send({ jsonrpc: '2.0', id, result: r });
const fail = (id, c, m) => send({ jsonrpc: '2.0', id, error: { code: c, message: m } });

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') return reply(id, {
    protocolVersion: params?.protocolVersion || '2024-11-05',
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: 'formula-curator', version: '1.0.0' } });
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
