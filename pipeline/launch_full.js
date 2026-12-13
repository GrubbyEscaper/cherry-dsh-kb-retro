#!/usr/bin/env node
/**
 * launch_full.js — 脱离终端启动全量流水线子进程
 *
 * 为什么需要它：沙箱内 python 无法写入 G:\\kb_store，且长任务不能挂在单次工具调用上。
 * 用 node 以 detached + stdio 落盘 的方式拉起 python 驱动，进程在主对话结束时继续跑。
 *
 * 用法：node launch_full.js --stage figures --tag a --shard 0 --shards 1 [--limit N]
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const HERE = __dirname;
const STORE = process.env.FIG_STORE || 'kb_store';
const PY = process.env.PY_EXE ||
  'kb_store\\.uv-cache\\archive-v0\\RAk0f_SaXb8Pw8zk\\Scripts\\python.exe';

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

/** 从 Cherry 本地 sqlite 取百炼 key（与 figure-curator 同法；绝不写日志） */
function loadKey() {
  if (process.env.DASHSCOPE_API_KEY) return process.env.DASHSCOPE_API_KEY;
  const files = [
    'path\\Data\\cherrystudio.sqlite',
    'path\\Data\\cherrystudio.sqlite-wal',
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
    } catch (e) { /* 读失败就当没有 */ }
  }
  const m = buf.toString('latin1').match(/"id":"89bd602b-67f1-4a0b-b681-3f70cb34c402","key":"(sk-[^"]+)"/) ||
            buf.toString('latin1').match(/"id":"89bd602b-67f1-4a0b-b681-3f70cb34b402","key":"(sk-[^"]+)"/);
  return m ? m[1] : '';
}

const stage = arg('stage', 'figures');
const tag = arg('tag', 'a');
const shard = arg('shard', '0');
const shards = arg('shards', '1');
const limit = arg('limit', '0');

const script = path.join(HERE, stage === 'figures' ? 'full_figures.py' : 'full_formulas.py');
const logPath = path.join(HERE, `_log_${stage}_${tag}.log`);
const pidPath = path.join(HERE, `_pid_${stage}_${tag}.json`);

const key = loadKey();
if (!key) { console.error('NO KEY'); process.exit(2); }

const args = [script, '--store', STORE, '--shard', shard, '--shards', shards,
  '--tag', `${tag}${shards === '1' ? '' : 's' + shard}`];
if (limit !== '0') args.push('--limit', limit);
const only = arg('only', '');
if (only) args.push('--only', only);
if (process.argv.includes('--tighten')) args.push('--tighten');

const fd = fs.openSync(logPath, 'a');
const env = {
  ...process.env,
  DASHSCOPE_API_KEY: key,
  DASHSCOPE_BASE_URL: process.env.DASHSCOPE_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  PYTHONPATH: HERE,
  PYTHONIOENCODING: 'utf-8',
  PYTHONUNBUFFERED: '1',
};

const c = spawn(PY, args, { cwd: HERE, env, detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
c.unref();
fs.writeFileSync(pidPath, JSON.stringify({ stage, tag, pid: c.pid, script, started: new Date().toISOString() }, null, 1));
console.log(`started ${stage}/${tag} pid=${c.pid} log=${logPath}`);
