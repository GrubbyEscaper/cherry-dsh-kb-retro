# MCP 服务（5 个）

全部是**零第三方依赖的 stdio MCP**（只用 Node 内置模块 + 本机 `uv` 跑的 Python）。在 Cherry Studio
「设置 → MCP」里按 stdio 方式注册即可：

```jsonc
{ "command": "node", "args": ["$MCP_DIR\\figure-curator\\server.js"],
  "env": { "KB_STORE": "…", "FIG_PDF_DIR": "…", "RAGFLOW_API_KEY": "…" } }
```

| 服务 | 工具 | 做什么 | 依赖 |
|---|---|---|---|
| `ragflow-mcp` | `health` / `list_datasets` / `create_dataset` / `upload` / `parse` / `retrieval` … | RAGFlow REST API 封装 | 无（只 HTTP） |
| `kb-pipeline` | `pipeline_status` / `pipeline_build` / `pipeline_upload` | 正文：PDF → 文本 → 归一化 → 切块 → 自定义 chunk 入库 | `pymupdf` |
| `figure-curator` | `figure_status` / `figure_process` / `figure_batch` / `figure_list` | 图：抽图 → 图注/引用句绑定 → VLM 描述 → 图块 | `pymupdf` + VLM key |
| `formula-curator` | `formula_status` / `formula_process` / `formula_batch` / `formula_apply` | 公式：分流恢复 + LaTeX 回填 | `pymupdf` + `rapid_latex_ocr`（可选） |
| `kb-curator` | `kb_status` / `kb_update_incremental` / `kb_query` / `kb_rollback` | 增量同步、校验、快照发布与回滚 | 无（调前两个服务的能力） |

## 环境变量

| 变量 | 谁用 | 说明 |
|---|---|---|
| `RAGFLOW_BASE_URL` | 全部 | 默认 `http://localhost:9380` |
| `RAGFLOW_API_KEY` | 全部 | 也可用 key 文件路径（`kb-pipeline` 读 `<KB_STORE>/.ragflow_key`） |
| `KB_STORE` | kb-pipeline / figure / formula / kb-curator | 产物根目录（manifest、staging、cache） |
| `SRC_DIR` / `FIG_PDF_DIR` | 正文 / 图 | PDF 源目录（只读） |
| `VLM_BASE_URL` / `VLM_API_KEY` / `VLM_MODEL` | figure / formula | OpenAI 兼容端点（本机用的是 DashScope 的 qwen3-vl-plus） |

## 三条必须遵守的实现约定（都是踩过坑换来的）

1. **不能用 `spawnSync` 跑 Python。** 它会同步阻塞 stdio 事件循环，客户端 liveness 约 60 s 后判定服务死亡，
   表现为 `MCP error -32000: Connection closed` 或 `-32001: Request timed out`。本仓库的 server.js 已全部改为异步 `spawn`。
2. **报告只解析 stdout。** 早前把 `stdout + stderr` 拼起来再 `indexOf('{')` 切 JSON，stderr 里的 uv 进度与
   `SyntaxWarning` 会让 `JSON.parse` 必炸（`调用失败：报告解析失败`）。现在用 `lastJson()` 只认 stdout。
3. **别给 `uv` 加 `--offline`。** 缺 wheel 时整条通道直接全灭（`opencv-python` 那次就是这样）。
   有缓存会走缓存，没有就补——去掉参数即可。

## 已知重复（技术债）

`figure-curator` 与 `formula-curator` 各带一份 `fig_geom.py`（几何判定的单一来源），`formula_restore.py` 也是两份。
它们必须**逐字节同步**，否则图注会被当成公式、公式会被当成图注。更干净的做法是抽成共享模块，
但 MCP 用 `__dirname` 解析脚本路径、各服务部署目录独立，抽公共包的收益不抵改造风险，所以这里保留双份并在文档里标注。
