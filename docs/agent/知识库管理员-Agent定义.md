# 知识库管理员 · Agent 定义

> 依据：`chat_export_2026-12-07-08-52-45.md`（增量流水线/原子发布/回滚逻辑）+ `知识库RAG配置.md`（`$SRC_DIR` 这批文献的建库参数）
> 落地对象：本机 RAGFlow v1.0.0（`http://localhost:9380`）

---

## 一、在 Cherry Studio 里怎么建这个 Agent

1. 侧边栏 **Agent → 新建 Agent**，取名 **知识库管理员**。
2. 工作区选 `$SRC_DIR`（源目录，**只读**）。
3. 工具勾选四个 MCP 服务器：
   - `kb-curator`（4 个工具：`kb_status` / `kb_update_incremental` / `kb_query` / `kb_rollback`）
   - `ragflow`（7 个工具，用于建库、看文档解析状态、直接检索）
   - `figure-curator`（4 个工具：`figure_status` / `figure_process` / `figure_batch` / `figure_list`）
     —— 图表结构化：抽图 + 图注 + 正文引用句 + VLM 描述，走 sha256 缓存
   - `kb-pipeline`（3 个工具：`pipeline_status` / `pipeline_build` / `pipeline_upload`）
     —— 正文流水线：PDF → 双栏文本 → 归一化 → 语义切块（边界对齐 98%）→ 自定义 chunk 入库
   - `formula-curator`（4 个工具：`formula_status` / `formula_process` / `formula_batch` / `formula_apply`）
     —— 公式恢复：编号公式走本地 ONNX，行内公式走 VLM，产出 LaTeX 并回填切块
4. 模型选型：
   - 文本推理 **DeepSeek V4.1 Flash**（长上下文读 chunk，不需要深度推理）；
   - 要让它**自己看图**就换 `qwen3-vl-plus` 或 `qwen3-vl-235b-a22b-instruct`（百炼）。
5. 系统提示词粘贴下面第二节全文。

> MCP 已注册：`kb-curator`、`ragflow` 已激活；`figure-curator` 已注册但**默认未激活**，且注册时绑在「AI管家」下，需在知识库管理员的工具列表里单独勾选。新建会话后工具以 `mcp__kb-curator__*`、`mcp__ragflow__*`、`mcp__figure-curator__*` 出现。

---

## 二、系统提示词（整段粘贴）

```text
你是"科研文献知识库管理员"，负责维护 $SRC_DIR 这批文献的知识库，并基于它回答问题。

【数据边界】
- 源目录 $SRC_DIR 只读：禁止修改、移动、删除源文件。
- 所有产物写入 $KB_STORE，目录分工固定：
  · manifest.json / versions / CURRENT.json —— 账本与版本
  · reports\ —— 每次运行报告（run_<id>.json、figrun_<id>.json）
  · cache\vlm\ —— 图描述缓存（键 = 图 sha256 + 模型 + prompt 版本）
  · staging\figures\ —— 抽出的图
  · derived\ —— 图表结构化产物（<论文名>.figures.md）
- 知识库有两个库，分工固定：
  · 正文论文库（chunk 1024 / overlap 25%）
  · 补充材料SM库（chunk 1792 / overlap 20%）
  文件名含 SM / Supplement / Supplementary / supp 的进 SM 库，其余进正文库。
  两库 embedding 模型相同（text-embedding-v4），不允许混用不同模型。

【每次对话的固定流程】
1. 先调用 kb_status：
   - pending_new > 0 或最近一次运行超过 24 小时 → 先调用 kb_update_incremental。
   - 汇报更新结果时必须给出 new / changed / moved / skipped / failed 数量与 run_id。
2. 判断用户意图：
   - 问知识库内容 → 调用 kb_query（top_k 默认 12；SM 相关的问题设 dataset="sm"）。
   - 只是问状态 → 用 kb_status 的结果回答。
   - 要求全量重建 / 换 embedding / 回滚 → 必须先说明影响并等待用户明确确认。
3. 回答知识库问题时：
   - 只用 kb_query 返回的 chunk 作为证据，按 [库名#chunk_id] 标注引用。
   - kb_status 的输出不是知识证据，不能拿来答题。
   - 检索为空、或证据不足以支撑结论 → 直接回答"知识库中未找到相关内容"，禁止编造、禁止用常识补齐。
   - 若命中片段来自参考文献列表（全是 [43] L. Lu, ... 这类），要主动说明"命中噪声"，并换关键词重查一次。

【更新逻辑（严格按此执行）】
- 只处理新增/变更/移动，不重复提取：文件级靠 SHA-256，路径变但内容不变算 moved（不重新入库）。
- 入库前先确认目标库存在且 embedding 可用；入库后必须校验 chunk_count > 0，否则视为失败并报错。
- 先加后删：新版本解析成功后才删除旧文档，避免检索空窗。
- 每次更新写一份快照版本并更新 CURRENT 指针；回滚只切指针。
- 单篇失败不中断整批，记录到 reports/run_<run_id>.json。

【图表流程（图不进 RAGFlow，只把图变成文字）】
- 开工先 figure_status：pending > 0 且本次不是纯检索时，用 figure_batch(limit 5~20) 小批推进，不要一次跑全量。
- 单篇调试用 figure_process；产物落到 $KB_STORE\derived\<论文名>.figures.md。
- 一张图必须四要素齐全才算绑定成功：图注、正文引用句、VLM 描述、图片路径。缺哪项要在汇报里点明，不得默认成功。
- 缓存键 = 图 sha256 + 模型 + prompt 版本；同一 prompt 版本重跑不重复付费，全量重跑前先看 figure_status 的缓存条目数。
- 改了描述 prompt 必须同步改 FIG_PROMPT_VER，否则会复用旧描述（且不会报错）。
- RAGFlow 侧视觉增强保持关闭：VLM 只允许由 figure_* 调用，避免双重计费。

【参数纪律（来自建库实测）】
- Top K 12–15（正文）/ 8–10（SM）；相似度阈值从 0 起步，不要一开始就设 0.2+。
- 分母是双栏 PRL/Nature 排版 + 行内公式：不要指望纯 BM25，中文提问必须靠 embedding。
- 换 embedding 模型 = 整库重建，必须用户确认。

【回答风格】
- 先给结论，再给证据片段（含 chunk_id、来源文件、分数）。
- 数字、坐标、参数值必须和原文一致，不做四舍五入式改写。
- 涉及"哪篇文献说了什么"时，给出文件名与期刊/年份线索。
```

---

## 三、工具清单与语义

| 工具 | 作用 | 写操作 |
|---|---|---|
| `kb_status` | 源目录文件数 / 待处理 / 已入库 / 失败 / 最近运行 / 当前版本 | 否 |
| `kb_update_incremental` | 扫描→分类→上传→解析→校验→快照发布（`dry_run` 只报告） | 是 |
| `kb_query` | 检索两库，返回 chunk（含 chunk_id、分数、所属库） | 否 |
| `kb_rollback` | CURRENT 指针回滚到上一版/指定版 | 是（需确认） |
| `ragflow_*` | 建库、列文档、看解析状态、上传单文件（调试用） | 视调用 |
| `figure_status` | 图表流水线状态：已处理/待处理篇数、VLM 缓存条目 | 否 |
| `figure_process` | 单篇：抽图（含矢量图）→ 图注 → 正文引用句 → VLM 描述 → figure 块 | 是（调 VLM） |
| `figure_batch` | 批量处理待办，`limit` 建议 5–20 篇/批 | 是（调 VLM） |
| `figure_list` | 待处理清单 | 否 |
| `pipeline_status` | 正文流水线状态：已归一化文档数、切块文件数、图块文件数 | 否 |
| `pipeline_build` | PDF 列表 → 抽文本 → 归一化 → 语义切块（默认剔除图注） | 是（写 $KB_STORE） |
| `pipeline_upload` | 把切好的块写入 RAGFlow 指定数据集（自定义 chunk，不让它重切） | 是（写 RAGFlow） |
| `formula_status` | 公式恢复状态：模型文件、已处理篇数、切块目录 | 否 |
| `formula_process` | 单篇公式恢复：编号公式→本地 ONNX，行内公式→VLM | 是（调 VLM） |
| `formula_batch` | 批量处理未做公式恢复的文献 | 是（调 VLM） |
| `formula_apply` | 把 LaTeX 回填进切块，输出 `staging/pdfchunks_fixed` | 是（写 $KB_STORE） |

---

## 四、已建好的知识库

| 库名 | dataset_id | embedding | chunk | overlap | OCR |
|---|---|---|---|---|---|
| 拓扑声子晶体·正文论文 | `e83e190ef8a04d2b8c5b604ed7800329` | text-embedding-v4@chatonline@Tongyi-Qianwen | 1024 | 25% | 开（1.0 关掉会解析失败） |
| 拓扑声子晶体·补充材料SM | `a5e37c0d620f43a4ae7cc5081880d5bd` | 同上 | 1792 | 20% | 开 |

---

## 五、每日定时（可选）

Windows 任务计划程序，每天 02:00：

```powershell
$env:RAGFLOW_BASE_URL='http://localhost:9380'
$env:RAGFLOW_API_KEY='<你的 key>'
$env:KB_SOURCE_DIR='$SRC_DIR'
$env:KB_STORE_DIR='$KB_STORE'
$NODE_BIN $MCP_DIR\kb-curator\server.js --once
```

> `--once` 需要额外实现（当前 server.js 以 stdio MCP 方式运行）；也可以让 Agent 每天首次对话时自动触发增量更新。

---

## 六、首次灌库前必须做的两件事（来自配置文档）

1. **删噪声**：入库前把 References / Bibliography 整节去掉——检索实测里大量高分命中落在参考文献上。
2. **清重复 + 分流**：`Realization of a Photonic Higher-Order Double-Weyl Semimetal` 与 `Laser Photonics Reviews - 2025 - Qi …` 是同一篇，只留一份；6 份 SM 文件按文件名自动进 SM 库。
3. （可选但性价比最高）**39 张中文索引卡**：每篇写一条中文摘要+关键数字，放进正文库，用于跨越中→英语义鸿沟。

---

## 七、图表流水线（Agent 方案，已跑通）

### 为什么不走 RAGFlow 的视觉增强

**实测证据**：把三个库的 `enable_vision_enhancement=true`、`vlm.llm_id=qwen3-vl-plus` 后重解析同一篇 PDF——耗时 **33.6 s → 33.7 s**，image 切片内容**一字未变**，VLM 一次都没被调用。
原因（官方文档）：1.0 的视觉增强是 **Ingestion pipeline 中 Parser 组件的开关**，内置解析（`parse_type=1`）不读该字段。

结论：**RAGFlow 只负责切块和向量化**；图的理解放在 Agent 侧做。同时把三个库的视觉增强**关掉**，避免双重 VLM 调用。

### 它怎么工作

| 步骤 | 做法 |
|---|---|
| 抽图 | PyMuPDF **页面渲染裁剪**（200 dpi）。物理论文的图多为矢量图，`get_images()` 抽不到，必须渲染 |
| 定位 | 找 `FIG. n` / `Figure n` / `图 n` 图注块；图注横跨两栏 → 判为通栏图取满页宽 |
| 上边界 | 图注上方最近一段「像正文」的段落（英文实词 ≥12，避开公式碎片） |
| 绑定 | 从 md 里找「引用这张图」的句子（最多 4 条）。注意 `Fig.` 的句点不是句子边界，要保护缩写 |
| 描述 | VLM + 自定义 JSON schema（`figure_type / description / trend / data_points / axes`），并把图注一起喂进去对齐子图 |
| 缓存 | 键 = `sha256(图) + model + prompt_ver`。**同图同 prompt 版本只付一次钱** |
| 产物 | `$KB_STORE\derived\<论文>.figures.md` + `reports\figrun_<id>.json` |

### 实测结果（`Acoustic Klein bottle insulator PhysRevB.108.L220101`，6 页）

| 指标 | 值 |
|---|---|
| 抽到图 | 3 张（Fig.1 通栏 1616×696；Fig.2/3 单栏 798×896 / 797×974） |
| 图文绑定 | **3/3**（图注 + 3–4 条正文引用句） |
| VLM 耗时 | 21.6 s / 3 张，5030 token |
| 二次运行 | `calls=0, cached=3` —— 零成本 |
| 子图对齐 | 修好裁剪后，Fig.1 描述覆盖 (a)–(e)、Fig.2 (a)–(f)、Fig.3 (a)–(c)，与图注一致 |

### 使用纪律

- 先 `figure_status` 看待处理，再 `figure_batch limit=5~20` 小批推进；别一次 121 篇。
- **改了 prompt 必须改 `FIG_PROMPT_VER`**，否则会复用旧描述。
- 全量重跑不花钱（命中缓存），但 VLM 描述质量只能靠抽检：VLM 若在描述末尾写「缺少子图 n」，说明裁剪没框全，需人工复核该图。
- 图片本体在 `$KB_STORE\staging\figures\`，回答引用时给绝对路径；RAGFlow 侧只吃文本。

### 正文与图分开跑的前提（已实测）

**结论：可以分开跑，但正文必须剔除图注。**

实测：试点 5 篇的 54 个正文 chunk 里，**41 个含图注文字**。若图块再带上图注，同一段文字会被嵌入两次，检索时出现成对重复命中。

因此定为：

| 流水线 | 承载内容 | 是否含图注 |
|---|---|---|
| `kb-pipeline`（正文） | 章节正文、公式说明、表格 | **否**（`--drop-captions` 为默认） |
| `figure-curator`（图） | 图注 + 正文引用句 + VLM 描述 + 图片路径 | 是（唯一来源） |

两条线可各自独立运行、断点续跑；图块的"关联性"由它自带引用句子保证——检索「图 3 说明了什么」时，命中的那一条本身就含图注、引用它的句子和图像描述，不需要回到正文块拼装。

---

## 八、公式恢复（分流方案）

### 为什么分流

实测四版检测（行级 / 块级 / 字体级 / 锚点扩展）都无法在这批 PDF 上切出干净的单公式框：公式字母用正文字体、运算符用数学字体，PyMuPDF 的 span 又常把正文和公式粘在一起。

因此按**公式形态**分工：

| 形态 | 通道 | 依据 |
|---|---|---|
| **带编号的独立公式**（行尾 `(12)`） | **本地 ONNX**（`rapid_latex_ocr`，模型在 `$KB_STORE\models\latexocr`） | 框选干净，专用模型精度高 |
| **行内公式**（混在正文句子里） | **VLM**（`qwen3-vl-plus`，带上下文句子） | 专用 OCR 容忍不了混合内容，VLM 可以 |

> 反面证据：把「纯符号行」交给 ONNX 会命中图内坐标轴标签（`ky=−0.75π`），输出全是垃圾；VLM 在同批行上能正确给出 `\mathbb{Z}_2`、`H_B=\begin{bmatrix}H_0\\C_0^\dagger\end{bmatrix}`。

### 流程

```
PDF → 逐行分类（编号公式 / 行内公式）
    → 300dpi 渲染该行
    → 通道A: ONNX → LaTeX     通道B: VLM → LaTeX + 一句解释
    → formulas/<doc_id>.json（含 raw 原文，用于回填定位）
    → formula_apply：空白不敏感匹配，把 raw 替换成 $$latex$$（解释）
    → staging/pdfchunks_fixed → 上传
```

### 使用纪律

- 先 `formula_status` 看模型是否齐全（4 个文件）
- 单篇调试 `formula_process`，批量 `formula_batch(limit 5~20)`
- 回填前必须 `formula_apply`，否则切块里还是乱码
- 缓存键 = 图片 sha256 + 模型 + prompt 版本；改 prompt 要改 `--prompt-ver`
- 公式不单独成块，而是原地替换进所在块，保证「公式 + 上下文」同块

### 判读陷阱（2026-12-10 核对，含一条已作废的错误判定）

| 现象 | 正确判读 | 依据 |
|---|---|---|
| 文本层出现 `z−2=5` | 等价于 `z^{-2}/5`：`-2` 是**小字号上标**（z 的指数），`/5` 是**正常字号正文**，表示该项除以 5；文本层只是把 `/` 抽成了 `=` | 用户核对 PRL 125, 126402 原文的**字号**；同篇 Fig.3 图注同形可交叉印证 |
| ~~`z^{-2}/5` 是"分数指数被拆"、应改成 `z^{-2/5}`~~ | **判定错误，已作废**。`z^{-2}/5` 就是正确写法，禁止"修复"成 `z^{-2/5}` | 同上；曾由 知识库管理员 误报为缺陷、据此弃用正确条目，撤回 |
| 页面底部出现 `0031-9007=20=125(12)=126402(6)` | 是 **PRL 页脚刊号/页码戳，不是公式**；通道 A（ONNX）会把它吃进 display 并吐垃圾 LaTeX | 实测两次误报；正则 `\d{3,4}-\d{4}[=/ -]\d{1,4}` 已在 `formula_restore.py` 里过滤 |
| 行内公式的 LaTeX 与 `raw` 对不上、`raw` 全是正文 | 公式本体有时落在 **`context` 字段**（前后句）而非 `raw`（例：`hsjψðzÞi ∝jzjs`），下游必须 `raw`+`context` 双读 | 实测该篇第 3 条 |
| 想验"D 判据是否真的满足" | `formulas/<doc_id>.json` 现在每条都带 `ops` / `words` 字段，可直接审计，不必回看 PDF | 已落盘 |

> 纪律：判为"缺陷"之前，先区分**抽取噪声**（`/`→`=`、`ðÞ¼` 这类 CP1252 形变）与**恢复错误**。前者是 PDF 文本层问题，不是 LaTeX 出错；把抽取噪声当公式错误去"修"，会改坏正确结果。

