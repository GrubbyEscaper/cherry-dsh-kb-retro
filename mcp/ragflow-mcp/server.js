#!/usr/bin/env node
/**
 * ragflow-mcp — 把本机 RAGFlow 的检索能力封装成 MCP 工具，供 Cherry Studio / 任意 MCP 宿主调用。
 *
 * 传输：stdio，换行分隔的 JSON-RPC 2.0（MCP 规范）
 * 依赖：仅 Node 内置模块（Node 18+ 自带 fetch/FormData/Blob）
 *
 * 环境变量：
 *   RAGFLOW_BASE_URL  默认 http://localhost:9380
 *   RAGFLOW_API_KEY   RAGFlow 设置页生成的 API Key（Bearer）
 */

const fs = require('node:fs');
const path = require('node:path');

const BASE = (process.env.RAGFLOW_BASE_URL || 'http://localhost:9380').replace(/\/+$/, '');
const KEY = process.env.RAGFLOW_API_KEY || '';

// ---------------------------------------------------------------- HTTP helpers

async function rf(pathname, { method = 'GET', body, query } = {}, attempts = 6) {
  const url = new URL(BASE + pathname);
  if (query) for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  const headers = {};
  if (KEY) headers.authorization = `Bearer ${KEY}`;
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(url, { method, headers, body: payload });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { code: -1, message: text.slice(0, 800) };
  }
  if (!res.ok || (typeof json.code === 'number' && json.code !== 0)) {
    // RAGFlow 1.0 的请求体是严格 schema：遇到未被接受的字段就剔掉重试，
    // 这样同一个工具在不同小版本上都能用。
    const extra = /extra inputs are not permitted:?\s*['"]?([A-Za-z0-9_]+)['"]?/i.exec(json.message || '');
    if (extra && body && Object.prototype.hasOwnProperty.call(body, extra[1]) && attempts > 0) {
      const next = { ...body };
      delete next[extra[1]];
      return rf(pathname, { method, body: next, query }, attempts - 1);
    }
    const err = new Error(`RAGFlow ${method} ${pathname} -> HTTP ${res.status}: ${json.message || text.slice(0, 300)}`);
    err.payload = json;
    throw err;
  }
  return json;
}

async function uploadFile(datasetId, filePath) {
  const buf = fs.readFileSync(filePath);
  const form = new FormData();
  form.append('file', new Blob([buf]), path.basename(filePath));
  const res = await fetch(`${BASE}/api/v1/datasets/${encodeURIComponent(datasetId)}/documents`, {
    method: 'POST',
    headers: KEY ? { authorization: `Bearer ${KEY}` } : {},
    body: form
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { code: -1, message: text.slice(0, 800) };
  }
  if (!res.ok || json.code !== 0) throw new Error(`upload -> HTTP ${res.status}: ${json.message || text.slice(0, 300)}`);
  return json;
}

// ---------------------------------------------------------------- tool catalog

const TOOLS = [
  {
    name: 'ragflow_health',
    description: '检查本机 RAGFlow 各依赖（db / redis / doc_engine / storage / message_queue）是否健康。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'ragflow_list_datasets',
    description: '列出 RAGFlow 中的知识库（dataset）。回答"我有哪些知识库"时用这个。',
    inputSchema: {
      type: 'object',
      properties: {
        page: { type: 'integer', minimum: 1, default: 1 },
        page_size: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
        keywords: { type: 'string', description: '按名称模糊过滤' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'ragflow_create_dataset',
    description: '新建一个知识库（dataset）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '知识库名称' },
        description: { type: 'string' },
        embedding_model: { type: 'string', description: '默认 embedding 模型，留空用系统默认' },
        parser_id: { type: 'string', description: '内置解析器，默认 general' }
      },
      required: ['name'],
      additionalProperties: false
    }
  },
  {
    name: 'ragflow_list_documents',
    description: '列出某个知识库下的文档及其解析状态。',
    inputSchema: {
      type: 'object',
      properties: {
        dataset_id: { type: 'string' },
        page: { type: 'integer', minimum: 1, default: 1 },
        page_size: { type: 'integer', minimum: 1, maximum: 100, default: 30 }
      },
      required: ['dataset_id'],
      additionalProperties: false
    }
  },
  {
    name: 'ragflow_upload_document',
    description: '把本机一个文件上传进指定知识库。上传后需要再调用 ragflow_parse_documents 触发解析，才会被检索到。',
    inputSchema: {
      type: 'object',
      properties: {
        dataset_id: { type: 'string' },
        file_path: { type: 'string', description: '本机绝对路径，例如 C:\\\\docs\\\\a.pdf' }
      },
      required: ['dataset_id', 'file_path'],
      additionalProperties: false
    }
  },
  {
    name: 'ragflow_parse_documents',
    description: '对已上传的文档触发切片/向量化解析。',
    inputSchema: {
      type: 'object',
      properties: {
        dataset_id: { type: 'string' },
        document_ids: { type: 'array', items: { type: 'string' } }
      },
      required: ['dataset_id', 'document_ids'],
      additionalProperties: false
    }
  },
  {
    name: 'ragflow_retrieval',
    description:
      '核心工具：在一个或多个知识库里做混合检索（语义+关键词），返回命中的切片与相似度。回答用户问题前先调这个拿证据。',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '检索问题/关键词' },
        dataset_ids: { type: 'array', items: { type: 'string' }, description: '要检索的知识库 id 列表' },
        document_ids: { type: 'array', items: { type: 'string' }, description: '可选，限定文档范围' },
        top_k: { type: 'integer', minimum: 1, maximum: 1024, default: 1024 },
        page: { type: 'integer', minimum: 1, default: 1 },
        page_size: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
        similarity_threshold: { type: 'number', minimum: 0, maximum: 1, default: 0.2 },
        vector_similarity_weight: { type: 'number', minimum: 0, maximum: 1, default: 0.3 }
      },
      required: ['question', 'dataset_ids'],
      additionalProperties: false
    }
  }
];

// ---------------------------------------------------------------- tool impls

const HANDLERS = {
  async ragflow_health() {
    const res = await fetch(`${BASE}/api/v1/system/healthz`);
    return await res.json();
  },

  async ragflow_list_datasets(args) {
    return rf('/api/v1/datasets', {
      query: { page: args.page ?? 1, page_size: args.page_size ?? 30, keywords: args.keywords }
    });
  },

  async ragflow_create_dataset(args) {
    const body = { name: args.name };
    if (args.description) body.description = args.description;
    if (args.embedding_model) body.embedding_model = args.embedding_model;
    body.parse_type = 1;
    body.parser_id = args.parser_id || 'general';
    return rf('/api/v1/datasets', { method: 'POST', body });
  },

  async ragflow_list_documents(args) {
    return rf(`/api/v1/datasets/${encodeURIComponent(args.dataset_id)}/documents`, {
      query: { page: args.page ?? 1, page_size: args.page_size ?? 30 }
    });
  },

  async ragflow_upload_document(args) {
    if (!fs.existsSync(args.file_path)) throw new Error(`file not found: ${args.file_path}`);
    return uploadFile(args.dataset_id, args.file_path);
  },

  async ragflow_parse_documents(args) {
    if (!Array.isArray(args.document_ids) || args.document_ids.length === 0) throw new Error('document_ids is required');
    return rf(`/api/v1/datasets/${encodeURIComponent(args.dataset_id)}/chunks`, {
      method: 'POST',
      body: { document_ids: args.document_ids }
    });
  },

  async ragflow_retrieval(args) {
    if (!Array.isArray(args.dataset_ids) || args.dataset_ids.length === 0) throw new Error('dataset_ids is required');
    const body = {
      question: args.question,
      dataset_ids: args.dataset_ids,
      page: args.page ?? 1,
      page_size: args.page_size ?? 10,
      similarity_threshold: args.similarity_threshold ?? 0.2,
      vector_similarity_weight: args.vector_similarity_weight ?? 0.3,
      top_k: args.top_k ?? 1024
    };
    if (args.document_ids?.length) body.document_ids = args.document_ids;
    return rf('/api/v1/retrieval', { method: 'POST', body });
  }
};

// ---------------------------------------------------------------- MCP plumbing

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
}

async function handle(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'ragflow-mcp', version: '1.0.0' }
    });
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: TOOLS });

  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    const fn = HANDLERS[name];
    if (!fn) return fail(id, -32602, `unknown tool: ${name}`);
    try {
      const out = await fn(args);
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
    } catch (e) {
      return reply(id, {
        content: [{ type: 'text', text: `调用 ${name} 失败：${e.message}` }],
        isError: true
      });
    }
  }

  if (id !== undefined) fail(id, -32601, `method not supported: ${method}`);
}

// ---------------------------------------------------------------- entry

async function selftest() {
  const ok = [];
  const bad = [];
  try {
    const h = await HANDLERS.ragflow_health();
    ok.push('healthz -> ' + JSON.stringify(h));
  } catch (e) {
    bad.push('healthz -> ' + e.message);
  }
  try {
    const d = await HANDLERS.ragflow_list_datasets({});
    const ids = (d.data || []).map((x) => x.id);
    ok.push(`datasets -> ${d.total_datasets ?? ids.length} 个`);
    if (ids.length === 0) {
      ok.push('retrieval -> 跳过（没有知识库；不拿假 id 去探，避免在 RAGFlow 日志里刷 access denied）');
    } else {
      const r = await HANDLERS.ragflow_retrieval({ question: 'selftest', dataset_ids: [ids[0]], page_size: 1 });
      ok.push(`retrieval -> code ${r.code}, 命中 ${r.data?.total ?? 0} 条`);
    }
  } catch (e) {
    bad.push('datasets/retrieval -> ' + e.message);
  }
  process.stdout.write(ok.concat(bad).join('\n') + '\n');
  process.exit(bad.length ? 1 : 0);
}

if (process.argv.includes('--selftest')) {
  selftest();
} else if (process.argv.includes('--list-tools')) {
  process.stdout.write(JSON.stringify(TOOLS.map((t) => t.name), null, 2) + '\n');
} else {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      handle(msg).catch((e) => {
        if (msg && msg.id !== undefined) fail(msg.id, -32603, String(e && e.message ? e.message : e));
      });
    }
  });
}
