# Changelog

## 0.5.86

- 状态页支持**视角切换**：按本机 agent 过滤队列、入站、出站与概览数字（历史记录的
  空 agent 字段兜底为 `dsh:default`）
- 消息可点击查看**完整链路**，弹窗内用节点+连线画出流转脉络（发起 → 送达 → 回执 →
  回到原会话），并显示各步耗时
- 时间统一按**节点所在机器时区**显示（数据自带 `timeZone`），同时保留 UTC
- 桥接模式（daemon 当节点）插件侧收尾：不绑 45917、不组播/扫描，`discovery` 改为
  daemon 快照；**daemon 不存在时由插件自动拉起常驻进程**
- daemon-node：主动扫描（`--scan`）、鉴权分级对齐（health/hello 公开、peers 永远要
  token、task 按配对开关）、自带状态页 `/mesh/v1/ui`
