#!/usr/bin/env node
/**
 * run_all.js — 顺序跑完 main 与 sm 的全量上传（后台用）
 * 每阶段结束打印时间戳，便于轮询判断进度。
 */
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const BIN = 'mcp\\kb-pipeline\\batch_upload.js';
const DS = process.env.UPLOAD_DS || '拓扑声子晶体·正文论文v2';
const log = (...a) => { console.log(`[${new Date().toISOString()}]`, ...a); };

for (const target of ['main', 'sm']) {
  log(`=== ${target} 开始`);
  const r = spawnSync(process.execPath, [BIN, `--target=${target}`, '--from=0', '--to=9999', `--dataset=${DS}`],
    { stdio: 'inherit', env: process.env });
  log(`=== ${target} 结束 exit=${r.status}`);
}
log('=== 全部完成');
