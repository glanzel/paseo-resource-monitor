import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentSessionSummary } from "./agents";

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;

export interface SystemCommit {
  committedBytes: number;
  commitLimitBytes: number;
}

export interface InstanceProcess {
  pid: number;
  name: string;
  rssBytes: number;
  privateBytes: number | null;
  command: string;
  startedAt: string | null;
}

// One row per agent. An agent owns every process carrying its PASEO_AGENT_ID
// plus their descendants, collected into a pid set so overlapping trees are
// only counted once. `pid`/`name` identify the heaviest process in the set —
// that is what the row is about when you are hunting memory.
export interface AgentCliInstance {
  kind: "agent" | "host";
  hostKey: string;
  hostLabel: string;
  groupKey: string;
  groupTitle: string;
  agentId: string;
  agentCwd: string | null;
  agent: AgentSessionSummary | null;
  pid: number;
  name: string;
  command: string;
  startedAt: string | null;
  processes: InstanceProcess[];
  processCount: number;
  totalRssBytes: number;
  totalPrivateBytes: number | null;
}

export interface RawProcess {
  pid: number;
  ppid: number;
  name: string;
  rssBytes: number;
  privateBytes: number | null;
  command: string;
  startedAt: string | null;
  agentId: string | null;
  agentCwd: string | null;
  /** True when the process inherited any PASEO_* environment marker. */
  paseoRelated: boolean;
}

function baseName(name: string): string {
  const tail = name.split(/[\\/]/).pop() ?? name;
  return tail.replace(/\.exe$/i, "").toLowerCase();
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

function parseEnvMarker(text: string): {
  agentId: string | null;
  agentCwd: string | null;
  paseoRelated: boolean;
} {
  let agentId: string | null = null;
  let agentCwd: string | null = null;
  let paseoRelated = false;
  for (const entry of text.split("\0")) {
    if (entry.startsWith("PASEO_")) paseoRelated = true;
    if (entry.startsWith("PASEO_AGENT_ID=")) agentId = entry.slice(15);
    else if (entry.startsWith("PASEO_AGENT_CWD=")) agentCwd = entry.slice(16);
  }
  return { agentId, agentCwd, paseoRelated };
}

// Reads PASEO_AGENT_ID / PASEO_AGENT_CWD out of every process's environment
// block via the PEB (NtQueryInformationProcess + ReadProcessMemory). The full
// scan costs roughly a quarter second for ~400 processes, so no name prefilter
// is needed — the env marker itself decides what is an agent.
const WINDOWS_PS_SCRIPT = String.raw`
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$source = @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class ProcEnv {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr h);
    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr h, int cls, byte[] pbi, int len, ref int retLen);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr read);

    public static string ReadEnvBlock(int pid, int maxBytes) {
        IntPtr h = OpenProcess(0x0410, false, pid); // QUERY_INFORMATION | VM_READ
        if (h == IntPtr.Zero) return "ERR:" + Marshal.GetLastWin32Error();
        try {
            byte[] pbi = new byte[48];
            int retLen = 0;
            int st = NtQueryInformationProcess(h, 0, pbi, pbi.Length, ref retLen);
            if (st != 0) return "ERR:0x" + st.ToString("x8");
            IntPtr peb = (IntPtr)BitConverter.ToInt64(pbi, 8);
            IntPtr pp = ReadPtr(h, (IntPtr)(peb.ToInt64() + 0x20));
            if (pp == IntPtr.Zero) return "ERR:ProcessParameters";
            IntPtr envPtr = ReadPtr(h, (IntPtr)(pp.ToInt64() + 0x80));
            if (envPtr == IntPtr.Zero) return "ERR:EnvironmentPtr";
            var sb = new StringBuilder();
            long offset = 0;
            int chunk = 8192;
            while (offset < maxBytes) {
                byte[] buf = new byte[chunk];
                IntPtr got;
                if (!ReadProcessMemory(h, (IntPtr)(envPtr.ToInt64() + offset), buf, (IntPtr)chunk, out got) || got.ToInt64() <= 0)
                    break;
                int n = (int)got.ToInt64();
                string s = Encoding.Unicode.GetString(buf, 0, n);
                sb.Append(s);
                if (s.IndexOf("\0\0") >= 0) break;
                offset += n;
            }
            return sb.ToString();
        } finally { CloseHandle(h); }
    }

    static IntPtr ReadPtr(IntPtr h, IntPtr addr) {
        byte[] buf = new byte[8];
        IntPtr got;
        if (!ReadProcessMemory(h, addr, buf, (IntPtr)8, out got) || got.ToInt64() != 8) return IntPtr.Zero;
        return (IntPtr)BitConverter.ToInt64(buf, 0);
    }
}
"@
Add-Type -TypeDefinition $source -Language CSharp
$rows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,WorkingSetSize,PrivatePageCount,CommandLine,CreationDate | ForEach-Object {
  $agentId = $null
  $agentCwd = $null
  $block = [ProcEnv]::ReadEnvBlock([int]$_.ProcessId, 262144)
  if ($block -and -not $block.StartsWith("ERR:")) {
    foreach ($entry in ($block -split "\0")) {
      if ($entry.StartsWith("PASEO_AGENT_ID=")) { $agentId = $entry.Substring(15) }
      elseif ($entry.StartsWith("PASEO_AGENT_CWD=")) { $agentCwd = $entry.Substring(16) }
    }
  }
  [pscustomobject]@{
    ProcessId = $_.ProcessId
    ParentProcessId = $_.ParentProcessId
    Name = $_.Name
    WorkingSetSize = $_.WorkingSetSize
    PrivatePageCount = $_.PrivatePageCount
    CommandLine = $_.CommandLine
    StartedAt = $(if ($_.CreationDate) { ([datetime]$_.CreationDate).ToUniversalTime().ToString("o") } else { $null })
    AgentId = $agentId
    AgentCwd = $agentCwd
  }
})
$committed = $null
$limit = $null
$mem = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -ne $mem) { $committed = $mem.CommittedBytes; $limit = $mem.CommitLimit }
[pscustomobject]@{
  processes = $rows
  committedBytes = $committed
  commitLimitBytes = $limit
} | ConvertTo-Json -Compress
`;

async function listWindows(): Promise<{ processes: RawProcess[]; systemCommit: SystemCommit | null }> {
  // Write the script on every invocation: temp cleaners may remove it between
  // refreshes, and rewriting also leaves no stale file for tampering.
  const scriptPath = join(tmpdir(), "paseo-agent-cli-monitor.ps1");
  await writeFile(scriptPath, WINDOWS_PS_SCRIPT, "utf8");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
    { maxBuffer: MAX_BUFFER },
  );
  const envelope = JSON.parse(stdout) as {
    processes?: unknown;
    committedBytes?: number | string | null;
    commitLimitBytes?: number | string | null;
  };
  const committedBytes = Number(envelope?.committedBytes);
  const commitLimitBytes = Number(envelope?.commitLimitBytes);
  const systemCommit =
    Number.isFinite(committedBytes) && committedBytes > 0 && Number.isFinite(commitLimitBytes) && commitLimitBytes > 0
      ? { committedBytes, commitLimitBytes }
      : null;
  const parsed = envelope?.processes;
  const rows = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  const out: RawProcess[] = [];
  for (const row of rows) {
    const r = row as {
      ProcessId?: number;
      ParentProcessId?: number;
      Name?: string;
      WorkingSetSize?: number;
      PrivatePageCount?: number | string | null;
      CommandLine?: string | null;
      StartedAt?: string | null;
      AgentId?: string | null;
      AgentCwd?: string | null;
    };
    if (!r.ProcessId || !r.Name) continue;
    out.push({
      pid: r.ProcessId,
      ppid: r.ParentProcessId ?? 0,
      name: r.Name,
      rssBytes: r.WorkingSetSize ?? 0,
      privateBytes: r.PrivatePageCount != null ? Number(r.PrivatePageCount) : null,
      command: r.CommandLine ?? "",
      startedAt: r.StartedAt ?? null,
      agentId: r.AgentId ?? null,
      agentCwd: r.AgentCwd ?? null,
      paseoRelated: Boolean(r.AgentId || r.AgentCwd),
    });
  }
  return { processes: out, systemCommit };
}

// `ps -o etime=` reports [[dd-]hh:]mm:ss — no locale issues unlike lstart.
function parseEtime(text: string): string | null {
  const match = /(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)/.exec(text);
  if (!match) return null;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3]);
  const seconds = Number(match[4]);
  const elapsedMs = ((days * 24 + hours) * 60 + minutes) * 60_000 + seconds * 1000;
  const date = new Date(Date.now() - elapsedMs);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function listPosix(): Promise<RawProcess[]> {
  const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid=,rss=,comm=,etime=,args="], {
    maxBuffer: MAX_BUFFER,
  });
  const out: RawProcess[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const [, pidText, ppidText, rssKbText, comm, etime, args] = match;
    out.push({
      pid: Number(pidText),
      ppid: Number(ppidText),
      name: comm.split("/").pop() ?? comm,
      rssBytes: Number(rssKbText) * 1024,
      privateBytes: null,
      command: args,
      startedAt: parseEtime(etime),
      agentId: null,
      agentCwd: null,
      paseoRelated: false,
    });
  }
  return out;
}

// Linux exposes exact per-process environments through /proc.
async function fillLinuxEnvironments(processes: RawProcess[]): Promise<void> {
  await Promise.all(
    processes.map(async (proc) => {
      try {
        const raw = await readFile(`/proc/${proc.pid}/environ`);
        const env = parseEnvMarker(raw.toString("utf8"));
        proc.agentId = env.agentId;
        proc.agentCwd = env.agentCwd;
        proc.paseoRelated = env.paseoRelated;
      } catch {
        // Unreadable (kernel threads, other users) — stays unmarked.
      }
    }),
  );
}

// Other POSIX systems (macOS) have no /proc; `ps eww` appends the environment
// after the command line for processes owned by the caller.
async function fillPsEnvironments(processes: RawProcess[]): Promise<void> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync("ps", ["eww", "-Ao", "pid=,command="], {
      maxBuffer: MAX_BUFFER,
    }));
  } catch {
    return;
  }
  const envByPid = new Map<
    number,
    { agentId: string | null; agentCwd: string | null; paseoRelated: boolean }
  >();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const tail = match[2];
    if (!tail.includes("PASEO_")) continue;
    const agentId = /PASEO_AGENT_ID=(\S+)/.exec(tail)?.[1] ?? null;
    const agentCwd =
      /PASEO_AGENT_CWD=(.+?)(?=\s+[A-Za-z_][A-Za-z0-9_]*=|\s*$)/.exec(tail)?.[1] ?? null;
    envByPid.set(Number(match[1]), { agentId, agentCwd, paseoRelated: true });
  }
  for (const proc of processes) {
    const env = envByPid.get(proc.pid);
    if (env) {
      proc.agentId = env.agentId;
      proc.agentCwd = env.agentCwd;
      proc.paseoRelated = env.paseoRelated;
    }
  }
}

// The daemon stamps PASEO_AGENT_ID / PASEO_AGENT_CWD into every agent's launch
// environment, and descendants inherit them. Every process carrying the marker
// belongs to that agent, and so do its descendants.
//
// Every row belongs to a host (local or a connected Paseo host) and one of five
// buckets. Paseo's own processes are classified by executable/command, agent
// sessions run under opencode, ocserve gets its own bucket, and everything else
// is grouped by its process-tree root into subprocesses or orphans.
export type Bucket = "paseo-ui" | "paseo-daemon" | "opencode" | "ocserve";

export interface HostInfo {
  key: string;
  label: string;
}

const BUCKETS: Record<Bucket, { title: string; order: number }> = {
  "paseo-ui": { title: "Paseo UI", order: 10 },
  "paseo-daemon": { title: "Paseo daemon", order: 20 },
  opencode: { title: "opencode", order: 30 },
  ocserve: { title: "ocserve", order: 40 },
};

const HOST_ROLES: Record<string, { title: string; order: number; bucket: Bucket }> = {
  "paseo-launcher": { title: "Paseo launcher (AppImage)", order: 10, bucket: "paseo-ui" },
  "paseo-app": { title: "Paseo app (Electron main)", order: 20, bucket: "paseo-ui" },
  "paseo-renderer": { title: "Paseo UI renderer", order: 30, bucket: "paseo-ui" },
  "paseo-gpu": { title: "Paseo GPU process", order: 40, bucket: "paseo-ui" },
  "paseo-network": { title: "Paseo network service", order: 50, bucket: "paseo-ui" },
  "paseo-zygote": { title: "Paseo Chromium helpers", order: 60, bucket: "paseo-ui" },
  "paseo-supervisor": { title: "Paseo supervisor", order: 70, bucket: "paseo-daemon" },
  "paseo-daemon": { title: "Paseo daemon", order: 80, bucket: "paseo-daemon" },
  "paseo-terminal": { title: "Paseo terminal", order: 90, bucket: "paseo-daemon" },
  "paseo-maintenance": { title: "Paseo maintenance", order: 95, bucket: "paseo-daemon" },
  "paseo-plugins": { title: "Paseo plugin host", order: 100, bucket: "paseo-daemon" },
  "opencode-server": { title: "opencode server", order: 110, bucket: "opencode" },
  "opencode": { title: "opencode processes", order: 120, bucket: "opencode" },
  "ocserve-server": { title: "ocserve server", order: 130, bucket: "ocserve" },
  "ocserve": { title: "ocserve processes", order: 140, bucket: "ocserve" },
  "jcode-server": { title: "jcode server", order: 150, bucket: "opencode" },
  "jcode": { title: "jcode processes", order: 160, bucket: "opencode" },
};

function classifyHostRole(proc: RawProcess): string | null {
  const name = proc.name.toLowerCase();
  const cmd = `${name} ${proc.command}`.toLowerCase();
  // Match the executable, not arguments that merely mention the name (for
  // example jcode's `systemd-inhibit --who=jcode`).
  const firstToken = proc.command.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  const isOcserve = name.includes("ocserve") || firstToken.includes("ocserve");
  const isOpenCode = name.includes("opencode") || firstToken.includes("opencode");
  const isJcode = name.includes("jcode") || firstToken.includes("jcode");
  // Only Paseo's own Electron processes may be classified by Chromium's
  // --type flag; every other Chromium app (Chrome, Mattermost, Tabby, …) uses
  // the same flags and must not be pulled into the Paseo groups.
  const isPaseoBin =
    name.startsWith("paseo.bin") ||
    name.startsWith("paseo.exe") ||
    cmd.includes("/paseo.bin") ||
    cmd.includes("paseo.bin ") ||
    cmd.includes("paseo.exe") ||
    cmd.includes("paseo helper") ||
    (cmd.includes("paseo") && cmd.includes("--type="));

  // Paseo's cleanup/reaper services run under s6 inside the remote container.
  if (
    cmd.includes("paseo-cleanup") ||
    cmd.includes("paseo-reaper") ||
    cmd.includes("s6-supervise paseo")
  ) {
    return "paseo-maintenance";
  }
  // Paseo's terminal/plugin workers are plain Node processes on some hosts.
  if (cmd.includes("terminal-worker.mjs") || cmd.includes("terminal-worker-process.js")) return "paseo-terminal";
  if (cmd.includes("plugin-process.js") && cmd.includes("getpaseo")) return "paseo-plugins";
  if (cmd.includes("paseo-x86_64.appimage") || (cmd.includes("appimaged") && cmd.includes("paseo"))) {
    return "paseo-launcher";
  }
  if (isPaseoBin) {
    if (cmd.includes("plugin-process.js")) return "paseo-plugins";
    if (cmd.includes("terminal-worker-process.js") || cmd.includes("terminal-worker.mjs")) return "paseo-terminal";
    if (cmd.includes("--type=renderer")) return "paseo-renderer";
    if (cmd.includes("--type=gpu-process")) return "paseo-gpu";
    if (cmd.includes("--type=utility")) return "paseo-network";
    if (cmd.includes("--type=zygote")) return "paseo-zygote";
    return "paseo-app";
  }
  if (cmd.includes("paseo daemon")) return "paseo-daemon";
  if (cmd.includes("paseo supervisor")) return "paseo-supervisor";
  if (isOcserve && cmd.includes("serve")) return "ocserve-server";
  if (isOcserve) return "ocserve";
  if (isOpenCode && cmd.includes("serve")) return "opencode-server";
  if (isOpenCode) return "opencode";
  if (isJcode && cmd.includes(" serve")) return "jcode-server";
  if (isJcode) return "jcode";
  return null;
}

function addProcess(instance: AgentCliInstance, proc: RawProcess): void {
  instance.processes.push({
    pid: proc.pid,
    name: baseName(proc.name),
    rssBytes: proc.rssBytes,
    privateBytes: proc.privateBytes,
    command: truncate(proc.command, 240),
    startedAt: proc.startedAt,
  });
  instance.processCount += 1;
  instance.totalRssBytes += proc.rssBytes;
  if (proc.privateBytes != null) {
    instance.totalPrivateBytes = (instance.totalPrivateBytes ?? 0) + proc.privateBytes;
  }
  if (proc.startedAt && (instance.startedAt == null || Date.parse(proc.startedAt) < Date.parse(instance.startedAt))) {
    instance.startedAt = proc.startedAt;
  }
}

function finalizeInstance(instance: AgentCliInstance): void {
  instance.processes.sort((a, b) => (b.privateBytes ?? b.rssBytes) - (a.privateBytes ?? a.rssBytes));
  const heaviest = instance.processes[0];
  if (!heaviest) return;
  instance.pid = heaviest.pid;
  instance.command = heaviest.command;
}

function emptyInstance(host: HostInfo, bucket: Bucket, agentId: string, proc: RawProcess): AgentCliInstance {
  return {
    kind: "host",
    hostKey: host.key,
    hostLabel: host.label,
    groupKey: bucket,
    groupTitle: BUCKETS[bucket].title,
    agentId,
    agentCwd: null,
    agent: null,
    pid: proc.pid,
    name: baseName(proc.name),
    command: truncate(proc.command, 240),
    startedAt: proc.startedAt,
    processes: [],
    processCount: 0,
    totalRssBytes: 0,
    totalPrivateBytes: null,
  };
}

export function buildInstances(processes: RawProcess[], host: HostInfo): AgentCliInstance[] {
  const childrenByPpid = new Map<number, RawProcess[]>();
  const processByPid = new Map<number, RawProcess>();
  for (const proc of processes) {
    processByPid.set(proc.pid, proc);
    const list = childrenByPpid.get(proc.ppid);
    if (list) list.push(proc);
    else childrenByPpid.set(proc.ppid, [proc]);
  }

  const markedByAgent = new Map<string, RawProcess[]>();
  for (const proc of processes) {
    if (!proc.agentId) continue;
    const list = markedByAgent.get(proc.agentId);
    if (list) list.push(proc);
    else markedByAgent.set(proc.agentId, [proc]);
  }

  const instances: AgentCliInstance[] = [];
  const assigned = new Set<number>();
  const assignedBucket = new Map<number, Bucket>();

  // Agent sessions and every process carrying/inheriting their marker.
  for (const [agentId, marked] of markedByAgent) {
    const owned = new Map<number, RawProcess>();
    const queue = [...marked];
    while (queue.length > 0) {
      const proc = queue.shift()!;
      if (owned.has(proc.pid)) continue;
      owned.set(proc.pid, proc);
      for (const child of childrenByPpid.get(proc.pid) ?? []) {
        if (child.agentId && child.agentId !== agentId) continue;
        queue.push(child);
      }
    }

    const members = [...owned.values()];
    for (const proc of members) {
      assigned.add(proc.pid);
      assignedBucket.set(proc.pid, "opencode");
    }
    members.sort((a, b) => (b.privateBytes ?? b.rssBytes) - (a.privateBytes ?? a.rssBytes));
    const heaviest = members[0];
    const instance = emptyInstance(
      host,
      "opencode",
      host.key === "local" ? agentId : `${host.key}:${agentId}`,
      heaviest,
    );
    instance.kind = "agent";
    instance.agentCwd = marked.find((proc) => proc.agentCwd)?.agentCwd ?? null;
    instance.name = baseName(heaviest.name);
    for (const proc of members) addProcess(instance, proc);
    instances.push(instance);
  }

  // Paseo / opencode / ocserve host processes themselves. Their unclassified
  // children are not folded in: they show up as subprocesses below.
  const roleByPid = new Map<number, string>();
  for (const proc of processes) {
    if (assigned.has(proc.pid)) continue;
    const role = classifyHostRole(proc);
    if (role) roleByPid.set(proc.pid, role);
  }

  // The s6-spawned cleanup/reaper services have their own shell and sleep
  // children. Fold those descendants into the maintenance role; otherwise they
  // look like orphaned leftovers and would be offered for killing.
  const maintenanceCache = new Map<number, boolean>();
  const isMaintenanceDescendant = (proc: RawProcess, seen = new Set<number>()): boolean => {
    const cached = maintenanceCache.get(proc.pid);
    if (cached !== undefined) return cached;
    if (seen.has(proc.pid)) return false;
    seen.add(proc.pid);
    const parent = processByPid.get(proc.ppid);
    const result = parent
      ? roleByPid.get(parent.pid) === "paseo-maintenance" || isMaintenanceDescendant(parent, seen)
      : false;
    maintenanceCache.set(proc.pid, result);
    return result;
  };
  for (const proc of processes) {
    if (assigned.has(proc.pid) || roleByPid.has(proc.pid)) continue;
    if (isMaintenanceDescendant(proc)) roleByPid.set(proc.pid, "paseo-maintenance");
  }

  const roleGroups = new Map<string, AgentCliInstance>();
  for (const [pid, role] of roleByPid) {
    const proc = processByPid.get(pid);
    if (!proc) continue;
    const bucket = HOST_ROLES[role].bucket;
    assigned.add(pid);
    assignedBucket.set(pid, bucket);
    let instance = roleGroups.get(role);
    if (!instance) {
      instance = emptyInstance(host, bucket, `host:${host.key}:${role}`, proc);
      instance.name = HOST_ROLES[role].title;
      roleGroups.set(role, instance);
    }
    addProcess(instance, proc);
  }
  for (const instance of roleGroups.values()) {
    finalizeInstance(instance);
    instances.push(instance);
  }

  // Everything left becomes a subprocess tree, but only when it descends from
  // a Paseo/opencode/ocserve process. Unrelated desktop apps and system
  // services are not "Paseo subprocesses" and stay hidden. A tree is rooted at
  // the first process below the classified parent; a Paseo-related process
  // whose parent is gone goes to the orphan bucket.
  type RootResult = { section: Bucket | null; rootPid: number | null; orphan: boolean };
  const rootCache = new Map<number, RootResult>();
  const rootFor = (proc: RawProcess): RootResult => {
    const cached = rootCache.get(proc.pid);
    if (cached) return cached;
    let current = proc;
    let related = proc.paseoRelated;
    const seen = new Set<number>();
    const result = ((): RootResult => {
      while (true) {
        if (seen.has(current.pid)) return { section: null, rootPid: null, orphan: false };
        seen.add(current.pid);
        const parent = processByPid.get(current.ppid);
        if (!parent) {
          return related
            ? { section: "paseo-daemon", rootPid: current.pid, orphan: true }
            : { section: null, rootPid: null, orphan: false };
        }
        if (assigned.has(parent.pid)) {
          return {
            section: assignedBucket.get(parent.pid) ?? "paseo-daemon",
            rootPid: current.pid,
            orphan: false,
          };
        }
        if (parent.pid === 1 || parent.ppid === 0 || /^(systemd|init)$/i.test(parent.name)) {
          return related
            ? { section: "paseo-daemon", rootPid: current.pid, orphan: true }
            : { section: null, rootPid: null, orphan: false };
        }
        if (parent.paseoRelated) related = true;
        current = parent;
      }
    })();
    rootCache.set(proc.pid, result);
    return result;
  };

  const trees = new Map<number, { section: Bucket; orphan: boolean; members: RawProcess[] }>();
  for (const proc of processes) {
    if (assigned.has(proc.pid)) continue;
    if (proc.rssBytes <= 0) continue;
    const root = rootFor(proc);
    if (!root.section || root.rootPid == null) continue;
    let tree = trees.get(root.rootPid);
    if (!tree) {
      tree = { section: root.section, orphan: root.orphan, members: [] };
      trees.set(root.rootPid, tree);
    }
    tree.orphan = tree.orphan || root.orphan;
    tree.members.push(proc);
  }

  // Merge trees whose heaviest process has the same name, e.g. several shell
  // wrappers around granian workers become one "granian" row. Trees stay in
  // the section of the process they descend from (UI, daemon, opencode, ocserve).
  const treeGroups = new Map<string, AgentCliInstance>();
  for (const tree of trees.values()) {
    const heaviest = tree.members.reduce((a, b) => (b.rssBytes > a.rssBytes ? b : a), tree.members[0]);
    const name = baseName(heaviest.name);
    const key = `${tree.section}:${tree.orphan}:${name}`;
    let instance = treeGroups.get(key);
    if (!instance) {
      instance = emptyInstance(
        host,
        tree.section,
        `host:${host.key}:${tree.section}:${tree.orphan ? "leftover" : "sub"}:${name}`,
        heaviest,
      );
      instance.name = tree.orphan ? `${name} (verwaist)` : name;
      treeGroups.set(key, instance);
    }
    for (const proc of tree.members) addProcess(instance, proc);
  }
  for (const instance of treeGroups.values()) {
    finalizeInstance(instance);
    // Keep the subprocess list readable: tiny trees are not worth a row, but
    // leftovers should always be visible so they can be cleaned up.
    if (instance.totalRssBytes < 8 * 1024 * 1024 && !instance.agentId.includes(":leftover:")) continue;
    instances.push(instance);
  }

  const bucketOrder = (key: string) => BUCKETS[key as Bucket]?.order ?? 99;
  const hostRank = (key: string) => (key === "local" ? 0 : 1);
  return instances.sort((a, b) => {
    const bucket = bucketOrder(a.groupKey) - bucketOrder(b.groupKey);
    if (bucket !== 0) return bucket;
    const host = hostRank(a.hostKey) - hostRank(b.hostKey);
    if (host !== 0) return host;
    if (a.hostLabel !== b.hostLabel) return a.hostLabel.localeCompare(b.hostLabel);
    if (a.kind !== b.kind) return a.kind === "agent" ? -1 : 1;
    return (b.totalPrivateBytes ?? b.totalRssBytes) - (a.totalPrivateBytes ?? a.totalRssBytes);
  });
}

// Linux reports the same commit-charge numbers as Windows' \Memory\ counters.
async function readLinuxSystemCommit(): Promise<SystemCommit | null> {
  try {
    const raw = await readFile("/proc/meminfo", "utf8");
    const committed = /^Committed_AS:\s*(\d+)\s+kB/im.exec(raw);
    const limit = /^CommitLimit:\s*(\d+)\s+kB/im.exec(raw);
    if (!committed || !limit) return null;
    return {
      committedBytes: Number(committed[1]) * 1024,
      commitLimitBytes: Number(limit[1]) * 1024,
    };
  } catch {
    return null;
  }
}

export interface AgentCliScan {
  instances: AgentCliInstance[];
  systemCommit: SystemCommit | null;
}

/** PIDs that belong to a subprocess or leftover tree and may be terminated. */
export function collectTreePids(instances: AgentCliInstance[], leftoverOnly = false): number[] {
  const pids = new Set<number>();
  for (const instance of instances) {
    if (!instance.agentId.includes(":sub:") && !instance.agentId.includes(":leftover:")) continue;
    if (leftoverOnly && !instance.agentId.includes(":leftover:")) continue;
    for (const proc of instance.processes) pids.add(proc.pid);
  }
  return [...pids];
}

export async function listAgentCliInstances(
  host: HostInfo = { key: "local", label: hostname() },
): Promise<AgentCliScan> {
  let processes: RawProcess[];
  let systemCommit: SystemCommit | null = null;
  if (process.platform === "win32") {
    ({ processes, systemCommit } = await listWindows());
  } else {
    processes = await listPosix();
    if (process.platform === "linux") {
      systemCommit = await readLinuxSystemCommit();
    }
  }
  if (process.platform === "linux") {
    await fillLinuxEnvironments(processes);
  } else if (process.platform !== "win32") {
    await fillPsEnvironments(processes);
  }
  const instances = buildInstances(processes, host);
  return { instances, systemCommit };
}
