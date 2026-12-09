# Token Monitor

[English](./README.md) | **简体中文**

专为 **Orca** 右侧栏打造的多智能体 Token 与生成速率监控面板。

聚焦当前工作区，直观呈现每一次生成的真实速度与 Token 去向：实时输出速率（`tok/s`）、面积真实的请求速率图、统一口径的 Token 拆解、上下文占用比例、按智能体与子任务归因的用量明细，以及工作区会话列表。

插件直接以只读方式增量解析本机智能体日志，**面板关闭时零后台开销**。

---

## 核心特点

- **一眼看清速度与成本**：实时展示输出吞吐（`LIVE` / `LAST TURN` / `IDLE`）、单步峰值、上下文占用与缓存命中率，点击任意会话即可切换观察范围，并支持一键复制 Markdown 摘要。
- **面积真实的请求速率图**：每个柱块宽度代表耗时、高度代表速率（`tok/s`）、面积即本次实际输出的 Token 数。支持鼠标悬停或键盘 `←` / `→` 逐笔检视，也可点击单个智能体高亮其对应请求。
- **多智能体统一口径与子任务归因**：原生增量解析 **Claude Code**、**Codex** 与 **Antigravity** 本地日志，自动去重并准确拆分新输入、缓存读取、缓存写入、输出与思考 Token，将子代理（Subagent）消耗自动归并至父级智能体；同时兼容 OpenCode、Cursor、Copilot、Grok、Kimi、Qwen、Gemini CLI 等由 Orca 上报汇总的智能体。
- **全工作区类型支持**：原生适配 Git worktree、本地文件夹项目（自动经 worker 安全解析，不向面板暴露本地路径）以及远程 SSH / Runtime 工作区（自动降级展示 Orca 汇总用量）。
- **零闲置开销，关窗即停**：不注册常驻后台事件与状态栏项。面板关闭或隐藏满 60 秒即释放租约、停掉全部定时器、保存断点并关闭文件句柄，由 Orca 自动回收后台进程；再次打开时直接从本地缓存秒出首屏。
- **极致轻量的原生性能**：字节级针式扫描器在百兆日志上可达 **2.1–4.7 GB/s** 热读取速率；文件未变动时仅执行一次 `fstat`（零字节读取）；冷打开 100 MB 日志毫秒级呈现实时速率，后台分片补算不阻塞交互，插件 JS 堆常驻低于 4 MB。
- **严守隐私与只读边界**：零网络请求、零子进程派生；仅只读访问指定智能体日志根目录并通过物理路径校验防越界；**对话正文永不离开解析器**，快照与断点仅保留数字、模型名、时间戳与会话标识。

---

## 安装

### 通过 Orca CLI 安装

```sh
orca plugin install ccyet/orca-token-monitor
```

### 通过 Orca 客户端安装

打开 **Settings → Plugins → Add plugin → From a Git URL…**，粘贴：

```text
https://github.com/ccyet/orca-token-monitor#v0.2.0
```

确认所需权限后启用即可。收录完成后亦可直接在 Orca 插件市场搜索 **Token Monitor** 安装（收录状态页：<https://orca.dev/plugins/ccyet/orca-token-monitor>）。

> 需要 **Orca 1.4.259 或更高版本**（`history:read` 引入于 1.4.259；`agents.list({ workspaceId })` 使用 Host API 1.10）。

### 本地开发

```sh
orca plugin types .        # 生成 .orca/types 类型声明
orca plugin validate .     # 离线校验清单与权限
orca plugin test .         # 运行全部测试
orca plugin dev load .     # 加载开发目录并按提示确认指纹
```

---

## 面板内容一览

| 区域 | 展示内容与交互 |
| :-- | :-- |
| 顶部栏 | 会话切换（`全部会话` 或单个会话）、运行中智能体计数、缓存首屏提示（`未刷新`）、字号预设（`A-` / `A` / `A+`）以及 `复制`（导出 Markdown 摘要） |
| 速率与图表 | 主输出速率（`实时` / `上一轮` / `空闲`）、当前生成耗时、峰值与均值参考线、面积等比请求速率图；悬停或按 `←` / `→` 查看单次请求明细，点击主数字切换精简/详细模式 |
| 用量统计 | 输入与输出独立占比条、输出（含思考占比）、新输入、缓存读取、缓存写入、缓存命中率、总计、Codex 额度占用；若上报窗口大小则显示上下文占用进度条 |
| 按智能体 | 每个智能体一行：当前模型、速率、用量占比与子任务数；点击可高亮该智能体的图表柱块，展开可看细项与子任务流 |
| 会话列表 | 自适应窄栏（220 px）至双栏宽屏的可展开表格；点击或按 `Enter` 可直接聚焦到该会话 |

> **说明**：远程（SSH / Runtime）工作区无本地日志，仅展示 Orca 汇总用量并给出提示；尚未提供本地日志适配器的智能体仅显示 Orca 上报总用量，速率显示为 `—`，绝不根据历史总量倒推伪造速度。

---

## 统计与速率口径

### Token 统一口径

| 统一字段 | Claude Code | Codex | Antigravity |
| :-- | :-- | :-- | :-- |
| `inFresh`（新输入） | `input_tokens` | `input_tokens − cached_input_tokens` | `input_tokens` |
| `cacheRead`（缓存读取） | `cache_read_input_tokens` | `cached_input_tokens` | `cache_read_tokens` |
| `cacheWrite`（缓存写入） | `cache_creation_input_tokens` | `cache_write_input_tokens` | `0` |
| `out`（输出） | `output_tokens` | `output_tokens` | `output_tokens` |
| `think`（思考，计入 `out`） | `output_tokens_details.thinking_tokens` | `reasoning_output_tokens` | `0` |

- **Claude Code**：仅统计 `type: "assistant"` 记录，按 `message.id` 取各桶最大值做增量累加（跨分叉/续接会话同样去重）；通过前置 `api-request` 时间戳确定步骤起点，自动归并 `<session>/subagents/` 子代理日志。
- **Codex**：基于累计 `total_token_usage` 计算逐桶增量，自动跳过 `info: null` 与重复记录，遇到计数器重置时安全衔接 `last_token_usage`；通过 `parent_thread_id` 自动归并子代理 rollout。
- **Antigravity**：解析 `transcript.jsonl` 中的 `PLANNER_RESPONSE` 步骤并按 `step_index` 严格去重；受限于 1 秒时间精度，单步耗时下限取 1 秒并标记为估算值（不参与精确峰值竞争）。

### 真实事件时间速率

- **按事件时间而非读取时间计算**：冷挂载历史大文件不会出现虚假飙升。
- **实时与上一轮无缝衔接**：工作区有智能体活跃时，主数字汇总最近 10 秒跨流并发输出（多子代理并发可自然叠加）；流式生成等待期间平稳保持上一窗口速率并计时，不制造虚假衰减；全部空闲后切回最近一轮的端到端平均速率（含首字等待时间），并在后台重启后通过紧凑断点完整恢复。
- **增量尾随与分片补算一致**：挂载新文件时先从文件末尾（EOF）立即产出实时速率，历史部分以 8 MiB / 5.5 ms 为单片上限在后台平滑补齐，合并结果与全量顺序扫描完全一致。

---

## 架构概览

```text
panel.html / panel-client.ts ──plugin.request('telemetry.attach')──▶ worker.ts  （95 s 租约）
                             ──plugin.request('telemetry.select')──▶            （即时缓存快照）
                             ──plugin.request('telemetry.poke')────▶            （工作区 / 智能体变更提示）
                             ◀──panels.post('telemetry.snapshot')──             （≤ 20 次/10 s，≤ 4,096 B）
```

| 模块 | 职责 |
| :-- | :-- |
| `panel.html` / `panel-client.ts` | 跟随 Orca 主题的 HTML 面板、三轴解耦排版（UI 缩放 / 4 px 整数档字号 / 仅等宽数字继承编辑器字体）、租约保活与按工作区持久化首屏 |
| `viewmodel.ts` / `view.ts` / `dom.ts` | 纯逻辑视图模型、白名单 VNode 树（零 `innerHTML`）、原地 DOM 差异更新与高分屏 Canvas 绘图 |
| `worker.ts` / `engine.ts` | 租约管理、自适应轮询节拍（活跃 350 ms → 近期 1–2 s → 空闲 10 s → 长闲 30 s）、限流发布与工作区/会话发现 |
| `resolver.ts` / `scanner.ts` / `paths.ts` | 会话到日志文件解析、最多 16 个只读 FD 句柄池、字节级针式扫描器、物理路径隔离与断点持久化 |
| `adapters/` / `streamrates.ts` / `rates.ts` | Claude、Codex、Antigravity 适配器与三层时间桶（1 s / 100 ms / 1 ms）事件时间速率引擎 |

---

## 隐私与 I/O 约束

虽然 `trusted-worker` 运行在独立 Node 进程中，本插件在代码与单元测试（`src/core.test.ts`、`src/worker-lifecycle.test.ts`）中自我施加了更严格的约束：

- **只读与物理路径隔离**：所有目标文件、目录与 Antigravity SQLite 数据库均先经 `realpathSync` 校验段边界，仅允许以只读（`'r'`）方式打开 `~/.claude/projects`、`~/.codex/sessions` 与 Orca 用户数据目录（`ORCA_USER_DATA_PATH` 或 `~/Library/Application Support/orca`）下的内容，并在打开后核验 `(dev, ino)` 防止符号链接替换。
- **零网络、零子进程（SSH 远程主机除外，需手动开启）**：源码中严禁引入 `net`、`http`、`https`、`tls`、`dgram`、`worker_threads`；`child_process` 仅允许在 `src/peers.ts` 中使用，且只为 `sshPeers` 设置里列出的主机启动系统自带的 `ssh`（默认为空）。
- **对话正文不落盘、不出解析器**：仅提取 Token 计数、模型名与时间戳；本地文件夹工作区向面板仅传递不可逆哈希 ID（`opaque:<hex>`），不暴露本地路径。
- **不干扰宿主机数据库**：Antigravity `conversation_summaries.db` 仅在发现会话需要且 DB/`-wal` 变更时以 `readOnly: true` 与 `busy_timeout = 0` 短暂查询并立即关闭（最多每 10 秒一次），遇忙保留上次缓存；绝不读取 Orca 自用的 `orca-claude-usage.json` / `orca-codex-usage.json`。

所需权限：`workspace:read`、`agent:read`、`history:read`、`terminal:read`、`settings:own`、`storage:own`。

---

## 远程主机（SSH）

Orca 的 Host API 看不到已配对的远程 Orca 上的工作区和会话记录，所以默认只能凭终端输出估算远程 bot 的速率。配置 SSH 远程主机后，面板显示的是对方机器上的真实数据：

1. 确保在本机执行 `ssh <别名>` 能免密登录（`~/.ssh/config` 中配好 `Host` 与密钥）。插件使用 `BatchMode=yes`，不能有任何交互提示。
2. 在 Orca 的插件设置里，给 Token Monitor 的 **远程主机（SSH）** 一栏每行填一台：`<别名> [macos|windows|linux] [对方的 Orca 路径]`，例如 `apple macos`、`win windows`。

当前聚焦的工作区不在本机时，插件会依次对列出的主机执行 `ssh -T <别名>`。远端用**它自己的 Orca 程序当作 Node 运行**（`ELECTRON_RUN_AS_NODE=1`），引导脚本从 stdin 接收采集器源码（`src/peer-agent.ts` 及其依赖，带哈希）并写入 `<tmp>/token-monitor-peer/<hash>`，因此对方无需安装任何东西。采集器通过对方 Orca 的记录（只读打开 `profile-state.db` 与 `agent-session-domain.db`）找到该工作区，跑同一个统计引擎，以 JSON 行实时回传快照。面板标题显示为“远程主机 · <别名>”。

要双向互看，两台机器都要开 SSH 服务并互相列出。Windows 需安装“OpenSSH 服务器”可选功能；管理员账户的公钥放在 `%ProgramData%\ssh\administrators_authorized_keys`。

---

## 性能实测（Apple M2 · Orca 1.4.298）

| 指标 | 设计目标 | 实测结果（`node scripts/bench.mjs`） |
| :-- | :-- | :-- |
| 面板关闭 | 立即 0 定时器 / 0 句柄，5 分钟后进程回收 | 租约中止后 `0 / 0`，`deactivate()` 后 0 定时器 |
| 未变动文件轮询 | 单次 `fstat`，0 字节读取 | 0 字节 |
| 针式扫描吞吐 | ≥ 1 GB/s（混合长行热读） | 2.1–4.7 GB/s |
| 单片历史补算 | ≤ 8 ms | 双上限 8 MiB / 5.5 ms，最坏 5.60 ms |
| 冷挂载 100 MB 日志 | 实时速率立即可见，精确总量 ≤ 250 ms | 挂载 ≤ 1.4 ms，30–66 ms 完成校验 |
| 快照构建耗时 | ≤ 0.2 ms | p95 0.026–0.069 ms（16 流 × 2,000 步约 0.08–0.10 ms） |
| 单次快照大小与频次 | ≤ 4,096 B，任意 10 秒内 ≤ 20 次 | 按实际序列化字节硬限流 |
| 插件 JS 堆增量 | ≤ 4 MB | GC 后 +1.2–1.9 MB（16 并发流峰稳 +3.1 MB） |

---

## 环境说明

- Orca 仅向 worker 传入 `HOME` 与 `ORCA_USER_DATA_PATH`；如为智能体自定义了 `CLAUDE_CONFIG_DIR` 或 `CODEX_HOME`，当前版本暂无法定位其自定义目录。
- Claude 项目目录名会将所有非 ASCII 字符替换为 `-`（如中文目录可能发生路径名碰撞）；插件优先按会话 ID 定位，目录扫描结果会再核对首行 `cwd` 以确保归属准确。
- 许可证：MIT（详见 [LICENSE](./LICENSE)）。
