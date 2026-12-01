/**
 * 消息信封里的「发送方元信息」—— 版本、agent 类型、主机类型。
 *
 * 为什么带：对端收到任务时能一眼知道「谁发的、跑在什么上」，排障和路由都用得上；
 * 也是给未来的能力协商留位置。
 *
 * 兼容：这是**增量字段**。老版本对端忽略未知字段；本机收到没有 sender 的任务
 * （老对端）时 sender 为空，一切照旧。
 *
 * agent 类型命名（用户约定）：
 *   dsh_cli / dsh_desktop / dsh_web / dsh_browser
 *   CC_cli / CC_desktop / Codex_cli / Codex_desktop
 * 检测是**尽力而为**：拿不准时有明确兜底（dsh_cli / CC_cli / Codex_cli），
 * 并允许用环境变量 MESH_AGENT_TYPE 显式覆盖（界面/配置里写死更准）。
 */

/** 已知的 agent 类型（用于校验；不在表里的一律按未知处理，不原样回显）。 */
export const AGENT_TYPES = [
  "dsh_cli",
  "dsh_desktop",
  "dsh_web",
  "dsh_browser",
  "CC_cli",
  "CC_desktop",
  "Codex_cli",
  "Codex_desktop",
];

const MAX_STR = 200;

function clip(v, n = MAX_STR) {
  return String(v ?? "").slice(0, n);
}

/**
 * 本机 DSH 宿主的形态。
 *
 * 判据从强到弱：
 *   1. 环境变量 MESH_AGENT_TYPE（显式覆盖，最可信）
 *   2. 页面模式（插件跑在浏览器页面里）→ dsh_browser
 *   3. Electron 以 node 模式跑宿主 → dsh_desktop
 *   4. 命令是 `dsh web`（argv 或 DSH_WEB=1）→ dsh_web
 *   5. 其余 → dsh_cli
 */
export function detectDshSurface({ env = {}, versions = {}, argv = [], inPage = false } = {}) {
  const override = String(env.MESH_AGENT_TYPE ?? "").trim();
  if (AGENT_TYPES.includes(override)) return override;
  if (inPage) return "dsh_browser";
  if (env.ELECTRON_RUN_AS_NODE === "1" || versions.electron) return "dsh_desktop";
  if (env.DSH_WEB === "1" || argv.slice(1).some((a) => a === "web")) return "dsh_web";
  return "dsh_cli";
}

/** 主机类型：平台 + 版本 + 架构（Android 在 node 里也是 linux，用 env 兜底识别）。 */
export function detectHost({ platform = "", release = "", arch = "", env = {} } = {}) {
  let os = clip(platform, 32);
  const override = String(env.MESH_HOST_OS ?? "").trim();
  if (override) os = clip(override, 32);
  else if (platform === "linux" && /android/i.test(env.ANDROID_ROOT ?? env.PREFIX ?? process?.env?.PREFIX ?? "")) os = "android";
  return { os, version: clip(release, 64), arch: clip(arch, 32) };
}

/**
 * 组装发送方元信息。全部是可选字段；老对端只是不读它。
 *
 * 两种身份别混：
 *   · nodeId  —— **哪台机器（节点/实例）**：一个 profile 一个，state.json 持久。
 *       机器名可以改，它不能改；多实例同名也能靠它区分。
 *   · agentId —— **哪个 agent**：dsh 用 nodeId（同一台机器的默认 agent）；
 *       CC/Codex 各有自己的 `<kind>-stable-id` 文件。
 *
 * @param {{version?: string, agentType?: string, host?: object, nodeId?: string, agentId?: string}} input
 */
export function buildSender({ version = "", agentType = "", host = {}, nodeId = "", agentId = "" } = {}) {
  return {
    version: clip(version),
    agentType: AGENT_TYPES.includes(agentType) ? agentType : clip(agentType, 64),
    agentId: clip(agentId, 64),
    host: {
      os: clip(host?.os, 32),
      version: clip(host?.version, 64),
      arch: clip(host?.arch, 32),
    },
    nodeId: clip(nodeId, 64),
  };
}

/**
 * 清洗对端送来的 sender —— **网络输入，不能直接信**。
 * 只留已知形状、掐长度；整块缺失/损坏返回 null（不是伪造一个空对象）。
 */
export function sanitizeSender(raw) {
  if (!raw || typeof raw !== "object") return null;
  const version = clip(raw.version);
  const agentType = clip(raw.agentType, 64);
  const os = clip(raw?.host?.os, 32);
  const osVersion = clip(raw?.host?.version, 64);
  const arch = clip(raw?.host?.arch, 32);
  const nodeId = clip(raw.nodeId ?? raw.instanceId, 64); // 兼容早期 sender 的 instanceId
  const agentId = clip(raw.agentId, 64);
  if (!version && !agentType && !os && !nodeId && !agentId) return null;
  return { version, agentType, agentId, host: { os, version: osVersion, arch }, nodeId };
}
