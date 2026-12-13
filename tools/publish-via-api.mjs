#!/usr/bin/env node
/**
 * publish-via-api.mjs — 只靠 GitHub REST API 把本地目录发布成一个仓库
 *
 * 为什么需要它：在部分网络环境（校园网关、公司代理）里 `github.com` 的 HTTPS 会被劫持/重定向，
 * `git push` 必然失败；但 `api.github.com` 往往仍然可达。这个脚本只用 api.github.com：
 * 建仓库 → 建 blob → 建 tree → 建 commit → 更新 ref，**一次提交**把整个目录推上去，
 * 再用本地计算的 git blob sha 与远端 tree 逐文件比对。
 *
 * 依赖：Node.js >= 18（需要内置 fetch）。无第三方依赖。
 *
 * 两个实测坑（本脚本已处理，见 --help 下的说明）：
 *   1. fine-grained PAT 无法创建仓库（POST /user/repos → 403），只能推进已存在的仓库（--skip-create）；
 *   2. 空仓库上 Git Data API 会返回 409 "Git Repository is empty."，
 *      脚本会先用 Contents API 落一个文件建出初始提交，再以它为父提交全量文件。
 *
 * 用法：
 *   node publish-via-api.mjs --name my-repo --dry-run
 *   node publish-via-api.mjs --name my-repo --token-file ./token.txt [--private] [--owner someone]
 *
 * token 来源（优先级从高到低）：--token-file / 环境变量 GH_TOKEN / GITHUB_TOKEN
 * 需要的权限：fine-grained → Repository permissions → Contents: Read and write + Administration: Read and write
 *             或 classic → 勾 repo
 *
 * 安全：脚本从不打印 token；--dry-run 不发起任何写请求。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const API = 'https://api.github.com';
// 也别把编译缓存/虚拟环境带上：py_compile 会在仓库里生成 __pycache__/*.pyc，
// 上传过一次 21 个 .pyc 才发现（2026-12-12）。
const SKIP = new Set(['.git', 'node_modules', '__pycache__', '.venv', '.pytest_cache', 'out', 'dist', '.DS_Store', 'Thumbs.db']);

function parseArgs(argv) {
  const a = { dir: process.cwd(), name: null, owner: null, private: false, dryRun: false, force: false, desc: '' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === '--dir') a.dir = path.resolve(v());
    else if (k === '--name') a.name = v();
    else if (k === '--owner') a.owner = v();
    else if (k === '--token-file') a.tokenFile = path.resolve(v());
    else if (k === '--token-env') a.tokenEnv = v();
    else if (k === '--author-name') a.authorName = v();
    else if (k === '--author-email') a.authorEmail = v();
    else if (k === '--desc') a.desc = v();
    else if (k === '--message') a.message = v();
    else if (k === '--message-file') a.messageFile = path.resolve(v());
    else if (k === '--private') a.private = true;
    else if (k === '--force') a.force = true;
    else if (k === '--skip-create') a.skipCreate = true;
    else if (k === '--dry-run') a.dryRun = true;
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`未知参数: ${k}`);
  }
  if (!a.name) a.name = path.basename(a.dir).toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  return a;
}

function readToken(a) {
  if (a.tokenFile) {
    if (!fs.existsSync(a.tokenFile)) throw new Error(`token 文件不存在: ${a.tokenFile}`);
    return fs.readFileSync(a.tokenFile, 'utf8').trim();
  }
  const names = [a.tokenEnv, 'GH_TOKEN', 'GITHUB_TOKEN', 'Github_api'].filter(Boolean);
  for (const n of names) {
    const v = process.env[n];
    if (v && v.trim()) return v.trim();
  }
  throw new Error(`没有 token：给 --token-file / --token-env，或设置 ${names.join(' / ')} 环境变量`);
}

/** git blob sha = sha1("blob <字节数>\0" + 内容) */
function blobSha(buf) {
  return crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf])).digest('hex');
}

function collect(dir) {
  const files = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const buf = fs.readFileSync(p);
        files.push({ path: path.relative(dir, p).split(path.sep).join('/'), buf, sha: blobSha(buf), size: buf.length });
      }
    }
  })(dir);
  return files.sort((x, y) => x.path.localeCompare(y.path));
}

function makeClient(token) {
  return async function api(method, url, body) {
    const res = await fetch(url.startsWith('http') ? url : API + url, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON 响应 */
    }
    if (!res.ok) {
      const msg = (json && (json.message || json.error)) || text.slice(0, 300);
      const err = new Error(`${method} ${url} → ${res.status} ${msg}`);
      err.status = res.status;
      err.json = json;
      throw err;
    }
    return json;
  };
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help) {
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]);
    return;
  }

  const files = collect(a.dir);
  const total = files.reduce((s, f) => s + f.size, 0);
  console.log(`目录 ${a.dir}`);
  console.log(`文件 ${files.length} 个，共 ${(total / 1024).toFixed(1)} KB`);
  for (const f of files) console.log(`  ${f.sha.slice(0, 8)}  ${String(f.size).padStart(7)}  ${f.path}`);

  if (a.dryRun) {
    console.log(`\n[dry-run] 将创建仓库 ${a.owner ? a.owner + '/' : '<token 所属用户>/'}${a.name}（${a.private ? 'private' : 'public'}）`);
    console.log(`[dry-run] 请求预算：1 次 GET /user + 1 次建库 + ${files.length} 次 blob + 1 tree + 1 commit + 1 ref + 1 校验 ≈ ${files.length + 6} 次`);
    console.log('[dry-run] 未发起任何网络写操作。');
    return;
  }

  const token = readToken(a);
  const api = makeClient(token);

  const me = await api('GET', '/user');
  const owner = a.owner || me.login;
  console.log(`\n已认证：${me.login}（目标 ${owner}/${a.name}）`);

  // 1) 建仓库（已存在且 --force 则复用；--skip-create 直接推入手工建好的仓库）
  let repoUrl;
  if (a.skipCreate) {
    const r = await api('GET', `/repos/${owner}/${a.name}`);
    repoUrl = r.html_url;
    console.log(`· 跳过建库，直接推入已有仓库：${repoUrl}`);
    if (a.desc && r.description !== a.desc) {
      try {
        await api('PATCH', `/repos/${owner}/${a.name}`, { description: a.desc });
        console.log('· 仓库描述已更新');
      } catch (e) {
        console.log(`· 仓库描述未更新（${e.status}，需要 Administration 写权限），可稍后手工改`);
      }
    }
  } else
  try {
    const r = await api('POST', owner === me.login ? '/user/repos' : `/orgs/${owner}/repos`, {
      name: a.name,
      description: a.desc || undefined,
      private: a.private,
      auto_init: false,
      has_issues: true,
      has_wiki: false,
    });
    repoUrl = r.html_url;
    console.log(`✓ 仓库已创建：${repoUrl}`);
  } catch (e) {
    if (e.status === 422 && a.force) {
      const r = await api('GET', `/repos/${owner}/${a.name}`);
      repoUrl = r.html_url;
      console.log(`· 仓库已存在，复用：${repoUrl}`);
    } else throw e;
  }

  // 2) 空仓库引导：GitHub 对没有任何提交的仓库，/git/blobs 会返回 409
  //    "Git Repository is empty."，所以先用 Contents API 落一个文件建出初始提交。
  let parentSha = null;
  try {
    const ref = await api('GET', `/repos/${owner}/${a.name}/git/refs/heads/main`);
    parentSha = ref.object.sha;
    console.log(`· 已有 main @ ${parentSha.slice(0, 8)}，本次作为增量提交接在后面`);
  } catch (e) {
    if (e.status === 409 || e.status === 404) {
      const seed = files.find((f) => f.path === '.gitignore') || files[0];
      const r = await api('PUT', `/repos/${owner}/${a.name}/contents/${encodeURI(seed.path)}`, {
        message: 'chore: 初始化仓库',
        content: seed.buf.toString('base64'),
      });
      parentSha = r.commit.sha;
      console.log(`· 空仓库：已用 ${seed.path} 建出初始提交 ${parentSha.slice(0, 8)}`);
    } else throw e;
  }

  // 3) blob
  const tree = [];
  for (const f of files) {
    const b = await api('POST', `/repos/${owner}/${a.name}/git/blobs`, {
      content: f.buf.toString('base64'),
      encoding: 'base64',
    });
    tree.push({ path: f.path, mode: '100644', type: 'blob', sha: b.sha });
    process.stderr.write(`  blob ${f.path}\n`);
  }

  // 4) tree → commit
  const t = await api('POST', `/repos/${owner}/${a.name}/git/trees`, { tree });
  const who =
    a.authorName || a.authorEmail
      ? { name: a.authorName || me.login, email: a.authorEmail || `${me.id}+${me.login}@users.noreply.github.com` }
      : undefined;
  const commitMessage =
    (a.messageFile && fs.existsSync(a.messageFile) ? fs.readFileSync(a.messageFile, 'utf8').trim() : null) ||
    a.message ||
    a.desc ||
    'docs: 初次发布';
  const c = await api('POST', `/repos/${owner}/${a.name}/git/commits`, {
    message: commitMessage,
    tree: t.sha,
    parents: parentSha ? [parentSha] : [],
    ...(who ? { author: who, committer: who } : {}),
  });
  if (who) console.log(`· 提交作者：${who.name} <${who.email}>`);

  // 5) ref：引导过的仓库走 PATCH，全新仓库走 POST
  if (parentSha) {
    await api('PATCH', `/repos/${owner}/${a.name}/git/refs/heads/main`, { sha: c.sha, force: true });
  } else {
    try {
      await api('POST', `/repos/${owner}/${a.name}/git/refs`, { ref: 'refs/heads/main', sha: c.sha });
    } catch (e) {
      if (e.status === 422) await api('PATCH', `/repos/${owner}/${a.name}/git/refs/heads/main`, { sha: c.sha, force: true });
      else throw e;
    }
  }
  console.log(`✓ commit ${c.sha.slice(0, 8)} 已推到 main`);

  // 6) 校验：远端 tree 的 sha 必须与本地计算的 git blob sha 完全一致
  const remote = await api('GET', `/repos/${owner}/${a.name}/git/trees/main?recursive=1`);
  const map = new Map(remote.tree.filter((x) => x.type === 'blob').map((x) => [x.path, x.sha]));
  let bad = 0;
  for (const f of files) {
    const got = map.get(f.path);
    if (got !== f.sha) {
      bad++;
      console.log(`✗ ${f.path}: 本地 ${f.sha.slice(0, 8)} ≠ 远端 ${String(got).slice(0, 8)}`);
    }
  }
  console.log(bad === 0 ? `✓ 校验通过：${files.length} 个文件逐字节一致` : `✗ ${bad} 个文件不一致`);
  console.log(`\n仓库地址：${repoUrl}`);
  if (bad) process.exitCode = 1;
}

main().catch((e) => {
  console.error(`\n失败：${e.message}`);
  if (e.status === 403) console.error('提示：token 权限不足（fine-grained 需要 Contents + Administration 写权限）。');
  if (e.status === 404) console.error('提示：token 看不到目标资源——检查 owner 拼写与 token 授权范围。');
  process.exitCode = 1;
});
