# AGENTS.md

月之暖面 Keep Mi Warm 是 Kimi Code 缓存保温与额度助手。npm 包名为 `kimi-warmside`，便携包名为 `kimi-warmside-<version>-win-x64.zip`。更名时保留原有启动入口、快捷方式及其识别标记、互斥体、诊断协议与文件名、存储键、桌面补丁标记及备份路径。

## Architecture & Key Modules

- `src/index.js`: Entry point; loads config, starts the HTTP proxy and console server on `http://127.0.0.1:18999`.
- `src/server.js`: HTTP/SSE proxy with upstream path mapping, hop-by-hop header filtering and body length recalculation (`src/proxy.js`), quota gate (HTTP 429 cutoff), and console REST API (`/api/quota`, `/api/status`, `/api/config`, `/api/forecast`, `/api/abort`, `/api/undo`, `/api/sessions/:id/extend`, `/api/sessions/:id/stop`, `/api/sessions/:id/resume`, `DELETE /api/sessions/:id`).
- `src/keepwarm.js`: Core cache keep-warm engine, eligibility rules, tiered caps, fail-safe cache expiry guard, and ROI cycle accounting.
- `src/sessions-meta.js`: Read-only scanner for Kimi Code local session logs (`<sessionsDir>\wd_*\session_*\agents\{main,agent-*}\wire.jsonl`).
- `src/quota.js`, `src/forecast.js`, `src/roi.js`: 5-hour & monthly quota polling, online NNLS per-account coefficient fitting, dynamic ETA forecasting, and dual-window ROI ledger.
- `src/ui.html`: Single-file web console read from disk on each request (edits take effect on browser refresh without restarting the proxy). Supports `?preview=1` for a local non-persistent 7.5h/8h preview card.
- `desktop-metrics/`: Kimi Code Desktop bottom input-box metrics row patch (`metrics-core.js`, `metrics-ui.js`, installer and manager in `src/desktop-metrics.js` and `src/desktop-patches.js`).
- `scripts/tray.ps1`, `scripts/tray-launch.vbs`: Windows system tray icon and floating status card.
- `scripts/install-kimi-desktop-patches.cmd`: Windows entry point for `scripts/desktop-patches.cjs` and `src/desktop-patches.js` (transactional manager).

## Release verification

- Windows 便携版只交付一个 ZIP。日常入口为根目录的 `托盘启动保温代理.vbs`，验证隐藏启动、打开控制台、重启、退出及子进程归属。仅在排障时使用 `runtime\node.exe src\index.js`。底部指标与小鲸鱼 Kimi 专版随包提供，按需分别安装。核对包内根目录的 `LICENSE`、Node.js 的 `runtime/LICENSE.txt` 和挂件的 `whale-quota/LICENSE`，确认三份许可证与各自源文件逐字节一致。素材来源见 `ASSETS.md` 和 `whale-quota/PROVENANCE.upstream.md`。

- Verify ordinary forwarding and heartbeats separately against a loopback mock. Preserve a missing Content-Type, client identity and query. Skip ambiguous bodies. Test restart, missing attribution, changed credentials or destination, untrusted usage and the local cache time limit. Keep the risk text aligned with README.md.
- Check DIAGNOSTICS.md and the exported JSON against synthetic secrets. Permit only predefined structured fields. Keep complete local state, bodies, paths, keys and raw errors out of reports, packages and issue trackers. Require loopback and same-origin checks on the export route.
- Run the full suite on a new isolated source copy with temporary home, configuration, sessions, resources and data. Never inspect real sessions or use production endpoints for release tests.

## Core Product Invariants

- **Keep-warm eligibility**: By default, match model names (`k3.1-*`, `k3.2-*`, `kimi-*`, `moonshot-*`) and require a prefix of at least 8,000 tokens. Manual promotion waives only the prefix minimum. Every 20 minutes by default, replay eligible requests with applicable output limits set to 1, existing streaming disabled and `stream_options` removed (`src/json-edit.js`). Cache hits are not guaranteed. A first low hit may already incur full input charges.
- **Tiered caps**: Idle sessions cap at 4h; sessions with an actively running background subagent (`wire.jsonl` mid-turn, excluding `turn.ended`, `prompt.completed`, `prompt.aborted`, and trailing housekeeping events) or waiting on a 5h quota gate cap at 8h; manual `持续续期` extends up to the half-cold-rebuild budget ceiling.
- **Cache expiry & miss breaker**: If `now - lastWarmAt > 30 min` (on startup restore or tick), stop immediately as `cache_expired` without sending another heartbeat. A single low-hit heartbeat (`< 50%`) continues warming; two consecutive misses or missing `usage` stop warming as `cache_miss`.
- **Cycle reset & manual resume**: Every new real message resets session keep-warm `cost` and `heartbeats` to `0`. Manual stops remain resumable (`POST /api/sessions/:id/resume`) while within the 30-minute cache window.
- **本机历史预测** 以凭据不可逆摘要隔离账号。切换后清理在途轮询、读数和活动采样，禁用身份不明的历史。5 小时、月总和月 Coding 各自校准，容量或时长变化后重新学习。禁止将固定套餐、单价、窗口倍率或其他用户的参数作为预测和偏差提示的依据。保温收益保留实测 token 和周期，缺少可识别的本机系数时返回空值。
- **偏差提示** 使用待检区间开始前已完成的有效历史。至少 6 个同池有效区间，待估的每类模型用量至少有 3 个样本且能由历史识别。排除未知模型、未归属用量、跨重置、超 30 分钟和精度不足的区间。默认连续 3 个相邻区间同向偏差超过 25% 且超过读数与拟合误差时提示。提示仅描述本机实测和预测的偏离。
- **5h quota cutoff**: Default cutoff is `90%` (blocks main requests with Kimi-style 429 while preserving remaining quota for keep-warm heartbeats until hard stop).
- **Desktop metrics (`desktop-metrics/`)**: Full Simplified Chinese UI; hidden on welcome/empty chat; per-session isolated; TPS measures model generation spans only (excluding TTFT and tool execution time, excluding `tool_call` `output` deltas); retains last measured TTFT/TPS while next step streams before `usage` arrives. Thresholds: cache hit `< 55%` red / `< 85%` orange; TTFT `> 10s` red / `> 5s` orange; TPS `< 15` red / `< 50` orange; context remaining `<= 70K` or `<= 15%` red, `<= 85K` or `<= 20%` orange (whichever comes first).
- **Console UI**: Default accent is Kimi blue `#00A1FF` with all 8 official Kimi brand accent presets; progress bars use track-anchored `100cqi` `>80%` red-orange gradient and pure-CSS leftward-drifting bubbles; session cards patch DOM in place so transitions never cut off during polling.

## Development & Verification

- **Run all tests**: `npm test` (Node built-in test runner: `node --test tests/*.test.cjs`).
- **Live proxy**: Runs via `node src/index.js` on port `18999`. Changes to `src/ui.html` apply on browser refresh; backend `src/*.js` changes require restarting the running Node process.
- **Desktop patches**: Close Kimi Code Desktop completely before running `scripts\install-kimi-desktop-patches.cmd` (supports `--status`, `--restore`, `--no-pause`).
- **托盘补丁恢复** 由 `scripts/tray.ps1` 隐藏调用 `scripts/desktop-recovery.cjs`，启动后首次检查，随后每 5 分钟检查一次。按启用记录分项提示，状态变化时提醒，同一次运行至少间隔 30 分钟。首次缺少记录时允许手动选装，联合管理器主动卸载后排除该项。仅用户点击才可恢复，客户端运行时提示从 Kimi Code 托盘完全退出。禁止强制关闭客户端或后台提权。仅默认受信目标权限不足时允许一次 UAC，取消后等待用户重新选择。安装成功后复查文件，另行确认界面。快捷恢复的授权重试和复查均保留 `--wanted`，写入前在渲染目录锁内复核启用记录，等待授权期间主动卸载任一选中组件即停止整次恢复。自定义数据目录支持普通恢复，需提权时使用明确选项和安装器。托盘脚本修改在下次启动时生效。隔离测试见 `tests/tray-recovery.test.cjs` 和 `tests/desktop-patches.test.cjs`。
- **Persistence**: Per-account ROI is embedded in `data/state.json`. Keep `data/profiles/<digest>/fit.json` and any legacy `data/fit.json` or `data/roi.json` without assigning unscoped history to a user. Preserve `data/` when relocating the repository.

## 双仓职责与桌面回归

- 本仓维护保温代理、额度只读接口、控制台、托盘、桌面指标及联合安装管理器。配置接入见 `src/setup.js`，状态恢复见 `src/persist.js`。挂件、皮肤、气泡、多平台额度和网页用户脚本在独立的 `whale-quota` 仓维护，禁止复制整仓源码或手改该仓生成物。
- 桌面安装、更新、查询和分项卸载优先使用 `scripts/install-kimi-desktop-patches.cmd`。检查 `KIMI_CODE_RESOURCES`、`WHALE_QUOTA_DIR` 以及改目录后的旧入口。管理器只消费 Kimi 专版脚本和清单，核对目标、版本、长度和 SHA-256。保留两种组件的旧标记、备份和用户配置。缺失构建、冲突标记或不支持的页面必须明确报错。
- 同一目标每次只允许一个写入者。修改前记录页面和相关文件，暂存校验后再替换，回读验证，失败则逆序恢复。卸载仅移除所选组件，保护宿主更新和第三方改动。保留与当前页面不一致的旧备份，不从历史整页覆盖。
- 额度协议区分 5 小时、月总、月 Coding、单位、来源、更新时间和缺失状态。端口按实际配置核对。保温代理和调试端口仅用于本机，禁止向远端公开控制台、调试接口、会话、私有路径或凭据。扩展远控时先核查身份、每个会话的授权、断线重连去重和回退。
- 在隔离副本运行 `npm test`，报告发现、通过、失败和跳过数。会话测试通过 `getConfig` 指向临时目录，先核实发现的代理数，再检查结束、中止、尾随元数据、8 小时边界、10 秒缓存和 15 分钟回退。禁止扫描真实会话。
- 安装回归见 `tests/desktop-patches.test.cjs`。用临时 renderer 覆盖中文空格路径、两种顺序、重装、升级、宿主换页、独立卸载、缺件、异常回滚和重复恢复。跨仓变更再用真实构建产物在临时目录检查。真实桌面安装、提权、账号、重启和手机操作须经授权，按文件、接口和界面分别报告结果。日志及提交排除原始凭据、会话和私人目录。功能修复与更名迁移分开处理。

## 维护与验收

- 日常运行和回归测试以当前开发目录的源码为准。此前的便携试用包是构建当时的旧快照，后续源码、补丁、文档与测试可能已经变化。即使版本号相同，也应分别核对构建来源、内容和校验值。公开发布时再从确认过的源码制作便携 ZIP。
- 登录启动开关位于 `scripts/tray.ps1`，仅由用户点击后写入当前用户启动文件夹。以 `Kimi KeepWarm.lnk` 的标识、目标、参数和工作目录判断归属，指向根目录的 `托盘启动保温代理.vbs`。不覆盖其他有效副本或同名外来文件。旧路径不可用时仅在用户确认后替换。`tests/tray-signin.test.cjs` 在临时目录验证真实快捷方式和托盘菜单，禁止测试写入实际启动目录。
- 确认运行状态时，先核对实际配置的端口及监听进程、托盘与代理的父子关系，再对照启动时间和最近代码改动。后端和托盘改动在重新启动对应进程后生效。已配置本机服务商不代表默认模型使用它，也不能证明代理正在运行。全局停止保温只暂停当前和未来的心跳，普通转发和额度保护仍生效。修改这段逻辑时一起检查 `src/keepwarm.js`、`src/persist.js`、`src/server.js` 和控制台，覆盖无会话时停止、重启、恢复、迟到响应及连点事件归并。
- 配置和会话目录的解析见 `src/setup.js`、`src/sessions-meta.js` 和 `tests/kimi-home.test.cjs`。核对显式配置、环境变量、`KIMI_CODE_HOME` 和默认目录的查找顺序。指定目录缺失时不得跨账号回退。迁移时保留本机的 `config.local.json` 和 `data/`，不得提交或打包。
- `quotaHardStopPercent` 默认值为 97，核对 `config.json`、`src/index.js` 和 `src/forecast.js` 的回退值。心跳暂停判定集中在 `src/quota.js`。5 小时、月总或月 Coding 额度达到暂停线，月总或月 Coding 额度用尽，或检测到加油包、top-up、addon、overage、extra、credit 等额外付费额度已使用或超额标记为真时暂停心跳。区分已使用和仅有余额。核对事件、`/api/status`、`/api/quota` 和控制台的 `hardStopped`、`hardStopKind`（`5h`、`month_total`、`month_code`、`extra`、`missing_5h`）及中文 `hardStopReason`，回归见 `tests/quota-guard.test.cjs`。
- 客户端更新后，先用联合管理器的 `--status` 只读复查两个组件。分开记录文件状态、接口响应和界面显示。处理冲突前先核对当前页面与标记，保留用户改动。恢复前核对已启用项、客户端退出状态和用户授权。托盘悬浮、隐藏启动及恢复测试见 `tests/tray-launch.test.cjs` 和 `tests/tray-recovery.test.cjs`。
- 本仓 `README.md`、`scripts/portable-readme.md` 和 `whale-quota/README.md` 均有七节免责声明。修改时同步核对非官方关系、额度与计费、本地数据与凭据、桌面补丁、第三方与上游素材、可用性与效果、其他条款。保留额外费用风险、诊断导出前后检查、AI 生成素材与厂商无关联、下架与替换渠道、展示版本与适用范围等说明。按各文档实际用途调整链接，便携说明保持 CRLF。展示截图归属见 `ASSETS.md`。Tower 案例需保留样本范围、全部心跳成本和自然保留时间假设，区分月总百分点、5 小时窗口和 API 等值。
- 在临时目录中用当前源码副本运行 `npm test` 和 `python -B tests/test_portable.py`，分别记录通过、失败、取消及跳过数。便携测试使用离线模拟文件，不能据此判断已有 ZIP 或本机实例与源码一致。每次验收以当次检查为准，交接记录只作历史参考。
