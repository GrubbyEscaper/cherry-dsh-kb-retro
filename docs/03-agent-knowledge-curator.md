# 03 · Agent 侧 A：「知识库管理员」能力自查、试点与缺陷修复

> 复盘对象：会话 `c901f6e4-9e5b-4913-8a07-d373062b216c`
> Agent：`知识库管理员`（`0c7ecbb2-0604-424c-ba74-f7cb522381bc`），模型 `qwen3.8-max`，上下文 1,000,000 tokens，maxTokens 128,000
> 时间：2026-12-10 21:28 → 2026-12-11 14:52（10 个回合 / 12 条用户消息 / 9,169 条事件记录）
> 工具用量：`pwsh` 122、`read` 46、`edit` 22、`memory` 14、`write` 10，其余为 MCP 状态/处理类调用
> 审批：`allowed-once` 109 / `rejected` 16

## 0. 一句话结论

这条会话不是「AI 干活」，而是**一次被外部 Agent 驱动的黑盒验收**：对方（`AI管家` / 会话 `1550be71`）发来「能力自查 + 试点」任务，它先撞上审批门禁，再撞上三处真实工程缺陷（MCP 传输超时、stdio 报告解析、`--offline` 断链），定位根因并改掉两个 MCP 服务的 `server.js`，最后用 5 篇 / 8 篇两组数据与对方逐字对齐——**4/5 与 8/8 一致，1 处分歧被追到判据层级差异，1 处「零公式」被证伪**。

## 1. 发生了什么（回合时序）

```mermaid
timeline
    title c901f6e4 十回合
    12-10 21:28 : 外部 agent 投递"能力自查+试点" : 5 次调用全被拒(fail closed) : 如实报告"注册可见≠实测可用"
    12-10 21:32 : 用户放行并追问被拒原因 : 重跑成功 : 发现请求方给的 PDF 路径错误(真实在 $PAPER_LIB\Theory)
    12-10 21:36 : 图产物含"(待 VLM)"占位符 : figure_process 两次 -32001 超时 : 超时无副作用(查证)
    12-10 21:44 : 定位根因 server.js 超时15min vs 客户端~1min : stdio 直驱撞 EPERM : 改为直跑 uv 同参流水线
    12-10 21:50 : 写 $KB_STORE 报 os error 5 : 一次性提权通过 : 3 图全成 / VLM 缓存 16→19
    12-10 22:06 : 发现 figure_state.json 从不存在 : 补建账本 + 固化 FACT/JOURNAL
    12-10 22:29 : 把问题清单回投给 1550be71(accepted)
    12-10 22:30 : 第二轮对比试点 : 跨会话 turn 再次全拒 : 测清门禁边界(工作区 read+memory 可用)
    12-11 00:11 : 用户"修复bug" : 改两处 server.js(spawnSync→异步/报告只解析stdout) : backup .bak-20261211-0012
    12-11 00:32 : 端到端验证通过(figure 缓存命中0token/formula limit=2隔离store)
    12-11 00:45 : 5 篇公式对比 : 复现 bad escape \q : lambda 修复 : 4/5 逐字一致
    12-11 13:35 : 8 篇守卫版对比 : sha 对齐 58A1121950685810 : 8/8 一致(1 处 merged 分歧)
```

## 2. 三个真缺陷：症状 → 根因 → 修法

| # | 症状（原文） | 根因 | 修法 | 验证 |
|---|---|---|---|---|
| 1 | `MCP error -32001: Request timed out`（连续两次） | `server.js` 里 `runPython` 用 `spawnSync`，**同步阻塞 stdio 事件循环** 15 分钟；MCP 客户端 liveness 约 1 分钟后判死 | 两个服务全部 `spawnSync` → 异步 `spawn`（Promise 化），`processOne`/`batch`/`apply` 相应 `async` 化 | stdio 直驱 `tools/call`：figure 返回完整报告，`vlm.calls=0 / cached=3 / seconds=0`；formula `limit=2` → inline 2 / vlm_ok 2 / tokens 747 |
| 2 | `调用失败：报告解析失败: { "n": 1, "page": 2, ... }` | 旧代码把 `stdout + stderr` 拼接后 `indexOf('{')` 切 JSON；stderr 混入 uv 进度与 `fig_pipeline.py:13` 的 `SyntaxWarning`，尾部噪声让 `JSON.parse` 必炸 | 新增 `lastJson()`：**只认 stdout**，取最后一段能解析的 JSON；stdout 取不到才回退 stderr | 同一调用从「解析失败」变为返回结构化报告 |
| 3 | `MCP error -32000: Connection closed`（formula 连续两次） | `formula-curator/server.js` 里 `runPy` 硬编码 `--offline`；`opencv-python 4.11.0.86` 的 wheel 不在 `.uv-cache`，整条通道直接全灭 | 去掉 `--offline`（uv 有缓存走缓存、缺什么补什么） | 直跑 `uv run --no-project --with pymupdf --with rapid_latex_ocr --with requests python formula_restore.py` 成功，23:05:06 产出 inline 14 / vlm_ok 14 / tokens 5264 |

另修一处 Python 缺陷（在 `formula_apply.py`）：

```python
# 旧：LaTeX 里的 \quad 被当成替换模板的转义序列
content, n = pat.subn(rep, content, count=1)      # re.error: bad escape \q at position 24
# 新：函数替换，rep 原样返回
content, n = pat.subn(lambda m, r=rep: r, content, count=1)
```

它是在**自己这一侧第一手复现**后才改的：5 篇里 4 篇 `apply exit=1`，含 `\quad` 的那几篇必炸，`d472` 因零候选 exit=0。

## 3. 两组对照实验：数字对齐（这是最有价值的部分）

### 3.1 5 篇（守卫前代码，2026-12-11 01:00–01:02）

| doc_id | display | inline | tokens | replaced | chunks | 与对方 |
|---|---|---|---|---|---|---|
| `7d57d54c4e6ea0c6` | 0 | **14** | 0（缓存） | **10** | 6 | ❌ 对方 3 / 2 |
| `247d82a8e054d285` | 0 | 35 | 0 | 36 | 6 | ✅（对方 12971 tokens 为首跑） |
| `d472fcff81ef8068` | 0 | 0 | 0 | 0 | 6 | ✅ |
| `291e8c84e1ea2fbc` | 0 | 7 | 0 | 8 | 6 | ✅ |
| `f366f4aa00986d93` | 0 | 4 | 0 | 4 | 5 | ✅ |

唯一分歧 `7d57` 的根因被定位到**判据层级**：对方工作区版本把 D 判据（ops≥2 且英文实词≤8）**前置到抽取期**，`$PATH` 生产版只在筛选期过滤——同一判据放不同层，产出 14 条 vs 3 条。这不是 bug，是架构差异。

### 3.2 8 篇（守卫版，2026-12-11 14:48–14:52，先对 sha：`58A1121950685810` 一致）

| doc_id | inline | merged | dropped | unique | replaced | chunks |
|---|---|---|---|---|---|---|
| `7d57d54c4e6ea0c6` | 12 | 0 | 0 | 12 | 7 | 6 |
| `247d82a8e054d285` | 23 | 2 | 2 | 22 | 19 | 6 |
| `d472fcff81ef8068` | 4 | 0 | 0 | 4 | 2 | 6 |
| `291e8c84e1ea2fbc` | 4 | 0 | 2 | 4 | 4 | 6 |
| `f366f4aa00986d93` | 9 | 0 | 2 | 9 | 4 | 5 |
| `6df6640064fa4e10` | 18 | 0 | 3 | 14 | 10 | 4 |
| `871855105a7e80e2` | 15 | 0 | 0 | 14 | 16 | 7 |
| `d33ef65ed4a0db50` | 21 | **1** | 0 | 17 | 14 | 5 |

8/8 与对方一致，仅 `d33ef…` 的 `merged` 我侧 1、对方 0，并贴出差异条目供对方复核。

### 3.3 一次「零」被证伪

对方怀疑 `d472fcff81ef8068` inline 全为 0 是判据把整篇漏了。它去读 `staging/pdfnorm/main/d472…/document.md` 原文，发现公式**存在但被抽坏**：

```
det ½G0ðω; kk; r⊥¼ 0ÞV −1 ¼ 0;
```

`=` 被抽成 `¼`，且嵌在长散文行内，候选切窗没有锚点 → 抽取期就零候选（未过滤代码同样 0）。**是抽取缺陷，不是判据问题，也不是真零**。这条比「数字对上了」更有价值：对上了 4/5，反而要解释第 5 个为什么对不上。

## 4. 审批门禁：一条被实验测出来的规律

同一批只读 `status` 调用，在两个场景下结果相反：

| 场景 | 结果 |
|---|---|
| 由**另一个 Agent 的跨会话投递**触发的 turn | 全部 `the user rejected tool "…"`，连 `read`、`Get-FileHash`、`Test-Path` 都拒 |
| 用户在本会话**直接发消息**后的 turn | 相同调用一次通过（"预授权" 后更明显） |

它的结论（自述为「证据推理而非确证」）：`approval policy = ask` 且**该 turn 没有挂上交互式审批应答者**时，策略 fail closed；用户勾选的放行只对有应答者的 turn 生效。

**这条规律最实用的推论**：跨会话协作要设计成「**能等**」——它每次被拒都把拒绝原文逐条贴回，不重试、不编数字：

> 原因与 12-10 那轮相同：跨会话投递的 turn 挂不上审批应答者，ask 策略 fail closed。`formula_apply` 本日执行次数 = **0**，故 `replaced` / `chunks` 两列我没有任何一手数字，不编。

## 5. 期间踩到的沙箱与 Windows 坑（全部有原命令佐证）

| 坑 | 现象 | 绕法 |
|---|---|---|
| 沙箱内 node 管道 spawn | `EPERM` | 不走 node 中间层，直接用 `uv run` 跑底层 Python |
| 写 `$KB_STORE` | `os error 5` | 一次性 `danger-full-access` 提权重试同一条命令 |
| `ReadAllBytes` 读 sqlite | 被 Cherry 进程占用 | 改 `FileShare.ReadWrite` 共享读（与 `server.js` 取 key 同款） |
| `& exe args` + 重定向 | **静默空操作**（输出文件 0 字节、耗时 0） | 改 `Start-Process -Wait` + 文件重定向 |
| 后台子进程 | 继承不到提权，读 `$PAPER_LIB` 全被拒 | 提权进程内**同进程执行** |
| `.ps1` 执行策略 | 被拦 | `Set-ExecutionPolicy -Scope Process Bypass` |
| Windows PowerShell 5.1 读 UTF-8 无 BOM | `$PAPER_LIB` 变乱码路径 | 重存为带 BOM |
| 取 node 的 stdout | 拿不到 | `System.Diagnostics.ProcessStartInfo` 重定向 |

## 6. 一次真实的并发写冲突（跨会话）

`formula` 生产产物 `$KB_STORE\formulas\7d57d54c4e6ea0c6.json` 在 00:03:02 被**另一个会话**覆盖：新文件带 `ops` / `words` 字段（`1550be71` 工作区版的 `formula_restore.py` 特征），inline 从 14 降到 3、`vlm_ok=0`（全缓存）。

它的处置是标准做法，值得抄：

1. 先取证（比对 mtime/长度/字段特征，读 `$MCP_DIR\formula-curator\formula_restore.py` 的 `JUNK_STAMP`）；
2. **不打文件仗**——判定两边改动正交（对方改 Python 抽取逻辑，自己改 `server.js` 传输层），可以共存；
3. `session_send` 通报对方，写明改了哪两个文件、备份在哪、结论是什么；
4. 记入 `JOURNAL`，并在下一轮先对 sha 再跑（`58A1121950685810` 一致才开跑）。

## 7. 交付物

| 类型 | 路径 | 说明 |
|---|---|---|
| 代码补丁 | `$MCP_DIR\figure-curator\server.js` | `spawnSync`→异步 `spawn`；新增 `lastJson()` 只解析 stdout |
| 代码补丁 | `$MCP_DIR\formula-curator\server.js` | 同上 + 去掉 `--offline` |
| 代码补丁 | `$MCP_DIR\formula-curator\formula_apply.py` | `pat.subn` 模板替换 → lambda 替换，修 `bad escape \q` |
| 备份 | `$MCP_DIR\{figure,formula}-curator\server.js.bak-20261211-0012` | 回滚点 |
| 账本 | `$KB_STORE\figure_state.json` | 此前**从未存在**，本次补建（`processOne` 一次都没成功过） |
| 产物 | `$KB_STORE\derived\<paper>.figures.md` | 3 图四要素（图注/正文引用/图像内容/路径）由占位符补齐 |
| 产物 | `$KB_STORE\formulas\<doc_id>[.d].json` | 8 篇 D 集公式，含 `merged`/`dropped_low_value` |
| 记忆 | 该 Agent 的 `FACT.md` / `JOURNAL.jsonl` | 路径、提权规则、超时根因、并发冲突处置全部固化 |

## 8. 它做得好与不够好的地方

**好**：
- 超时后**先查副作用再决定是否重试**，两次都查证「无副作用」才动手；
- 从不编数字。拿不到一手数据就明说「本轮 0 篇跑成」并贴 4 条报错原文；
- 自己犯的错当场纠正（12-11 00:34 撤销 `z^{-2}/5` 的错误判定，因为与用户 12-10 的字号核对结论冲突）；
- 数字对得上时反而更警惕，去证伪「零公式」。

**不够**：
- 有一次把隔离验证目录 `vstore` 整棵树 dump 进上下文（自认失误）；
- `figure_state.json` 缺失说明**此前所有 `figure_process` 都没成功过**，账本机制形同虚设，直到补建才自洽；
- 修 `server.js` 时未先与对方确认 `$PATH` 是否会被对方同步覆盖，导致后续要先对 sha 才能跑（事后补救正确，事前可避免）。
