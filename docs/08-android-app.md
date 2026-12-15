# 08 · 安卓横屏大字滚动 App（/spec 驱动，深度版）

> 会话：`24237a6d-976f-4608-9933-e6fb46d48e29`｜2026-10-11 19:20 → 10-13 16:28
> 30 回合 / 33 条用户消息 / 23 次审批放行 / 15 处错误｜`edit` 89、`write` 54、`pwsh` 14
> 模型：`deepseek-flash`、`silicon:DeepSeek-V4-Flash`
> 口径：基于逐回合摘要（用户原话 + 助手要点 + 错误原文 + 工具计数）；工具参数被截断，故不写逐字命令。

## 0. 一句话结论

一次**完整的 `/spec` 驱动开发闭环**：4 个特征词的需求 → `spec.md` + `tasks.md` → 装工具链 → 工程骨架 → 核心引擎 → 设置页 → 真机反馈 → 两轮修复（v1.1 → v1.1.1）。
最值钱的不是代码，而是三个「先分类、再动手」的时刻：编译错（类型）→ 测试错（先分断言/实现）→ 真机错（先找根因，`Int.MAX_VALUE` 溢出）。

## 1. 需求是怎么被钉死的（spec-first）

| 步骤 | 产物 |
|---|---|
| 原始需求只有 4 个特征词：横屏 / 滚动 / 大字体 / 轻量 | 助手没有直接写代码 |
| 忠实转写为 `spec.md` v0.1 | 9 个待确认问题 **Q1–Q8** 全部标 `[待确认]`，不擅自定稿 |
| `tasks.md` | 15 个任务、4 个里程碑（Phase 0–3），每个任务带「可验证的完成标准」 |
| 技术默认建议 | Kotlin + 原生 View、**零第三方依赖**、APK ≤ 2MB、`minSdk 26` |
| 用户确认 Q1 | **三种滚动形式（A 跑马灯 / B 纵向滚动 / C 分页翻屏）都要，且设置里可切换** |
| 用户「其余按默认建议确认」 | spec v1.0 定稿 |

**可复用**：需求只有四五个词时，把歧义写成编号问题（Q1…Q8）请用户勾选，比让模型猜强；
`spec.md` 里每个功能带验收标准（AC），后面所有修复都挂在 AC 上，不会越修越飘。

## 2. 工具链：Cherry 装得上、沙箱里跑不了

| 事实 | 细节 |
|---|---|
| 用 Cherry 受管 CLI 装了 JDK 27.0.0 + Gradle 9.8.1 | 落在 `$CHERRY_DATA\Toolchain\mise\shims` |
| **但会话沙箱内无法执行工具链二进制** | 助手明确写：「`java`/`gradle` 在会话内调用始终被拒（升级最高权限后依然如此），这是硬性边界」 |
| Android SDK 缺 | `ANDROID_HOME` 为空，cmdline-tools 下有 `platform-tools/platforms/build-tools` 缺失 |
| 版本组合 | AGP 9.0.1 ↔ Gradle 9.8.1 ↔ JDK 27；`compileSdk/targetSdk 36`；AGP 9 内置 Kotlin（**不需要 kotlin-android 插件**） |

**踩坑**：`cmdline-tools` 解压成了 `cmdline-tools\bin`，官方要求 `cmdline-tools\latest\bin` —— 少了 `latest` 层级，`sdkmanager` 直接报 `Could not determine SDK root`。
**踩坑**：`mise` 的 `shims\gradle.exe` 只是**转发器**，用户终端没有 `mise` 本体就会「无法将 gradle 项识别为 cmdlet」；绕法是**直接调真实安装目录**下的 `gradle.bat`。

## 3. 代码交付（按 Phase）

| Phase | 内容 |
|---|---|
| 0 | 工程骨架 11 个文件：`settings.gradle.kts`/`build.gradle.kts`/`gradle.properties`/`.gitignore`/`README.md` + `app/`（manifest 锁横屏、`allowBackup=false`） |
| 1 | **滚动引擎** `engine/ScrollEngine.kt`（三模式、与 UI 解耦）+ `TextMeasurer` 抽象（UI 用 StaticLayout、测试用桩）+ `ScrollerView.kt`（自适应字号、双副本无缝绘制、轻触暂停、分页左右滑动）+ **16 个单测** |
| 2 | `util/TextListCodec.kt`（预设列表编解码，**单遍扫描转义**避免链式 replace 陷阱）+ `data/AppSettings.kt` + `SettingsRepository`（SharedPreferences 持久化）+ 设置页 UI + 9 个往返测试 → **25 测试全绿** |
| 3 | 收尾 + APK 构建 |
| 4（v1.1） | N1 字号范围 0.5×~3.0×（上限 1000px，1920×1080 下可达 1036px > 半屏 960px）；N2 **字体导入**（系统文件选择器，零权限，拷到私有目录 + Typeface 缓存）；N3 刘海屏（`DisplayCutout`）+ 短句九宫格位置 + 字距/行距；N4 默认白底黑字 + 8 色色板 / RGB 自定义 |

## 4. 三次「先分类再动手」

### 4.1 编译错：类型不匹配（Kotlin 不允许 Int 自动转 Float）

`Canvas.translate(dx: Float, dy: Float)` 收到 `Int`（`cycle = (l.width + width).coerceAtLeast(1)`）。改两处即可，并自查其余绘制调用。

### 4.2 测试错：先分「断言错」还是「实现错」

| 轮次 | 失败数 | 判定 |
|---|---|---|
| 首轮 | 4 个断言失败 | **实现错**为主：引擎 `mode` 默认 `MARQUEE`，vertical/paging 测试没切模式；且**总页数只在推进时计算**（暂停时页码错） |
| v1.1 | 2/36 | **断言错**：`FontSizing` 低系数时基值已达下限、零视口按 MIN×系数放大 —— 是断言不符合公式语义，改断言不改实现 |
| 修完 | 36 全绿 | — |

**可复用**：同一会话里出现了两种完全相反的失败归类，说明「测试挂了先别改实现」是对的准则。

### 4.3 真机错：两轮反馈，两次挖到根因

| 反馈 | 根因 | 修法 |
|---|---|---|
| 跑马灯不动、字号放大会显示不全 | 大字号下文本被按屏宽**折行成多行平铺**，布局宽度恒等于屏宽 → 引擎判定「不超宽」→ 不滚 | 跑马灯模式**强制单行不折行**（布局宽度不设限），纵向/分页保持折行 |
| 刘海屏/挖孔屏没适配 | 之前只按 API 27+ 的 SHORT_EDGES 处理 | 改成**设置项切换**：全屏延伸 / 安全区（读 `DisplayCutout.safeInsets`，刘海区域画黑边） |
| 选了跑马灯点屏幕**白屏、无文字** | `StaticLayout` 内部宽度是 int，`maxWidth = Int.MAX_VALUE` → **溢出成负值** → 引擎测出负宽 → 判「不超宽」→ 不滚；布局异常 → 画不出来 | 布局宽度改用**文本实测宽度 + 内容区留白**；播放/暂停切换后立即 `invalidate` 消除残帧 |

## 5. 踩坑一览

| 尝试 | 失败原因（原文） | 绕法 |
|---|---|---|
| 用户终端跑 `java`/`gradle` | `无法将"java"项识别为…`；`ERROR: JAVA_HOME is not set` | 显式 `$env:JAVA_HOME` + 直接调真实安装路径（不经 mise shim） |
| 用户终端跑 `gradle wrapper` | `.\gradlew.bat 不是…` | gradle 在用户主目录跑会报 `Directory %USERPROFILE% does not contain a Gradle build` → 用 `-p <项目目录>` 或先 `cd` |
| PowerShell 变量赋值 | 两次贴出 `G="..."` / `GRADLE="..."`（漏了 `$`） | 助手改成「**完全去掉变量**，用全路径整段复制」 |
| 多文件并发编辑 | `ReplaceFileW EIO (Win32 1175)`（3 次） | 单独重做那一处、重读文件确认 |
| 记忆工具 append | `MCP error -32602: 'text' is required for append action`（6 次） | 参数名是 `text`（不是 content） |
| 编辑已改过的文件 | `old_string was not found`（4 次：`spec.md`/`strings.xml`/`activity_settings.xml`/`MainActivity.kt`） | 改前重读 |
| 安装 JDK 第二个版本 | `{"error":"Tool specification core:java is already provided by java"}` | 只能一个版本；让 JDK 27 接管 |

## 6. 可复用结论

1. **四五个词的需求先出 spec + 编号问题**，把「不擅自定稿」写进流程，后面返工少。
2. **测试挂了两分法**：先判「断言是否写错公式语义」（v1.1 那 2/36），再判实现。
3. **`Int.MAX_VALUE` 作为布局上界会溢出成负值**——`StaticLayout` 宽度要用文本实测宽度。
4. **跑马灯类控件要强制单行**，否则大字号折行后引擎永远判定「没超宽」。
5. **mise shim 是转发器**：终端没有 mise 就调不到；给用户的命令要写真实安装路径。
6. **沙箱跑不了的工具链，就让用户终端跑**；助手只负责「改代码 → 给命令 → 读用户贴回来的输出」，这条协作模式跑通了 30 回合。
7. **给用户的 PowerShell 片段别用变量**（两次漏 `$`），用全路径最稳。

## 7. 未完成

- 真机验证仍需人工（沙箱无 adb 执行权限，`no devices/emulators found`）；
- 最后一次修复（`layoutMaxWidth` + 立即重绘）已确认落档，但时间线在用户重新构建前结束，**未见最终真机确认**；
- `gradlew.bat` 未生成（绕道直接调本地 gradle）。

## 8. 数据来源

`session.jsonl.zstd` → `tools/dsh-session-extract.mjs` 还原时间线 → 逐回合摘要；统计来自 `*.stats.json`。原会话 156.8 KB，未逐行通读。
