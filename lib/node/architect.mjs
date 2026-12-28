/**
 * Mesh 任务架构师（Task Architect）并发分派与选人引擎。
 *
 * 职责：
 *   1) 支持「显式点名（peer + agent）」与「按机器能力（runtimes/gpu/os）+ Agent 角色/类型自动选人 + 负载均衡分散」混合编排；
 *   2) 默认只自动选中全双工实时可唤醒（readiness === "ready"）且非架构师自身的 worker，避免半双工收件箱空等阻塞整批任务；
 *   3) 并发扇出（Promise.all）所有子任务并并行汇聚回执、耗时与状态（completed / queued / pending_approval / timed_out / failed）。
 */
import { randomBytes } from "node:crypto";
import { agentRoutingCard } from "./registry.js";

function normStr(v) {
  return String(v ?? "").trim();
}

function matchOsRequirement(machineOs, reqOs) {
  const want = normStr(reqOs).toLowerCase();
  if (!want) return true;
  const actual = normStr(machineOs).toLowerCase();
  if (!actual) return false;
  if (want === "mac" || want === "macos" || want === "darwin") return actual.includes("darwin") || actual.includes("mac");
  if (want === "win" || want === "windows" || want === "win32") return actual.includes("win");
  if (want === "linux") return actual.includes("linux");
  return actual.includes(want);
}

function hasRequiredRuntimes(caps, reqList) {
  const reqs = (Array.isArray(reqList) ? reqList : []).map((x) => normStr(x).toLowerCase()).filter(Boolean);
  if (!reqs.length) return { ok: true, matched: [] };
  if (!caps || typeof caps !== "object") return { ok: false, missing: reqs };
  const rt = caps.runtimes && typeof caps.runtimes === "object" ? caps.runtimes : {};
  const missing = [];
  const matched = [];
  for (const r of reqs) {
    const key = r === "python3" || r === "py" ? "python" : r === "rust" ? "rustc" : r === "golang" ? "go" : r;
    if (rt[key]) matched.push(`${key}${rt[key]}`);
    else missing.push(key);
  }
  return { ok: missing.length === 0, matched, missing };
}

/** 从 listPeersInfo 快照收集全部候选 worker（本机 + 在线对端）。 */
export function collectWorkerPool(peersInfo, { callerAgentId = "" } = {}) {
  const pool = [];
  const self = peersInfo?.self ?? {};
  const selfAgents = Array.isArray(self.agents) ? self.agents : [];
  for (const raw of selfAgents) {
    if (!raw || typeof raw !== "object" || !raw.agentId) continue;
    const card = agentRoutingCard(raw);
    pool.push({
      peer: "local",
      machineLabel: normStr(self.machine) || "local",
      local: true,
      isSelf: raw.agentId === callerAgentId,
      agentId: String(raw.agentId),
      kind: normStr(raw.kind),
      label: normStr(raw.label || raw.agentId),
      roles: Array.isArray(raw.roles) ? raw.roles.map(String) : [],
      note: normStr(raw.note),
      readiness: card.readiness,
      delivery: card.delivery,
      duplex: card.duplex,
      os: normStr(self.os),
      capabilities: self.capabilities ?? null,
    });
  }

  for (const p of Array.isArray(peersInfo?.peers) ? peersInfo.peers : []) {
    if (!p || p.online === false) continue;
    const peerName = normStr(p.machine || p.id || p.nodeId);
    if (!peerName) continue;
    for (const raw of Array.isArray(p.agents) ? p.agents : []) {
      const obj = typeof raw === "string" ? { agentId: raw, kind: raw.split(":")[0] || "dsh", wakeLevel: 3, delivery: "push", presence: "connected" } : raw;
      if (!obj || !obj.agentId) continue;
      const card = agentRoutingCard(obj);
      pool.push({
        peer: peerName,
        machineLabel: peerName,
        local: false,
        isSelf: false,
        agentId: String(obj.agentId),
        kind: normStr(obj.kind),
        label: normStr(obj.label || obj.agentId),
        roles: Array.isArray(obj.roles) ? obj.roles.map(String) : [],
        note: normStr(obj.note),
        readiness: card.readiness,
        delivery: card.delivery,
        duplex: card.duplex,
        os: normStr(p.os),
        capabilities: p.capabilities ?? null,
      });
    }
  }
  return pool;
}

/** 为单个子任务挑选最合适的目标 worker（支持点名或按能力+角色自动匹配）。 */
export function selectBestWorker(subtask, pool, { usedCounts = new Map() } = {}) {
  const wantedPeer = normStr(subtask?.peer);
  const wantedAgent = normStr(subtask?.agent || subtask?.toAgent);
  const allowQueueOnly = subtask?.allow_queue_only === true || subtask?.allowQueueOnly === true;
  const allowSelf = subtask?.allow_self === true || subtask?.allowSelf === true;

  // 1. 明确点名 peer + agent
  if (wantedPeer && wantedAgent) {
    const isLocal = wantedPeer === "local" || wantedPeer === "本机";
    const hit = pool.find((c) => (isLocal ? c.local : c.peer === wantedPeer) && c.agentId === wantedAgent);
    if (hit) {
      if (hit.isSelf && !allowSelf) {
        return { ok: false, error: `子任务不能派发给当前架构师自身（${wantedAgent}），请改派其它 worker` };
      }
      const key = `${hit.peer}::${hit.agentId}`;
      usedCounts.set(key, (usedCounts.get(key) || 0) + 1);
      return {
        ok: true,
        peer: hit.peer,
        agent: hit.agentId,
        label: hit.label,
        readiness: hit.readiness,
        reason: `按显式指定派给 ${hit.peer}/${hit.agentId}（${hit.readiness}）`,
      };
    }
    // 对端可能是未列全 agents 的老节点，按显式目标放行交给底层路由验证
    return {
      ok: true,
      peer: isLocal ? "local" : wantedPeer,
      agent: wantedAgent,
      label: wantedAgent,
      readiness: "ready",
      reason: `按显式指定派给 ${wantedPeer}/${wantedAgent}`,
    };
  }

  // 2. 自动选人（可只限定 peer、或完全按机器能力与角色自动选）
  const reqRuntimes = subtask?.require_runtimes ?? subtask?.requireRuntimes ?? [];
  const reqGpu = subtask?.require_gpu === true || subtask?.requireGpu === true;
  const reqOs = subtask?.require_os ?? subtask?.requireOs ?? "";
  const preferRoles = (Array.isArray(subtask?.prefer_roles ?? subtask?.preferRoles) ? (subtask.prefer_roles ?? subtask.preferRoles) : [])
    .map((x) => normStr(x).toLowerCase())
    .filter(Boolean);
  const preferKinds = (Array.isArray(subtask?.prefer_kinds ?? subtask?.preferKinds) ? (subtask.prefer_kinds ?? subtask.preferKinds) : [])
    .map((x) => normStr(x).toLowerCase())
    .filter(Boolean);

  const scored = [];
  for (const c of pool) {
    if (c.isSelf && !allowSelf) continue;
    if (c.readiness === "offline" || c.readiness === "needs_attention") continue;
    if (!allowQueueOnly && c.readiness !== "ready") continue;
    if (wantedPeer) {
      const isLocal = wantedPeer === "local" || wantedPeer === "本机";
      if (isLocal ? !c.local : c.peer !== wantedPeer) continue;
    }
    if (wantedAgent && c.agentId !== wantedAgent) continue;
    if (reqOs && !matchOsRequirement(c.os, reqOs)) continue;
    if (reqGpu && !(c.capabilities?.gpu && c.capabilities.gpu.present !== false && c.capabilities.gpu.name)) continue;
    const rtCheck = hasRequiredRuntimes(c.capabilities, reqRuntimes);
    if (!rtCheck.ok) continue;

    let score = c.readiness === "ready" ? 100 : 20;
    if (c.delivery === "push") score += 8;
    const reasons = [c.readiness === "ready" ? `全双工(${c.delivery})` : `收件箱(${c.delivery})`];

    if (rtCheck.matched?.length) {
      score += 20;
      reasons.push(`具备 ${rtCheck.matched.join("/")}`);
    }
    if (reqGpu && c.capabilities?.gpu?.name) {
      score += 25;
      reasons.push(`GPU ${c.capabilities.gpu.name}`);
    }
    if (reqOs) {
      score += 15;
      reasons.push(`系统 ${c.os}`);
    }

    const hayRoles = `${c.roles.join(" ")} ${c.note} ${c.label}`.toLowerCase();
    for (const r of preferRoles) {
      if (hayRoles.includes(r)) {
        score += 30;
        reasons.push(`命中角色「${r}」`);
      }
    }
    for (const k of preferKinds) {
      if (c.kind.toLowerCase() === k || c.agentId.toLowerCase().startsWith(`${k}:`)) {
        score += 25;
        reasons.push(`匹配类型 ${c.kind}`);
      }
    }

    const key = `${c.peer}::${c.agentId}`;
    const used = usedCounts.get(key) || 0;
    score -= used * 18;
    if (used === 0) reasons.push("空闲分摊");

    scored.push({ candidate: c, score, reasons, key });
  }

  if (!scored.length) {
    return {
      ok: false,
      error: "没有找到满足条件的可唤醒 worker（请检查机器在线状态、运行时要求，或显式指定 allow_queue_only:true）",
    };
  }

  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  usedCounts.set(best.key, (usedCounts.get(best.key) || 0) + 1);
  return {
    ok: true,
    peer: best.candidate.peer,
    agent: best.candidate.agentId,
    label: best.candidate.label,
    readiness: best.candidate.readiness,
    reason: best.reasons.join(" · "),
  };
}

/** 构造发给子任务 worker 的清晰上下文任务书。 */
export function formatArchitectSubtaskPrompt({ planId, goal = "", index, total, title = "", task = "" }) {
  const header = [
    `[Mesh 架构编排 ${planId} · 子任务 ${index}/${total}${title ? `：${title}` : ""}]`,
    ...(goal ? [`总目标：${goal}`] : []),
    "",
    String(task ?? "").trim(),
    "",
    "（请聚焦本子任务范围独立完成后直接输出结论/变更摘要，以便架构师汇总合入。）",
  ];
  return header.join("\n");
}

/**
 * 并发执行整份拆解计划并收集各 worker 回执。
 */
export async function executeFanout({
  goal = "",
  planId = `plan-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`,
  subtasks = [],
  wait = true,
  timeoutMs = 180_000,
  peersInfo = { self: {}, peers: [] },
  callerAgentId = "",
  dispatchOne,
  dispatchAndWaitOne,
  onProgress = null,
}) {
  if (!Array.isArray(subtasks) || subtasks.length === 0) {
    throw new Error("mesh_fanout 需要非空 subtasks 数组");
  }
  if (subtasks.length > 16) {
    throw new Error("单次 mesh_fanout 最多支持 16 个并发子任务");
  }

  const startedAt = Date.now();
  const pool = collectWorkerPool(peersInfo, { callerAgentId });
  const usedCounts = new Map();

  const planned = subtasks.map((raw, i) => {
    const subId = normStr(raw?.id) || `s${i + 1}`;
    const title = normStr(raw?.title) || `子任务 ${i + 1}`;
    const taskBody = normStr(raw?.task);
    if (!taskBody) {
      return { index: i + 1, id: subId, title, taskBody: "", selection: { ok: false, error: "缺少子任务正文 task" }, raw };
    }
    const selection = selectBestWorker(raw, pool, { usedCounts });
    return { index: i + 1, id: subId, title, taskBody, selection, raw };
  });

  let finishedCount = 0;
  const total = planned.length;

  const results = await Promise.all(
    planned.map(async (item) => {
      const subStart = Date.now();
      if (!item.selection.ok) {
        finishedCount += 1;
        onProgress?.(`子任务 ${item.id} 选人失败（${finishedCount}/${total}）`);
        return {
          id: item.id,
          title: item.title,
          status: "failed",
          error: item.selection.error,
          elapsedMs: Date.now() - subStart,
        };
      }

      const { peer, agent, label, readiness, reason } = item.selection;
      const thread = normStr(item.raw?.thread) || `${planId}-${item.id}`;
      const prompt = formatArchitectSubtaskPrompt({
        planId,
        goal,
        index: item.index,
        total,
        title: item.title,
        task: item.taskBody,
      });

      try {
        if (wait === false) {
          const d = await dispatchOne({
            peer,
            toAgent: agent,
            task: prompt,
            thread,
            newSession: item.raw?.new_session !== false,
          });
          finishedCount += 1;
          onProgress?.(`已派发 ${item.id} → ${peer}/${agent}（${finishedCount}/${total}）`);
          return {
            id: item.id,
            title: item.title,
            peer,
            agent,
            label,
            readiness,
            selectionReason: reason,
            taskId: d.id,
            thread,
            status: d.pendingApproval ? "pending_approval" : d.delivery === "queued" ? "queued" : "dispatched",
            elapsedMs: Date.now() - subStart,
          };
        }

        const rep = await dispatchAndWaitOne({
          peer,
          toAgent: agent,
          task: prompt,
          thread,
          newSession: item.raw?.new_session !== false,
          timeoutMs,
        });
        finishedCount += 1;
        let status = "completed";
        let replyText = "";
        if (rep?.timedOut) status = "timed_out";
        else if (rep?.queued) status = "queued";
        else if (rep?.pendingApproval) status = "pending_approval";
        else if (rep?.woken && rep?.repliesViaMesh === false) status = "woken_no_mesh_reply";
        else replyText = String(rep?.task ?? "");

        onProgress?.(`子任务 ${item.id} (${peer}/${agent}) → ${status}（${finishedCount}/${total}）`);
        return {
          id: item.id,
          title: item.title,
          peer,
          agent,
          label,
          readiness,
          selectionReason: reason,
          taskId: String(rep?.answers || rep?.taskId || rep?.id || ""),
          thread,
          status,
          ...(replyText ? { reply: replyText } : {}),
          ...(rep?.note ? { note: String(rep.note) } : {}),
          elapsedMs: Date.now() - subStart,
        };
      } catch (err) {
        finishedCount += 1;
        onProgress?.(`子任务 ${item.id} (${peer}/${agent}) 失败（${finishedCount}/${total}）`);
        return {
          id: item.id,
          title: item.title,
          peer,
          agent,
          label,
          readiness,
          selectionReason: reason,
          thread,
          status: "failed",
          error: String(err?.message ?? err),
          elapsedMs: Date.now() - subStart,
        };
      }
    }),
  );

  const summary = {
    total: results.length,
    completed: results.filter((r) => r.status === "completed").length,
    dispatched: results.filter((r) => r.status === "dispatched").length,
    queued: results.filter((r) => r.status === "queued").length,
    pendingApproval: results.filter((r) => r.status === "pending_approval").length,
    timedOut: results.filter((r) => r.status === "timed_out").length,
    failed: results.filter((r) => r.status === "failed").length,
    elapsedMs: Date.now() - startedAt,
  };

  return {
    ok: summary.failed < summary.total,
    planId,
    ...(goal ? { goal } : {}),
    summary,
    results,
  };
}
