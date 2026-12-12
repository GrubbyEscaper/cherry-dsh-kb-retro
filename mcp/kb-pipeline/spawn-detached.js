#!/usr/bin/env node
/**
 * spawn-detached.js — 后台起一个长任务，日志写文件，立刻返回 pid
 * 用法: node spawn-detached.js <logfile> <script.js> [args...]
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const logFile = process.argv[2];
const script = process.argv[3];
const args = process.argv.slice(4);
const out = fs.openSync(logFile, 'a');
const p = spawn(process.execPath, [script, ...args], {
  detached: true,
  stdio: ['ignore', out, out],
  env: process.env,
  windowsHide: true
});
p.unref();
console.log(JSON.stringify({ pid: p.pid, log: logFile, script, args }));
