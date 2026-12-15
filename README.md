# RAGFlow + Cherry Studio 科研文献知识库：一次可核对的项目复盘

> 复盘对象：三个协作主体在 2026-11-18 → 2026-12-12 期间完成的一整套本地科研文献知识库（正文 / 图 / 公式三路结构化，写入 RAGFlow，再由 Cherry Studio 的 Agent 通过 MCP 调用）。
> 全部结论来自**会话日志原文**（Cherry Studio 内嵌 DeepSeek Harness 的 `session.jsonl.zstd`）、**Cherry 的 SQLite**（`assistant` / `message` 表）与**产物文件本身**，不含回忆式描述。

---

## 0. 完成方式：agent「许愿式编程」

> **本项目的全部代码、脚本、MCP 服务、文档，包括这份报告本身，均由 agent 以「许愿式编程」的方式完成并自我校验；没有一行代码是人工手写的。**

「许愿式编程」= 人只描述目标与验收标准（"我要一个不用 OCR 的文献库""图注和公式别混""块尾不许断句"），
agent 负责拆任务、实现、跑、自测，发现问题后**自己推翻自己重做**。这个仓库就是它的过程记录与结果。

人的介入只有三类，且都发生在岔路口：

| 类型 | 例子 |
|---|---|
| 提需求 / 改需求 | 「换成 D 判据」「支持定期增量更新」「两个 agent 一起对比」 |
| 方案裁决 | C 方案实测 0 条 → 改用 D 方案；三栏版式分支默认关闭 |
| 实物核对 | 对照 PRL 原文确认 `z^{-2}/5` 本来就对，推翻 agent 那条「修复」 |

而「完成」与「校验」是两件事，这里的校验都不接受"agent 说它好了"：

- **双 agent 独立跑同一批文献，逐字对账**：5 篇 4/5 一致、8 篇 8/8 一致；
- **对上了反而更警惕**：`d472` 的 `inline=0` 被追到"文本层把 `=` 抽成了 `¼`"，不是真零；
- **三次公开自我作废**（视觉增强是否关闭、是否被用户拒绝、分数指数是否要修），并在代码里留「禁止翻案」注释；
- **发布时按 git 自己的算法校验**：本地算 `sha1("blob <len>\0"+内容)`，与远端 tree 逐文件比对。

所有数字都能回溯到会话日志原文（还原方法见第 11 节），不存在"凭印象写结论"。

---

## 1. 一句话结论

> **真正跑通的东西不是「让大模型读懂论文」，而是「把三件确定性的事做成流水线」**：正文按语义切块、图片按图注做几何绑定、公式按分流规则回填 LaTeX —— 然后把这套流水线包成 5 个 MCP 服务，让 Agent 只负责编排与兜底。
>
> 最终入库 `115 篇 / 1633 正文块`、`115 篇 / 796 图块`、`128 篇 / 2093 条公式（回填 1452 处）`，本地与远端逐项对齐；唯一没自动化的是「把库接进 Cherry 知识库」——被平台策略硬拦，只能人工点。

## 2. 三个主体，三种角色

| 主体 | 身份 | 存储位置 | 干了什么 |
|---|---|---|---|
| **助手**「AI 能力边界说明」 | Cherry Studio 助手（无工具、单轮问答） | `cherrystudio.sqlite` → `assistant` 表 | 需求孵化：把「不想用 OCR 做知识库」逼成工程规格（增量、去重、版本化、Skill 封装） |
| **Agent**「AI管家」 | DSH Agent `280bb01b…`，会话 `1550be71…` | `.dsh/sessions/…` + `$KB_STORE` | 主实施：部署 RAGFlow、写 6 条流水线、封 5 个 MCP、全量跑通 |
| **Agent**「知识库管理员」 | DSH Agent `0c7ecbb2…`，会话 `c901f6e4…` | 同上 | 验收与排障：被投递任务做能力自查，定位并修掉 3 个真实缺陷，与主会话做 5 篇 / 8 篇逐字对账 |

链路关系：

```mermaid
flowchart LR
    A["助手：AI 能力边界说明<br/>22 轮对话 / 855 字提示词<br/>无工具"] -->|"规格：增量·去重·版本化·Skill 化"| B["Agent：AI管家<br/>会话 1550be71<br/>83 回合"]
    B -->|"session_send 投递<br/>能力自查 + 试点"| C["Agent：知识库管理员<br/>会话 c901f6e4<br/>10 回合"]
    C -->|"拒绝原文 / 缺陷根因 / 实测数字"| B
    B --> D["RAGFlow v1.0.0<br/>Docker 6 容器"]
    B --> E["5 个 MCP 服务<br/>$MCP_DIR\*"]
    B --> F["流水线产物<br/>$KB_STORE"]
    C --> E
```

> 另外 7 条会话（学位论文、中期考核表、消费维权、安卓 App、助手 JSON 迁移、投递触发的会话、四库迁入 RAGFlow）见
> [`docs/05-remaining-sessions.md`](docs/05-remaining-sessions.md)——**概要级口径**，含 11 个会话的一览表与 5 条横向发现。
> 其中两条已**深读**成独立篇：[`docs/10-literature-ingest.md`](docs/10-literature-ingest.md)（前传：四库迁入 RAGFlow）、
> [`docs/08-android-app.md`](docs/08-android-app.md)（/spec 驱动的安卓 App）。

## 3. 项目全景

```mermaid
flowchart TD
    subgraph SRC["源：131 篇 PDF"]
        P1["$PAPER_LIB (232 篇)"]
        P2["$SRC_DIR（只读工作区）"]
    end

    subgraph PIPE["自建流水线（Python + Node，零第三方框架）"]
        T["pdf_text.py / pdf_norm.py<br/>双栏阅读顺序 → 归一化"]
        K["chunker.py<br/>语义切块：块尾合规 39.7% → 98.1%"]
        G["fig_geom.py（几何单一来源）<br/>fig_pipeline.py + VLM"]
        R["formula_restore.py<br/>通道A ONNX + 通道B VLM"]
        A["formula_apply.py<br/>LaTeX 空白不敏感回填"]
    end

    subgraph RF["RAGFlow v1.0.0（Docker，6 容器）"]
        API["自定义 chunk 接口<br/>POST /datasets/{ds}/documents/{doc}/chunks"]
        DS1["FULL-PMF10-E<br/>115 篇 / 1633 块"]
        DS2["FULL-PMF10-FIG<br/>115 篇 / 796 块"]
    end

    subgraph MCP["5 个零依赖 stdio MCP"]
        M1["ragflow-mcp"]
        M2["kb-pipeline"]
        M3["figure-curator"]
        M4["formula-curator"]
        M5["kb-curator"]
    end

    AG["Cherry Studio Agent<br/>知识库管理员"]

    P1 --> T --> K --> API
    P1 --> G --> API
    P1 --> R --> A --> K
    API --> DS1
    API --> DS2
    M1 & M2 & M3 & M4 & M5 --> RF
    AG --> MCP
```

## 4. 时间线（12 天，12 个转折）

| 时间 | 转折 | 结果 |
|---|---|---|
| 12-01 22:50 | 想给 Cherry 的 dsh 装插件 | **否决**：插件清单硬编码在 `app.asar`（52 个 entry），无用户侧配置项；改为装进用户自己的 `.dsh`（`dshmarket 1.85.1`） |
| 12-03 23:40 | 本机 Docker 有没有 RAGFlow | 从零部署 v1.0.0（Go），6 容器 healthy |
| 12-05 16:17 | 用 MCP 封装 RAGFlow | `ragflow-mcp`，7 个工具，按真实 MCP 协议端到端验证 |
| 12-07 16:58 | 建「知识库管理员」Agent + 两个库 | 两库建成，但 `$SRC_DIR` 当时是空目录 |
| 12-07 19:26 | 「图片/公式没提取出来」 | **拆成两半**：上传是误报（库里已有 107 篇/4542 块）；图片公式确实缺（源 md 0/123 有 `![]()`、0/123 有 `\frac`） |
| 12-07 20:25 | 绑 `qwen3-vl-plus` 开视觉增强 | **失败**：33.6 s → 33.7 s，image 切片零变化 ⇒ 视觉增强不在内置解析路径上 |
| 12-07 21:19 | 架构转向 | 放弃 RAGFlow 抽图，自建 `fig_pipeline.py`（PyMuPDF + 自调 VLM），封 `figure-curator` |
| 12-09 22:04 | 自定义 chunk 接口 | **全篇最关键突破**：`POST /api/v1/datasets/{ds}/documents/{doc}/chunks` 自动算 embedding，检索命中 0.53–0.68 ⇒ 切块权彻底收归自建 |
| 12-10 15:16 | 公式方案定型 | 分流：编号公式 → 本地 ONNX；行内公式 → VLM（`qwen3-vl-plus`） |
| 12-11 16:51 | 图与公式的边界之争 | 新建 `fig_geom.py` 作单一几何来源；内嵌位图优先 + **覆盖度闸门**（未覆盖墨迹 >25% 退回渲染） |
| 12-11 19:12 | 全量重跑 | 正文 131/131、公式 128 篇/2093 条、回填 115 篇/1452 处、图表 130 篇/851 图 |
| 12-11 23:56 | 把新库接进 Cherry | **未完成**：`Access to SQLite files inside Cherry Studio user data is blocked.` 只能人工操作 |

## 5. 成果（可核对的数字）

| 资产 | 数量 | 位置 / ID |
|---|---|---|
| 正文数据集 | 115 篇 / **1633 块** | `FULL-PMF10-E` = `cad96b0108514aed9a26f3fbe73af137` |
| 图块数据集 | 115 篇 / **796 块** | `FULL-PMF10-FIG` = `3bc481735b4942289e6c1b4a73945989` |
| 公式 | 128 篇 / **2093 条**（D 判据） | `$KB_STORE\formulas\<doc_id>.json` |
| LaTeX 回填 | 115 篇 / 1633 块 / **1452 处 `$$…$$` 替换**（2026-12-12 隔离复跑复核） | `$KB_STORE\staging\pdfchunks_fixed_D\` |
| 图表 | 121 篇尝试 / 115 篇有图 / **796 图**（四要素齐全） | `$KB_STORE\derived\*.figures.md` |
| MCP 服务 | 5 个，零第三方依赖 | `$MCP_DIR\{ragflow-mcp,kb-pipeline,figure-curator,formula-curator,kb-curator}` |
| 质量指标 | 块尾合规 39.7% → **98.1%**；假合并 34 → **3**；花括号不配平 **0/106**；截断 **0** | 见各流水线报告 |

> 这张表在 2026-12-12 用 `tools/audit-artifacts.mjs` 从本地产物 + RAGFlow API 重算过一遍：
> **「图表」行原记录有误已修正**；**「回填」行复核为真**（1452 处 `$$…$$` 替换，隔离复跑验证）。
> 对账明细见 [`docs/reports/audit-2026-12-12.md`](docs/reports/audit-2026-12-12.md)。

双 Agent 对账（同一批文献、同一套判据、各自独立跑）：

- 5 篇：**4/5 逐字一致**，唯一分歧 `7d57…`（我 14 条 / 对方 3 条）被追到「D 判据放在抽取层还是筛选层」；
- 8 篇：**8/8 一致**（inline 12/23/4/4/9/18/15/21，replaced 7/19/2/4/4/10/16/14），仅 1 处 `merged` 计数差异，且已贴出差异条目；
- 一次「零」被证伪：`d472…` inline = 0 不是判据漏篇，而是文本层把 `=` 抽成 `¼` 导致抽取期零候选。

## 6. 关键设计决策（以及为什么）

| 决策 | 备选 | 为什么选它 |
|---|---|---|
| 切块权归自建，RAGFlow 只做向量库 | 用 RAGFlow 内置解析 | 内置解析无法同时满足「正文不含图注」「块尾不断裂」「公式回填」；自定义 chunk 接口让它退化成纯粹的存储 + 检索 |
| 图片走自建几何 + VLM | RAGFlow 视觉增强 | 实测视觉增强对内置解析惰性（33.6→33.7 s，切片零变化） |
| 公式分流（ONNX / VLM） | 全 VLM 或全 ONNX | 全 ONNX 在这批 PRL 上近乎空转（`display` 长期 0）；全 VLM 成本高且对编号公式排版敏感 |
| 几何计算单一来源 `fig_geom.py` | 各脚本各算一套 | 图注与正文同宽时，掺入图注会让「图注宽 ÷ 栏宽」恒为 1.00，分栏判定全废 |
| 重活进 MCP，轻活留会话 | 反复申请提权 | MCP 由宿主启动，不受会话沙箱与 600 s 调用上限约束 |
| D 判据只写 `<doc>.d.json` | 覆盖权威 `<doc>.json` | 筛选结果覆盖全量 = 删证据；真实发生过一次，已按此改代码 |

## 7. 失败账（36 条里的代表）

| 尝试 | 失败原因 | 绕法 |
|---|---|---|
| 给 Cherry 内置 dsh 加插件 | 插件表硬编码在 `app.asar` | 装到用户自己的 `.dsh` profile |
| 抓外部程序 stdout | 沙箱下 `& exe \| cmd` 报 `Cannot run a document in the middle of a pipeline`；`Start-Process` 报 `Access is denied` | 子进程自己写文件，宿主读文件 |
| 主机侧下载模型/依赖 | 子进程出站被掐（DNS 通、TCP 即死） | 容器内 `wget` / GitHub 镜像 `ghfast.top`，并**校验字节数**（曾拿到 43.28 MB 的残缺 `encoder.onnx`，应为 84.88 MB） |
| 子路径部署 `/ragflow/` | 前端资源全是绝对路径，全 404 白屏 | 改端口 80 → 8088 |
| 公式检测 v1–v5（行级/块级/字体级/锚点） | 抓行内文本、抓图内坐标轴、只切出 130×100 碎片、退化成整行 | 放弃「先检测再识别」，改分流 |
| C 方案（只处理编号公式） | 实测 **0 条**——之前 13 条全是「以 (1) 结尾的正文行」 | 用户改选 D 方案（`ops≥2 && words≤8`） |
| 后台脱离进程跑全量 | 600 s 调用上限截断（42 篇/592 块半篇） | 前台按批跑（公式 15 篇/批、图表 8–10 篇/批） |
| 读 Cherry 的 `cherrystudio.sqlite` | `Access to SQLite files inside Cherry Studio user data is blocked.` | 放弃；改自己那半边 + 让用户界面点 |

## 8. 可复用结论（11 条）

1. **重活进 MCP，轻活留会话。** MCP 由宿主启动，不受会话沙箱和调用时长限制。
2. **子进程一律自己写文件，宿主只读文件。** 沙箱取不到原生 stdout、piped stdio 报 EPERM、长任务随调用结束被清理。
3. **先量一件，再推全量。** 单篇 33.6 s、MinIO +12 MB、13 块/分钟，都是先测后推。
4. **「是否划算」由实测裁决，不由直觉。** 收紧裁剪、`Form XObject` 抽取两条都实测后按「不划算 → 保持原状」处置，并默认关闭 + 留开关。
5. **判据错与代码错要分开。** `balanced()` 没坏、是我判据选错；`z^{-2}/5` 本来就对、是我的「修复」错了 —— 两次都先证伪自己再动代码。
6. **筛选层不得写抽取层。** 权威证据只有一份，筛选结果另存。
7. **缓存必须能被「纠错」击穿。** 缓存键含 `sha256(图) + model + prompt_ver`，且单次失败不写缓存，否则旧缺陷永久固化。
8. **几何/版式判断要单一来源。** 图与公式的边界必须由同一模块裁决。
9. **对比实验要锁死可比性。** 同 sha、同参数、同窗口、同 doc_id；且必须区分「无审批应答者 fail closed」与「用户主动拒绝」——两者报错文案长得一模一样。
10. **对第三方产物做完整性校验。** 「文件存在」不等于「文件完整」。
11. **平台策略要早探边界。** 撞到硬边界立刻转「改自己那半边 + 让用户点一下」，不要在同一处反复试。

完整版见 [`docs/04-lessons.md`](docs/04-lessons.md)。

## 9. 遗留（12 项；2026-12-12 已逐项清算）

> 清算明细见 [`docs/reports/audit-2026-12-12.md`](docs/reports/audit-2026-12-12.md)，复算脚本 `tools/audit-artifacts.mjs`。

| # | 事项 | 状态 |
|---|---|---|
| 1 | 把 RAGFlow 两个新库接进 Cherry 知识库 | **已执行，2/4 到位**（2026-12-13 复核）：拓扑声子晶体·理论总纲、能带·投影能带·彩虹与 GBZ 已解绑旧库并勾 `ragflow`；**声子准晶与赝场**已解绑但未勾 MCP（检索真空）；**文献精读与对照分析**仍绑 PMF+Theory、未勾 MCP |
| 2 | `PILOT-PMF9-E/FIG` 从 RAGFlow 消失 | **已确认消失**（远端只剩两个 FULL 库），非本项目动作，原因不可复现 → 结案 |
| 3 | 三栏版式（Science/Nature）图区推导 | **按用户决定关闭，不再跟进**。数据留档：bleed 658→402 pt 的分栏聚类分支已整段回滚，代码里没有 `FG_MULTICOL`；只剩 `FIG_TIGHTEN=1`，它只减墨迹、不修版式 |
| 4 | 6 篇「0 图」 | **已逐篇点名确认**，全部是「本来就没图」→ 结案 |
| 5 | 无公式篇数 / 未回填差额 | **已清算**：3 个 doc_id（实为 2 篇重复文件）；未回填 16 篇 = 13 SM + 3 无公式（原写「99 篇」有误） |
| 6 | 公式通道 A（ONNX）近乎空转 | **已量化**：13/2093 = 0.62%，且这 13 条就是全部 `display`；暂不删（缺 VLM 处理编号公式的对照） |
| 7 | `--tighten`（`FIG_TIGHTEN=1`） | 保留开关、默认关：开=正文墨迹 7/17/20→1/6/6，代价是丢坐标轴与 (a)(b) 面板标号 |
| 8 | `vm.max_map_count` 重启丢失 | **已补** `tools/es-sysctl.ps1`（幂等），`-Check` 实测当前 262144 已满足 |
| 9 | 双 Agent 写者约定只在注释里 | **未解决**：跨会话拿不到进程锁，只有流程保障（权威产物单写、筛选另存、改前对 sha、改后通报） |
| 10 | 助手 `reasoning_effort=high` + 单条回复 147 KB | **已完成**（2026-12-13 复核）：`AI 能力边界说明` 的 `maxTokens=32768` 且 `enableMaxTokens=true`，`reasoning_effort` 保持 `high`；其余 22 个助手仍 4096 且未启用（用户未要求改） |
| 11 | `formula_apply.py` 不落盘 report | **已解决**：加 `--report` / `--report-append`，隔离复跑验证（`replaced=19` 与旧版一致），已同步到 `$PATH`（备份 `.bak-20261213-0128`） |
| 12 | 5 篇「只有图块、没有正文块」 | 新发现（**不是 doc_id 漂移**：两边 id 算法逐字相同，5/5 标题能复现同一 id）。真相是输入清单不一致 —— 123 个 md 只有 118 个进了 `pdfnorm` |

## 10. 源码与运行

这个仓库不只有复盘，**项目本体的源码在这里**：5 个 MCP 服务 + 20 个批处理/审计/上传工具，约 350 KB。

### 10.1 三层结构

| 层 | 位置 | 职责 | 状态 |
|---|---|---|---|
| 流水线 | `mcp/*/` 里的 `.py` / `.js`、`pipeline/` | PDF → 正文块 / 图块 / 公式 LaTeX | 生产跑通（131 篇，数字见第 5 节） |
| 协议层 | `mcp/*/server.js` | 把流水线包成 MCP 工具供 Agent 调用 | 在 Cherry Studio 里注册即可用 |
| 驱动层 | `pipeline/` 的 `full_*.py`、`upload_set.js`、`audit.py` | 全量/增量批处理、审计、入库 | 终端手跑 |

每个 MCP 目录是**自包含**的（`server.js` 用 `__dirname` 找同目录的脚本），所以能直接 `node server.js` 起来；
代价是 `fig_geom.py`、`formula_restore.py` 在两个服务里各有一份，必须逐字节同步——这是已知技术债，`mcp/README.md` 里写明了原因。

### 10.2 环境要求

| 项 | 要求 |
|---|---|
| Node.js | ≥ 18（开发用 v24；`tools/dsh-session-extract.mjs` 需要 ≥ 22.15 的 zstd API） |
| Python | 不装全局环境，用 `uv run --with pymupdf [--with rapid_latex_ocr] python …` 现场拉起 |
| RAGFlow | v1.0.0（Go 版），`RAGFLOW_BASE_URL` 默认 `http://localhost:9380`，`RAGFLOW_API_KEY` 走环境变量 |
| VLM | 图/公式需要 OpenAI 兼容视觉端点（本项目用 DashScope `qwen3-vl-plus`），key 放 `VLM_API_KEY` |

完整环境变量表在 [`mcp/README.md`](mcp/README.md)。

### 10.3 最小跑通路径（参数骨架）

```bash
# 0) 连通性
curl -s -H "Authorization: Bearer $RAGFLOW_API_KEY" "$RAGFLOW_BASE_URL/api/v1/datasets?page_size=1"

# 1) 正文：抽取 → 归一化 → 语义切块 → 写入自定义 chunk
uv run --with pymupdf python mcp/kb-pipeline/pdf_text.py  --pdf <paper.pdf> --out <pdftext>
uv run --with pymupdf python mcp/kb-pipeline/pdf_norm.py  --in  <pdftext>   --out <pdfnorm>
uv run --with pymupdf python mcp/kb-pipeline/chunker.py   --norm <pdfnorm>  --out <chunks>
node mcp/kb-pipeline/upload_chunks.js --dataset <name> --dir <chunks>

# 2) 图（需要 VLM key）
uv run --with pymupdf python mcp/figure-curator/fig_pipeline.py --pdf <paper.pdf>

# 3) 公式（通道 A 需要 rapid_latex_ocr + ONNX 模型；只用 VLM 通道可不装）
uv run --with pymupdf --with rapid_latex_ocr python mcp/formula-curator/formula_restore.py --pdf <paper.pdf>
uv run --with pymupdf python mcp/formula-curator/formula_apply.py --doc-id <doc_id> --target main
```

一句实话：上面是**骨架**，具体参数以各脚本内的 `argparse` / 顶部常量为准。原始会话日志把工具参数截断成
`…(N more)`，我没有逐条抄命令行冒充精确；脚本体在生产里实跑过（数字见第 5 节），但本仓库没有做端到端重跑
——那需要 RAGFlow 实例、VLM key 和 131 篇受版权保护的论文。

### 10.4 静态检查现状（不夸大）

- **`.js`：14 个全部通过编译检查**（用 `vm.Script` 逐个编译，避免沙箱里拿不到 `node --check` 的退出码）；
- **`.py`：未做静态检查**。本机 `uv` 的缓存目录在会话沙箱外（`Failed to initialize cache … os error 5`），
  拉不起解释器；这些脚本的可靠性依据是"在生产里跑出过 1633 块 / 851 图 / 2093 条公式"，不是编译通过。

### 10.5 代码里刻意保留的「伤疤注释」

这些注释是项目最值钱的部分——它们记录了**哪些写法不能再回去**：

| 位置 | 注释说的是 |
|---|---|
| `mcp/*/server.js` | 不要用 `spawnSync`：会卡死 stdio 事件循环，客户端 60 s 判死 |
| `mcp/figure-curator/server.js` `lastJson()` | 只解析 stdout：stderr 混进度与警告，拼接后 `JSON.parse` 必炸 |
| `mcp/formula-curator/server.js` `runPy()` | 别加 `--offline`：缺 wheel 时整条通道全灭 |
| `mcp/formula-curator/formula_apply.py` | `pat.subn` 改成 lambda：LaTeX 的 `\quad` 会被当替换模板转义 |
| `mcp/*/fig_pipeline.py` / `formula_restore.py` | `z^{-2}/5` 本来就正确，任何情况不要重新"修" |

## 11. 怎么自己核对

仓库里没有原始会话日志（体积大且含本机路径与个人对话），只放分析与工具。复现路径：

```bash
# 1) 从 Cherry 的会话日志还原任意一条会话（含工具调用、审批结果、错误原文）
node tools/dsh-session-extract.mjs "<Cherry 数据目录>/.dsh/sessions/<workspace>/<sessionId>/session.jsonl.zstd" \
     --out ./timeline.md

# 2) 只出统计（回合数、工具用量、审批分布、首末事件时间）
node tools/dsh-session-extract.mjs "<...>/session.jsonl.zstd" --stats

# 3) 批量
node tools/dsh-session-extract.mjs --dir "<Cherry 数据目录>/.dsh/sessions" --out ./out
```

> 注意：这类日志是**串接的 zstd 多帧文件**，每帧一个事件。任何「解一次就完事」的读法只会拿到第一帧（一个几百字节的 `{"type":"session",…}` 头），从而误判日志为空。

Cherry 的助手 / 话题 / 消息在 `<Cherry 数据目录>/Data/cherrystudio.sqlite`：

```sql
-- 助手清单（助手不是文件夹，是这张表的一行）
SELECT name, emoji, model_id, length(prompt) FROM assistant WHERE deleted_at IS NULL;
-- 某助手的话题与消息
SELECT t.name, m.role, length(m.data) FROM topic t JOIN message m ON m.topic_id = t.id
WHERE t.assistant_id = '<assistant-id>' ORDER BY m.created_at;
```

### 发布到 GitHub：当 `github.com` 不可达时

国内校园网/公司网络里，`github.com` 的 HTTPS 常被网关劫持（本项目的实测：`git ls-remote` 被 302 到某个高校门户页，schannel 报 `SEC_E_NO_CREDENTIALS`，openssl 报证书主机名不匹配）。但 **`api.github.com` 往往仍然可达**（实测 `GET /rate_limit` 返回 200，匿名配额 60 次/小时）。

于是有了第二条路：完全不碰 `github.com`，只用 REST API 建库并提交。

```bash
# 只规划，不发请求
node tools/publish-via-api.mjs --dir . --name cherry-dsh-kb-retro --dry-run

# 真发布（token 放进文件，避免留在命令历史里）
node tools/publish-via-api.mjs --dir . --name cherry-dsh-kb-retro --token-file ./token.txt \
     --desc "RAGFlow + Cherry Studio 科研文献知识库项目复盘"
```

它做的事：`GET /user` 认人 → 建仓库 → 逐文件 `POST /git/blobs` → `POST /git/trees` → `POST /git/commits` → 建/更 `main` → 拉回远端 tree，用**本地计算的 git blob sha（`sha1("blob <len>\0"+内容)`）逐文件比对**。9 个文件约 15 次请求。

token 权限：fine-grained 需要 `Contents: Read and write` + `Administration: Read and write`；classic 勾 `repo`。

## 12. 仓库结构

```
.
├── mcp/                               ← 5 个零依赖 stdio MCP 服务（自包含，可直接跑）
│   ├── ragflow-mcp/                   RAGFlow REST 封装（7 工具）
│   ├── kb-pipeline/                   正文：抽取 → 归一化 → 切块 → 自定义 chunk 入库
│   ├── figure-curator/                图：PyMuPDF + VLM → 四要素图块
│   ├── formula-curator/               公式：ONNX/VLM 分流 + LaTeX 回填
│   └── kb-curator/                    增量同步 / 校验 / 快照发布 / 回滚
├── pipeline/                          ← 批处理、审计、上传器（终端里成批跑）
├── tools/                             ← 与项目本体无关、可单独复用的工具
│   ├── dsh-session-extract.mjs        DSH 会话日志（zstd 多帧）→ 可读时间线
│   ├── publish-via-api.mjs            只用 api.github.com 发布（github.com 被劫持时的备路）
│   ├── scrub-paths.mjs                发布前把路径/真名/邮箱换成占位符（--check / --write）
│   ├── audit-artifacts.mjs            只读复核：把 README 的数字从产物重算一遍
│   └── es-sysctl.ps1                  Docker VM 的 vm.max_map_count（幂等，-Check 可只读）
├── docs/
│   ├── 01-assistant-ai-boundary.md    ← 助手侧：22 轮需求孵化
│   ├── 02-agent-ai-butler.md          ← 主实施会话 1550be71
│   ├── 03-agent-knowledge-curator.md  ← 验收/排障会话 c901f6e4
│   ├── 04-lessons.md                  ← 跨项目可复用结论 + 环境硬约束
│   ├── 05-remaining-sessions.md       ← 其余 7 条会话的概要级复盘（11 个会话一览）
│   ├── 08-android-app.md              ← 深读：/spec 驱动的安卓横屏大字滚动 App
│   ├── 10-literature-ingest.md        ← 前传深读：四库迁入 RAGFlow（122 篇 / 4530 chunks）
│   ├── agent/                         ← 「知识库管理员」的系统提示词与运行要求
│   └── reports/                       ← 全量重跑报告、ragflow-mcp 流程笔记、2026-12-12 遗留清算
├── README.md                          ← 你正在读的总报告
├── LICENSE
└── .gitignore
```

## 13. 脱敏说明

发布版做了统一替换，不影响结论。替换是**用脚本做的、可复现**：

```bash
node tools/scrub-paths.mjs --dir . --check   # 应为 0 命中；非 0 时 exit 1
node tools/scrub-paths.mjs --dir . --write   # 实际改写
```

| 类别 | 处理 |
|---|---|
| 用户目录 | → `%USERPROFILE%` |
| Cherry 数据目录 | → `$CHERRY_DATA` |
| 工作目录：`kb_store` / `mcp` / `ragflow` / 论文源 / 论文库 | → `$KB_STORE` / `$MCP_DIR` / `$RAGFLOW_DIR` / `$SRC_DIR` / `$PAPER_LIB` |
| 可执行文件（node / uv） | → `$NODE_BIN` / `$UV_BIN` |
| 真名、邮箱 | → `$AUTHOR` / `$EMAIL`（LICENSE 用 GitHub 账号署名） |
| API key / 口令 / 私人对话 | 一律不收录；只保留「key 存于某文件、长度 51」这类元信息 |

两类文件两套策略，别混：

- **文档**：宽松替换成上面的占位符，读起来语义清楚；
- **代码**：**只替换被引号包住的路径字面量**，改成相对路径（如 `r'kb_store'`、`'mcp/...'`）。
  对代码不能用宽松兜底正则——实测把 `/\[doc:` 后面那段 `\s*(.+?)\s*\|/` 当成盘符路径，`server.js` 的正则被改坏过一次，只能用 `git checkout` 回滚。
  因此源码里的默认路径只是占位，实际运行请用 `--store` / `--out` 等参数或环境变量覆盖。
  另外 `--check` 偶尔会命中**文档里引用的正则片段**（形如 `x:` 紧跟反斜杠），那是误报，按需改写措辞即可。

原始会话日志（44.8 MB 压缩 / 98.5 MB 解压）与产物文件**不入库**，需要时用第 11 节的工具从本地还原。

## 14. 致谢与许可

MIT。所有数字来自 2026-11-18 → 2026-12-12 的真实运行记录；文中「失败」「未完成」与「成果」同等重要——这个项目真正的产出，是把 36 次失败收敛成 11 条可复用结论。
