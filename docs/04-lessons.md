# 04 · 跨项目可复用结论

> 这一节脱离「本文献库项目」也成立。所有条目都来自实测，不是推测；每条都带触发它的证据。

## A. 让 Agent 干长活的三条硬规则

### A1. 重活进 MCP，轻活留会话

MCP 服务由宿主（Cherry）启动，**不受会话沙箱限制、不受单次调用时长上限约束**。会话里跑一条 20 分钟的 Python 会被 600 s 上限砍断，同一个脚本挂到 MCP 后面就能跑完。

> 触发：12-10 00:13 全量上传被 600 s 截断，留下「42 篇 / 592 块」的半篇状态。

### A2. 子进程一律自己写文件，宿主只读文件

在受限沙箱里，取子进程原生 stdout 这条路基本不可用：

| 写法 | 结果 |
|---|---|
| `& exe args \| cmd` | `Cannot run a document in the middle of a pipeline` |
| `Start-Process -RedirectStandardOutput` | `Access is denied` |
| node `child_process.spawn(..., {stdio:'pipe'})` | `EPERM` |
| `& exe args > file`（无管道） | 静默空操作：输出文件 0 字节、耗时 0 |

唯一稳定形态：**子进程自己 `writeFileSync` 到文件 → 宿主轮询读文件**。顺带推论：需要读子进程 stdout 时用 `System.Diagnostics.ProcessStartInfo` 显式重定向。

### A3. 「长任务被杀了」必须事后验证

12-11 一次后台启动，当场判定「进程被杀」，事后核对发现实际都跑完了（128/128、107/108）。**当场数字不等于终态**，判死前先看产物 mtime / 计数。

## B. 审批与多 Agent 协作

### B1. `ask` 策略在无应答者的 turn 上 fail closed

跨会话投递（另一个 Agent 用 `session_send` 触发的 turn）**挂不上交互式审批应答者**，于是所有需要审批的工具调用一律失败，报错文案是：

```
Error: the user rejected tool "pwsh"
```

**它和「用户真的点了拒绝」长得一模一样。** 判别方法：同一时间窗内、不同 Agent 侧、以完全相同的方式被拒 —— 就是 fail closed。用户在本会话直接发消息后的 turn，同样的调用一次通过。

后果：双 Agent 对比实验里，被投递方经常只能返回「0 产出」。正确姿势是「**数据直投**」——发起方把自己已跑出的数字写进消息，对方只在上下文里做 diff。

### B2. 三类错误必须分开归因

| 报错 | 含义 | 有无副作用 |
|---|---|---|
| `tool call aborted before dispatch` | 调用根本没派发出去 | 无 |
| `the user rejected tool "…"` | 审批被拒（可能只是无应答者） | 无 |
| `[exit code: N]` | 命令真的跑了并失败 | 有，要检查 |

把这三类混为一谈，就会得出「脚本有 bug」的错误结论。

### B3. 多写入者要早定规矩

两个 Agent 真的互相覆盖过产物（`formulas/<doc>.json` 被对方从 14 条覆盖成 3 条；`server.js` 双向覆盖）。事后约定：

- 权威证据只有一份（`<doc>.json`），筛选结果另存 `.d.json`；
- 改公共文件前先对 `sha256`；
- 改完 `session_send` 通报「改了哪两个文件、备份在哪」；
- 备份命名带时间戳（`.bak-20261211-0012`）。

但**这只是约定，不是机制**——缺锁、缺单一写入进程，是这批项目最大的技术债。

## C. MCP 服务的常见病

| 症状 | 根因 | 修法 |
|---|---|---|
| `MCP error -32001: Request timed out` | `spawnSync` 同步阻塞 stdio 事件循环；客户端 liveness ≈60 s 判死，服务端超时 15 min | 全改异步 `spawn`（Promise 化），handler 相应 `async` |
| `MCP error -32000: Connection closed` | 同上（客户端主动杀）+ 某个硬编码参数让整条通道全灭（如 `--offline` 而 wheel 不在缓存） | 去 `--offline`：有缓存走缓存、缺什么补什么 |
| `调用失败：报告解析失败: {…}` | 把 `stdout + stderr` 拼接后 `indexOf('{')` 切 JSON；stderr 混有进度与 `SyntaxWarning` | 加 `lastJson()`：只认 stdout，取最后一段可解析 JSON |
| 新参数传不进常驻服务 | 服务端 schema `additionalProperties:false`，且 Cherry 拉的常驻进程仍是旧代码 | 改 `server.js` 必须重启 MCP；改 `.py` 不用 |
| `pymupdf was not found in the cache` | 常驻 MCP 的 `UV_CACHE_DIR` 与会话沙箱不是同一份 | 用目录联接把工作区缓存挂到 MCP 期望路径 |

## D. 会话日志本身（Cherry / DSH）

- 位置：`$CHERRY_DATA/.dsh/sessions/<工作区转义名>/<会话 UUID>/session.jsonl.zstd`
- 格式：**串接的 zstd 多帧文件，每个事件一帧**。单次解压只得到第一帧（几百字节的 `{"type":"session",…}` 头）→ 极易误判为空文件。
- 事件类型：`session` / `session/title` / `turn/start|end` / `step/start|end` / `user/message` / `assistant/message` / `text-chunks` / `reasoning-chunks` / `tool-call-chunks` / `tool/call` / `tool/result` / `approval/asked|decided` / `request/header` / `agent/inbox/spliced` / `subagent/descriptor`。
- 体积主要来自 `reasoning-chunks`（思考过程分片），2026-12 这 11 个工作区共 44.8 MB 压缩 / 98.5 MB 解压。
- 还原工具：本仓库 `tools/dsh-session-extract.mjs`（零依赖，Node ≥ 22.15）。
- 助手、话题、消息不在日志里，在 `$CHERRY_DATA/Data/cherrystudio.sqlite`（`assistant` / `topic` / `message` 表）；老版本的 `IndexedDB` 目录已迁空。

## E. RAGFlow v1.0.0（Go 版）实测要点

| 要点 | 细节 |
|---|---|
| 只有 `/api/v1/*` | `Authorization: Bearer <key>`；schema 严格；`page_size <= 100` |
| **自定义 chunk 是抓手** | `POST /api/v1/datasets/{ds}/documents/{doc}/chunks {content}`：自动算 embedding，检索命中正常；`ingestion_status=UNSTART` **属正常** |
| 上传 ≠ 解析 | 上传只建文档记录；chunk 由我们自己写，RAGFlow 不会重解析 |
| 视觉增强对内置解析惰性 | 绑 VL 模型前后 33.6 s → 33.7 s，切片内容零变化 |
| OCR 不能全关 | 关掉会 `image has no text source` 解析失败 |
| 模型标识格式 | `<model>@<instance>@<provider>`，如 `text-embedding-v4@chatonline@Tongyi-Qianwen`（顺序错会被拒） |
| 中文检索靠向量 | 实测 `term_similarity` 仅 0.22–0.26，`vector_similarity` 0.80–0.82 ⇒ 词法路径对中文近乎失效 |
| ES 依赖 `vm.max_map_count=262144` | 不随重启保留，需 `nsenter` 重设 |
| 子路径部署不可行 | 前端资源全是绝对路径，改端口比改 base path 便宜 |

## F. PDF 结构化（PyMuPDF + VLM）

1. **不要指望「先检测公式再识别」**。行级抓行内文本、块级抓图内坐标轴标签、字体级只切出碎片、锚点扩展退化成整行 —— 四种都试过，全败。改成**按类型分流**。
2. **假合并比截断更危险**。跨行合并把碎片粘成 `y=1,y=L_y` 这种怪物并被检索命中；截断至少还能看出来。合并必须带守卫（续行自身含数学字符且英文实词 ≤6）。
3. **几何判断必须单一来源**。图注与正文同宽时，若把图注混进「正文中位宽」，`图注宽 ÷ 栏宽` 恒等于 1.00，分栏判定全废。
4. **内嵌位图不一定好**。矢量图由几十上百个小位图拼成，抽出来又碎又小（7d57 36 张全丢、d472 153 张全丢）；要加**覆盖度闸门**（未覆盖墨迹 >25% 就退回整页渲染）。
5. **墨迹缓存键不能用 `id(doc)`**。同进程连跑多篇时 id 会被复用，后一篇读到前一篇的墨迹框。用 `page.parent.name`。
6. **缓存要能被纠错击穿**。键含图片 sha + 模型 + prompt 版本；单次失败**不写**缓存，否则旧缺陷永久固化。
7. **正则替换模板会吃掉 LaTeX 反斜杠**：`re.subn(r'\quad…', rep)` 抛 `re.error: bad escape \q`；必须 `pat.subn(lambda m, r=rep: r, content)`。

## G. 给下一次的检查清单

发布/交付前逐条自查：

- [ ] 所有「已修复」都有**端到端**验证（不是 `node --check` 通过就算完）
- [ ] 筛选结果没有覆盖权威产物
- [ ] 改公共文件前对过 sha、留了带时间戳的备份、通报了另一侧
- [ ] 单次调用上限之外的长活已挪进 MCP 或按批跑
- [ ] 「进程被杀了」这类判断有产物层面的证据
- [ ] 平台硬边界（如 SQLite 不可读）已确认，不再原地反复试
- [ ] 第三方产物做过完整性校验（字节数/哈希），不是只看「文件存在」
- [ ] 报告里的每个数字都能指到「哪个文件/哪条命令/哪个时间戳」

## H. 网络受限时怎么把项目发到 GitHub

这一条是发布本仓库时实测出来的，对国内网络环境普遍适用。

### H1. 先分清「哪个域名」不通

同一个网络里，不同 GitHub 域名的可达性可以完全不同：

| 目标 | 实测结果 | 说明 |
|---|---|---|
| `https://github.com/...`（git 与网页） | ❌ 被 302 到某个高校门户页 | schannel 报 `SEC_E_NO_CREDENTIALS (0x8009030e)`、openssl 报 `no alternative certificate subject name matches target hostname`——都是劫持的副作用 |
| `https://api.github.com/rate_limit` | ✅ 200 | REST API 通 |
| `https://codeload.github.com/...` | ✅ 200 | 源码包下载通 |
| `https://gitee.com/...` | ✅ 200 | 对照组，证明不是「本机完全没网」 |

所以「GitHub 打不开」不等于「GitHub 用不了」。`git push` 走的是 `github.com`，必死；REST API 走的是 `api.github.com`，可能活着。

### H2. 用 API 发布，不碰 `github.com`

```bash
node tools/publish-via-api.mjs --dir . --name <repo> --token-file ./token.txt --dry-run   # 先规划
node tools/publish-via-api.mjs --dir . --name <repo> --token-file ./token.txt            # 再发布
```

请求序列：`GET /user` → `POST /user/repos` → 每文件 `POST /git/blobs` → `POST /git/trees` → `POST /git/commits` → `POST|PATCH /git/refs/heads/main` → 拉回 tree 校验。9 个文件约 15 次请求，匿名 60 次/小时的配额也够。

### H3. 校验要「按 git 自己的算法」比

比对文件名和大小都不能证明内容一致。git 的 blob sha 是：

```
sha1("blob " + 字节数 + "\0" + 文件内容)
```

本地算一遍，和远端 tree 里的 `sha` 逐个比，才叫「逐字节一致」。这就是脚本最后一步在做的事。

### H4. 别把 token 写进命令历史

用 `--token-file`（脚本支持），或临时设环境变量；脚本本身从不打印 token。fine-grained token 只需要 `Contents: Read and write` + `Administration: Read and write` 两项。

### H5. 兜底：`git bundle`

网络完全不通时，把仓库打成单文件带走，到能上网的机器上再推：

```bash
git bundle create repo.bundle --all      # 源机器
git clone repo.bundle repo && cd repo    # 目标机器
git remote set-url origin https://github.com/<you>/<repo>.git && git push -u origin main
```

### H6. fine-grained token 建不了仓库（实测 403）

`POST /user/repos` 用 fine-grained PAT 一定失败：

```
403 Resource not accessible by personal access token
```

原因不是勾错了权限，而是**fine-grained token 没有"创建仓库"这项能力**。两条出路：

1. 先手工建一个空仓库，再用 fine-grained token 往里写（需要 `Contents: Read and write`，且 **Repository access 里要包含这个仓库**——token 建在仓库之前时默认不含）；
2. 换 classic token 勾 `repo`，一步到位。

一个容易误判的信号：`GET /repos/{owner}/{repo}` 返回的 `permissions.push=true` 是**你这个用户**在该仓库的权限，不代表 token 的授权范围。真正的判据是写请求的返回码。

### H7. 空仓库上 `POST /git/blobs` 会 409

```
409 Git Repository is empty.
```

`git/blobs`、`git/trees`、`git/commits` 这套 Git Data API 在一个**没有任何提交**的仓库上不工作。引导办法：先用 Contents API 落一个文件，建出初始提交，再把后续 commit 的 `parents` 指向它。

```bash
PUT /repos/{owner}/{repo}/contents/.gitignore   # body: { message, content: base64 }
# → 得到 initial commit sha，之后 /git/blobs 就正常了
```

本仓库的 `tools/publish-via-api.mjs` 已内置这段引导逻辑。
