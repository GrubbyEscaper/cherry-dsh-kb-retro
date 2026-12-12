#!/usr/bin/env node
/**
 * dsh-session-extract.mjs — 把 DeepSeek Harness (DSH) 的会话日志还原成可读时间线
 *
 * 背景：Cherry Studio 内置的 DSH 运行时把会话写成 `<会话目录>/session.jsonl.zstd`。
 * 这个文件不是「一行一个 JSON、整体压一次」的普通 jsonl.zstd，而是
 * **一串首尾相接的 zstd frame，每个事件压成一帧、追加写入**。
 * 直接用 zstd 解压只会拿到第一帧（一个几十~几百字节的 {"type":"session",...} 头），
 * 于是很容易误判「日志是空的」。
 *
 * 本脚本按 zstd 帧魔数 (0x28 B5 2F FD) 切帧并逐帧解压，再用事件类型拼出时间线。
 *
 * 用法：
 *   node dsh-session-extract.mjs <session.jsonl.zstd> [--out timeline.md] [--max-assistant 600]
 *   node dsh-session-extract.mjs --dir <.../.dsh/sessions> [--out outdir]     # 批量
 *   node dsh-session-extract.mjs <file> --stats                               # 只出统计
 *
 * 依赖：Node.js >= 22.15（需要 node:zlib 的 zstd 同步解压 API）。无第三方依赖。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** 逐帧解压：返回每个 frame 解出的文本 */
function decompressFrames(buf, warn = () => {}) {
  const offsets = [];
  let i = -1;
  while ((i = buf.indexOf(MAGIC, i + 1)) !== -1) offsets.push(i);

  const chunks = [];
  let failed = 0;
  for (const off of offsets) {
    try {
      // 从该帧头一直到文件尾都能解出「这一帧」，后面的帧会被忽略 —— 正好当切片用。
      chunks.push(zlib.zstdDecompressSync(buf.subarray(off)).toString('utf8'));
    } catch {
      failed++; // 魔数出现在压缩数据内部导致的假命中，跳过
    }
  }
  if (failed) warn(`跳过 ${failed} 个假帧头`);
  return chunks;
}

function parseRecords(chunks) {
  const out = [];
  for (const text of chunks) {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        /* 半截记录，忽略 */
      }
    }
  }
  return out;
}

const pad = (n) => String(n).padStart(2, '0');
const localTime = (ms) => {
  if (!ms) return '?';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const squash = (s) => String(s ?? '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim();
const cut = (s, n) => (s.length > n ? `${s.slice(0, n)} …(+${s.length - n} 字符)` : s);

function buildTimeline(records, { maxAssistant = 600, maxUser = 2500, maxArg = 260 } = {}) {
  const lines = [];
  const stats = {
    records: records.length,
    turns: 0,
    userMessages: 0,
    toolCalls: {},
    errors: 0,
    approvals: {},
    firstEvent: null,
    lastEvent: null,
    models: new Set(),
    types: {},
  };

  const emit = (s) => lines.push(s);

  for (const rec of records) {
    const type = rec.type ?? '?';
    const data = rec.data ?? {};
    const time = rec.time ?? rec.time0;
    stats.types[type] = (stats.types[type] ?? 0) + 1;
    if (time) {
      if (!stats.firstEvent || time < stats.firstEvent) stats.firstEvent = time;
      if (!stats.lastEvent || time > stats.lastEvent) stats.lastEvent = time;
    }

    switch (type) {
      case 'session':
        emit(
          `# Session ${rec.id}\n\n- cwd: \`${rec.cwd}\`\n- 创建: ${localTime(rec.createdAt)}\n` +
            `- parent: ${rec.parentSession ?? '-'} · origin: ${rec.origin ?? 'main'} · depth: ${rec.delegationDepth ?? 0}\n`,
        );
        break;

      case 'session/title':
        emit(`\n> 标题：${squash(data.title)}\n`);
        break;

      case 'request/header': {
        const cfg = data.header?.config ?? {};
        stats.models.add(`${cfg.provider ?? '?'}:${cfg.model ?? '?'}`);
        emit(`\n> 模型：\`${cfg.model ?? '?'}\` · maxTokens=${cfg.maxTokens ?? '?'}\n`);
        break;
      }

      case 'user/message': {
        stats.userMessages++;
        const text = (data.content ?? [])
          .map((c) => (typeof c === 'string' ? c : (c.text ?? '')))
          .join('\n');
        emit(`\n## [${localTime(time)}] 用户\n\n${cut(squash(text), maxUser)}\n`);
        break;
      }

      case 'assistant/message': {
        const blocks = data.message?.content ?? [];
        const text = blocks
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('\n');
        if (text.trim()) emit(`\n[${localTime(time)}] 助手：${cut(squash(text), maxAssistant)}\n`);
        break;
      }

      case 'tool/call': {
        const name = data.name ?? '?';
        stats.toolCalls[name] = (stats.toolCalls[name] ?? 0) + 1;
        emit(`  - 🔧 \`${name}\` ${cut(squash(data.arguments), maxArg)}\n`);
        break;
      }

      case 'approval/decided':
        stats.approvals[data.outcome ?? '?'] = (stats.approvals[data.outcome ?? '?'] ?? 0) + 1;
        break;

      case 'tool/result': {
        const content = (data.message?.content ?? [])
          .map((c) => (Array.isArray(c.content) ? c.content.map((x) => x.text ?? '').join(' ') : (c.text ?? '')))
          .join(' ');
        const isError = /isError":true/.test(JSON.stringify(data)) || /(^|\n)Error/.test(content);
        if (isError) {
          stats.errors++;
          emit(`  - ⚠️ ${squash(content).slice(0, 180)}\n`);
        }
        break;
      }

      case 'turn/end':
        stats.turns++;
        emit(`\n---\n[${localTime(time)}] 回合结束（${data.reason?.kind ?? '?'}）\n`);
        break;

      default:
        break;
    }
  }

  stats.models = [...stats.models];
  stats.firstEvent = stats.firstEvent ? localTime(stats.firstEvent) : null;
  stats.lastEvent = stats.lastEvent ? localTime(stats.lastEvent) : null;
  return { markdown: lines.join(''), stats };
}

function extractOne(file, opts) {
  const buf = fs.readFileSync(file);
  const chunks = decompressFrames(buf, (m) => process.stderr.write(`[warn] ${file}: ${m}\n`));
  const records = parseRecords(chunks);
  const { markdown, stats } = buildTimeline(records, opts);
  return { markdown, stats, frames: chunks.length };
}

function walk(dir, hits = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, hits);
    else if (e.name === 'session.jsonl.zstd') hits.push(p);
  }
  return hits;
}

function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv.includes('-h') || argv.includes('--help')) {
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0].replace('#!/usr/bin/env node\n/**', ''));
    process.exit(0);
  }

  const dirIdx = argv.indexOf('--dir');
  const outIdx = argv.indexOf('--out');
  const maxIdx = argv.indexOf('--max-assistant');
  const opts = {
    maxAssistant: maxIdx !== -1 ? Number(argv[maxIdx + 1]) : 600,
    maxUser: 2500,
    maxArg: 260,
  };
  const out = outIdx !== -1 ? argv[outIdx + 1] : null;
  const statsOnly = argv.includes('--stats');

  if (dirIdx !== -1) {
    const root = argv[dirIdx + 1];
    const files = walk(root);
    const outDir = out ?? '.';
    if (outDir !== '.') fs.mkdirSync(outDir, { recursive: true });
    const all = [];
    for (const f of files) {
      const id = path.basename(path.dirname(f));
      const { markdown, stats } = extractOne(f, opts);
      const target = path.join(outDir, `${id}.md`);
      fs.writeFileSync(target, markdown, 'utf8');
      fs.writeFileSync(path.join(outDir, `${id}.stats.json`), JSON.stringify(stats, null, 2), 'utf8');
      all.push({ file: f, id, ...stats });
      process.stderr.write(`[ok] ${id} → ${target}\n`);
    }
    fs.writeFileSync(path.join(outDir, '_index.json'), JSON.stringify(all, null, 2), 'utf8');
    return;
  }

  const file = argv[0];
  const { markdown, stats, frames } = extractOne(file, opts);
  if (statsOnly) {
    console.log(JSON.stringify({ file, frames, ...stats }, null, 2));
  } else if (out) {
    fs.writeFileSync(out, markdown, 'utf8');
    fs.writeFileSync(`${out}.stats.json`, JSON.stringify({ file, frames, ...stats }, null, 2), 'utf8');
    console.log(`wrote ${out} (${markdown.length} chars, ${frames} frames)`);
  } else {
    process.stdout.write(markdown);
  }
}

main();
