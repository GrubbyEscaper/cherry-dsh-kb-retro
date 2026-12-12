#!/usr/bin/env node
/**
 * run_capture.js — 跑一个 node 脚本并把 stdout/stderr 落到文件
 * 用法: node run_capture.js <script> <logfile> [args...]
 * 沙箱里原生 stdout 取不到，只能由子进程自己写文件。
 */
'use strict';
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const [script, logfile, ...rest] = process.argv.slice(2);
if (!script || !logfile) { console.error('usage: run_capture.js <script> <logfile> [args]'); process.exit(2); }
const fd = fs.openSync(logfile, 'w');
const c = spawn(process.execPath, [script, ...rest], {
  stdio: ['ignore', fd, fd], detached: true, windowsHide: true,
});
c.unref();
fs.writeSync(fd, `[pid ${c.pid}] ${script} ${rest.join(' ')}\n`);
fs.closeSync(fd);
