/**
 * bridge-supervisor —— 盯着 daemon 的看门狗 + 版本握手 + 自动重注册。
 *
 * 解决的问题：
 *   · daemon 中途挂掉 → 没人再拉起（ensureDaemon 只在启动时探一次）；
 *   · 插件升级后重启 DSH，旧 daemon 还在跑旧代码 → 新插件连上旧 daemon；
 *   · daemon 被重启后，桥的注册关系丢失 → 任务没人认领。
 *
 * 做法：启动时 ensureDaemon(expectVersion) → startBridge；之后每 intervalMs 探活并
 * 读 /health.version。不在、或版本不符 → 停掉旧桥、重建 daemon、重新注册。
 *
 * 不 import 宿主，可独立测试（见 _selftest-bridge-supervisor.mjs）。
 */
import { ensureDaemon, daemonAlive, readDaemonHealth } from "./ensure-daemon.mjs";
import { startBridge } from "./bridge.mjs";

/**
 * @param {{
 *   socketPath: string, port: number, version?: string,
 *   agentId: string, stableId: string,
 *   onTask: Function, log?: Function, warn?: Function,
 *   intervalMs?: number, ensureTimeoutMs?: number,
 * }} input
 */
export function startBridgeSupervisor({
  socketPath,
  port = 45917,
  meshHome = "",
  dshHome = "",
  version = "",
  agentId,
  stableId,
  agent = {},
  onTask,
  onPeersChanged = null,
  scan = true,
  log = () => {},
  warn = () => {},
  intervalMs = 30000,
  ensureTimeoutMs = 15000,
}) {
  let bridge = null;
  let timer = null;
  let stopped = false;
  let busy = false;

  async function rebuild(reason) {
    if (busy || stopped) return false;
    busy = true;
    try {
      if (bridge) {
        try { await bridge.stop?.(); } catch { /* 旧桥可能已断 */ }
        bridge = null;
      }
      const d = await ensureDaemon({ socketPath, port, meshHome, dshHome, expectVersion: version, takeoverPort: true, scan, timeoutMs: ensureTimeoutMs, log });
      if (!d.ok) {
        warn(`守护：daemon 不可用（${d.error ?? "未知"}）`);
        return false;
      }
      bridge = await startBridge({ socketPath, agentId, stableId, agent, onTask, onPeersChanged, log });
      log(`[bridge] 已注册（${reason}${d.spawned ? "，daemon 由这里拉起" : ""}）`);
      return true;
    } catch (err) {
      warn(`守护：桥注册失败（${err?.message ?? err}）`);
      bridge = null;
      return false;
    } finally {
      busy = false;
    }
  }

  async function tick() {
    if (stopped) return;
    try {
      const alive = await daemonAlive(socketPath);
      if (!alive) {
        log("守护：daemon 不在了，重建");
        await rebuild("watchdog-缺进程");
      } else if (!bridge) {
        log("守护：daemon 已恢复但桥尚未建立，补建注册");
        await rebuild("watchdog-补建桥");
      } else {
        const h = await readDaemonHealth(port);
        if (version && h && h.version && h.version !== version) {
          log(`守护：daemon 版本 ${h.version} ≠ 插件 ${version}，重建`);
          await rebuild("watchdog-版本握手");
        } else if (h && Array.isArray(h.agents) && !h.agents.some((a) => a && a.agentId === agentId)) {
          log(`守护：daemon 在线但未见本 agent（${agentId}），重建桥注册`);
          await rebuild("watchdog-注册丢失");
        }
      }
    } catch (err) {
      warn(`守护：巡检异常（${err?.message ?? err}）`);
    }
    if (!stopped) {
      timer = setTimeout(tick, intervalMs);
      timer.unref?.();
    }
  }

  const ready = rebuild("启动").then((ok) => {
    if (!stopped) {
      timer = setTimeout(tick, intervalMs);
      timer.unref?.();
    }
    return ok;
  });

  return {
    ready,
    /** 立即巡检一次（测试/手动用）。 */
    tickNow: () => tick(),
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      try { bridge?.stop?.(); } catch { /* ignore */ }
      bridge = null;
    },
  };
}
