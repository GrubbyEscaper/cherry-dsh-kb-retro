# pipeline：批处理、审计与上传工具

这里放的是**跑在 MCP 之外**的工具：批量驱动、结果审计、报表汇总、上传器。它们不常驻，
适合在终端里成批跑（MCP 那条路受单次调用时长限制，长任务走这里）。

## 文件一览

| 文件 | 作用 |
|---|---|
| `upload_set.js` | 把某个目录下的 chunk JSONL 批量写入 RAGFlow 数据集（`--dataset NAME --dir <dir> --source pdfnorm\|derived [--reset]`） |
| `audit.py` | 产物审计：块尾是否断句、花括号是否配平、`\cdots` 是否真截断 |
| `stage_report.py` | 按阶段汇总（解析 / 切块 / 公式 / 图 / 上传）生成 `stage_report.json` |
| `sheet_from_reports.py` | 把各篇 figures.md 汇成一张 QA 表（配合 `fig_sheet_*.png` 人工抽查） |
| `scan_scope.py` | 扫描源目录，输出待处理清单 `scope_scan.json` |
| `full_formulas.py` / `full_figures.py` | 全量公式 / 图表批处理入口（分批 + 断点续跑） |
| `apply_all.py` / `run_apply_batch.py` / `run_formula_batch.py` | 公式回填批处理（含 `--filter full\|D` 两种口径） |
| `fig_extract_images.py` / `fig_extract_batch.py` / `run_fig_dry.py` | 图的单篇 / 批量 / dry-run 入口 |
| `mk_redo.py` | 生成「半篇整篇重做」清单（对付上传被截断） |
| `launch_full.js` / `run_capture.js` | 起后台批处理并捕获输出到文件（沙箱里拿不到子进程 stdout） |

## 目录约定

```
$KB_STORE/
├── manifest.json          # 源文件 → sha256 → 状态
├── CURRENT.json           # 当前生效的数据集指针（版本化）
├── versions/<run_id>/     # 每次发布的快照
├── staging/
│   ├── pdfnorm/           # 归一化后的 document.md
│   ├── pdfchunks/         # 正文块 jsonl
│   ├── pdfchunks_fixed/   # 公式回填（全量口径）
│   ├── pdfchunks_fixed_D/ # 公式回填（D 判据口径）
│   ├── figchunks/         # 图块 jsonl
│   ├── figures/           # 抽出的图（png）
│   └── figlabels/         # 图内短串（用于合成"图内标注"）
├── derived/*.figures.md   # 每篇图的四要素描述
├── formulas/<doc_id>.json # 公式（权威）
├── formulas/<doc_id>.d.json # 公式（D 筛选后，不覆盖权威）
├── cache/{vlm,formula}/   # 结果缓存（键含 sha + model + prompt_ver）
└── reports/
```

## 典型顺序

```bash
python full_formulas.py   --limit 15      # 公式：先小批验证判据
python run_formula_batch.py --filter D    # 按 D 口径回填
python full_figures.py    --limit 8       # 图：每批 8 篇
node   upload_set.js --dataset FULL-PMF10-E --dir staging/pdfchunks_fixed_D --source pdfnorm
python audit.py                           # 审计，确认 0 截断 / 0 不配平
```

## 两个口径别混

- `<doc>.json`：**权威**抽取结果，任何筛选都不能回写它；
- `<doc>.d.json`：应用 D 判据（运算符 ≥2 且英文实词 ≤8）后的子集。

用筛选结果覆盖权威产物 = 删证据。这个错误在项目里真实发生过一次，代码里已加注释。

## 已知限制

- 脚本里的默认路径是本机布局（`$KB_STORE`、`$PAPER_LIB` 之类），换机器要改每个文件顶部的常量；
- Python 侧依赖 `pymupdf`（+ 可选 `rapid_latex_ocr`），建议用 `uv run --with` 现场拉起，不要装全局环境。
