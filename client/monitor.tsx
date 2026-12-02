import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, useWindowDimensions, View } from "react-native";
import {
  monitorCloseAgent,
  monitorKillProcesses,
  monitorSnapshot,
  type MonitorSnapshot,
} from "../shared/monitor";

export const MONITOR_QUERY_KEY = ["agent-cli-monitor.snapshot"];

// Keep rows compact enough that the whole overview fits on one page.
const TOP_PROCESSES = 3;

// Below this size the child-process breakdown is more noise than signal, and
// single-process rows would just repeat their own name.
const SUBPROCESS_MIN_BYTES = 150 * 1048576;

// Tiny helper processes are not worth a line in the breakdown.
const PROCESS_MIN_BYTES = 8 * 1048576;

// Idle rows past this threshold (and not running) are flagged as safe to close.
const IDLE_CLOSE_HOURS = 12;

export function formatMb(bytes: number): string {
  return (bytes / 1048576).toFixed(0);
}

export function formatGb(bytes: number): string {
  return (bytes / 1073741824).toFixed(1);
}

// Group totals are big enough that MB gets unreadable; rows keep MB precision.
export function formatBytes(bytes: number): string {
  return bytes >= 1073741824 ? `${formatGb(bytes)} GB` : `${formatMb(bytes)} MB`;
}

function formatClock(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleTimeString();
}

function formatAge(iso: string): string | null {
  const ms = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(ms) || ms < 0) return null;
  const minutes = Math.floor(ms / 60000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
  return `${Math.floor(hours / 24)}d`;
}

function formatLastUsed(iso: string): string | null {
  const ms = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(ms) || ms < 0) return null;
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

type MonitorScreenProps = Pick<PluginScreenProps, "theme" | "layout" | "navigation"> & {
  dense?: boolean;
  onClose?: () => void;
  popover?: boolean;
};

type KillTarget = {
  key: string;
  hostKey: string;
  name: string;
  memory: number;
  processCount: number;
  pids: number[];
  processes: MonitorSnapshot["instances"][number]["processes"];
};

type KillDialogState = {
  hostKey: string;
  hostLabel: string;
  title: string;
  targets: KillTarget[];
  scope: "leftovers" | "tree";
};

type KillResult = {
  requested: number;
  checkedPids: number[];
  remaining: number[];
  error: string | null;
};

export function MonitorScreen({
  theme,
  layout,
  navigation,
  dense = false,
  onClose,
  popover = false,
}: MonitorScreenProps) {
  const snapshot = useRpc(monitorSnapshot);
  const closeAgent = useRpc(monitorCloseAgent);
  const killProcesses = useRpc(monitorKillProcesses);
  const query = useQuery({
    queryKey: MONITOR_QUERY_KEY,
    queryFn: () => snapshot({}),
    staleTime: Infinity,
  });
  const data = query.data;
  const compact = dense || layout.compact;
  const window = useWindowDimensions();
  const [closingAgentId, setClosingAgentId] = useState<string | null>(null);
  const [closeError, setCloseError] = useState<string | null>(null);
  const [killDialog, setKillDialog] = useState<KillDialogState | null>(null);
  const [selectedTargets, setSelectedTargets] = useState<Set<string>>(new Set());
  const [killing, setKilling] = useState(false);
  const [killError, setKillError] = useState<string | null>(null);
  const [killResult, setKillResult] = useState<KillResult | null>(null);
  const pollTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(
    () => () => {
      for (const timer of pollTimers.current) clearTimeout(timer);
    },
    [],
  );

  // The provider exits asynchronously after closeAgent persists the snapshot.
  // Poll with a widening delay and stop as soon as the instance disappears.
  const pollClosed = (agentId: string, attempt = 0) => {
    const delays = [1_000, 2_000, 4_000];
    if (attempt >= delays.length) return;
    const timer = setTimeout(() => {
      void query.refetch().then((result) => {
        const stillRunning = result.data?.instances.some((item) => item.agentId === agentId);
        if (stillRunning) pollClosed(agentId, attempt + 1);
      });
    }, delays[attempt]);
    pollTimers.current.push(timer);
  };

  const handleClose = (agentId: string) => {
    if (closingAgentId === agentId) return;
    setClosingAgentId(agentId);
    setCloseError(null);
    void closeAgent({ agentId })
      .then((res) => {
        if (!res.ok) setCloseError(res.error ?? "Close failed");
        void query.refetch();
        pollClosed(agentId);
      })
      .catch((error) => setCloseError(error instanceof Error ? error.message : String(error)))
      .finally(() => setClosingAgentId(null));
  };

  const toTarget = (instance: MonitorSnapshot["instances"][number]): KillTarget => ({
    key: instance.agentId,
    hostKey: instance.hostKey,
    name: instance.name,
    memory: instance.totalRssBytes,
    processCount: instance.processCount,
    pids: instance.processes.map((proc) => proc.pid),
    processes: instance.processes,
  });

  const openKillDialog = (
    hostKey: string,
    hostLabel: string,
    title: string,
    targets: KillTarget[],
    scope: "leftovers" | "tree",
  ) => {
    if (targets.length === 0) return;
    setKillDialog({ hostKey, hostLabel, title, targets, scope });
    setSelectedTargets(new Set(targets.map((target) => target.key)));
    setKillResult(null);
    setKillError(null);
  };

  const openHostLeftovers = (host: {
    key: string;
    label: string;
    sections: Array<{ instances: MonitorSnapshot["instances"] }>;
  }) => {
    const targets = host.sections
      .flatMap((section) => section.instances)
      .filter((instance) => instance.agentId.includes(":leftover:"))
      .map(toTarget);
    openKillDialog(host.key, host.label, `Leftovers · ${host.label}`, targets, "leftovers");
  };

  const openTreeKill = (instance: MonitorSnapshot["instances"][number]) =>
    openKillDialog(
      instance.hostKey,
      instance.hostLabel,
      `Prozesse beenden · ${instance.name}`,
      [toTarget(instance)],
      "tree",
    );

  const toggleTarget = (key: string) => {
    setSelectedTargets((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const closeKillDialog = () => {
    if (killing) return;
    setKillDialog(null);
    setKillResult(null);
    setKillError(null);
  };

  const confirmKill = async () => {
    if (!killDialog || killing) return;
    const targets = killDialog.targets.filter((target) => selectedTargets.has(target.key));
    const pids = [...new Set(targets.flatMap((target) => target.pids))];
    if (pids.length === 0) return;
    setKilling(true);
    setKillError(null);
    setKillResult(null);
    try {
      const result = await killProcesses({ hostKey: killDialog.hostKey, pids });
      const refreshed = await query.refetch();
      const alivePids = new Set<number>();
      for (const instance of refreshed.data?.instances ?? []) {
        for (const proc of instance.processes) alivePids.add(proc.pid);
      }
      setKillResult({
        requested: pids.length,
        checkedPids: pids,
        remaining: pids.filter((pid) => alivePids.has(pid)),
        error: result.ok ? null : result.error,
      });
      if (killDialog.scope === "leftovers") {
        const newTargets = (refreshed.data?.instances ?? [])
          .filter(
            (instance) =>
              instance.hostKey === killDialog.hostKey && instance.agentId.includes(":leftover:"),
          )
          .map(toTarget);
        setKillDialog({
          ...killDialog,
          title: `Leftovers · ${killDialog.hostLabel}`,
          targets: newTargets,
        });
        setSelectedTargets(new Set(newTargets.map((target) => target.key)));
      }
    } catch (error) {
      setKillError(error instanceof Error ? error.message : String(error));
    } finally {
      setKilling(false);
    }
  };

  const refreshKillDialog = async () => {
    if (!killDialog || killing) return;
    const refreshed = await query.refetch();
    const instances = refreshed.data?.instances ?? [];
    if (killDialog.scope === "leftovers") {
      const newTargets = instances
        .filter(
          (instance) =>
            instance.hostKey === killDialog.hostKey && instance.agentId.includes(":leftover:"),
        )
        .map(toTarget);
      setKillDialog({
        ...killDialog,
        title: `Leftovers · ${killDialog.hostLabel}`,
        targets: newTargets,
      });
      setSelectedTargets(new Set(newTargets.map((target) => target.key)));
    } else {
      const key = killDialog.targets[0]?.key;
      const next = key ? instances.find((instance) => instance.agentId === key) : undefined;
      const newTargets = next ? [toTarget(next)] : [];
      setKillDialog({ ...killDialog, targets: newTargets });
      setSelectedTargets(new Set(newTargets.map((target) => target.key)));
    }
    setKillResult(null);
    setKillError(null);
  };

  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        ...(popover
          ? { height: Math.max(480, window.height - 16), maxHeight: window.height - 16 }
          : {}),
        padding: popover ? 10 : compact ? 16 : 24,
        gap: popover ? 8 : compact ? 10 : 14,
        backgroundColor: theme.colors.surface0,
      },
      topBar: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
      topBarText: { flex: 1, minWidth: 0 },
      topBarTitle: { color: theme.colors.foreground, fontSize: compact ? 16 : 18, fontWeight: "700" as const },
      topBarMeta: { color: theme.colors.foregroundMuted, fontSize: 11, marginTop: 1 },
      topBarActions: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
      iconButton: { paddingHorizontal: 6, paddingVertical: 2 },
      iconButtonText: { color: theme.colors.foregroundMuted, fontSize: 18, lineHeight: 18 },
      refreshButton: {
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      refreshButtonText: { color: theme.colors.accent, fontSize: 11, fontWeight: "600" as const },
      usageOverview: { gap: 6 },
      usageBar: {
        flexDirection: "row" as const,
        height: 7,
        borderRadius: 999,
        overflow: "hidden" as const,
        backgroundColor: theme.colors.surface2,
      },
      usageSegment: { height: 7 },
      usageLegend: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 10 },
      legendItem: { flexDirection: "row" as const, alignItems: "center" as const, gap: 5 },
      legendDot: { width: 7, height: 7, borderRadius: 999 },
      legendText: { color: theme.colors.foregroundMuted, fontSize: 10 },
      sectionTitle: { color: theme.colors.foregroundMuted, fontSize: 11, marginTop: 2 },
      hostCard: {
        backgroundColor: theme.colors.surface1,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        paddingHorizontal: 10,
        paddingVertical: 8,
        gap: 4,
        marginBottom: 12,
      },
      hostHeaderRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
      hostToggle: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6, flex: 1, minWidth: 0 },
      hostTitle: { color: theme.colors.foreground, fontSize: compact ? 15 : 17, fontWeight: "700" as const },
      hostMeta: { color: theme.colors.foregroundMuted, fontSize: 10, marginTop: 1 },
      hostActions: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
      hostBarTrack: { height: 4, borderRadius: 999, backgroundColor: theme.colors.surface2, overflow: "hidden" as const },
      hostBarFill: { height: 4, borderRadius: 999 },
      chevron: { color: theme.colors.foregroundMuted, fontSize: 11, width: 12 },
      groupBlock: { paddingTop: 4 },
      groupHeader: { paddingVertical: 5, gap: 3 },
      groupTitleRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
      wsName: {
        color: theme.colors.foreground,
        fontSize: compact ? 13 : 14,
        fontWeight: "600" as const,
        flexShrink: 1,
      },
      groupMeta: { color: theme.colors.foregroundMuted, fontSize: 10 },
      groupMem: {
        color: theme.colors.foreground,
        fontSize: 12,
        marginLeft: "auto" as const,
        textAlign: "right" as const,
        fontVariant: ["tabular-nums" as const],
      },
      sectionBarTrack: { height: 3, borderRadius: 999, backgroundColor: theme.colors.surface2, overflow: "hidden" as const },
      sectionBarFill: { height: 3, borderRadius: 999 },
      instanceBlock: { paddingVertical: compact ? 5 : 6, paddingLeft: 12, gap: 2 },
      titleRow: { flexDirection: "row" as const, alignItems: "flex-start" as const, gap: 8 },
      titleBlock: { flex: 1, minWidth: 0, gap: 1 },
      name: { color: theme.colors.foreground, fontSize: compact ? 12 : 13, fontWeight: "500" as const },
      nameLink: { color: theme.colors.accent, fontSize: compact ? 12 : 13, fontWeight: "500" as const },
      metricsRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
      meta: { color: theme.colors.foregroundMuted, fontSize: 10, flex: 1, minWidth: 0 },
      memDim: { color: theme.colors.foregroundMuted },
      mem: {
        color: theme.colors.foreground,
        fontSize: 12,
        minWidth: compact ? 88 : 104,
        textAlign: "right" as const,
        fontVariant: ["tabular-nums" as const],
      },
      killButton: {
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
      },
      killButtonText: { color: theme.colors.statusDanger, fontSize: 10 },
      confirmRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
      confirmText: { color: theme.colors.statusDanger, fontSize: 10 },
      confirmYes: { color: theme.colors.statusDanger, fontSize: 10, fontWeight: "700" as const },
      confirmNo: { color: theme.colors.foregroundMuted, fontSize: 10 },
      closeButton: {
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.foregroundMuted,
      },
      closeButtonText: { color: theme.colors.foregroundMuted, fontSize: 11 },
      idleBadge: { color: theme.colors.statusWarning, fontSize: 11 },
      closeButtonIdle: { borderColor: theme.colors.statusWarning },
      closeButtonIdleText: { color: theme.colors.statusWarning },
      processRow: { color: theme.colors.foregroundMuted, fontSize: 10, marginLeft: 14 },
      overlay: {
        position: "absolute" as const,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: "rgba(0,0,0,0.45)",
        alignItems: "center" as const,
        justifyContent: "center" as const,
        padding: 12,
        zIndex: 10,
      },
      dialog: {
        width: "100%" as const,
        maxWidth: 520,
        maxHeight: "85%" as const,
        backgroundColor: theme.colors.surface1,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: theme.colors.border,
        padding: 12,
        gap: 8,
      },
      dialogHeader: { flexDirection: "row" as const, alignItems: "flex-start" as const, gap: 8 },
      dialogTitle: { color: theme.colors.foreground, fontSize: 15, fontWeight: "700" as const },
      dialogMeta: { color: theme.colors.foregroundMuted, fontSize: 10, marginTop: 2 },
      dialogClose: { paddingHorizontal: 6, paddingVertical: 2 },
      dialogCloseText: { color: theme.colors.foregroundMuted, fontSize: 20, lineHeight: 20 },
      targetList: { maxHeight: 300 },
      targetRow: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        gap: 8,
        paddingVertical: 6,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
      },
      checkbox: { color: theme.colors.accent, fontSize: 14, width: 16 },
      targetBody: { flex: 1, minWidth: 0, gap: 1 },
      targetName: { color: theme.colors.foreground, fontSize: 12, fontWeight: "600" as const },
      targetMeta: { color: theme.colors.foregroundMuted, fontSize: 10 },
      targetProcs: { color: theme.colors.foregroundMuted, fontSize: 10 },
      targetDone: { color: theme.colors.statusSuccess, fontSize: 10 },
      targetAlive: { color: theme.colors.statusWarning, fontSize: 10 },
      dialogError: { color: theme.colors.statusDanger, fontSize: 11 },
      dialogResult: { color: theme.colors.foreground, fontSize: 11 },
      dialogActions: {
        flexDirection: "row" as const,
        justifyContent: "flex-end" as const,
        gap: 8,
        paddingTop: 4,
      },
      dialogCancel: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      dialogCancelText: { color: theme.colors.foregroundMuted, fontSize: 11 },
      dialogKill: {
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: theme.colors.statusDanger,
      },
      dialogKillDisabled: { opacity: 0.5 },
      dialogKillText: { color: "#fff", fontSize: 11, fontWeight: "700" as const },
      mutedText: { color: theme.colors.foregroundMuted, fontSize: 12 },
    }),
    [theme, compact, popover, window.height],
  );

  const statusSummary = data?.agents
    ? Object.entries(data.agents.byStatus)
        .map(([status, count]) => `${status} ${count}`)
        .join(" · ")
    : null;

  // Main order is by instance (host). Inside a host the four sections are
  // Paseo UI, Paseo daemon, opencode and ocserve. Sections are collapsible so
  // the whole overview fits on one page.
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({});
  const groups = useMemo(() => {
    type Instances = MonitorSnapshot["instances"];
    type Section = {
      bucket: string;
      title: string;
      instances: Instances;
      rssBytes: number;
      privateBytes: number | null;
    };
    type Host = {
      key: string;
      label: string;
      sections: Map<string, Section>;
      rssBytes: number;
      privateBytes: number | null;
      instanceCount: number;
      leftoverTrees: number;
    };
    const byHost = new Map<string, Host>();
    for (const instance of data?.instances ?? []) {
      let host = byHost.get(instance.hostKey);
      if (!host) {
        host = {
          key: instance.hostKey,
          label: instance.hostLabel,
          sections: new Map(),
          rssBytes: 0,
          privateBytes: 0,
          instanceCount: 0,
          leftoverTrees: 0,
        };
        byHost.set(instance.hostKey, host);
      }
      let section = host.sections.get(instance.groupKey);
      if (!section) {
        section = {
          bucket: instance.groupKey,
          title: instance.groupTitle,
          instances: [],
          rssBytes: 0,
          privateBytes: 0,
        };
        host.sections.set(instance.groupKey, section);
      }
      section.instances.push(instance);
      section.rssBytes += instance.totalRssBytes;
      section.privateBytes =
        section.privateBytes != null && instance.totalPrivateBytes != null
          ? section.privateBytes + instance.totalPrivateBytes
          : null;
      host.rssBytes += instance.totalRssBytes;
      host.privateBytes =
        host.privateBytes != null && instance.totalPrivateBytes != null
          ? host.privateBytes + instance.totalPrivateBytes
          : null;
      host.instanceCount += 1;
      if (instance.agentId.includes(":leftover:")) host.leftoverTrees += 1;
    }
    const bucketOrder = ["paseo-ui", "paseo-daemon", "opencode", "ocserve"];
    const bucketRank = (bucket: string) => {
      const index = bucketOrder.indexOf(bucket);
      return index < 0 ? 99 : index;
    };
    return [...byHost.values()]
      .sort((a, b) => (a.key === "local" ? 0 : 1) - (b.key === "local" ? 0 : 1) || a.label.localeCompare(b.label))
      .map((host) => ({
        ...host,
        sections: [...host.sections.values()].sort((a, b) => bucketRank(a.bucket) - bucketRank(b.bucket)),
      }));
  }, [data]);

  const sectionKey = (hostKey: string, bucket: string) => `${hostKey}:${bucket}`;
  const isSectionExpanded = (hostKey: string, bucket: string) =>
    expandedSections[sectionKey(hostKey, bucket)] === true;
  const toggleSection = (hostKey: string, bucket: string) => {
    const key = sectionKey(hostKey, bucket);
    setExpandedSections((previous) => ({ ...previous, [key]: !previous[key] }));
  };
  const toggleHost = (host: (typeof groups)[number]) => {
    const keys = host.sections.map((section) => sectionKey(host.key, section.bucket));
    const anyExpanded = keys.some((key) => expandedSections[key] === true);
    setExpandedSections((previous) => {
      const next = { ...previous };
      for (const key of keys) next[key] = !anyExpanded;
      return next;
    });
  };

  const hostColors = [
    theme.colors.accent,
    theme.colors.statusWarning,
    theme.colors.statusSuccess,
    theme.colors.statusDanger,
  ];
  const hostColor = (index: number) => hostColors[index % hostColors.length];
  const hostTotalRss = groups.reduce((sum, host) => sum + host.rssBytes, 0);
  const dialogTargets = killDialog?.targets ?? [];
  const dialogSelected = dialogTargets.filter((target) => selectedTargets.has(target.key));
  const dialogSelectedMemory = dialogSelected.reduce((sum, target) => sum + target.memory, 0);
  const dialogSelectedPids = dialogSelected.reduce((sum, target) => sum + target.pids.length, 0);
  const dialogTotalMemory = dialogTargets.reduce((sum, target) => sum + target.memory, 0);
  const dialogTotalProcesses = dialogTargets.reduce((sum, target) => sum + target.processCount, 0);
  const bucketColor = (bucket: string) =>
    bucket === "opencode"
      ? theme.colors.statusSuccess
      : bucket === "ocserve"
        ? theme.colors.statusWarning
        : theme.colors.accent;

  return (
    <View style={styles.screen}>
      <View style={styles.topBar}>
        <View style={styles.topBarText}>
          <Text style={styles.topBarTitle}>Speicherlast</Text>
          <Text style={styles.topBarMeta} numberOfLines={1}>
            {data
              ? `${data.instanceCount} Instanzen · ${formatClock(data.collectedAt)}${statusSummary ? ` · ${statusSummary}` : ""}`
              : "Lade…"}
          </Text>
        </View>
        <View style={styles.topBarActions}>
          {onClose ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Schließen"
              style={styles.iconButton}
              onPress={onClose}
            >
              <Text style={styles.iconButtonText}>×</Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Refresh now"
            style={styles.refreshButton}
            onPress={() => void query.refetch()}
          >
            <Text style={styles.refreshButtonText}>Refresh</Text>
          </Pressable>
        </View>
      </View>

      {query.isError ? (
        <Text style={styles.mutedText}>
          Collection failed: {query.error instanceof Error ? query.error.message : String(query.error)}
        </Text>
      ) : null}
      {killError ? <Text style={styles.mutedText}>Beenden fehlgeschlagen: {killError}</Text> : null}

      {groups.length > 0 ? (
        <View style={styles.usageOverview}>
          <View style={styles.usageBar}>
            {groups.map((host, index) => (
              <View
                key={host.key}
                style={[
                  styles.usageSegment,
                  { flex: Math.max(host.rssBytes, 1), backgroundColor: hostColor(index) },
                ]}
              />
            ))}
          </View>
          <View style={styles.usageLegend}>
            {groups.map((host, index) => (
              <View key={host.key} style={styles.legendItem}>
                <View style={[styles.legendDot, { backgroundColor: hostColor(index) }]} />
                <Text style={styles.legendText} numberOfLines={1}>
                  {host.label} · {formatBytes(host.rssBytes)}
                </Text>
              </View>
            ))}
          </View>
        </View>
      ) : null}
      <ScrollView style={{ flex: 1 }}>
        {groups.map((host, hostIndex) => {
          const hostExpanded = host.sections.some((section) =>
            isSectionExpanded(host.key, section.bucket),
          );
          return (
            <View key={host.key} style={styles.hostCard}>
              <View style={styles.hostHeaderRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Toggle ${host.label}`}
                  style={styles.hostToggle}
                  onPress={() => toggleHost(host)}
                >
                  <Text style={styles.chevron}>{hostExpanded ? "▾" : "▸"}</Text>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.hostTitle} numberOfLines={1}>
                      {host.label}
                    </Text>
                    <Text style={styles.hostMeta} numberOfLines={1}>
                      {`${host.instanceCount} ${host.instanceCount === 1 ? "Instanz" : "Instanzen"} · ${formatBytes(host.rssBytes)}`}
                    </Text>
                  </View>
                </Pressable>
                {host.leftoverTrees > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Show ${host.leftoverTrees} leftover groups on ${host.label}`}
                    style={styles.killButton}
                    onPress={() => openHostLeftovers(host)}
                  >
                    <Text style={styles.killButtonText}>Leftovers {host.leftoverTrees}</Text>
                  </Pressable>
                ) : null}
              </View>
              <View style={styles.hostBarTrack}>
                <View
                  style={[
                    styles.hostBarFill,
                    {
                      width: `${hostTotalRss > 0 ? (host.rssBytes / hostTotalRss) * 100 : 0}%`,
                      backgroundColor: hostColor(hostIndex),
                    },
                  ]}
                />
              </View>
              {host.sections.map((section) => {
                const expanded = isSectionExpanded(host.key, section.bucket);
                return (
                  <View key={`${host.key}:${section.bucket}`} style={styles.groupBlock}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Toggle ${section.title}`}
                      style={styles.groupHeader}
                      onPress={() => toggleSection(host.key, section.bucket)}
                    >
                      <View style={styles.groupTitleRow}>
                        <Text style={styles.chevron}>{expanded ? "▾" : "▸"}</Text>
                        <Text style={styles.wsName} numberOfLines={1}>
                          {section.title}
                        </Text>
                        <Text style={styles.groupMeta}>{section.instances.length}×</Text>
                        <Text style={styles.groupMem}>{formatBytes(section.rssBytes)}</Text>
                      </View>
                      <View style={styles.sectionBarTrack}>
                        <View
                          style={[
                            styles.sectionBarFill,
                            {
                              width: `${host.rssBytes > 0 ? (section.rssBytes / host.rssBytes) * 100 : 0}%`,
                              backgroundColor: bucketColor(section.bucket),
                            },
                          ]}
                        />
                      </View>
                    </Pressable>
                    {expanded
                      ? section.instances.map((instance) => {
                const agent = instance.agent;
                const isHost = instance.kind === "host";
                const sessionLabel = isHost
                  ? instance.name
                  : agent?.title
                    ? agent.title
                    : instance.name || `agent ${instance.agentId.slice(0, 8)}`;
                const agentLabel = `${section.title} → ${sessionLabel}`;
                const isTree =
                  instance.agentId.includes(":sub:") || instance.agentId.includes(":leftover:");
                const metaParts: string[] = [];
                if (instance.processCount > 1) metaParts.push(`${instance.processCount} processes`);
                const age = instance.startedAt ? formatAge(instance.startedAt) : null;
                if (isHost) {
                  if (age) metaParts.push(`running ${age}`);
                  if (instance.agentCwd) metaParts.push(instance.agentCwd);
                } else {
                  if (agent) metaParts.push(agent.archivedAt ? "archived" : agent.status);
                  if (age) metaParts.push(`running ${age}`);
                  const lastUsedAt = agent?.lastUserMessageAt ?? agent?.lastActivityAt ?? null;
                  const lastUsed = lastUsedAt ? formatLastUsed(lastUsedAt) : null;
                  if (lastUsed)
                    metaParts.push(`${agent?.lastUserMessageAt ? "last used" : "last active"} ${lastUsed}`);
                }
                const idleHours = agent?.lastUserMessageAt
                  ? (Date.now() - Date.parse(agent.lastUserMessageAt)) / 3600000
                  : null;
                const canClose =
                  agent != null &&
                  agent.status !== "running" &&
                  (agent.archivedAt != null || (idleHours != null && idleHours >= IDLE_CLOSE_HOURS));
                const isLeftover = agent != null && (agent.archivedAt != null || agent.status === "closed");
                if (!isHost) {
                  metaParts.push(instance.agentId.slice(0, 7));
                  if (instance.agentCwd) metaParts.push(instance.agentCwd);
                }
                // Agent and subprocess rows are the interesting ones even when
                // the tree is small, so the 150 MB cutoff only applies to the
                // named Paseo/opencode/ocserve components.
                const showProcesses =
                  instance.processCount > 1 &&
                  (instance.kind === "agent" || isTree || instance.totalRssBytes >= SUBPROCESS_MIN_BYTES);
                const visibleProcesses = instance.processes.filter(
                  (proc) => proc.rssBytes >= PROCESS_MIN_BYTES,
                );
                const topProcesses = showProcesses ? visibleProcesses.slice(0, TOP_PROCESSES) : [];
                const canOpenAgent =
                  !isHost && instance.hostKey === "local" && Boolean(navigation?.openAgent);
                const sessionTitle = (
                  <Text style={canOpenAgent ? styles.nameLink : styles.name} numberOfLines={2}>
                    {sessionLabel}
                  </Text>
                );
                return (
                  <View key={instance.agentId} style={styles.instanceBlock}>
                    <View style={styles.titleRow}>
                      {canOpenAgent ? (
                        <Pressable
                          accessibilityRole="link"
                          accessibilityLabel={`Open agent ${agentLabel}`}
                          style={styles.titleBlock}
                          onPress={() => navigation?.openAgent?.({ agentId: instance.agentId })}
                        >
                          {sessionTitle}
                        </Pressable>
                      ) : (
                        <View style={styles.titleBlock}>{sessionTitle}</View>
                      )}
                      <Text style={styles.mem}>
                        {instance.totalPrivateBytes != null ? (
                          <>
                            <Text style={styles.memDim}>{formatMb(instance.totalRssBytes)} / </Text>
                            {formatMb(instance.totalPrivateBytes)} MB
                          </>
                        ) : (
                          `${formatMb(instance.totalRssBytes)} MB`
                        )}
                      </Text>
                    </View>
                    <View style={styles.metricsRow}>
                      <Text style={styles.meta} numberOfLines={1}>
                        {metaParts.join(" · ")}
                      </Text>
                      {isLeftover ? (
                        <Text style={styles.idleBadge}>leftover</Text>
                      ) : canClose ? (
                        <Text style={styles.idleBadge}>safe to close</Text>
                      ) : null}
                      {isTree ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Beende ${instance.name} (${instance.processCount} Prozesse)`}
                          style={styles.killButton}
                          onPress={() => openTreeKill(instance)}
                        >
                          <Text style={styles.killButtonText}>Beenden</Text>
                        </Pressable>
                      ) : null}
                      {isHost || instance.hostKey !== "local" ? null : (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={
                            isLeftover
                              ? `Kill leftover processes for ${agentLabel}`
                              : `Close agent ${agentLabel}`
                          }
                          disabled={closingAgentId === instance.agentId}
                          style={[styles.closeButton, canClose ? styles.closeButtonIdle : null]}
                          onPress={() => handleClose(instance.agentId)}
                        >
                          <Text style={[styles.closeButtonText, canClose ? styles.closeButtonIdleText : null]}>
                            {closingAgentId === instance.agentId
                              ? "…"
                              : isLeftover
                                ? "Kill leftovers"
                                : "Close agent"}
                          </Text>
                        </Pressable>
                      )}
                    </View>
                    {topProcesses.map((proc) => (
                      <Text key={proc.pid} style={styles.processRow} numberOfLines={1}>
                        {proc.pid === instance.pid ? "▸" : "·"} {proc.name} {proc.pid} {formatMb(proc.rssBytes)} MB
                      </Text>
                    ))}
                    {showProcesses && visibleProcesses.length > topProcesses.length ? (
                      <Text style={styles.processRow} numberOfLines={1}>
                        … {visibleProcesses.length - topProcesses.length} more{" "}
                        {visibleProcesses.length - topProcesses.length === 1 ? "process" : "processes"}
                      </Text>
                    ) : null}
                  </View>
                );
                      })
                      : null}
                  </View>
                );
              })}
            </View>
          );
        })}
        {data && data.instances.length === 0 ? (
          <Text style={styles.mutedText}>No agent CLI processes are currently running.</Text>
        ) : null}
        {closeError ? <Text style={styles.mutedText}>Close failed: {closeError}</Text> : null}
      </ScrollView>
      {killDialog ? (
        <View style={styles.overlay}>
          <View style={styles.dialog}>
            <View style={styles.dialogHeader}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.dialogTitle} numberOfLines={2}>
                  {killDialog.title}
                </Text>
                <Text style={styles.dialogMeta}>
                  {`${dialogTargets.length} Bäume · ${dialogTotalProcesses} Prozesse · ${formatBytes(dialogTotalMemory)} · ausgewählt ${dialogSelected.length} (${formatBytes(dialogSelectedMemory)})`}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Dialog schließen"
                style={styles.dialogClose}
                onPress={closeKillDialog}
              >
                <Text style={styles.dialogCloseText}>×</Text>
              </Pressable>
            </View>
            <ScrollView style={styles.targetList}>
              {dialogTargets.map((target) => {
                const selected = selectedTargets.has(target.key);
                const checkedPids = killResult
                  ? target.pids.filter((pid) => killResult.checkedPids.includes(pid))
                  : [];
                const remaining =
                  checkedPids.length > 0
                    ? checkedPids.filter((pid) => killResult!.remaining.includes(pid)).length
                    : null;
                return (
                  <Pressable
                    key={target.key}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: selected }}
                    style={styles.targetRow}
                    onPress={() => toggleTarget(target.key)}
                  >
                    <Text style={styles.checkbox}>{selected ? "☑" : "☐"}</Text>
                    <View style={styles.targetBody}>
                      <Text style={styles.targetName} numberOfLines={1}>
                        {target.name}
                      </Text>
                      <Text style={styles.targetMeta}>
                        {`${target.processCount} Prozesse · ${formatBytes(target.memory)}`}
                      </Text>
                      <Text style={styles.targetProcs} numberOfLines={1}>
                        {target.processes
                          .slice(0, 3)
                          .map((proc) => `${proc.name}:${proc.pid}`)
                          .join(" · ")}
                      </Text>
                      {remaining != null ? (
                        <Text style={remaining === 0 ? styles.targetDone : styles.targetAlive}>
                          {remaining === 0
                            ? "beendet"
                            : `${remaining} von ${checkedPids.length} noch aktiv`}
                        </Text>
                      ) : null}
                    </View>
                  </Pressable>
                );
              })}
            </ScrollView>
            {killError ? <Text style={styles.dialogError}>{killError}</Text> : null}
            {killResult ? (
              <Text style={styles.dialogResult}>
                {`Beendet: ${killResult.requested - killResult.remaining.length} / ${killResult.requested}`}
                {killResult.remaining.length > 0
                  ? ` · noch aktiv: ${killResult.remaining.length}`
                  : ""}
                {killResult.error ? ` · ${killResult.error}` : ""}
              </Text>
            ) : null}
            <View style={styles.dialogActions}>
              <Pressable
                style={styles.dialogCancel}
                disabled={killing}
                onPress={() => void refreshKillDialog()}
              >
                <Text style={styles.dialogCancelText}>Aktualisieren</Text>
              </Pressable>
              <Pressable
                style={styles.dialogCancel}
                disabled={killing}
                onPress={closeKillDialog}
              >
                <Text style={styles.dialogCancelText}>Schließen</Text>
              </Pressable>
              <Pressable
                style={[
                  styles.dialogKill,
                  killing || dialogSelected.length === 0 ? styles.dialogKillDisabled : null,
                ]}
                disabled={killing || dialogSelected.length === 0}
                onPress={() => void confirmKill()}
              >
                <Text style={styles.dialogKillText}>
                  {killing
                    ? "Beende…"
                    : `Beenden (${dialogSelected.length}${dialogSelectedPids > 0 ? `, ${dialogSelectedPids} PIDs` : ""})`}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}
