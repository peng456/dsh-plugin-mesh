/**
 * 手动对端地址的解析与规范化。
 *
 * 用户会以三种形态填同一个东西：
 *   · `192.168.1.9:45917`   —— 局域网/ VPN 里的固定地址
 *   · `127.0.0.1:45931`     —— ssh 端口转发的本地口（对端不在同一网段时最常用）
 *   · `[fd7a::1]:45917`     —— IPv6 字面量，方括号不能省
 *
 * 为什么要单独一个模块：这段是**用户输入**的唯一入口，错在这里会把派发指向
 * 错误的主机；而它又不依赖 DSH 运行时（可在 selftest 里直接跑），所以从
 * index.js 里拆出来单独测。
 */

/** 合法端口上界；`0` 在 mesh 里表示"还没分配"，不能作为手填目标。 */
const MAX_PORT = 65535;

/**
 * 解析一个 `host:port` 文本。
 *
 * @param {unknown} raw 用户输入（会先 trim；非字符串按空处理）
 * @returns {{host: string, port: number} | null} 解析失败返回 null（调用方负责报错）
 */
export function parsePeerAddress(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text) return null;
  // 先试 IPv6 的方括号形态，再试普通 host:port。顺序不能反：
  // `[fd7a::1]:45917` 用后者会匹配到 `[fd7a` 这种半截主机名。
  const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(text) ?? /^([^:\s/]+):(\d{1,5})$/.exec(text);
  if (!m) return null;
  const host = m[1].trim();
  const port = Number(m[2]);
  if (!host) return null;
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) return null;
  return { host, port };
}

/**
 * 把一组用户输入规范成 `host:port` 列表：解析、去重、保持首次出现的顺序。
 *
 * 无效项**直接丢弃**而不是抛错 —— 列表来自配置文件与 state.json 两处，
 * 一条手滑写坏的地址不应该让整台机器的手动对端全部失效。
 *
 * @param {unknown[]} list
 * @returns {string[]}
 */
export function normalizePeerList(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const parsed = parsePeerAddress(raw);
    if (!parsed) continue;
    const key = `${parsed.host}:${parsed.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}
