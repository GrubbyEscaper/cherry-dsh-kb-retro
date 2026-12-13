#!/usr/bin/env node
/**
 * figure-curator — 图文结构化 MCP（Agent 方案的执行端）
 *
 * 让「知识库管理员」直接调：一篇 / 一批文献 → 抽图 + 图注 + 引用句 + VLM 描述
 * → 结构化 figure 块（原子块）→ 写入派生 md，全部走 sha256 缓存，重跑不重复付费。
 *
 * 工具：
 *   figure_status   缓存/产物统计、待处理篇数
 *   figure_process  处理单篇（pdf 路径或文件基名）
 *   figure_batch    批量处理待办（limit 控制篇数）
 *   figure_list     列出待处理清单
 *
 * 环境变量（都可省略，有默认值）：
 *   FIG_STORE    默认 G:\kb_store
 *   FIG_PDF_DIR  默认 $PAPER_LIB
 *   FIG_MD_DIR   默认 G:\Literature
 *   FIG_VLM_MODEL 默认 qwen3-vl-plus
 *   DASHSCOPE_API_KEY  未设置时自动从 Cherry 本地配置读取（不落日志）
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const STORE = process.env.FIG_STORE || 'kb_store';
const PDF_DIR = process.env.FIG_PDF_DIR || 'papers';
const MD_DIR = process.env.FIG_MD_DIR || 'src';
const MODEL = process.env.FIG_VLM_MODEL || 'qwen3-vl-plus';
const PROMPT_VER = process.env.FIG_PROMPT_VER || 'v3';
const UV = process.env.FIG_UV || 'path\\$AUTHOR\\.cherrystudio\\bin\\uv.exe';
const SCRIPT = path.join(__dirname, 'fig_pipeline.py');
const STATE = path.join(STORE, 'figure_state.json');

const log = (...a) => process.stderr.write(a.join(' ') + '\n');

function loadKey() {
  if (process.env.DASHSCOPE_API_KEY) return process.env.DASHSCOPE_API_KEY;
  const files = [
    'path\\Data\\cherrystudio.sqlite',
    'path\\Data\\cherrystudio.sqlite-wal'
  ].filter((f) => fs.existsSync(f));
  let buf = Buffer.alloc(0);
  for (const f of files) {
    try {
      const fd = fs.openSync(f, 'r');
      const st = fs.fstatSync(fd);
      const b = Buffer.alloc(st.size);
      fs.readSync(fd, b, 0, st.size, 0);
      fs.closeSync(fd);
      buf = Buffer.concat([buf, b]);
    } catch (e) { log('[key] 读取失败 ' + f + ': ' + e.message); }
  }
  const m = buf.toString('latin1').match(/"id":"89bd602b-67f1-4a0b-b681-3f70cb34b402","key":"(sk-[^"]+)"/);
  if (m) log('[key] 已从 Cherry 本地配置读取百炼 key');
  return m ? m[1] : '';
}

/** md 索引：base → 绝对路径（递归，含子目录；G:\Literature 下确实有子目录文献） */
function mdIndex() {
  const map = new Map();
  if (!fs.existsSync(MD_DIR)) return map;
  for (const f of fs.readdirSync(MD_DIR, { recursive: true })) {
    const s = String(f);
    if (!s.toLowerCase().endsWith('.md')) continue;
    const b = path.basename(s, path.extname(s));
    if (!map.has(b)) map.set(b, path.join(MD_DIR, s));
  }
  return map;
}

function listMds() {
  return [...mdIndex().keys()];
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

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { done: {} }; }
}
function writeState(s) { fs.writeFileSync(STATE + '.tmp', JSON.stringify(s, null, 2)); fs.renameSync(STATE + '.tmp', STATE); }

function pending() {
  const pdfs = pdfIndex();
  const mds = new Set(listMds());
  const state = readState();
  const out = [];
  for (const [base, pdf] of pdfs) {
    if (!mds.has(base)) continue;
    const derived = path.join(STORE, 'derived', base + '.figures.md');
    // 产物存在且描述齐全才算完成；只有骨架（还带「待 VLM」占位）的算未完成
    if (fs.existsSync(derived)) {
      try {
        if (!fs.readFileSync(derived, 'utf8').includes('待 VLM')) continue;
      } catch (e) {
        // 读失败按“未完成”处理：旧写法 continue 会把读失败静默当成功跳过
        log('[pending] 读 derived 失败，按未完成处理: ' + derived + ' — ' + e.message);
      }
    }
    out.push({ base, pdf, derived });
  }
  return out.sort((a, b) => a.base.localeCompare(b.base));
}

/** 稳健取 JSON 报告：优先只认 stdout（stderr 混有 uv 进度/SyntaxWarning 噪声），stdout 取不到才回退 stderr */
function lastJson(t) {
  if (!t) return null;
  const head = t.trimStart().startsWith('{');
  const nl = t.lastIndexOf('\n{');
  const from = head ? 0 : (nl >= 0 ? nl + 1 : -1);
  if (from < 0) return null;
  const end = t.lastIndexOf('}');
  if (end < from) return null;
  try { return JSON.parse(t.slice(from, end + 1)); } catch { return null; }
}

function runPython({ pdf, md, vlm }) {
  const env = {
    ...process.env,
    UV_CACHE_DIR: path.join(STORE, '.uv-cache'),
    UV_PYTHON_INSTALL_DIR: path.join(STORE, '.uv-python'),
    UV_LINK_MODE: 'copy',
    DASHSCOPE_BASE_URL: process.env.DASHSCOPE_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1'
  };
  if (vlm) env.DASHSCOPE_API_KEY = loadKey();
  const args = ['run', '--no-project', '--with', 'pymupdf', 'python', SCRIPT,
    '--pdf', pdf, '--md', md, '--out', STORE, '--model', MODEL, '--prompt-ver', PROMPT_VER];
  if (vlm) args.push('--vlm');
  // 异步 spawn：不阻塞 stdio 事件循环。spawnSync 会卡死服务数十秒到数十分钟，
  // MCP 客户端 liveness/ping 失败后杀服务 → -32000 Connection closed（2026-12-10 实测 2/2 复现）
  return new Promise((resolve, reject) => {
    const c = spawn(UV, args, { env });
    let so = '', se = '';
    c.stdout.setEncoding('utf8');
    c.stderr.setEncoding('utf8');
    c.stdout.on('data', (d) => { so += d; });
    c.stderr.on('data', (d) => { se += d; });
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch (e) {} }, 15 * 60_000);
    c.on('error', (e) => { clearTimeout(t); reject(new Error('spawn 失败: ' + e.message)); });
    c.on('close', (code) => {
      clearTimeout(t);
      const rep = lastJson(so) || lastJson(se);
      if (!rep) return reject(new Error('没有 JSON 报告 (exit=' + code + ')\nstdout tail:\n' + so.slice(-600) + '\nstderr tail:\n' + se.slice(-600)));
      resolve(rep);
    });
  });
}

const TOOLS = [
  {
    name: 'figure_status',
    description: '查看图表流水线状态：已处理篇数、待处理篇数、VLM 缓存条目、存储路径。回答"图处理到哪了"前先调用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'figure_process',
    description: '处理单篇文献：从 PDF 抽图（PyMuPDF，含矢量图）、定位图注与正文引用句、调 VLM 生成结构化描述，产出 figure 块。参数给 PDF 绝对路径或文件基名。命中缓存不重复调用 VLM。',
    inputSchema: {
      type: 'object',
      properties: {
        paper: { type: 'string', description: 'PDF 绝对路径，或文献基名（不含 .pdf）' },
        vlm: { type: 'boolean', default: true, description: '是否调用 VLM 生成图像描述' }
      },
      required: ['paper'],
      additionalProperties: false
    }
  },
  {
    name: 'figure_batch',
    description: '批量处理待办文献（按 PDF+md 基名匹配、且尚未生成产物的）。limit 控制本次篇数，建议 5-20 篇一批，避免长时间占用。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 5 },
        vlm: { type: 'boolean', default: true }
      },
      additionalProperties: false
    }
  },
  {
    name: 'figure_list',
    description: '列出待处理文献清单（有 PDF 且有 md、但还未生成 figure 产物）。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 200, default: 30 } },
      additionalProperties: false
    }
  }
];

function status() {
  const state = readState();
  const derivedDir = path.join(STORE, 'derived');
  const derived = fs.existsSync(derivedDir) ? fs.readdirSync(derivedDir).filter((f) => f.endsWith('.figures.md')) : [];
  const pend = pending();
  // done 与 pending 必须互斥：有 derived 但仍被判未完成（含“待 VLM”占位）的篇目算 pending
  const derivedBases = new Set(derived.map((f) => f.replace(/\.figures\.md$/, '')));
  const pendWithDerived = pend.filter((p) => derivedBases.has(p.base)).length;
  const done = derived.length - pendWithDerived;
  const cacheDir = path.join(STORE, 'cache', 'vlm');
  const cache = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter((f) => f.endsWith('.json')) : [];
  const figDir = path.join(STORE, 'staging', 'figures');
  const figs = fs.existsSync(figDir) ? fs.readdirSync(figDir).filter((f) => f.endsWith('.png')) : [];
  return {
    store: STORE,
    pdf_dir: PDF_DIR,
    md_dir: MD_DIR,
    vlm_model: MODEL,
    prompt_ver: PROMPT_VER,
    papers_done: done,
    papers_pending: pend.length,
    papers_total: done + pend.length,
    derived_files: derived.length,
    vlm_cache_entries: cache.length,
    figure_images: figs.length,
    last_state: state.lastRun || null
  };
}

async function processOne(paper, vlm) {
  let pdf = paper;
  if (!fs.existsSync(pdf)) {
    const idx = pdfIndex();
    const hit = idx.get(paper.replace(/\.pdf$/i, ''));
    if (!hit) throw new Error('找不到 PDF: ' + paper);
    pdf = hit;
  }
  const base = path.basename(pdf, path.extname(pdf));
  const md = mdIndex().get(base);
  if (!md) throw new Error('找不到对应 md: ' + base + '.md（已在 ' + MD_DIR + ' 递归查找）');
  const rep = await runPython({ pdf, md, vlm });
  const state = readState();
  state.done[base] = { at: new Date().toISOString(), figures: rep.figures, bound: rep.fully_bound, derived: rep.derived };
  state.lastRun = { base, at: new Date().toISOString(), vlm: rep.vlm };
  writeState(state);
  return rep;
}

const HANDLERS = {
  figure_status: () => status(),
  figure_process: (a) => processOne(a.paper, a.vlm !== false),
  figure_list: (a) => ({ pending: pending().slice(0, a.limit ?? 30).map((p) => p.base), total_pending: pending().length }),
  figure_batch: async (a) => {
    const list = pending().slice(0, a.limit ?? 5);
    const results = [];
    for (const item of list) {
      try {
        const r = await processOne(item.pdf, a.vlm !== false);
        results.push({ base: item.base, ok: true, figures: r.figures, bound: r.fully_bound, vlm_calls: r.vlm.calls, cached: r.vlm.cached });
      } catch (e) {
        results.push({ base: item.base, ok: false, error: String(e.message).slice(0, 300) });
      }
    }
    const ok = results.filter((r) => r.ok);
    return {
      processed: results.length,
      ok: ok.length,
      failed: results.length - ok.length,
      figures: ok.reduce((s, r) => s + (r.figures || 0), 0),
      fully_bound: ok.reduce((s, r) => s + (r.bound || 0), 0),
      vlm_calls: ok.reduce((s, r) => s + (r.vlm_calls || 0), 0),
      vlm_cached: ok.reduce((s, r) => s + (r.cached || 0), 0),
      results
    };
  }
};

// ---------------------------------------------------------------- MCP stdio
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'figure-curator', version: '1.0.0' }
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

if (process.argv.includes('--list-tools')) {
  process.stdout.write(JSON.stringify(TOOLS.map((t) => t.name)) + '\n');
} else if (process.argv.includes('--selftest')) {
  const r = { status: status(), tools: TOOLS.map((t) => t.name), pending_head: pending().slice(0, 3).map((p) => p.base) };
  process.stdout.write(JSON.stringify(r, null, 2) + '\n');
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
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      handle(msg).catch((e) => { if (msg?.id !== undefined) fail(msg.id, -32603, String(e?.message || e)); });
    }
  });
}
