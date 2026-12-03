import { inflateSync } from "node:zlib";
import { buildInstances, collectTreePids, type AgentCliInstance, type RawProcess } from "./processes";

// Remote monitoring goes through Paseo's own connected hosts. The plugin gets
// the managing daemon's Paseo API, which exposes `hosts`; `hosts.client()`
// returns the API of the remote daemon. There we briefly open a terminal in an
// existing workspace, run a /proc scan and kill the terminal again. No SSH
// configuration and no extra daemon are needed.
const CACHE_MS = 15_000;

const REMOTE_SCAN_SCRIPT = String.raw`
import base64, json, os, time, zlib

PAGE_SIZE = os.sysconf("SC_PAGE_SIZE")
CLK_TCK = os.sysconf("SC_CLK_TCK")

def read(path, mode="r"):
    try:
        with open(path, mode) as handle:
            return handle.read()
    except Exception:
        return None

uptime_raw = read("/proc/uptime") or ""
try:
    boot_uptime = float(uptime_raw.split()[0])
except Exception:
    boot_uptime = None

processes = []
for entry in os.listdir("/proc"):
    if not entry.isdigit():
        continue
    pid = int(entry)
    stat = read("/proc/%d/stat" % pid)
    if not stat:
        continue
    left = stat.find("(")
    right = stat.rfind(")")
    if left < 0 or right < 0:
        continue
    name = stat[left + 1:right]
    rest = stat[right + 2:].split()
    if len(rest) < 22:
        continue
    try:
        ppid = int(rest[1])
        rss_bytes = int(rest[21]) * PAGE_SIZE
        start_ticks = int(rest[19])
    except ValueError:
        continue
    started_at = None
    if boot_uptime is not None:
        try:
            started_at = time.strftime(
                "%Y-%m-%dT%H:%M:%S.000Z",
                time.gmtime(time.time() - max(boot_uptime - start_ticks / CLK_TCK, 0)),
            )
        except Exception:
            started_at = None
    raw_cmd = read("/proc/%d/cmdline" % pid, "rb") or b""
    command = raw_cmd.replace(b"\0", b" ").strip().decode("utf-8", "replace")
    agent_id = None
    agent_cwd = None
    paseo_related = False
    raw_env = read("/proc/%d/environ" % pid, "rb")
    if raw_env:
        for item in raw_env.split(b"\0"):
            if item.startswith(b"PASEO_"):
                paseo_related = True
            if item.startswith(b"PASEO_AGENT_ID="):
                agent_id = item[15:].decode("utf-8", "replace")
            elif item.startswith(b"PASEO_AGENT_CWD="):
                agent_cwd = item[16:].decode("utf-8", "replace")
    processes.append({
        "pid": pid,
        "ppid": ppid,
        "name": name,
        "rssBytes": rss_bytes,
        "command": command,
        "startedAt": started_at,
        "agentId": agent_id,
        "agentCwd": agent_cwd,
        "paseoRelated": paseo_related,
    })

payload = base64.b64encode(zlib.compress(json.dumps(
    {"processes": processes}, separators=(",", ":")
).encode(), 6)).decode()

print("__CLI_MON_BEGIN__")
for offset in range(0, len(payload), 600):
    print(payload[offset:offset + 600])
print("__CLI_MON_END__")

# Keep the PTY alive long enough for the host to read the output.
time.sleep(4)
`;

interface HostSummary {
  registrationId: string;
  serverId: string | null;
  label: string | null;
  enabled: boolean;
  status: "connecting" | "online" | "offline" | "error" | "disabled";
  targetDescription: string;
}

interface HostDirectory {
  self: { serverId: string; label: string };
  hosts: HostSummary[];
}

interface RemoteTerminalHandle {
  capture(options?: { stripAnsi?: boolean }): Promise<{ lines: string[] }>;
  kill(): Promise<void>;
}

interface RemoteClient {
  workspaces: {
    list(options?: unknown): Promise<{ entries: Array<{ id: string }> }>;
  };
  terminals: {
    create(options: {
      workspaceId: string;
      name?: string;
      command?: string;
      args?: string[];
    }): Promise<RemoteTerminalHandle>;
  };
  dispose(): Promise<void>;
}

interface HostsApi {
  list(): Promise<HostDirectory>;
  client(serverId: string): Promise<RemoteClient>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseScan(text: string): RawProcess[] {
  const begin = text.lastIndexOf("__CLI_MON_BEGIN__");
  const end = text.lastIndexOf("__CLI_MON_END__");
  if (begin < 0 || end <= begin) throw new Error("Remote scan produced no payload");
  const payload = text
    .slice(begin + "__CLI_MON_BEGIN__".length, end)
    .replace(/[^A-Za-z0-9+/=]/g, "");
  const parsed = JSON.parse(inflateSync(Buffer.from(payload, "base64")).toString("utf8")) as {
    processes?: unknown;
  };
  const rows = Array.isArray(parsed.processes) ? parsed.processes : [];
  const processes: RawProcess[] = [];
  for (const row of rows) {
    const item = row as Partial<RawProcess>;
    if (typeof item.pid !== "number" || typeof item.name !== "string") continue;
    processes.push({
      pid: item.pid,
      ppid: typeof item.ppid === "number" ? item.ppid : 0,
      name: item.name,
      rssBytes: typeof item.rssBytes === "number" ? item.rssBytes : 0,
      privateBytes: null,
      command: typeof item.command === "string" ? item.command : "",
      startedAt: typeof item.startedAt === "string" ? item.startedAt : null,
      agentId: typeof item.agentId === "string" ? item.agentId : null,
      agentCwd: typeof item.agentCwd === "string" ? item.agentCwd : null,
      paseoRelated: item.paseoRelated === true,
    });
  }
  return processes;
}

async function waitForScan(handle: RemoteTerminalHandle): Promise<RawProcess[]> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const capture = await handle.capture({ stripAnsi: true });
      const text = capture.lines.join("");
      if (text.includes("__CLI_MON_END__")) return parseScan(text);
    } catch {
      // The PTY may not be attached yet; keep polling until the deadline.
    }
    await sleep(250);
  }
  throw new Error("Remote scan timed out");
}

async function scanHost(hosts: HostsApi, host: HostSummary): Promise<AgentCliInstance[] | null> {
  if (!host.serverId) return null;
  const client = await hosts.client(host.serverId);
  let handle: RemoteTerminalHandle | null = null;
  try {
    const workspaces = await client.workspaces.list();
    const workspace = workspaces.entries[0];
    if (!workspace) {
      console.error(`agent-cli-monitor: host ${host.serverId} has no workspace for the scan terminal`);
      return null;
    }
    handle = await client.terminals.create({
      workspaceId: workspace.id,
      name: "agent-cli-monitor",
      command: "python3",
      args: ["-c", REMOTE_SCAN_SCRIPT],
    });
    const processes = await waitForScan(handle);
    return buildInstances(processes, {
      key: host.serverId,
      label: host.label ?? host.targetDescription ?? host.serverId,
    });
  } finally {
    if (handle) await handle.kill().catch(() => {});
    await client.dispose().catch(() => {});
  }
}

const cache = new Map<string, { at: number; instances: AgentCliInstance[] | null }>();

export async function listRemoteHostInstances(paseo: unknown): Promise<AgentCliInstance[]> {
  const hosts = (paseo as { hosts?: HostsApi } | null)?.hosts;
  if (!hosts) return [];
  let directory: HostDirectory;
  try {
    directory = await hosts.list();
  } catch (error) {
    console.error("agent-cli-monitor: could not list Paseo hosts", error);
    return [];
  }
  const targets = directory.hosts.filter(
    (host) => host.enabled && host.status === "online" && host.serverId && host.serverId !== directory.self.serverId,
  );
  if (targets.length === 0) return [];
  const results = await Promise.all(
    targets.map(async (host) => {
      const key = host.serverId!;
      const cached = cache.get(key);
      if (cached && Date.now() - cached.at < CACHE_MS) return cached.instances;
      let instances: AgentCliInstance[] | null = null;
      try {
        instances = await scanHost(hosts, host);
      } catch (error) {
        console.error(`agent-cli-monitor: remote scan failed for host ${key}`, error);
      }
      cache.set(key, { at: Date.now(), instances });
      return instances;
    }),
  );
  return results.flatMap((instances) => instances ?? []);
}

export async function killRemoteHostProcesses(
  paseo: unknown,
  hostKey: string,
  pids: number[],
): Promise<{ ok: boolean; killed: number; error: string | null }> {
  const hosts = (paseo as { hosts?: HostsApi } | null)?.hosts;
  if (!hosts) return { ok: false, killed: 0, error: "Paseo host API is not available" };
  let directory: HostDirectory;
  try {
    directory = await hosts.list();
  } catch (error) {
    return { ok: false, killed: 0, error: error instanceof Error ? error.message : String(error) };
  }
  const host = directory.hosts.find(
    (entry) => entry.serverId === hostKey && entry.enabled && entry.status === "online",
  );
  if (!host) return { ok: false, killed: 0, error: "Host is not online" };

  const cached = cache.get(hostKey);
  let instances = cached && Date.now() - cached.at < 5_000 ? cached.instances : null;
  if (!instances) {
    try {
      instances = await scanHost(hosts, host);
    } catch (error) {
      return { ok: false, killed: 0, error: error instanceof Error ? error.message : String(error) };
    }
  }
  const allowed = new Set(collectTreePids(instances ?? []));
  const targets = [...new Set(pids)].filter((pid) => allowed.has(pid));
  if (targets.length === 0) {
    return { ok: false, killed: 0, error: "No killable processes found" };
  }

  const client = await hosts.client(hostKey);
  let handle: RemoteTerminalHandle | null = null;
  try {
    const workspaces = await client.workspaces.list();
    const workspace = workspaces.entries[0];
    if (!workspace) return { ok: false, killed: 0, error: "Host has no workspace" };
    handle = await client.terminals.create({
      workspaceId: workspace.id,
      name: "agent-cli-monitor-kill",
      command: "sh",
      args: ["-c", `kill -TERM ${targets.join(" ")}; sleep 1`],
    });
    await sleep(800);
    await handle.kill().catch(() => {});
    handle = null;
    cache.delete(hostKey);
    return { ok: true, killed: targets.length, error: null };
  } catch (error) {
    return { ok: false, killed: 0, error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (handle) await handle.kill().catch(() => {});
    await client.dispose().catch(() => {});
  }
}
