# Changelog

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
