# figure-curator · 图文结构化 MCP

Agent 方案的执行端：让「知识库管理员」把文献里的**图**变成**可检索的结构化文本块**，
不依赖 RAGFlow 的视觉增强（1.0 里内置解析根本不读那个开关，实测重解析零变化）。

## 为什么是它，不是 RAGFlow pipeline

| 维度 | 本方案 |
|---|---|
| prompt / schema | 我们自己的 JSON：`figure_type / description / trend / data_points / axes` |
| 图文绑定 | 图注 + **正文里引用这张图的句子**（最多 4 条）打进同一个原子块 |
| 成本 | `sha256(图) + model + prompt_ver` 做缓存键，重跑不再付费 |
| 幂等 | 同一张图同一 prompt 版本只调一次 VLM |
| 可观测 | 每篇产一份 `reports/figrun_<run_id>.json` |
| 可移植 | 产物是纯 Markdown，喂任何 RAG 都行 |

## 工具

| 工具 | 作用 |
|---|---|
| `figure_status` | 已处理/待处理篇数、VLM 缓存条目、路径 |
| `figure_process` | 单篇：抽图 → 图注 → 引用句 → VLM 描述 → figure 块 |
| `figure_batch` | 批量处理待办，`limit` 控制篇数（建议一批 5–20） |
| `figure_list` | 待处理清单 |

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `FIG_STORE` | `$KB_STORE` | 产物根目录 |
| `FIG_PDF_DIR` | `$PAPER_LIB` | PDF 源（只读） |
| `FIG_MD_DIR` | `$SRC_DIR` | 结构化 md（只读） |
| `FIG_VLM_MODEL` | `qwen3-vl-plus` | VLM 模型 |
| `FIG_PROMPT_VER` | `v3` | 改了 prompt 就改这个版本号，缓存自动失效 |
| `DASHSCOPE_API_KEY` | — | 不设则自动从 Cherry 本地配置读取，不写日志 |

## 产物布局（对齐 `$KB_STORE\DESIGN.md`）

```
$KB_STORE\
├─ staging\figures\<sha>.png               # 渲染出来的图（含矢量图）
├─ cache\vlm\<sha>_<model>_<pv>.json       # VLM 结果缓存
├─ derived\<论文名>.figures.md             # 结构化 figure 块
├─ reports\figrun_<run_id>.json            # 每次运行的报告
└─ figure_state.json                       # 处理状态
```

## 图片怎么来（关键）

用 PyMuPDF **页面渲染裁剪**，不是只抽嵌入位图 —— 因为物理论文的图大多是矢量图，
`get_images()` 根本抽不到。裁剪规则：

1. 找 `FIG. n` / `Figure n` / `图 n` 图注块
2. 图注横跨两栏 → 判为**通栏图**，取满页宽；否则只取图注所在栏
3. 上边界 = 图注上方最近一段「像正文」的段落（用英文实词数 ≥12 判定，避开公式碎片）
4. 200 dpi 渲染该矩形

## 受控收紧（默认关闭）

`--tighten` 或 `FIG_TIGHTEN=1` 可启用「用绘图/图像对象的包围盒收紧裁剪边界」。**默认关闭**，因为它实测不划算：

| 裁剪方式 | 正文混入实词 | 副作用 |
|---|---|---|
| 启发式（默认） | 7 / 17 / 20 | 基准，标签完整 |
| 墨迹框（不含文字） | **1 / 6 / 6** | 坐标轴刻度与 (a)(b) 标号被裁 → VLM 面板混淆 |
| 墨迹框（并入文字标签） | 7 / 11 / 14 | 标签回来了，但标签块把邻近正文又带进来，收益归零 |

保护条件（任一不过即退回启发式）：绘图算子 ≤ 20000、墨迹对象 ≥ 3、墨迹框不越界、面积比 0.45–1.15、宽高比 ≥ 0.60/0.50、正文混入不增加。
实测该守卫有效：PRL（41 万算子）与 arXiv（22/27 图）均正确退回。

**结论**：需要「图更干净」而不在乎标号时再开；默认保持启发式。

## 已知边界

- **公式不抽**：只处理图；公式仍靠源 md 里的文本
- 单栏大图若跨栏排版，可能裁不全；VLM 会在 description 末尾标「缺少子图 n」提示人工复核
- 每篇耗时 ≈ 图数 × 6–8 s（VLM 串行），3 图约 20 s
- 缓存键含 `prompt_ver`：改 prompt 一定要改版本号，否则会复用旧描述
