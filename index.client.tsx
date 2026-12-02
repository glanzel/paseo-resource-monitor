import type {
  PluginClientContext,
  PluginSidebarItemProps,
  PluginSidebarViewProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Text } from "react-native";
import { formatMb, MONITOR_QUERY_KEY, MonitorScreen } from "./client/monitor";
import { monitorSnapshot } from "./shared/monitor";

let pluginClient: PluginClientContext | null = null;

function MonitorPanel({ theme, layout, navigation }: PluginWorkspacePanelProps) {
  return <MonitorScreen theme={theme} layout={layout} navigation={navigation} dense />;
}

function MonitorSidebarView({ theme, layout }: PluginSidebarViewProps) {
  return <MonitorScreen theme={theme} layout={layout} dense />;
}

function MonitorItem({ theme }: PluginSidebarItemProps) {
  const paseo = usePaseo();
  const snapshot = useRpc(monitorSnapshot);
  const query = useQuery({
    queryKey: MONITOR_QUERY_KEY,
    queryFn: () => snapshot({}),
    staleTime: Infinity,
  });
  const refetch = useRef(query.refetch);
  refetch.current = query.refetch;

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    let release: (() => Promise<void>) | null = null;
    let quickRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    let settledRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    const agentStatuses = new Map<string, string>();

    const rememberSnapshot = (entries: readonly unknown[]) => {
      agentStatuses.clear();
      for (const entry of entries) {
        const candidate = entry as {
          id?: string;
          status?: string;
          agent?: { id?: string; status?: string };
        };
        const agent = candidate.agent ?? candidate;
        if (agent.id && agent.status) agentStatuses.set(agent.id, agent.status);
      }
    };

    const scheduleRefresh = () => {
      if (!quickRefreshTimer) {
        quickRefreshTimer = setTimeout(() => {
          quickRefreshTimer = null;
          if (!disposed) void refetch.current();
        }, 1_000);
      }
      if (settledRefreshTimer) clearTimeout(settledRefreshTimer);
      settledRefreshTimer = setTimeout(() => {
        settledRefreshTimer = null;
        if (!disposed) void refetch.current();
      }, 10_000);
    };

    const observeAgents = async () => {
      const result = await paseo.agents.list({
        filter: { includeArchived: true },
        subscribe: {},
      });
      if (disposed) {
        await result.subscription?.release();
        return;
      }

      rememberSnapshot(result.entries);
      const subscription = result.subscription;
      if (!subscription) return;
      release = () => subscription.release();
      unsubscribe = subscription.subscribe({
        snapshot: (next) => rememberSnapshot(next.entries),
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") {
            if (agentStatuses.delete(update.agentId)) scheduleRefresh();
            return;
          }

          const previousStatus = agentStatuses.get(update.agent.id);
          const created = previousStatus === undefined;
          const closed = previousStatus !== "closed" && update.agent.status === "closed";
          agentStatuses.set(update.agent.id, update.agent.status);
          if (created || closed) scheduleRefresh();
        },
        error: (error) => console.error("Agent CLI Monitor subscription failed", error),
      });
    };

    void observeAgents().catch((error) => {
      if (!disposed) console.error("Agent CLI Monitor could not subscribe to agents", error);
    });

    return () => {
      disposed = true;
      if (quickRefreshTimer) clearTimeout(quickRefreshTimer);
      if (settledRefreshTimer) clearTimeout(settledRefreshTimer);
      unsubscribe?.();
      if (release) void release();
    };
  }, [paseo]);

  const data = query.data;
  const commitRatio =
    data?.system && data.system.commitLimitBytes > 0
      ? data.system.committedBytes / data.system.commitLimitBytes
      : null;
  const summary = data
    ? data.totalPrivateBytes != null
      ? `${data.instanceCount} · ${formatMb(data.totalRssBytes)}/${formatMb(data.totalPrivateBytes)} MB`
      : `${data.instanceCount} · ${formatMb(data.totalRssBytes)} MB`
    : "…";
  const summaryColor =
    commitRatio != null && commitRatio >= 0.9
      ? theme.colors.statusDanger
      : commitRatio != null && commitRatio >= 0.75
        ? theme.colors.statusWarning
        : theme.colors.foregroundMuted;
  const openMonitor = async () => {
    try {
      const workspaces = await paseo.workspaces.list();
      const workspace = [...workspaces.entries].sort((a, b) =>
        (b.activityAt ?? "").localeCompare(a.activityAt ?? ""),
      )[0];
      if (workspace && pluginClient) {
        pluginClient.openPanel("monitor-panel", {
          workspaceId: workspace.id,
          location: "explorer",
        });
        return;
      }
      console.error("Speicherlast: no workspace available for the Explorer panel");
    } catch (error) {
      console.error("Speicherlast could not open the Explorer panel", error);
    }
  };

  return (
    <SidebarRow
      icon="Activity"
      label="Speicherlast"
      trailing={
        <Text style={{ color: summaryColor, fontSize: 11, fontVariant: ["tabular-nums"] }}>
          {summary}
        </Text>
      }
      onPress={() => void openMonitor()}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  pluginClient = client;
  client.addWorkspacePanel({
    id: "monitor-panel",
    title: "Speicherlast",
    icon: "Activity",
    locations: ["explorer"],
    context: "workspace",
    Component: MonitorPanel,
  });
  // Sidebar views replace the project list and are global across hosts. They
  // were added after Paseo 0.17, so older runtimes simply do not offer this.
  if (typeof client.addSidebarView === "function") {
    client.addSidebarView({
      id: "monitor-sidebar",
      title: "Speicherlast",
      description: "Prozess- und Speicherübersicht für lokale und verbundene Paseo-Hosts",
      Component: MonitorSidebarView,
    });
  }
  client.addSidebarFooterItem({ id: "monitor", title: "Speicherlast", Component: MonitorItem });
  client.addCommandCenterItem({
    id: "open-monitor-panel",
    title: "Speicherlast im Explorer öffnen",
    icon: "Activity",
    keywords: ["memory", "prozesse", "paseo", "opencode", "explorer", "sidebar"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("monitor-panel", { location: "explorer" });
    },
  });
  return () => {
    pluginClient = null;
  };
}
