import type { PluginServerContext } from "@getpaseo/plugin/server";
import { listAgentSessions, resolveAgentSummary, type AgentSessionSummary } from "./server/agents";
import { callAgentMcpTool, readAgentMcpEndpoint } from "./server/mcp";
import { collectTreePids, listAgentCliInstances } from "./server/processes";
import { killRemoteHostProcesses, listRemoteHostInstances } from "./server/remote";
import { monitorCloseAgent, monitorKillProcesses, monitorSnapshot } from "./shared/monitor";

// Raw MCP failures are opaque; map the common ones to actionable guidance.
function describeCloseError(raw: string): string {
  if (/401|403|unauthorized|forbidden|invalid.*(token|credential)|bearer/i.test(raw)) {
    return "The calling credential has expired (common after a daemon restart). Reopen the agent in Paseo and try again.";
  }
  if (/ECONNREFUSED|fetch failed|ENOTFOUND/i.test(raw)) {
    return "Could not reach the daemon; make sure it is still running.";
  }
  if (/timeout|ETIMEDOUT|aborted/i.test(raw)) {
    return "Call timed out; the agent may be unresponsive.";
  }
  return raw;
}

export default function contribute(server: PluginServerContext) {
  server.handle(monitorSnapshot, async (_input, { paseo }) => {
    const [{ instances: localInstances, systemCommit }, agents, remoteInstances] = await Promise.all([
      listAgentCliInstances(),
      listAgentSessions(paseo),
      listRemoteHostInstances(paseo),
    ]);
    const instances = [...localInstances, ...remoteInstances];
    const agentById = new Map<string, AgentSessionSummary>(
      (agents?.items ?? []).map((item) => [item.id, item]),
    );
    await Promise.all(
      instances.map(async (instance) => {
        if (instance.kind !== "agent" || instance.hostKey !== "local") {
          instance.agent = null;
          return;
        }
        let agent = agentById.get(instance.agentId) ?? null;
        if (!agent) {
          agent = await resolveAgentSummary(instance.agentId);
          if (agent) {
            agentById.set(agent.id, agent);
            agents?.items.push(agent);
          }
        }
        instance.agent = agent;
      }),
    );
    const anyPrivate = instances.some((item) => item.totalPrivateBytes != null);
    return {
      collectedAt: new Date().toISOString(),
      platform: process.platform,
      instanceCount: instances.length,
      processCount: instances.reduce((sum, item) => sum + item.processCount, 0),
      totalRssBytes: instances.reduce((sum, item) => sum + item.totalRssBytes, 0),
      totalPrivateBytes: anyPrivate
        ? instances.reduce((sum, item) => sum + (item.totalPrivateBytes ?? 0), 0)
        : null,
      system: systemCommit,
      instances,
      agents,
    };
  });

  server.handle(monitorCloseAgent, async ({ agentId }, { paseo }) => {
    const [agents, liveInstances] = await Promise.all([
      listAgentSessions(paseo),
      listAgentCliInstances(),
    ]);
    const target = liveInstances.instances.find((instance) => instance.agentId === agentId);
    const targetAgent =
      (agents?.items ?? []).find((item) => item.id === agentId) ?? (await resolveAgentSummary(agentId));
    // A closed or archived agent has no runtime left to close, but it can still
    // own leftover processes (e.g. a Playwright/Chrome tree). Kill those
    // directly instead of asking the daemon to close an agent that is gone.
    if (target && (targetAgent == null || targetAgent.status === "closed" || targetAgent.archivedAt != null)) {
      let killed = 0;
      const failures: string[] = [];
      for (const proc of target.processes) {
        try {
          process.kill(proc.pid, "SIGTERM");
          killed += 1;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            failures.push(`${proc.pid}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      return killed > 0
        ? { ok: true, error: null }
        : { ok: false, error: failures.join("; ") || "No leftover processes found" };
    }
    // The caller must be currently loaded by the daemon — agents owning a live
    // CLI process provably are. Try them first, then the target itself (also
    // loaded whenever it has a process), then the rest as a fallback sweep.
    const liveIds = new Set(
      liveInstances.instances.map((i) => i.agentId).filter((id): id is string => !!id),
    );
    const candidates = (agents?.items ?? [])
      .slice()
      .sort((a, b) => {
        const score = (s: AgentSessionSummary) =>
          (liveIds.has(s.id) ? 0 : 100) + (s.id === agentId ? 10 : 0) + (s.archivedAt ? 5 : 0);
        return score(a) - score(b);
      });
    const errors: string[] = [];
    for (const caller of candidates) {
      const endpoint = await readAgentMcpEndpoint(caller.id);
      if (!endpoint) continue;
      const result = await callAgentMcpTool(endpoint, "kill_agent", { agentId });
      if (result.ok) return { ok: true, error: null };
      errors.push(`${caller.id.slice(0, 7)}: ${result.error}`);
    }
    const messages = [...new Set(errors.map(describeCloseError))];
    return {
      ok: false,
      error: messages.join("; ") || "No calling agent available",
    };
  });

  server.handle(monitorKillProcesses, async ({ hostKey, pids }, { paseo }) => {
    const requested = [...new Set(pids)].filter((pid) => Number.isInteger(pid) && pid > 1);
    if (requested.length === 0) {
      return { ok: false, killed: 0, error: "Keine Prozesse ausgewählt" };
    }
    if (hostKey === "local") {
      const { instances } = await listAgentCliInstances();
      const allowed = new Set(collectTreePids(instances));
      const targets = requested.filter((pid) => allowed.has(pid));
      if (targets.length === 0) {
        return { ok: false, killed: 0, error: "Keine beendbaren Prozesse gefunden" };
      }
      let killed = 0;
      const failures: string[] = [];
      for (const pid of targets) {
        try {
          process.kill(pid, "SIGTERM");
          killed += 1;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            failures.push(`${pid}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      return {
        ok: killed > 0,
        killed,
        error: failures.length > 0 ? failures.join("; ") : null,
      };
    }
    return killRemoteHostProcesses(paseo, hostKey, requested);
  });
  return () => {};
}
