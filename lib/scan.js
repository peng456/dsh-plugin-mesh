/**
 * 主动扫描：直接扫本网段的固定端口，靠一次 HTTP ping 建立连接。
 *
 * 为什么需要它 —— 组播不是万能的：
 *   · 很多路由器/AP 的 AP isolation 会隔离客户端之间的组播
 *   · Windows 防火墙默认拦入站组播，很容易被忽略
 *   · 跨 VLAN / 子网时组播根本不走
 * 而"TCP 直连固定端口"只要网络通就能成，所以它是更可靠的那条路。
 *
 * 两者是互补的：组播负责"零配置即时发现"，扫描负责"组播被挡时也能找到"。
 */
import { lanIPv4Addresses } from "./discovery.js";
import { networkInterfaces } from "node:os";

/**
 * 由本机网卡推导出候选地址列表（默认扫同 /24 网段）。
 * @param extraRanges 额外网段，如 ["192.168.1.0/24"]；不传则用本机所有非回环 IPv4 的 /24
 * @param limit 最多返回多少个候选（防止超大网段扫太久）
 */
export function candidateAddresses(extraRanges = [], limit = 1024, options = {}) {
  // includeLocal=false：只扫 extraRanges（"手动指定网段扫描"的语义 —— 用户点了
  // 192.168.100.0/24 就只扫它；之前始终先塞本机 /22，1024 的 limit 全被占满，
  // 手动网段只剩最后几个地址，扫描结果其实是本机网段）。
  const includeLocal = options.includeLocal !== false;
  const seen = new Set();
  const out = [];
  const push = (ip) => {
    if (seen.has(ip) || out.length >= limit) return;
    seen.add(ip);
    out.push(ip);
  };
  const ipToInt = (ip) => ip.split(".").reduce((n, x) => ((n << 8) + Number(x)) >>> 0, 0);
  const intToIp = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");

  // 按**真实掩码**枚举本机网段。之前写死 /24：本机在 /22（如 192.168.21.193/22）
  // 时只能扫 192.168.21.x，同网段的 192.168.20.x / 22.x / 23.x 全漏掉
  // （实测对端在 192.168.22.52，自动扫描 0 命中）。
  if (includeLocal) for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      const ip = ipToInt(a.address);
      const mask = ipToInt(a.netmask || "255.255.255.0");
      const size = ((~mask) >>> 0) + 1;
      if (size <= 2) continue;
      const base = (ip & mask) >>> 0;
      const hosts = size - 2;
      if (hosts <= limit) {
        for (let i = 1; i < size - 1; i += 1) push(intToIp((base + i) >>> 0));
      } else {
        // 超大网段（/16 等）：先扫本机所在 /24，再以 /24 为单位向两侧扩，直到 limit。
        const local24 = (ip & 0xffffff00) >>> 0;
        for (let h = 1; h <= 254; h += 1) push(intToIp((local24 + h) >>> 0));
        for (let step = 1; out.length < limit && step < 256; step += 1) {
          for (const cand of [(local24 + step * 256) >>> 0, (local24 - step * 256) >>> 0]) {
            if (cand < base || cand + 255 > base + size - 1) continue;
            for (let h = 1; h <= 254; h += 1) push(intToIp((cand + h) >>> 0));
          }
        }
      }
    }
  }

  // 注意：不排除本机 IP（同机多实例要互相发现；自身会被 discovery.note 拒掉）。
  for (const range of extraRanges) {
    for (const ip of expandCidr(range)) push(ip);
  }
  return out;
}

/**
 * 解析并校验用户输入的多个网段 CIDR（支持英文/中文逗号、空格、换行分隔）。
 * 仅允许 /16~/32 且去重、最多 8 个网段，避免手滑展开天量地址。
 * @returns {{ valid: string[], invalid: string[] }}
 */
export function parseScanRanges(raw, maxRanges = 8) {
  const items = Array.isArray(raw)
    ? raw.map((x) => String(x ?? "").trim()).filter(Boolean)
    : String(raw ?? "")
        .split(/[,，;\s]+/)
        .map((x) => x.trim())
        .filter(Boolean);
  const valid = [];
  const invalid = [];
  const seen = new Set();
  for (const item of items) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(item);
    if (!m) {
      invalid.push(item);
      continue;
    }
    const octets = [m[1], m[2], m[3], m[4]].map(Number);
    const bits = m[5] !== undefined ? Number(m[5]) : 24;
    if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255) || !Number.isInteger(bits) || bits < 16 || bits > 32) {
      invalid.push(item);
      continue;
    }
    const normalized = `${octets.join(".")}/${bits}`;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    valid.push(normalized);
    if (valid.length >= maxRanges) break;
  }
  return { valid, invalid };
}

/** 展开一个 a.b.c.d/nn 网段（只支持 /16~/32，避免手滑写出天量地址）。 */
function expandCidr(cidr) {
  const [base, bitsRaw] = String(cidr).split("/");
  const bits = Number(bitsRaw ?? 24);
  const parts = base.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return [];
  if (!Number.isInteger(bits) || bits < 16 || bits > 32) return [];
  const baseNum = ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
  const size = 2 ** (32 - bits);
  const out = [];
  for (let i = 0; i < size; i += 1) {
    const n = (baseNum + i) >>> 0;
    out.push(`${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`);
  }
  return out;
}

/**
 * 并发探测一批地址（可跨多个端口）的 mesh 服务。
 * @param ports 要探测的端口数组；通常就是本机端口，也支持多端口
 * @returns 命中的对端记录数组（已带 sourceAddress 与 port）
 */
export async function scanForPeers({
  port,
  ports,
  addresses,
  timeoutMs = 800,
  concurrency = 64,
  onProgress,
  signal,
} = {}) {
  const found = [];
  const portList = (ports ?? (port === undefined ? [] : [port])).filter(
    (p) => Number.isInteger(p) && p >= 1 && p <= 65535,
  );
  if (portList.length === 0) return found;

  const targets = [];
  for (const p of portList) {
    for (const ip of addresses ?? candidateAddresses()) targets.push({ ip, port: p });
  }

  let index = 0;
  let done = 0;

  const worker = async () => {
    while (index < targets.length) {
      if (signal?.aborted) return;
      const { ip, port: p } = targets[index];
      index += 1;
      try {
        const res = await fetch(`http://${ip}:${p}/mesh/v1/health`, {
          signal: AbortSignal.timeout(timeoutMs),
          headers: { accept: "application/json" },
        });
        if (res.ok) {
          const body = await res.json();
          // 必须是我们的协议、且不是自己
          if (body && body.app === "dsh-mesh" && body.id) {
            found.push({ ...body, sourceAddress: ip });
          }
        }
      } catch {
        /* 绝大多数地址不会有响应，这是正常的 */
      }
      done += 1;
      onProgress?.(done, targets.length, found.length);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, targets.length)) }, worker));
  return found;
}
