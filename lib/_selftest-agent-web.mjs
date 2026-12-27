/**
 * Agent WebUI 隧道（DSH Desktop WebUI + Antigravity LAN Mobile）自测：
 *   1) URL 解析保留多问号/原参数并剥掉票据 t=；
 *   2) /mesh/v1/web-url 与 /mesh/peer-web/* 严格要求 x-dsh-mesh-token + 有效票据；
 *   3) 公开 /mesh/v1/health 只带脱敏 webUi 徽章，绝不泄露端口/验证码/token；
 *   4) 跨节点对端（Node A -> Node B）通过 /mesh/v1/ui/web-open 免密打开对端的 DSH WebUI 与 LAN Mobile WebUI。
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { signSessionCookie } from "./desktop-auth.js";
import { createAgentWebRegistry, parseAgentWebTunnelUrl, signLanMobileCookie } from "./node/agent-web.mjs";
import { udsRequest } from "./node/uds-channel.js";

const daemonBin = fileURLToPath(new URL("./node/daemon-node.mjs", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}`);
    console.log(`      ${err?.message ?? err}`);
  }
}

function freePort() {
  return new Promise((resolve) => {
    const s = createNetServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

const kids = [];
const dirs = [];
const servers = [];

try {
  await check("parseAgentWebTunnelUrl 兼容默认 DSH 前缀与 __agent 子前缀并保留原始查询串", () => {
    const d1 = parseAgentWebTunnelUrl("/mesh/peer-web/plugins/??a.js,b.js&t=abc.def&rev=1");
    assert.deepEqual(d1, { agentId: "dsh:default", remainder: "/plugins/??a.js,b.js&rev=1" });
    const d2 = parseAgentWebTunnelUrl("/mesh/peer-web/__agent/antigravity%3Adesktop/api/conversations?limit=20&t=xyz");
    assert.deepEqual(d2, { agentId: "antigravity:desktop", remainder: "/api/conversations?limit=20" });
    assert.equal(parseAgentWebTunnelUrl("/mesh/v1/health"), null);
  });

  // 1. 模拟本机 DSH Web GUI（按真实 DSH 规则校验 dsh-auth-* Cookie 的 HMAC 签名与 authority）
  const dshSessionSecret = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
  const dshGuiPort = await freePort();
  const verifyDshCookie = (cookieHeader, authority) => {
    const expectedName = signSessionCookie(dshSessionSecret, authority).name;
    for (const part of String(cookieHeader || "").split(";")) {
      const s = part.trim();
      if (!s.startsWith(`${expectedName}=v1.`)) continue;
      const [, body, sig] = s.slice(expectedName.length + 1).split(".");
      if (!body || !sig) return false;
      const expectedSig = createHmac("sha256", dshSessionSecret)
        .update(body)
        .digest("base64")
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/u, "");
      if (sig !== expectedSig) return false;
      const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
      return payload.authority === authority && payload.expiresAt > Date.now();
    }
    return false;
  };
  const dshGui = createServer((req, res) => {
    const authority = `127.0.0.1:${dshGuiPort}`;
    const okCookie = verifyDshCookie(req.headers.cookie, authority);
    const okHost = req.headers.host === authority;
    if (!okCookie || !okHost) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, cookie: req.headers.cookie, host: req.headers.host }));
      return;
    }
    res.writeHead(200, {
      "content-type": "application/json",
      "x-frame-options": "SAMEORIGIN",
      "content-security-policy": "frame-ancestors 'self'",
    });
    res.end(JSON.stringify({ ok: true, app: "dsh-desktop-gui", path: req.url }));
  });
  await new Promise((r) => dshGui.listen(dshGuiPort, "127.0.0.1", r));
  servers.push(dshGui);

  // 2. 模拟本机 Antigravity LAN Mobile Bridge（校验 lan_bridge_session 签名 Cookie）
  const lanPort = await freePort();
  const lanCode = "654321";
  const expectedLanCookie = signLanMobileCookie({ mode: "code", code: lanCode });
  const lanGui = createServer((req, res) => {
    const okCookie = String(req.headers.cookie || "").includes(expectedLanCookie);
    if (!okCookie) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "missing lan_bridge_session" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, app: "lan-mobile-bridge", path: req.url }));
  });
  await new Promise((r) => lanGui.listen(lanPort, "127.0.0.1", r));
  servers.push(lanGui);

  // 3. 启动被访问端 Node B（挂载模拟 DSH 凭据与 LAN Mobile auth.json）
  const homeB = mkdtempSync(join(tmpdir(), "mesh-web-b-"));
  dirs.push(homeB);
  const lanDirB = join(homeB, "lan-bridge");
  mkdirSync(lanDirB, { recursive: true });
  writeFileSync(
    join(homeB, ".credentials.yaml"),
    `records:\n  client-connection/browser-session:\n    secret: ${dshSessionSecret.toString("base64url")}\n`,
  );
  writeFileSync(join(lanDirB, "auth.json"), JSON.stringify({ mode: "code", code: lanCode, token: "t".repeat(24) }));

  const portB = await freePort();
  const sockB = join(homeB, "b.sock");
  const childB = spawn(
    process.execPath,
    [
      daemonBin,
      "--dsh-home", homeB,
      "--profile", "test",
      "--socket", sockB,
      "--port", String(portB),
      "--secret", "shared-sec-99",
      "--require-pairing",
      "--no-capabilities",
      "--no-tsnet",
      "--dsh-web-port", String(dshGuiPort),
      "--lan-bridge-dir", lanDirB,
      "--lan-bridge-port", String(lanPort),
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  kids.push(childB);

  // 启动观看端 Node A（把 B 配为对端）
  const homeA = mkdtempSync(join(tmpdir(), "mesh-web-a-"));
  dirs.push(homeA);
  const portA = await freePort();
  const sockA = join(homeA, "a.sock");
  const childA = spawn(
    process.execPath,
    [
      daemonBin,
      "--dsh-home", homeA,
      "--profile", "test",
      "--socket", sockA,
      "--port", String(portA),
      "--secret", "shared-sec-99",
      "--require-pairing",
      "--no-capabilities",
      "--no-tsnet",
      "--no-agent-web",
      "--peer", `peerB=127.0.0.1:${portB}`,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  kids.push(childA);

  for (const p of [portB, portA]) {
    let up = false;
    for (let i = 0; i < 50; i += 1) {
      try {
        const r = await fetch(`http://127.0.0.1:${p}/mesh/v1/health?v=2`);
        if (r.ok) { up = true; break; }
      } catch {}
      await sleep(100);
    }
    assert.ok(up, `节点端口 ${p} 未就绪`);
  }

  // 在 B 上注册 dsh:default 与 antigravity:desktop
  await udsRequest({
    socketPath: sockB,
    message: { type: "register", delivery: "push", agent: { agentId: "dsh:default", kind: "dsh", wakeLevel: 3, presence: "connected" } },
  });
  await udsRequest({
    socketPath: sockB,
    message: { type: "register", delivery: "push", agent: { agentId: "antigravity:desktop", kind: "antigravity", wakeLevel: 3, presence: "connected" } },
  });

  await check("无配对码在 requirePairing 开启时被 403 拦截；未开配对码且默认 allow 时免密直通", async () => {
    const r1 = await fetch(`http://127.0.0.1:${portB}/mesh/v1/web-url`);
    assert.equal(r1.status, 403);
    const r2 = await fetch(`http://127.0.0.1:${portB}/mesh/peer-web/`);
    assert.equal(r2.status, 403);
  });

  await check("已鉴权 /mesh/v1/web-url 同时暴露 DSH WebUI 与 Antigravity LAN Mobile，且 /health 不泄露密钥", async () => {
    const dshRes = await (
      await fetch(`http://127.0.0.1:${portB}/mesh/v1/web-url`, { headers: { "x-dsh-mesh-token": "shared-sec-99" } })
    ).json();
    assert.equal(dshRes.ok, true, JSON.stringify(dshRes));
    assert.equal(dshRes.agentId, "dsh:default");
    assert.equal(dshRes.tunnel?.prefix, "/mesh/peer-web");
    assert.ok(dshRes.tunnel?.ticket);
    assert.equal(dshRes.webApps?.length, 2);

    const agyRes = await (
      await fetch(`http://127.0.0.1:${portB}/mesh/v1/web-url?agent=antigravity:desktop`, {
        headers: { "x-dsh-mesh-token": "shared-sec-99" },
      })
    ).json();
    assert.equal(agyRes.ok, true, JSON.stringify(agyRes));
    assert.equal(agyRes.agentId, "antigravity:desktop");
    assert.equal(agyRes.kind, "lan-mobile-bridge");
    assert.ok(String(agyRes.url).includes(`code=${lanCode}`), "已鉴权通道应给出带 code 的直连 URL");
    assert.equal(agyRes.tunnel?.prefix, "/mesh/peer-web/__agent/antigravity%3Adesktop");

    const healthText = await (await fetch(`http://127.0.0.1:${portB}/mesh/v1/health`)).text();
    assert.ok(!healthText.includes(lanCode), "公开 /health 绝不能泄露 6 位验证码");
    const healthJson = JSON.parse(healthText);
    const agyCard = (healthJson.agents || []).find((a) => a.agentId === "antigravity:desktop");
    assert.equal(agyCard?.webUi?.kind, "lan-mobile-bridge");
  });

  await check("跨节点观看端（A -> B）免密打通对端 DSH/LAN Mobile WebUI，且剥除 iframe 拦截头支持嵌入", async () => {
    const openDsh = await (
      await fetch(`http://127.0.0.1:${portA}/mesh/v1/ui/web-open`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ peer: "peerB", agent: "dsh:default" }),
      })
    ).json();
    assert.equal(openDsh.ok, true, JSON.stringify(openDsh));
    const dshResp = await fetch(`${openDsh.url}api/hello?foo=1`);
    assert.equal(dshResp.headers.get("x-frame-options"), null, "回环代理应剥除 x-frame-options 以支持 iframe 嵌入");
    assert.equal(dshResp.headers.get("content-security-policy"), null, "回环代理应剥除 frame-ancestors 以支持 iframe 嵌入");
    const pageDsh = await dshResp.json();
    assert.equal(pageDsh.ok, true, JSON.stringify(pageDsh));
    assert.equal(pageDsh.app, "dsh-desktop-gui");
    assert.equal(pageDsh.path, "/api/hello?foo=1");

    const openAgy = await (
      await fetch(`http://127.0.0.1:${portA}/mesh/v1/ui/web-open`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ peer: "peerB", agent: "antigravity:desktop" }),
      })
    ).json();
    assert.equal(openAgy.ok, true, JSON.stringify(openAgy));
    const pageAgy = await (await fetch(`${openAgy.url}api/conversations?limit=5`)).json();
    assert.equal(pageAgy.ok, true, JSON.stringify(pageAgy));
    assert.equal(pageAgy.app, "lan-mobile-bridge");
    assert.equal(pageAgy.path, "/api/conversations?limit=5");

    const closed = await (
      await fetch(`http://127.0.0.1:${portA}/mesh/v1/ui/web-close`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ peer: "peerB", agent: "antigravity:desktop" }),
      })
    ).json();
    assert.equal(closed.ok, true);
    assert.equal(closed.closed, 1);
  });

  await check("老对端 /mesh/v1/web-url 404 给出清晰升级提示，并携带 x-dsh-mesh-machine 头", async () => {
    const seenHeaders = [];
    const legacySrv = createServer((req, res) => {
      seenHeaders.push({ url: req.url, machine: req.headers["x-dsh-mesh-machine"] });
      if (req.url?.startsWith("/mesh/v1/web-url")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "没有这个接口" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    servers.push(legacySrv);
    await new Promise((resolve) => legacySrv.listen(0, "127.0.0.1", resolve));
    const legacyPort = legacySrv.address().port;

    const reg = createAgentWebRegistry({
      lanBridgePort: 0,
      selfMachineOf: () => "mac-a",
      secretOf: () => "shared-sec-99",
    });
    try {
      const legacyRes = await reg.openViewer({
        peer: "legacy-box",
        peerRecord: { id: "legacy-1", machine: "legacy-box", host: "127.0.0.1", port: legacyPort, version: "0.5.27" },
        agentId: "dsh:default",
      });
      assert.equal(legacyRes.ok, false);
      assert.ok(String(legacyRes.error).includes("0.5.27"), legacyRes.error);
      assert.ok(String(legacyRes.error).includes("升级"), legacyRes.error);
      assert.equal(seenHeaders[0]?.machine, "mac-a", "请求 /mesh/v1/web-url 应携带 x-dsh-mesh-machine");

      // 现代对端隧道转发同样应携带 x-dsh-mesh-machine
      const seenTunnel = [];
      const modernSrv = createServer((req, res) => {
        seenTunnel.push({ url: req.url, machine: req.headers["x-dsh-mesh-machine"] });
        if (req.url?.startsWith("/mesh/v1/web-url")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            ok: true,
            agentId: "dsh:default",
            kind: "dsh-web",
            label: "DSH WebUI",
            tunnel: { prefix: "/mesh/peer-web", header: "x-dsh-peer-web", ticket: "tk-1" },
          }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, gotMachine: req.headers["x-dsh-mesh-machine"] || "" }));
      });
      servers.push(modernSrv);
      await new Promise((resolve) => modernSrv.listen(0, "127.0.0.1", resolve));
      const modernPort = modernSrv.address().port;

      const modernRes = await reg.openViewer({
        peer: "modern-box",
        peerRecord: { id: "modern-1", machine: "modern-box", host: "127.0.0.1", port: modernPort, version: "0.5.118" },
        agentId: "dsh:default",
      });
      assert.equal(modernRes.ok, true, JSON.stringify(modernRes));
      const body = await (await fetch(`${modernRes.url}api/ping`)).json();
      assert.equal(body.gotMachine, "mac-a", "隧道请求应透传 x-dsh-mesh-machine");
      assert.equal(seenTunnel[0]?.machine, "mac-a");
      assert.equal(seenTunnel[1]?.machine, "mac-a");
    } finally {
      reg.closeAll?.();
    }
  });
} finally {
  for (const k of kids) { try { k.kill(); } catch {} }
  for (const s of servers) { try { s.close(); } catch {} }
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
}

console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
