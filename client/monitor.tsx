import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { monitorCloseAgent, monitorSnapshot, type MonitorSnapshot } from "../shared/monitor";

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

export function MonitorScreen({ theme, layout, navigation }: PluginScreenProps) {
  const snapshot = useRpc(monitorSnapshot);
  const closeAgent = useRpc(monitorCloseAgent);
  const query = useQuery({
    queryKey: MONITOR_QUERY_KEY,
    queryFn: () => snapshot({}),
    staleTime: Infinity,
  });
  const data = query.data;
  const compact = layout.compact;
  const [closingAgentId, setClosingAgentId] = useState<string | null>(null);
  const [closeError, setCloseError] = useState<string | null>(null);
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
  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        padding: compact ? 16 : 24,
        gap: compact ? 10 : 14,
        backgroundColor: theme.colors.surface0,
      },
      statsRow: { flexDirection: "row" as const, gap: compact ? 16 : 28, alignItems: "flex-end" as const },
      statValue: { color: theme.colors.foreground, fontSize: compact ? 28 : 36, fontVariant: ["tabular-nums" as const] },
      statLabel: { color: theme.colors.foregroundMuted, fontSize: compact ? 12 : 13 },
      sectionTitle: { color: theme.colors.foregroundMuted, fontSize: 12, marginTop: 4 },
      hostBlock: { paddingTop: compact ? 14 : 18 },
      hostHeader: {
        flexDirection: "row" as const,
        alignItems: "baseline" as const,
        gap: 8,
        paddingBottom: 4,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      hostTitle: {
        color: theme.colors.foreground,
        fontSize: compact ? 17 : 19,
        fontWeight: "700" as const,
        flexShrink: 1,
      },
      hostMeta: { color: theme.colors.foregroundMuted, fontSize: 11, marginBottom: 2 },
      chevron: { color: theme.colors.foregroundMuted, fontSize: 12, width: 14 },
      groupBlock: { paddingTop: compact ? 6 : 8, paddingLeft: 4 },
      groupHeader: {
        gap: 2,
        paddingBottom: 5,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        marginBottom: 2,
      },
      groupTitleRow: {
        flexDirection: "row" as const,
        alignItems: "baseline" as const,
        gap: 8,
      },
      wsName: {
        color: theme.colors.foreground,
        fontSize: compact ? 15 : 16,
        fontWeight: "600" as const,
        flexShrink: 1,
      },
      groupMeta: { color: theme.colors.foregroundMuted, fontSize: 11 },
      groupMem: {
        color: theme.colors.foreground,
        fontSize: 13,
        marginLeft: "auto" as const,
        textAlign: "right" as const,
        fontVariant: ["tabular-nums" as const],
      },
      instanceBlock: {
        paddingVertical: compact ? 6 : 8,
        paddingLeft: 10,
        gap: 3,
      },
      titleBlock: { gap: 2 },
      name: { color: theme.colors.foreground, fontSize: compact ? 13 : 14 },
      nameLink: { color: theme.colors.accent, fontSize: compact ? 13 : 14 },
      metricsRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 10 },
      meta: { color: theme.colors.foregroundMuted, fontSize: 11, flex: 1, minWidth: 0 },
      memDim: { color: theme.colors.foregroundMuted },
      mem: {
        color: theme.colors.foreground,
        fontSize: 13,
        minWidth: compact ? 104 : 132,
        textAlign: "right" as const,
        fontVariant: ["tabular-nums" as const],
      },
      command: { color: theme.colors.foregroundMuted, fontSize: 11 },
      button: {
        alignSelf: "flex-start" as const,
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      buttonText: { color: theme.colors.accentForeground, fontSize: 13 },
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
      processRow: { color: theme.colors.foregroundMuted, fontSize: 11, marginLeft: 18 },
      mutedText: { color: theme.colors.foregroundMuted, fontSize: 13 },
    }),
    [theme, compact],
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

  return (
    <View style={styles.screen}>
      <View style={styles.statsRow}>
        <View>
          <Text style={styles.statValue}>
            {data?.system
              ? `${formatGb(data.system.committedBytes)} / ${formatGb(data.system.commitLimitBytes)}`
              : "…"}
          </Text>
          <Text style={styles.statLabel}>
            {data?.system
              ? `GB system committed (${Math.round((data.system.committedBytes / data.system.commitLimitBytes) * 100)}%)`
              : "GB system committed"}
          </Text>
        </View>
        <View>
          <Text style={styles.statValue}>{data ? `${groups.length} / ${data.instanceCount}` : "…"}</Text>
          <Text style={styles.statLabel}>groups / instances</Text>
        </View>
        <View>
          <Text style={styles.statValue}>
            {data ? (
              data.totalPrivateBytes != null ? (
                <>
                  <Text style={styles.memDim}>{formatMb(data.totalRssBytes)} / </Text>
                  {formatMb(data.totalPrivateBytes)}
                </>
              ) : (
                formatMb(data.totalRssBytes)
              )
            ) : (
              "…"
            )}
          </Text>
          <Text style={styles.statLabel}>MB total memory (working set / commit)</Text>
        </View>
        <View>
          <Text style={styles.statLabel}>{data ? `Updated ${formatClock(data.collectedAt)}` : "Loading"}</Text>
          <Text style={styles.statLabel}>{statusSummary ? `Sessions: ${statusSummary}` : ""}</Text>
        </View>
      </View>

      {query.isError ? (
        <Text style={styles.mutedText}>
          Collection failed: {query.error instanceof Error ? query.error.message : String(query.error)}
        </Text>
      ) : null}

      <Text style={styles.sectionTitle}>
        Paseo UI · Paseo daemon · opencode · ocserve (memory = working set / commit)
      </Text>
      <ScrollView style={{ flex: 1 }}>
        {groups.map((host) => {
          const hostExpanded = host.sections.some((section) =>
            isSectionExpanded(host.key, section.bucket),
          );
          return (
            <View key={host.key} style={styles.hostBlock}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Toggle ${host.label}`}
                style={styles.hostHeader}
                onPress={() => toggleHost(host)}
              >
                <Text style={styles.chevron}>{hostExpanded ? "▾" : "▸"}</Text>
                <Text style={styles.hostTitle} numberOfLines={1}>
                  {host.label}
                </Text>
                <Text style={styles.groupMem}>
                  {host.privateBytes != null ? (
                    <>
                      <Text style={styles.memDim}>{formatBytes(host.rssBytes)} / </Text>
                      {formatBytes(host.privateBytes)}
                    </>
                  ) : (
                    formatBytes(host.rssBytes)
                  )}
                </Text>
              </Pressable>
              <Text style={styles.hostMeta}>
                {`${host.instanceCount} ${host.instanceCount === 1 ? "instance" : "instances"}`}
              </Text>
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
                        <Text style={styles.groupMem}>
                          {section.privateBytes != null ? (
                            <>
                              <Text style={styles.memDim}>{formatBytes(section.rssBytes)} / </Text>
                              {formatBytes(section.privateBytes)}
                            </>
                          ) : (
                            formatBytes(section.rssBytes)
                          )}
                        </Text>
                      </View>
                      <Text style={styles.groupMeta} numberOfLines={1}>
                        {`${section.instances.length} ${section.instances.length === 1 ? "instance" : "instances"}`}
                      </Text>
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
                    <View style={styles.metricsRow}>
                      <Text style={styles.meta} numberOfLines={1}>
                        {metaParts.join(" · ")}
                      </Text>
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
                      {isLeftover ? (
                        <Text style={styles.idleBadge}>leftover</Text>
                      ) : canClose ? (
                        <Text style={styles.idleBadge}>safe to close</Text>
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

      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Refresh now"
        style={styles.button}
        onPress={() => void query.refetch()}
      >
        <Text style={styles.buttonText}>Refresh</Text>
      </Pressable>
    </View>
  );
}
