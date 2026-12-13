# 02 · Agent 侧 B：「AI管家」主实施会话（12 天，83 回合）

> 复盘对象：会话 `1550be71-f268-4e89-a3dd-8e5c6a81cf20`
> Agent：`AI管家`（`280bb01b-ae0d-47e0-b4ed-74480533850e`），模型 `deepseek:deepseek-flash`，maxTokens 393,216
> 时间：2026-12-01 22:50 → 2026-12-12 00:24（83 回合 / 104 条用户消息 / 37,406 条事件记录）
> 工具用量：`pwsh` 1268、`edit` 456、`write` 244、`read` 114，MCP 调用合计约 250；`errors: 51`
> 审批：`allowed-once` 979 / `rejected` 18 / `cancelled` 3

## 0. 先纠正一个前提

如果只看会话标题或开场几句，很容易以为这条会话是「如何修改 Cherry Studio 内置的 DSH 插件集」。**不成立。** 那只是 12-01 23:20 的一个回合，结论是：插件清单硬编码在 `app.asar`（`buildDshCompositionYaml()` 里 52 个 entry + `@cherrystudio/dsh-bridge` 的 `DSH_RUNTIME_ENTRY_NAMES`），Cherry 没有面向用户的插件集配置，**最终一行代码都没改**。

真实主线是：**在本机 Docker 里从零部署 RAGFlow v1.0.0 → 用自建流水线把 131 篇物理论文做成「正文块 + 图块 + 公式 LaTeX」三套资产 → 封成 5 个 MCP 给 Cherry 里的「知识库管理员」Agent 用。**

## 1. 五个阶段

```mermaid
flowchart LR
    A["阶段一 12-01→12-03<br/>环境与否定<br/>插件路走不通 / Docker 部署"] --> B["阶段二 12-05→12-07<br/>MCP + 建库<br/>ragflow-mcp / 知识库管理员"]
    B --> C["阶段三 12-07<br/>撞墙与转向<br/>视觉增强惰性 → 自建抽图"]
    C --> D["阶段四 12-09→12-11<br/>三路流水线定型<br/>正文/图/公式 + 自定义 chunk"]
    D --> E["阶段五 12-11<br/>全量重跑与对账<br/>FULL-PMF10-E / FIG"]
```

### 阶段一：环境与否定（12-01 → 12-03）

| 任务 | 结果 |
|---|---|
| 装 `dsh-market` | ✅ `dshmarket 1.85.1` 装进用户真实 DSH 的 `web` profile，宿主 `http://127.0.0.1:3080`，浏览器确认侧边栏出现「插件市场」 |
| 改 Cherry 内置 dsh 的插件集 | ❌ 结论性否决（硬编码），浪费约 40 分钟的排障主要耗在沙箱把 `PATHEXT` 清成 `.CPL` |
| 部署 RAGFlow | ✅ v1.0.0（Go），6 容器 healthy：`docker-ragflow-cpu-1`、`docker-es01-1`、`docker-mysql-1`、`docker-minio-1`、`docker-nats-1`、`docker-kvrocks-1` |

### 阶段二：MCP 封装与建库（12-05 → 12-07）

- `ragflow-mcp`：零依赖 stdio MCP，7 个工具，按真实 MCP 协议（`initialize` → `tools/list` → `tools/call`）端到端验证；
- 建「知识库管理员」Agent + 两个库（正文 chunk 1024 / overlap 25%，SM chunk 1792 / 20%），并写《知识库管理员-Agent定义.md》；
- **一个关键误会**：`$SRC_DIR` 当时是空目录（0 文件），所以「文档都传上去了」这件事一开始不成立。

### 阶段三：撞墙与转向（12-07）

两次实测否定了「让 RAGFlow 自己抽图」这条路：

1. 绑 `qwen3-vl-plus` 开视觉增强后重解析：**33.6 s → 33.7 s，image 切片内容一字未变** ⇒ 视觉增强不在内置解析路径上；
2. 关掉 OCR 会直接解析失败（`image has no text source`）⇒ 与「不用 OCR」的初衷冲突，OCR 必须保持 true。

于是改自建：`fig_pipeline.py`（PyMuPDF 渲染/内嵌位图 + 自调 VLM），封 `figure-curator`。单篇 6 页抽 3 图、19.6 s、3504 token；修掉「`Fig.` 缩写被当句末」导致正文引用绑定为 0 的 bug。

### 阶段四：三路流水线定型（12-09 → 12-11）

| 路 | 关键进展 |
|---|---|
| 正文 | 切块首版 123 篇→2677 块，但边界合规率仅 **39.7%**（根因：源 md 段落错乱，`**I. INTRODUCTION**` 与正文挤同一行）→ 修到 74.1% → 67.2% → **98.1%**，半句收尾 29.3% → 1.9% |
| 入库 | **自定义 chunk 接口跑通**：`POST /api/v1/datasets/{ds}/documents/{doc}/chunks` 自动算 embedding，检索命中 0.53–0.68，`ingestion_status=UNSTART` 属正常 |
| 图 | 内嵌位图优先 + **覆盖度闸门**（未覆盖墨迹 >25% 退回渲染）；实测「内嵌位图多数太小被丢弃」（7d57 36 张全丢、d472 153 张全丢） |
| 公式 | 检测方案连败 4 版后改**分流**：编号公式 → 本地 ONNX（`rapid_latex_ocr 0.0.9`），行内公式 → VLM |

### 阶段五：全量重跑与双 Agent 对账（12-11）

| 产出 | 数字 |
|---|---|
| 正文 | 131/131 篇 → `FULL-PMF10-E` 115 篇 / 1633 块 |
| 公式 | 128 篇 / 2093 条（D 判据），回填 115 篇 / 1452 处 |
| 图表 | 130 篇 / 851 图 → `FULL-PMF10-FIG` 796 块 |
| 对账 | 5 篇 4/5 逐字一致；8 篇 8/8 一致（1 处 `merged` 差异已定位） |

## 2. 三次自我纠错（这条会话最值钱的部分）

| # | 错误结论 | 什么时候作废的 | 怎么发现的 |
|---|---|---|---|
| 1 | 「视觉增强已关回 false」 | 12-09 17:55 | 上轮那两条命令**在审批被拒的那一批里，从未执行**；实际 `enable_vision_enhancement=true` |
| 2 | 「用户拒绝了我的 pwsh」 | 12-10 22:35 | 另一侧 Agent 在同一时间窗以**完全相同的方式**被拒 ⇒ 是 `ask` 策略在无审批应答者的 turn 上 fail closed，不是人点的拒绝 |
| 3 | 「`z^{-2}/5` 是分数指数被拆开了，要修」 | 12-10 23:56 | 用户对照原文：`-2` 是上标、`/5` 是正常字号系数，**本来就该这么写**；补丁撤销，并在代码里留 5 行注释「任何情况不要重新引入」 |

第 3 条要特别记：一个「修复」被证伪后，如果不写禁止翻案注释，下一轮很容易被同一个想法再改回来。

## 3. 环境硬约束（一次踩清，后面全部按此设计）

| 约束 | 证据 | 设计后果 |
|---|---|---|
| `PATHEXT` 被清成 `.CPL` | 沙箱内 `dsh plugin list` / `pnpm` 找不到 exe | 每次调外部 exe 前 `$env:PATHEXT='.COM;.EXE;.BAT;.CMD'` |
| 原生 stdout 取不到、piped stdio 报 `EPERM` | `node:internal/fs/promises:1564 Error: EPERM`；`Start-Process` 返回 `Access is denied` | 定下「子进程只写文件、宿主读文件」范式 |
| 长任务随工具调用结束被清理 | 12-10 00:13 被 600 s 上限截断（42 篇/592 块） | 前台按批跑 + 轮询进度文件；**且「是否真被杀」要事后验证**（12-11 那次当场判「被杀」事后被自己作废） |
| `tool call aborted before dispatch` ≠ 脚本报错 | 三次出现，重发即正常 | `aborted` / `rejected` / `exit code` 三类必须分开归因 |
| 跨会话投递的 turn 无审批应答者 | 两侧同时报 `the user rejected tool "…"`，而同 turn 内工作区 `read`/`edit`/`memory` 全通 | 双 Agent 对比只能「数据直投」，不能指望对方跑工具 |
| Cherry 的 SQLite 被硬拦 | `Access to SQLite files inside Cherry Studio user data is blocked.`（4 次） | 「替换 Cherry 知识库」不可能自动化 |
| GitHub 直连被阻断 | 浏览器 `ERR_CONNECTION_TIMED_OUT`；`ghfast.top` / `gh-proxy.com` 返回 200 | 下载走镜像 + **校验字节数** |
| MCP 客户端超时 ≈60 s ≪ 服务端 15 min | `MCP error -32001: Request timed out` | 长任务必须直跑 CLI 或 `run_id + poll` 形态 |
| 常驻 MCP 不自动热更新 | Cherry 拉起的常驻进程仍是旧代码；`additionalProperties:false` 让新参数传不进 | 改 `server.js` 必须重启 MCP；改 `.py` 不用 |

## 4. 失败清单（36 项里的代表）

| 尝试 | 失败原因 | 绕法 |
|---|---|---|
| `dsh plugin add dshmarket` | `EPERM` → `ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK` → 找不到 `pnpm.exe` | 补 `PATHEXT` + 直接调 `node_modules\.bin\pnpm.exe`，再 `dsh plugin --profile web add` |
| Docker Desktop 启动 | 沙箱剥掉 `LOCALAPPDATA`/`USERPROFILE`，随后拒绝写 `AppData\Local\Docker` | 重建用户环境变量 + 一次 `danger-full-access` |
| 主机侧下载部署文件/模型 | DNS 通但 TCP 连接即死 | 容器内 `wget`；模型走镜像 |
| 子路径部署 `/ragflow/` | 前端资源全是绝对路径，全 404 白屏 | 改端口 80 → 8088（`.env` 已备份） |
| `pikepdf` 抽 `Form XObject` | 4 篇 PDF 的 Form XObject 全为 0（图直接画在内容流里）；退到 `get_drawings` 更差 | 按用户规则「否则保持不变」，代码不动 |
| `--tighten` 收紧裁剪 | 不含文字 → 丢坐标轴与 (a)(b) 标号；并入文字 → 收益归零 | 默认关闭、留开关、README 写实测表 |
| 公式检测 v1–v5 | 行级抓行内、块级抓图内坐标轴 `ky=−0.75π`、字体级只出 130×100 碎片、锚点扩展退化成 1086 px 整行 | 改分流 |
| C 方案（只处理编号公式） | 实测 **0 条**——之前 13 条全是「以 (1) 结尾的正文行」 | 用户改选 D 方案 |
| 沿行组扩合并跨行公式 | 假合并 34 处，碎片 `y=1,y=L_y`、`\sigma_{\mu=0,x,y,z}` 被检索命中 | 加 `informative()` 守卫 → 合并 34→3、碎片 0 |

> 两条**自我作废**单独记：①「视觉增强已关」是错的；②「用户拒绝了我的 pwsh」是错的。

## 5. 交付物

| 类别 | 内容 |
|---|---|
| MCP（`$MCP_DIR\*`） | `ragflow-mcp`（7 工具）、`kb-pipeline`（status/build/upload）、`figure-curator`（status/process/batch/list）、`formula-curator`（status/process/batch/apply）、`kb-curator`（status/update_incremental/query/rollback） |
| 流水线脚本 | `fig_geom.py`（几何单一来源）、`fig_pipeline.py`、`fig_to_chunks.js`、`pdf_text.py`、`pdf_norm.py`、`chunker.py`、`formula_restore.py`、`formula_apply.py`、`upload_set.js`、`audit.py`、`stage_report.py` 等（清理后 118 文件 / 4.30 MB） |
| 数据（`$KB_STORE`） | `manifest.json`、`CURRENT.json`、`versions/`、`derived/*.figures.md`、`staging/{pdfnorm,pdfchunks,pdfchunks_fixed,pdfchunks_fixed_D,figchunks,figures,figlabels,formula_imgs}/`、`formulas/<doc_id>[.d].json`、`cache/{vlm,formula}/`、`models/latexocr/`、`DESIGN.md` |
| RAGFlow | `$RAGFLOW_DIR\docker`，UI `http://localhost:8088/`，API `:9380`；终态库 `FULL-PMF10-E` / `FULL-PMF10-FIG` |
| 文档 | 《知识库管理员-Agent定义.md》、《知识库管理员-运行要求.md》（6 条口语要求 → 13 条可验收指标）、《全量重跑报告.md》 |

## 6. 未完成（10 项，重点 4 项）

| # | 事项 | 现状 |
|---|---|---|
| 1 | 把 RAGFlow 新库接进 Cherry 知识库 | 只改了流水线侧 `kb-curator` 的两个 dataset id（备份 `server.js.bak-20261212`，`--selftest` 通过）；Cherry 侧需人工 |
| 2 | `PILOT-PMF9-E/FIG` 在上传期间从 RAGFlow 消失 | 原因未查明；上传日志只删过 `FULL-PMF10-E` 自身 |
| 3 | 三栏版式图区推导 | `FG_MULTICOL` 默认关；开了会让一篇 PRL 从 0 图变 124 图 |
| 4 | 6 篇「0 图」 | 已归因（4 理论书 / 1 预览版 / 1 扫描件），未人工逐篇确认 |

其余 6 项（3 篇无公式、99 篇未回填的差额、ONNX 通道空转、两个默认关闭的开关、`vm.max_map_count` 不持久、双 Agent 无写锁）见 [`04-lessons.md`](04-lessons.md) 与总报告第 9 节。

## 7. 复盘方法说明（为什么这份文档可信）

- 依据的是 `session.jsonl.zstd` 全量事件流（37,406 条记录），用 `tools/dsh-session-extract.mjs` 逐帧解压后重建时间线，不是靠摘要记忆；
- 每条结论尽量附「工具名 / 报错原文 / 文件路径 / 时间戳」三件套；
- 时间线里工具**参数被截断**（`…(N more)`），所以凡涉及命令正文细节的判断只能到「工具名 + 返回结果」这一层，文中凡不确定处已标「时间线未显示」；
- 会话含 4 处 `<compacted-summary>`（上下文压缩产物），其中的「Turn N」编号与实际时间顺序**不一致**，一律以真实时间戳为准。
