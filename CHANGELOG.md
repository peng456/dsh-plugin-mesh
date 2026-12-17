# Changelog

## 0.5.118

**按 app 画像定制 mesh 交互（8 个 agent 身份的能力审计 + 落地）**

- 新增 `lib/node/agent-profiles.mjs`：8 个 kind（claude-code / codex / copilot / opencode /
  cursor / antigravity / workbuddy / gemini）的能力画像（MCP 协商、会话、定时、政策、限制、证据）。
  `initialize.instructions` 追加「本 app 的适配画像」；`tools/list` 的描述按 kind 补一句提示
  （CC 的 claim 投递、Codex 的 Automations / 60s 等）。
- 新增 3 个 MCP 工具（原 11 个不变，共 14 个）：
  - `mesh_profile`：身份/tier + 客户端 MCP 能力协商结果 + 本 app 能力/限制/证据；
  - `mesh_sessions`：按 thread / fromSessionId / toSessionId 归并的会话列表 + 本机 agent 的
    sessionId 绑定 + 新建/续接/回执的用法；
  - `mesh_tasks`：最近入站/出站任务记录（同 DSH 面板任务历史）。
- `mesh_run` 新增 `new_session`、`no_wake`、`timeout_ms`、`confirm`：
  - `confirm:true` 走 MCP **elicitation**（客户端声明了 elicitation 才弹表单；没声明返回
    `needsConfirmation`，让模型回到对话里问用户）；decline 则**不发送**。
  - 请求带 `_meta.progressToken` 时，`mesh_run` / `mesh_wait` / `mesh_inbox_wait` 发
    `notifications/progress`（单调递增），客户端支持就能显示流式进度。
  - `newSession` 真正透传进 task；`mesh_inbox_claim/wait` 返回补 `fromAgent/thread/receivedAt`。
- **协议结果补全（修 OpenCode 实测 bug）**：`prompts/list` 与 `resources/templates/list`
  缺 `ttlMs`、`cacheScope` 导致 OpenCode 校验失败；现在所有 list 结果都是
  2026-07-28 形状（`resultType` + `ttlMs` + `cacheScope`）。serverInfo 版本改为读
  package.json（原来写死 0.5.27）。
- `mesh_schedule` prompt 按 kind 定制（CC 保留原专用文案；其它 app 用本 app 的会话/定时能力）。
- **桥接/daemon 模式工作台补齐**：daemon-node 之前没传 `onWorkbench`，`mesh://workbench`
  在桥接下是空的；现在返回 self/peers/localAgents/inbound/outbound，并给任务记录补
  `thread/fromSessionId/toSessionId/fromAgent`；`/mesh/v1/tasks` 也返回 outbound。
- **shim 断线重连**：daemon 断开不再 `process.exit(0)`（宿主会看到 MCP 挂掉）——指数退避
  重连 40 次/重新拉起 daemon，断线期间 stdin 行排队、重连后按序重发；仍失败才落回
  `--upstream` 直连。
- 新增自测 `selftest:agentprofiles`；`e2e:agents` 增加「适配层」（profile/instructions/新工具/
  列表元数据）与「交互协商」（progress、elicitation decline）用例。
- 文档：新增 `docs/AGENT-MCP-CAPABILITY-MATRIX.md`（能力矩阵 + 缺口清单 + 远程面板/web GUI
  评估 + 实测）；`docs/AGENT-MCP.md` 同步 14 工具与画像说明；`llms.txt` 同步。

## 0.5.117

- **接入 WorkBuddy（腾讯桌面端 5.13.1）**：`~/.workbuddy/mcp.json` `mcpServers.mesh`
  （kind `workbuddy` / `WorkBuddy_desktop`，连接器里信任一次）→ 面板出现 `workbuddy:desktop`
- setup 脚本 / e2e / presence 名单 / 文档同步 WorkBuddy；`docs/AGENT-MCP.md` 补
  ELECTRON_RUN_AS_NODE 坑、CUA always 权限 id 算法、Grok Build(Cursor)/WorkBuddy/Antigravity 排查

## 0.5.116

- daemon 每 10s 清理 60s 没心跳的陈旧 agent（`pruneAgentCache`）：关掉的会话/换身份前的
  `:cli` 旧条目不再在面板/`mesh_peers` 里残留成「离线」

## 0.5.115

- **桌面端优先的 agent 身份**：桌面 app 与 CLI 共用一份 MCP 配置时，`MESH_AGENT_TYPE` 改成
  桌面面 —— `CC_desktop_code`（Claude.app 仍由 entrypoint 判）、`Codex_desktop`（ChatGPT.app=Codex
  桌面）、`Copilot_desktop`、`OpenCode_desktop`、`Cursor_desktop`、`Antigravity_desktop`；
  `Gemini_cli` 只有 CLI。存在感守护进程名单同步改，DSH 面板显示的是桌面 app 的 agent
- e2e 用例按 env 推导期望 agentId（带下划线的 surface 也能算对）

## 0.5.114

- **桌面端 agent 持久在线**：插件启动时为 `mesh/agent-apps.json` 里的每个已接入 app 拉起常驻
  `mcp-daemon`（`lib/node/app-presence.mjs`，30s 看门狗；mcp-core 每 5s 心跳），
  DSH Mesh 面板里 claude-code/codex/copilot/opencode/gemini/cursor/antigravity 的 agent 不再
  因"没开会话"掉线；应用真开会话时 shim 连同一个 socket，身份一致不重复
- **面板/工具读 daemon 的实时 agent 列表**：桥接模式下 `state().localAgents` 与 `mesh_peers`
  优先取 remote-discovery 的 `self.agents`（修了 remote-discovery 把 agents map 成字符串的 bug）
- 自测 `e2e:agents` 新增「在线存在感」用例；setup 脚本写 `agent-apps.json`

## 0.5.113

- 新增端到端测试 `scripts/e2e-agent-messaging.mjs`（`npm run e2e:agents`）：
  1) 配置层：7 个应用各自配置里的 mesh 条目（kind/env）；
  2) 协议层：按各应用**自己的配置**启动 mcp-server → initialize / tools/list（11 个工具）/
     mesh_peers / 注册到 daemon；
  3) 消息层：7 个 agent 两两互发（A 派发 → B claim → B answers 回执 → A 收到），42 个有向对全过
- `docs/AGENT-MCP.md` 补测试说明

## 0.5.112

- **mesh MCP 接入全部可接的本地 agent**（`scripts/setup-agent-mcp.mjs`，`npm run setup:agents`，幂等+备份）：
  Claude Code、Codex CLI、GitHub Copilot CLI、OpenCode、Gemini CLI、Cursor、Antigravity
- mcp-core 适配多 kind：surface 取 `MESH_AGENT_TYPE` 首个下划线后的部分（不再只认 CC/Codex 前缀）；
  agentType/label 按 kind 生成（OpenCode_cli / Gemini_cli / Copilot_cli …）；tier 说明按 kind 区分
  （非 CC 用通用收件箱说明，不再冒充 CC_cli）
- 新增 `docs/AGENT-MCP.md`（各应用配置位置/验证命令/限制）
- 未直接接：ChatGPT.app（只支持远程 MCP）、GitHub Copilot.app（未找到本机配置入口）
- **mcp-daemon 版本握手**：shim 的 hello 带版本，daemon 回 `version`；不一致就杀掉旧 daemon 重拉
  （长期运行的 mcp-daemon 之前会一直用旧代码：新工具/新说明在会话里看不到）

## 0.5.111

- **daemon 发现表变化实时推到 DSH**：复用已有双向长连接，daemon 在 discovery change 时
  广播 `{type:"peers-changed"}`（150ms 防抖），插件 remote-discovery 立刻 `refreshNow()`；
  之前只能等 2 秒轮询窗口
- `mesh_peers` 在桥接模式下调用时先向 daemon 拉一次最新快照（调用那一刻的 daemon 内存态），
  不再依赖上一轮缓存
- 自测：peers-changed 推送（假对端触发发现变化）、推送延迟、watchdog 重建全过

## 0.5.110

- 修**自动网段与手动网段互相挤占**：按 netmask 展开后本机 /22 占满 1022 个地址，
  limit 1024 让手动指定的 /24 只剩 2 个（扫描结果其实是本机网段）
  - 手动指定网段（UI "扫描网段" / `POST /mesh/v1/scan {range}` / `mesh_scan({range})`）
    现在**只扫该网段**；
  - 自动扫描按真实掩码；配置里 `scanRanges` 仍作为"额外网段"与本机网段并存（limit 2048）
- 新增 `_selftest-scan`（4 条）覆盖地址生成

## 0.5.109

- **扫描按真实掩码枚举网段**：之前写死同 /24，本机在 /22（如 192.168.21.193/22）时
  只扫 192.168.21.x，同网段的 192.168.20.x / 22.x / 23.x 全漏（实测对端在
  192.168.22.52，自动扫描 0 命中）。现在按网卡 netmask 展开整个子网，超过 limit
  时从本机 /24 向两侧扩

## 0.5.108

- daemon 每轮扫描顺手重探手动对端（跨网/SSH 转发/VPN 口不会广播回来，不重探 TTL
  一过就掉线 → 派发不可寻址）；扫描/手动对端本来就归 daemon 拥有，插件/面板/MCP 只是调用方

## 0.5.107

- 扫描网段 / 手动对端进入 **MCP server（CC 侧）**：
  - `mesh_scan({range?})`：CIDR 网段扫描（不传=自动网段）
  - `mesh_peer_add({address})` / `mesh_peer_remove({address})`：手动对端地址，持久化
  - 走本机节点 HTTP（daemon 的 `/v1/scan`、`/v1/peer`），带配对码
- DSH agent 工具同步：`mesh_scan` 带 `range`（桥接模式转 daemon），新增
  `mesh_peer_add` / `mesh_peer_remove`（桥接模式转 daemon，普通模式写插件状态）
- 修 `_selftest-uds` 的 hook 用例（cli 面现在要 busy 标记才 arm）；route-policy 覆盖检查
  不再把 daemon 路由字面量算成插件路由

## 0.5.106

- 主页 **agent 栏加「＋」**：展开后可手动填对端地址（ip:port）并立即探测登记
- 主页 **概览卡片加「扫描网段」入口**：输入 CIDR（或从 config.scanRanges 选），点「按网段扫描」；
  上次选择保存在 localStorage
- 桥接模式下这两个入口走 `/mesh/api/scan` / `/mesh/api/peers/manual`（自动转给 daemon）

## 0.5.105

- 面板「手动对端」区域加**网段扫描**输入（CIDR，留空=自动网段）；`/mesh/api/scan` 支持
  `{range}`，普通模式 `runScan` 也按指定网段枚举地址
- 修复 daemon 手动对端持久化（缺 `writeFileSync` import，写入静默失败）

## 0.5.103

- 手动对端持久化改用 daemon 自己的 `mesh/daemon-manual-peers.json`：之前写插件也在写的
  `state.json.manualPeers`，会被插件的 saveState 立刻覆盖（实测写完就没了）；面板的
  `manualPeers` 在桥接模式下合并展示这份文件

## 0.5.102

- **手动选择网段扫描 + 手动填对端地址**：
  - daemon 新增 `POST /mesh/v1/scan {range?}`（CIDR 如 `192.168.1.0/24`，留空扫自动网段）
  - daemon 新增 `POST /mesh/v1/peer {address}` / `POST /mesh/v1/peer/remove {address}`，写
    `state.json.manualPeers` 持久化并立即探活
  - 状态页 `/mesh/v1/ui` 加「手动发现」两块：网段扫描、添加对端
  - DSH 面板原有的 `/mesh/api/scan`、`/mesh/api/peers/manual(/remove)` 在桥接模式下
    自动转给 daemon（插件不再当节点，之前这些接口会写进自己的空发现里）

## 0.5.101

- **固化 CC 侧收件箱机制**：
  - 新增 `docs/CC-WAITER.md`（hook/等待器/busy/entrypoint 规则与验证命令）
  - `claude-plugin/scheduled-tasks/mesh-inbox-poll/SKILL.md` 纳入仓库，
    `scripts/sync-claude-app-plugin.sh` 会同步到 `~/.claude/scheduled-tasks/`
  - `/mesh-schedule` 的 dispatch/full 提示词改成"阻塞等待 + hook arm 等待器"，不再建议 10 秒轮询
  - `surfaceAllowed()` 抽进 `hook-gate.js` 并有自测（hookgate 9 条）

## 0.5.100

- **App 内不再误起 cli 面的等待器**：hook 按 `CLAUDE_CODE_ENTRYPOINT` 分闸 ——
  桌面 App（claude-desktop*）跳过 `--surface cli`，终端 CLI 跳过 `--surface desktop_code`
  （settings.json 里两条 hook 都还在，各管各的会话）

## 0.5.99

- **hook-gate 统一按 busy 标记**：去掉 `surface=cli` 无条件 arm 的旧规则 —— 之前桌面会话
  会被 cli + desktop_code 两个 hook 各起一个后台等待器（cli 那个永远等不到消息）
- 现在哪个 surface 最近真的用过 mesh（mesh_run / mesh_inbox_wait 写 busy），才给
  它起等待器；同一会话不再重复起

## 0.5.98

- **CC 收件箱等待不再空转刷工具调用**：
  - `mesh_inbox_wait` 会写 busy 标记 → Stop/SessionStart hook 才愿意为这个会话 arm 常驻等待器
  - hook 在"空收件箱"时也会发出 arm 指令（之前要先有消息才 arm，等待器永远起不来）
  - routine 提示改为：调一次 wait，超时就结束本轮，由 hook 指示起后台 waiter（
    `mesh-wait-inbox --no-ack`），收到定向消息才唤醒会话

## 0.5.97

- 桥接心跳补上**重新 register**（每 20s 交替 ping/register）：之前只发 ping，
  daemon 里 `dsh:default` 的 lastSeen 停在注册那一刻，面板会把活着的 DSH 显示成
  "很久没见"（实测 4 小时）

## 0.5.96

- 主页 **agent list 在线优先**：agent 行按「在线 → 本机 → 机器名/agentId」排序，
  离线的 CC 不再把在线的远端 agent 挤出前 5 条

## 0.5.95

- **面板里老对端不再闪「离线 · 系统未知」**：
  - daemon 发现 TTL 120s、扫描 30s（之前 TTL 20s、扫描 60s，组播被挡时会闪离线）
  - daemon `/peers` 透传 version/os/hostname/user/transports，`remote-discovery` 保留这些字段
  - 老对端（无 agents）展示层补一个「默认 agent（旧版对端）」，panel 的 agent 视图能看到它
- bridge 的 ping 被 daemon 回 `未知消息类型：ping` → node-router 已支持 ping/pong
- 修 `warn undefined` 每 2 秒刷屏：remote-discovery 监听器按事件分类，不再无参调用 diagnostic

## 0.5.94

- **"在线但够不着"的根因修复**：心跳 TTL 只有 20s，组播被 Wi-Fi/热点挡住时对端很快
  掉线；而扫描默认 5 分钟一次，且离线投影把 host/port 清空 → 派发直接拒绝
  - daemon 扫描默认间隔改成 **60s**
  - `mesh_run` / daemon 派发：**显示离线但端点已知就照常尝试**（真实错误会带回来，
    不再以"当前离线"一带而过）；只有完全没有地址才拒
  - `@` 提及仍对离线机器不发包，但会说明"心跳过期，可 mesh_scan 重扫"
- 扫描/组播命中自身不再登记成对端（同名 anonymous 重复的最后一处来源）

## 0.5.93

- **legacy 判定按版本闸门**：字段缺失 + 明确 `< 0.5.28` 才按老协议裁剪；版本缺失/未知
  视为现代（宁可多带字段，老端会忽略）。修掉"手动对端/自建节点被误裁掉 toAgent"
- 兼容自测补齐版本矩阵（0.5.27 legacy / 0.5.28+ modern / manual modern）

## 0.5.92

- **修重名设备**：双心跳里 legacy 那份带的是旧 id，之前会被自己收下、登记成第二台
  `anonymous`；现在按 legacy id + 同 host/port 过滤自身
- **修出站裁剪回归**：只剥 `toAgent/toSessionId/fromTurnId/newSession`；保留
  `fromSessionId/originSession/workspace`，否则回执落不回原会话（实测 at-mention 回归）

## 0.5.91

- **按字段判兼容级**（`lib/compat.js`）：老对端（无 endpoints/agents，如手机端 0.5.27）
  出站自动剥掉 `toAgent/toSessionId/fromSessionId/fromTurnId/newSession/originSession/workspace`，
  只发它认识的内容/回执字段；新对端原样保留
- **入站按能力兜底**：缺 `toAgent` 默认 `dsh:default`，缺 `fromAgent` 也标为 legacy，
  不再因为字段缺失拒收
- **daemon 派发同样裁剪**；daemon 由 supervisor 拉起时默认 `--scan`（组播被挡也能扫到）
- **组播多网卡**：除默认网卡外，对本机每个 IPv4 网卡都尝试 `addMembership`
  （热点 + 有线/蜂窝并存时，手机端挂热点网段也能互相发现）

## 0.5.90

- **在线 ≠ 可派发**：`orderedEndpoints` 对老对端（只有 host/port、没有 endpoints 表）
  合成一条 lan 端点，修掉"端口通但派发报『没有任何已知通道』"（梁璐 0.5.27 那台）
- `mesh_peers` 明确标出 `可派发 / 不可寻址`，并给 `user` 缺省值（老端不报应为 `?` 而非
  `undefined`）；agents 缺失继续提示"旧版对端未上报，交给默认 agent"
- 自测：老对端记录合成端点（79 条 tsnet 自测全过）

## 0.5.89

- **兼容 0.5.27 老客户端**：daemon 默认对外提供 legacy 名片（`app:"dsh-mesh"`、v2、
  proto 不变、id 沿用升级前 manifest 的 nodeId、machine 沿用 state.json），
  新客户端用 `/health?v=2` 或 `Accept: application/vnd.dsh-mesh.v2+json` 取 daemon 形状
- **双心跳**：daemon 组播一个周期发两份名片（daemon 版 + legacy 版），老端能发现
- **legacy 派发兼容**：不带 `X-Dsh-Mesh-Proto: 2` 头且缺 agent 时默认 `dsh:default`；
  带该头才严格校验多 agent
- 新增 `GET /mesh/v1/tasks`（`{ok:true,tasks:[…]}`），老端回读可用

## 0.5.88

- 桥接模式下状态页由 daemon 提供：`/ui/data` 现在透出 `bridge`（读
  `mesh/bridge-state.json`），页面顶栏能看到「桥接 registered / register-failed / 当前步骤」
- `buildUiData` 支持 `bridge` 透传（有自测）

## 0.5.87

- **桥接模式端到端打通**：插件退化为唤醒桥，daemon 独占 45917；`dsh:default` 与
  `claude-code:desktop_code` 同时注册，任务从 daemon 推到桥并唤醒 DSH 会话
  （实测 `delivery: "pushed"`）
- **长连接全双工**：register 声明 `delivery: "push"`，daemon 主动 `deliver`，
  实测推送延迟 103–405ms；断线指数退避重连 + 补拉，20s ping 保活
- **队列是事实来源**：push 也先入 pending 并打短租约；桥在 ack 前挂掉，租约过期后
  任务回到队列（自测：推送 → 不 ack 断开 → 租约过期 → claim 仍能拿到）
- **看门狗 + 版本握手**：30s 巡检，daemon 挂了自动重建并重新注册；/health 带 pid
- daemon 写 `node.json` 清单：桥接模式下 CC/Codex/shim 靠它找到 daemon 的 UDS
- `--scan` 主动扫描、鉴权分级对齐、daemon 自带状态页

## 0.5.86

- 状态页视角切换、消息链路弹窗（节点/连线可视化）、节点本机时区
- 桥接模式：不绑 45917、不做发现，discovery 用 daemon 快照
- daemon 不存在时插件自动拉起常驻进程
