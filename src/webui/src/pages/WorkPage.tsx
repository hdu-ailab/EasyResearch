import { Bot, FileSearch, Layers3, Settings } from "lucide-react";
import { type Ref, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { BackgroundTask } from "../../../background/contracts";
import type {
  SessionTreeDto,
  SkillCommandDto,
  SubagentSessionSummaryDto,
  SubagentSupervisorEventDto,
} from "../../../web/contracts";
import type { FileLineRange } from "../../../web/file-reference-contracts";
import { RESEARCH_ASSISTANT_AGENT } from "../agent-identity";
import {
  compactSession,
  getApiUsageSettings,
  getChildSnapshot,
  getSessionCommands,
  getSessionTree,
  getSnapshot,
  renameSession,
} from "../api";
import { parseSessionSnapshot } from "../api/parsers";
import { AgentList, type AgentStatus } from "../components/AgentList";
import { AgentTabBar } from "../components/AgentTabBar";
import { ApiUsageStatisticsDialog } from "../components/ApiUsageStatisticsDialog";
import { BackgroundTaskControls } from "../components/BackgroundTaskControls";
import { ChatComposer, type ChatComposerHandle } from "../components/ChatComposer";
import { ChatTranscript, type ChatTranscriptHandle } from "../components/ChatTranscript";
import { ContextCapacity } from "../components/ContextCapacity";
import { ContextManagerDialog } from "../components/ContextManagerDialog";
import { FileBrowser, type FileBrowserHandle } from "../components/FileBrowser";
import { ForegroundTaskSummary } from "../components/ForegroundTaskSummary";
import { LlmRecoveryBanner } from "../components/LlmRecoveryBanner";
import { resolveTranscriptFilePath } from "../components/markdown/file-references";
import { TranscriptFileReferences } from "../components/markdown/TranscriptFileReferences";
import { RenameSessionDialog } from "../components/RenameSessionDialog";
import { RetryBanner } from "../components/RetryBanner";
import { SessionHistoryDialog } from "../components/SessionHistoryDialog";
import { SessionOutputs } from "../components/SessionOutputs";
import { Topbar as WorkTopbar, TopbarIconButton as WorkTopbarIconButton } from "../components/Topbar";
import { TranscriptEntryDialog } from "../components/TranscriptEntryDialog";
import { WorkMobileTabs, type WorkView } from "../components/WorkMobileTabs";
import { FILE_PATH_DRAG_TYPE, readFilePathDrop } from "../file-path-drag";
import { EMPTY_FILE_EVENTS, parseFileWatcherEvent, type QueuedFileWatcherEvent } from "../file-watcher";
import { filesystemPathName } from "../filesystem-path";
import { useBackgroundTaskControls } from "../hooks/useBackgroundTaskControls";
import { canFocusElement } from "../hooks/useModalLayer";
import { usePanelTransition } from "../hooks/usePanelTransition";
import { useSessionConnection } from "../hooks/useSessionConnection";
import { useTranscriptHistory } from "../hooks/useTranscriptHistory";
import { useWorkBreakpoint } from "../hooks/useWorkBreakpoint";
import { agentDisplayName } from "../i18n/agents";
import { useI18n } from "../i18n/useI18n";
import { buildMessageTreeMeta, versionTarget } from "../message-tree";
import { usePreferences } from "../preferences/PreferencesProvider";
import { shieldResizeIframes, suppressResizeSelection } from "../resize-iframe-shield";
import {
  automaticRetryView,
  fromSnapshot,
  hydrateSubagentSummaryOwner,
  reconcileSubagentPeriods,
  reduceSessionEvent,
  reduceSubagentSupervisorEvent,
  reserveToolKey,
  type SessionViewState,
  sameSubagentPeriod,
  type ToolView,
  terminateDeletedSession,
  terminateSessionRun,
  toolEntryKeys,
} from "../session-reducer";
import {
  closeSubagentTab,
  matchesSubagentTab,
  promoteSubagentTab,
  retainSubagentTab,
  type SubagentTabsState,
  syncRunningSubagentTabs,
  temporarySubagentTabKey,
} from "../subagent-tabs";
import { prependTranscriptPage } from "../transcript-history";
import { useViewActivityRef, ViewActivityProvider } from "../view-activity";
import "../components/research-work.css";

export interface WorkPageProps {
  id: string;
  cwd: string;
  onBack: () => void;
  onOpenSettings: (marketplace?: boolean) => void;
  settingsButtonRef?: Ref<HTMLButtonElement>;
  configurationGeneration?: number;
  configurationError?: string | null;
  onWorkspaceMissing?: (cwd: string) => void;
  onWorkspaceRelocated?: (session: { id: string; cwd: string }) => void;
  shell?: { actionsTarget: HTMLElement | null };
  onSessionMetadata?: (session: { id: string; cwd: string; name?: string; status: string }) => void;
  onSessionDeleted?: (id: string) => void;
}

type Panel = "files" | "agents" | null;

const emptyView: SessionViewState = {
  messages: [],
  tools: [],
  summaries: [],
  completions: [],
  hydrationRevision: 0,
  messageStructureRevision: 0,
  isStreaming: false,
  error: null,
  retry: null,
  nextOrder: 0,
  steers: [],
  runtimeConfigurationGeneration: 0,
  compactionPolicy: { triggerPercent: 70, enabled: true },
  compactionState: "idle",
};

/** Tab promotion uses the same per-occurrence key as the clicked transcript row. */
function subagentSummary(
  tool: ToolView,
  fallbackOwnerSessionId: string,
  link?: SubagentSessionSummaryDto,
  childSessionId = link?.childSessionId ?? tool.sessionId,
): SubagentSessionSummaryDto | undefined {
  if (!childSessionId) return undefined;
  const status = tool.running ? "working" : tool.error ? "error" : "complete";
  if (link && (link.childSessionId !== tool.sessionId || link.step !== tool.step)) {
    return { ...link, toolCallId: tool.key, childSessionId };
  }
  return {
    ownerSessionId: tool.ownerSessionId ?? link?.ownerSessionId ?? fallbackOwnerSessionId,
    toolCallId: tool.key,
    childSessionId,
    agent: tool.agentName ?? link?.agent ?? "subagent",
    status,
    llmRecovery: tool.llmRecovery ?? null,
    ...((tool.launchId ?? link?.launchId) !== undefined ? { launchId: tool.launchId ?? link?.launchId } : {}),
    ...((tool.agentId ?? link?.agentId) !== undefined ? { agentId: tool.agentId ?? link?.agentId } : {}),
    ...((tool.latestMessage ?? link?.latestMessage) !== undefined
      ? { latestMessage: tool.latestMessage ?? link?.latestMessage }
      : {}),
    ...((tool.step ?? link?.step) !== undefined ? { step: tool.step ?? link?.step } : {}),
  };
}

function mergeChildView(
  snapshot: SessionViewState,
  live: SessionViewState,
  preferLive: boolean,
  settled: boolean,
): SessionViewState {
  const entries = [
    ...snapshot.messages.map((value) => ({ kind: "message" as const, value })),
    ...snapshot.tools.map((value) => ({ kind: "tool" as const, value })),
    ...snapshot.summaries.map((value) => ({ kind: "summary" as const, value })),
    ...snapshot.completions.map((value) => ({ kind: "completion" as const, value })),
  ].sort((a, b) => a.value.order - b.value.order);
  const identityKeys = (entry: (typeof entries)[number]): string[] => {
    if (entry.kind === "tool") {
      const tool = entry.value;
      return tool.summaryOnly ? [`tool:summary:${tool.launchId ?? tool.key}`] : toolEntryKeys(tool);
    }
    if (entry.kind !== "message") return [`${entry.kind}:key:${entry.value.key}`];
    const message = entry.value;
    return [
      ...(message.entryId ? [`message:entry:${message.entryId}`] : []),
      ...(message.identity ? [`message:identity:${message.identity}`] : []),
      ...(message.usageOnly && message.apiUsage ? [`message:usage:${message.apiUsage.id}`] : []),
    ];
  };
  const positions = new Map<string, number>();
  const toolKeys = new Set(snapshot.tools.map((tool) => tool.key));
  for (const [index, entry] of entries.entries()) {
    for (const key of identityKeys(entry)) positions.set(key, index);
  }
  for (const entry of [
    ...live.messages.map((value) => ({ kind: "message" as const, value })),
    ...live.tools.map((value) => ({ kind: "tool" as const, value })),
    ...live.summaries.map((value) => ({ kind: "summary" as const, value })),
    ...live.completions.map((value) => ({ kind: "completion" as const, value })),
  ].sort((a, b) => a.value.order - b.value.order)) {
    const keys = identityKeys(entry);
    // A completed, fully loaded child is authoritative over execution-only
    // frames with no persisted call or result identity. Never guess a pairing.
    if (
      settled &&
      !snapshot.historyCursor &&
      entry.kind === "tool" &&
      !entry.value.supervised &&
      entry.value.done &&
      !keys.length
    )
      continue;
    const position = keys.map((key) => positions.get(key)).find((value) => value !== undefined);
    if (position === undefined) {
      for (const key of keys) positions.set(key, entries.length);
      if (entry.kind === "tool") {
        const tool = entry.value;
        const key = reserveToolKey(toolKeys, tool.key, tool.callEntryId ?? tool.resultEntryId ?? tool.order);
        entries.push({ kind: "tool", value: { ...tool, key } });
      } else entries.push(entry);
    } else if (entry.kind === "tool") {
      const prior = entries[position];
      if (prior?.kind !== "tool") continue;
      const saved = prior.value;
      const current = entry.value;
      const useLive = current.supervised
        ? current.done || (preferLive && !(saved.supervised && saved.done))
        : preferLive && !saved.resultEntryId && !saved.supervised;
      entries[position] = {
        kind: "tool",
        value: {
          ...saved,
          ...(useLive ? current : saved),
          key: saved.key,
          callEntryId: saved.callEntryId ?? current.callEntryId,
          resultEntryId: saved.resultEntryId ?? current.resultEntryId,
          apiUsage: saved.apiUsage ?? current.apiUsage,
        },
      };
    } else if (preferLive) {
      entries[position] = entry;
      for (const key of keys) positions.set(key, position);
    }
  }
  // Render keys are not message identities; keep persisted keys on a collision.
  const messageKeyOwners = new Map<string, SessionViewState["messages"][number]>();
  for (const entry of entries) {
    if (entry.kind !== "message") continue;
    const owner = messageKeyOwners.get(entry.value.key);
    if (!owner || (owner.entryId === undefined && entry.value.entryId !== undefined)) {
      messageKeyOwners.set(entry.value.key, entry.value);
    }
  }
  let suffix = Math.max(snapshot.nextOrder, live.nextOrder, entries.length);
  let activeMessageKey: string | undefined;
  const ordered = entries.map((entry, order) => {
    let key = entry.value.key;
    if (entry.kind === "message") {
      if (messageKeyOwners.get(key) !== entry.value) {
        do {
          key = `stream:${suffix++}`;
        } while (messageKeyOwners.has(key));
        messageKeyOwners.set(key, entry.value);
      }
      if (entry.value.streaming) activeMessageKey = key;
    }
    return { kind: entry.kind, value: { ...entry.value, key, order } };
  });
  return {
    ...snapshot,
    messages: ordered
      .filter((entry) => entry.kind === "message")
      .map((entry) => entry.value as SessionViewState["messages"][number]),
    tools: reconcileSubagentPeriods(
      ordered.filter((entry) => entry.kind === "tool").map((entry) => entry.value as ToolView),
    ),
    summaries: ordered
      .filter((entry) => entry.kind === "summary")
      .map((entry) => entry.value as SessionViewState["summaries"][number]),
    completions: ordered
      .filter((entry) => entry.kind === "completion")
      .map((entry) => entry.value as SessionViewState["completions"][number]),
    isStreaming: (preferLive ? live : snapshot).isStreaming || activeMessageKey !== undefined,
    error: (preferLive ? live : snapshot).error,
    retry: (preferLive ? live : snapshot).retry,
    llmRecovery: (preferLive ? live : snapshot).llmRecovery,
    // Child history has no live compaction field; only native events/settlement own it.
    compactionState: live.compactionState,
    nextOrder: ordered.length,
    activeMessageKey,
    messageStructureRevision: Math.max(snapshot.messageStructureRevision, live.messageStructureRevision) + 1,
  };
}

const PANEL_MIN = 240;
const PANEL_DEFAULT = 320;
const CHAT_MIN = 400;
const NO_BACKGROUND_TASKS: NonNullable<SessionViewState["backgroundTasks"]> = [];

export function WorkPage(props: WorkPageProps) {
  return <SessionWorkPage key={`${props.id}\0${props.cwd}`} {...props} />;
}

function SessionWorkPage({
  id,
  cwd,
  onBack,
  onWorkspaceMissing,
  onWorkspaceRelocated,
  onOpenSettings,
  settingsButtonRef,
  configurationGeneration = 0,
  configurationError = null,
  shell,
  onSessionMetadata,
  onSessionDeleted,
}: WorkPageProps) {
  const { t } = useI18n();
  const { preferences } = usePreferences();
  const activity = useViewActivityRef();
  const { visible, interactive } = activity.current;
  const paneId = `work-${useId()}`;
  const filesTabRef = useRef<HTMLButtonElement>(null);
  const metadataCallback = useRef(onSessionMetadata);
  metadataCallback.current = onSessionMetadata;
  const deletedCallback = useRef(onSessionDeleted);
  deletedCallback.current = onSessionDeleted;
  const [fileEvents, setFileEvents] = useState<{ sessionId: string; pending: readonly QueuedFileWatcherEvent[] }>({
    sessionId: id,
    pending: EMPTY_FILE_EVENTS,
  });
  // Keep sequences monotonic across snapshots so a late acknowledgement cannot drop newer events.
  const fileEventSequence = useRef(0);
  const fileEventsEnabled = useRef(false);
  const [panel, setPanel] = useState<Panel>(null);
  const isMobile = useWorkBreakpoint();
  const presentedMobile = useRef(isMobile);
  const [mobileView, setMobileView] = useState<WorkView>("chat");
  const [panelWidth, setPanelWidth] = useState(PANEL_DEFAULT);
  const [panelWidthTouched, setPanelWidthTouched] = useState(false);
  const [available, setAvailable] = useState<number | undefined>(undefined);
  const [sizing, setSizing] = useState(false);
  const [panelMotionReady, setPanelMotionReady] = useState(false);
  const panelOpen = panel !== null;
  const panelPhase = usePanelTransition(panelOpen);
  const panelInvisible = panelPhase === "closed";
  const panelInteractive = panelPhase === "open";
  const [tabsState, setTabsState] = useState<SubagentTabsState>({ tabs: [], hiddenRunningToolCalls: [] });
  const [childViews, setChildViews] = useState<Record<string, SessionViewState>>({});
  const [childErrors, setChildErrors] = useState<Record<string, boolean>>({});
  const [activeTab, setActiveTab] = useState(RESEARCH_ASSISTANT_AGENT);
  const [commands, setCommands] = useState<SkillCommandDto[]>([]);
  const [tree, setTree] = useState<SessionTreeDto | null>(null);
  const [renameInitialName, setRenameInitialName] = useState<string | null>(null);
  const [historyDialog, setHistoryDialog] = useState<{ idleFor?: SessionViewState } | null>(null);
  const [statisticsOpen, setStatisticsOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [contextSignal, setContextSignal] = useState(0);
  const [settledRevision, setSettledRevision] = useState(0);
  const [entryDetail, setEntryDetail] = useState<{
    sessionId: string;
    childId?: string;
    entryId: string;
    hydration: number;
  } | null>(null);
  const [showApiUsageDetails, setShowApiUsageDetails] = useState(false);
  const [historyInitialQuery, setHistoryInitialQuery] = useState("");
  const [commandError, setCommandError] = useState<string | null>(null);
  const transcriptRef = useRef<ChatTranscriptHandle>(null);
  const composerRef = useRef<ChatComposerHandle>(null);
  const fileBrowserRef = useRef<FileBrowserHandle>(null);
  const [fileDragOver, setFileDragOver] = useState(false);
  const fileDragDepth = useRef(0);
  const tabsStateRef = useRef(tabsState);
  const childSessionByInvocation = useRef(new Map<string, string>());
  const childLoaded = useRef(new Set<string>());
  const childRequests = useRef(new Map<string, Promise<void>>());
  const childRefreshPending = useRef(new Set<string>());
  const childRevisions = useRef(new Map<string, number>());
  const childRetryRevisions = useRef(new Map<string, number>());
  const childWorking = useRef(new Map<string, boolean>());
  const pendingSupervisorEvents = useRef(new Map<string, SubagentSupervisorEventDto>());
  const parentOwner = useRef({ id, generation: 1, deleted: false });
  const loadChildRef = useRef<(childId: string, refresh?: boolean) => Promise<void>>(async () => {});
  const commandRequest = useRef(0);
  const treeRequest = useRef(0);
  const commandGeneration = useRef<{
    sessionId: string;
    hydrationRevision: number;
    generation: number | null;
  } | null>(null);
  const activeResizeCleanup = useRef<((settle?: boolean) => void) | null>(null);
  const resizing = useRef(false);
  const appliedPanelWidth = useRef<number | null>(null);
  const livePanelWidth = useRef<number | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const resizeSettleFrame = useRef<number | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const previousPanel = useRef(panel);
  const structuredMessages = useRef({ revision: -1, hydration: -1, messages: emptyView.messages });

  const openTranscriptFile = useCallback(
    (reference: string, selection?: FileLineRange) => {
      if (!activity.current.interactive) return;
      const path = resolveTranscriptFilePath(cwd, reference);
      if (path === null) return;
      setPanel("files");
      if (isMobile) {
        setMobileView("files");
        // Keep keyboard focus out of Chat before it becomes hidden.
        filesTabRef.current?.focus();
      }
      fileBrowserRef.current?.openPath(path, selection);
    },
    [cwd, activity, isMobile],
  );

  const handleWorkEvent = useCallback(
    (event: unknown) => {
      if (
        event &&
        typeof event === "object" &&
        "type" in event &&
        (event.type === "agent_settled" || event.type === "session_branch_changed")
      ) {
        setSettledRevision((revision) => revision + 1);
      }
      if (
        event &&
        typeof event === "object" &&
        "type" in event &&
        [
          "snapshot",
          "session_stats_changed",
          "runtime_configuration_applied",
          "compaction_state_changed",
          "message_end",
          "timeline_entry_appended",
        ].includes(String(event.type))
      ) {
        setContextSignal((sequence) => sequence + 1);
      }
      if (event && typeof event === "object" && (event as { type?: unknown }).type === "session_deleted") {
        parentOwner.current = { ...parentOwner.current, deleted: true };
        commandRequest.current += 1;
        childRequests.current.clear();
        childRefreshPending.current.clear();
        pendingSupervisorEvents.current.clear();
        setChildViews((current) =>
          Object.fromEntries(Object.entries(current).map(([id, view]) => [id, terminateDeletedSession(view)])),
        );
        setCommands([]);
        setTree(null);
        setRenameInitialName(null);
        setHistoryDialog(null);
        setStatisticsOpen(false);
        setContextOpen(false);
        setCommandError(null);
        deletedCallback.current?.(parentOwner.current.id);
        return true;
      }
      const watcherEvent = parseFileWatcherEvent(event, cwd);
      if (watcherEvent) {
        if (!fileEventsEnabled.current) return true;
        const queued = { sequence: ++fileEventSequence.current, event: watcherEvent };
        setFileEvents((current) => ({ ...current, pending: [...current.pending, queued] }));
        return true;
      }
      if (event && typeof event === "object" && (event as { type?: unknown }).type === "snapshot") {
        const childRetryStates = new Map<string, SubagentSessionSummaryDto>();
        try {
          const snapshot = parseSessionSnapshot(event);
          setFileEvents({ sessionId: snapshot.session.id, pending: EMPTY_FILE_EVENTS });
          fileEventsEnabled.current =
            snapshot.session.status === "ready" ||
            snapshot.session.status === "running" ||
            snapshot.session.status === "stopped";
          childWorking.current.clear();
          for (const child of snapshot.subagents) {
            childWorking.current.set(
              child.childSessionId,
              child.status === "working" || childWorking.current.get(child.childSessionId) === true,
            );
            if (child.status === "working" || !childRetryStates.has(child.childSessionId)) {
              childRetryStates.set(child.childSessionId, child);
            }
          }
        } catch {
          return false;
        }
        // Old cursors and nested thinking cannot cross the reconnect acquisition boundary.
        // Later supervisor deltas start fresh while child history is in flight.
        pendingSupervisorEvents.current = new Map(
          [...pendingSupervisorEvents.current].filter(([, pending]) => pending.status !== "working"),
        );
        for (const childId of new Set([...childRetryRevisions.current.keys(), ...childRetryStates.keys()])) {
          childRetryRevisions.current.set(childId, (childRetryRevisions.current.get(childId) ?? 0) + 1);
        }
        const retryViews = new Map(
          [...childRetryStates].map(([id, summary]) => [id, automaticRetryView(summary.automaticRetry)]),
        );
        setChildViews((current) => {
          const next = { ...current };
          for (const childId of new Set([...Object.keys(current), ...childRetryStates.keys()])) {
            const view = current[childId] ?? { ...emptyView };
            const messages = view.messages.filter(
              (message) =>
                message.role !== "assistant" ||
                message.entryId !== undefined ||
                message.identity !== undefined ||
                message.usageOnly,
            );
            next[childId] = {
              ...view,
              messages: messages.map((message) =>
                message.streaming || message.isThinking ? { ...message, streaming: false, isThinking: false } : message,
              ),
              tools: view.tools.map((tool) =>
                tool.latestActivity?.kind === "thinking" ? { ...tool, latestActivity: undefined } : tool,
              ),
              activeMessageKey: undefined,
              isStreaming: false,
              // Reconnect loses native operation continuity. Child history has no
              // live compaction field: discard old activity until a fresh start.
              compactionState: "idle",
              retry: retryViews.get(childId) ?? null,
              llmRecovery: childRetryStates.get(childId)?.llmRecovery ?? null,
              messageStructureRevision:
                view.messageStructureRevision + (messages.length === view.messages.length ? 0 : 1),
            };
          }
          return next;
        });
        childLoaded.current.clear();
        for (const requestKey of childRequests.current.keys()) childRefreshPending.current.add(requestKey);
        for (const tab of tabsStateRef.current.tabs) {
          if (tab.sessionId) void loadChildRef.current(tab.sessionId, true);
        }
        return false;
      }
      if (event && typeof event === "object" && (event as { type?: unknown }).type === "session_deactivated") {
        // History reads may finish, but their pre-deactivation recovery metadata
        // cannot restore eligibility or backoff after the live owner is gone.
        for (const [childId, revision] of childRetryRevisions.current) {
          childRetryRevisions.current.set(childId, revision + 1);
        }
        setChildViews((current) =>
          Object.fromEntries(
            Object.entries(current).map(([id, view]) => [
              id,
              {
                ...terminateSessionRun(view, false, "child"),
                retry: null,
                llmRecovery: null,
              },
            ]),
          ),
        );
      }
      return false;
    },
    [cwd],
  );
  const consumeFileEvents = useCallback((through: number) => {
    setFileEvents((current) => {
      const pending = current.pending.filter((entry) => entry.sequence > through);
      return pending.length === current.pending.length ? current : { ...current, pending };
    });
  }, []);
  const handleSupervisorEvent = useCallback((event: SubagentSupervisorEventDto) => {
    const admittedQueue = pendingSupervisorEvents.current;
    const invocationKey = event.launchId;
    const childSessionId = event.childSessionId;
    childSessionByInvocation.current.set(
      temporarySubagentTabKey(event.ownerSessionId, event.toolCallId),
      childSessionId,
    );
    const rootSessionId = parentOwner.current.id;

    if (event.ownerSessionId !== rootSessionId) {
      childRevisions.current.set(event.ownerSessionId, (childRevisions.current.get(event.ownerSessionId) ?? 0) + 1);
    }
    childWorking.current.set(childSessionId, event.status === "working");
    childRevisions.current.set(childSessionId, (childRevisions.current.get(childSessionId) ?? 0) + 1);
    if (
      event.event?.type === "llm_retry_state" ||
      event.event?.type === "auto_retry_start" ||
      event.event?.type === "auto_retry_end" ||
      event.status !== "working"
    ) {
      childRetryRevisions.current.set(childSessionId, (childRetryRevisions.current.get(childSessionId) ?? 0) + 1);
    }

    setChildViews((current) => {
      // A deferred pre-snapshot update cannot refill the replacement progress queue.
      if (event.status === "working" && admittedQueue !== pendingSupervisorEvents.current) {
        // Persisted completion rows are immutable even while their caller is still Working.
        if (event.event?.type !== "timeline_entry_appended" || event.event.entry.kind !== "subagent-completion")
          return current;
        const childView = current[childSessionId] ?? { ...emptyView, subagentName: event.agent };
        return { ...current, [childSessionId]: reduceSessionEvent(childView, event.event, "child") };
      }
      let next = current;
      if (event.ownerSessionId !== rootSessionId) {
        const ownerView = next[event.ownerSessionId] ?? { ...emptyView };
        const updated = reduceSubagentSupervisorEvent(ownerView, event);
        const hasMatchingTool = ownerView.tools.some((tool) => sameSubagentPeriod(tool, event));
        if (updated === ownerView && !hasMatchingTool) {
          const pending = pendingSupervisorEvents.current.get(invocationKey);
          if (!pending || pending.status === "working") pendingSupervisorEvents.current.set(invocationKey, event);
        } else {
          pendingSupervisorEvents.current.delete(invocationKey);
        }
        next = {
          ...next,
          [event.ownerSessionId]: updated,
        };
      }
      if (event.event) {
        const childView = next[childSessionId] ?? { ...emptyView, subagentName: event.agent };
        // A Working delta proves live output even when reconnect missed its start.
        // Do not mark persisted history active or couple this to composer access.
        const streamingView =
          event.status === "working" && event.event.type === "message_update" && !childView.isStreaming
            ? { ...childView, isStreaming: true }
            : childView;
        next = {
          ...next,
          [childSessionId]: reduceSessionEvent(
            streamingView,
            event.event as Parameters<typeof reduceSessionEvent>[1],
            "child",
          ),
        };
      }
      if (event.status !== "working" && next[childSessionId]) {
        next = {
          ...next,
          [childSessionId]: {
            ...terminateSessionRun(next[childSessionId], false, "child"),
            retry: null,
            llmRecovery: null,
          },
        };
      }
      return next;
    });
  }, []);
  const connection = useSessionConnection({
    initialSessionId: id,
    cwd,
    onEvent: handleWorkEvent,
    onSupervisorEvent: handleSupervisorEvent,
    onWorkspaceMissing,
    onRelocated: onWorkspaceRelocated,
  });
  const sessionView = connection.view;
  if (
    structuredMessages.current.revision !== sessionView.messageStructureRevision ||
    structuredMessages.current.hydration !== sessionView.hydrationRevision
  ) {
    structuredMessages.current = {
      revision: sessionView.messageStructureRevision,
      hydration: sessionView.hydrationRevision,
      messages: sessionView.messages,
    };
  }
  const sessionId = connection.sessionId;
  const runtimeConfigurationGeneration = sessionView.runtimeConfigurationGeneration;
  const hydrationRevision = sessionView.hydrationRevision;
  const hydrationRevisionRef = useRef(hydrationRevision);
  hydrationRevisionRef.current = hydrationRevision;
  const childCacheSessionId = useRef(sessionId);
  if (parentOwner.current.id !== sessionId) {
    parentOwner.current = { id: sessionId, generation: parentOwner.current.generation + 1, deleted: false };
  }
  const status = connection.status;
  const backgroundTasks = sessionView.backgroundTasks ?? NO_BACKGROUND_TASKS;
  const backgroundEnabled =
    !connection.deleted && !sessionView.subagentName && status !== "starting" && status !== "stopped";
  const backgroundControls = useBackgroundTaskControls(sessionId, backgroundTasks, backgroundEnabled);
  useEffect(() => {
    if (hydrationRevision === 0 || connection.deleted) return;
    metadataCallback.current?.({ id: sessionId, cwd, name: sessionView.sessionName ?? "", status });
  }, [sessionId, cwd, sessionView.sessionName, status, hydrationRevision, connection.deleted]);
  const filesLoadEnabled = status === "ready" || status === "running" || status === "stopped";
  fileEventsEnabled.current = filesLoadEnabled && fileEvents.sessionId === sessionId;
  const statusText = connection.deleted ? null : (commandError ?? connection.notice);
  const accepting = connection.accepting;
  const pendingOutput = connection.pendingOutput;
  const visibleTreeWork =
    accepting ||
    pendingOutput ||
    sessionView.isStreaming ||
    sessionView.compactionState !== "idle" ||
    backgroundTasks.some((task) => task.status === "running") ||
    tabsState.tabs.some((tab) => tab.running) ||
    tabsState.hiddenRunningToolCalls.length > 0;
  const treeBusy = visibleTreeWork || (status === "running" && historyDialog?.idleFor !== sessionView);
  const historyCheck =
    status === "running" && !visibleTreeWork && sessionView.tools.some((tool) => tool.supervised && tool.done)
      ? sessionView
      : undefined;

  useEffect(() => {
    tabsStateRef.current = tabsState;
  }, [tabsState]);

  useEffect(() => {
    const owner = parentOwner.current;
    if (owner.deleted) return;
    const summaries = sessionView.subagentSummaries ?? [];
    const nestedOwners = new Set(
      summaries.map((summary) => summary.ownerSessionId).filter((ownerSessionId) => ownerSessionId !== sessionId),
    );
    if (nestedOwners.size === 0) return;
    setChildViews((current) => {
      if (parentOwner.current !== owner) return current;
      let next = current;
      for (const ownerSessionId of nestedOwners) {
        const existing = next[ownerSessionId] ?? { ...emptyView };
        const hydrated = hydrateSubagentSummaryOwner(existing, summaries, ownerSessionId);
        if (hydrated === existing) continue;
        if (next === current) next = { ...current };
        next[ownerSessionId] = hydrated;
      }
      return next;
    });
  }, [sessionId, sessionView.subagentSummaries]);

  useEffect(() => {
    if (childCacheSessionId.current === sessionId) return;
    childCacheSessionId.current = sessionId;
    childLoaded.current.clear();
    childRequests.current.clear();
    childRefreshPending.current.clear();
    childRevisions.current.clear();
    childRetryRevisions.current.clear();
    childWorking.current.clear();
    pendingSupervisorEvents.current.clear();
  }, [sessionId]);

  useEffect(() => {
    let cancelled = false;
    void configurationGeneration;
    getApiUsageSettings()
      .then((settings) => {
        if (!cancelled) setShowApiUsageDetails(settings.showApiUsageDetails);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [configurationGeneration]);

  const refreshCommands = useCallback(async () => {
    if (parentOwner.current.deleted) return;
    const request = ++commandRequest.current;
    try {
      const list = await getSessionCommands(sessionId);
      if (request === commandRequest.current) setCommands(list);
    } catch {
      if (request === commandRequest.current) setCommands([]);
    }
  }, [sessionId]);

  useEffect(() => {
    commandGeneration.current = {
      sessionId,
      hydrationRevision: hydrationRevisionRef.current,
      generation: null,
    };
    commandRequest.current += 1;
    setCommands([]);
    return () => {
      commandRequest.current += 1;
    };
  }, [sessionId]);

  useEffect(() => {
    const generation = runtimeConfigurationGeneration;
    const baseline = commandGeneration.current;
    if (!baseline || baseline.sessionId !== sessionId) return;
    const hasNewSnapshot = hydrationRevision > baseline.hydrationRevision;
    if (baseline.generation === null) {
      if (!hasNewSnapshot) return;
      baseline.hydrationRevision = hydrationRevision;
      baseline.generation = generation;
      void refreshCommands();
      return;
    }
    const previous = baseline.generation;
    if (!hasNewSnapshot && generation <= previous) return;
    if (hasNewSnapshot) baseline.hydrationRevision = hydrationRevision;
    baseline.generation = generation;
    if (generation > previous) {
      void refreshCommands();
    } else if (hasNewSnapshot && generation < previous) {
      commandRequest.current += 1;
      setCommands([]);
    }
  }, [hydrationRevision, refreshCommands, runtimeConfigurationGeneration, sessionId]);

  const refreshTree = useCallback(
    async (complete = false, checkIdleFor?: SessionViewState) => {
      const owner = parentOwner.current;
      if (owner.deleted) return;
      const request = ++treeRequest.current;
      // agent_settled ends root streaming, but aggregate activity can lag the
      // final child report. Verify on explicit History open only: a pending
      // delivery may still own work. Never rehydrate over newer stream data.
      if (checkIdleFor) {
        void getSnapshot(sessionId)
          .then(({ session }) => {
            if (
              parentOwner.current === owner &&
              treeRequest.current === request &&
              session.id === sessionId &&
              session.status === "ready" &&
              !session.isStreaming
            ) {
              setHistoryDialog((dialog) => dialog && { idleFor: checkIdleFor });
            }
          })
          .catch(() => {});
      }
      try {
        const tree = await (complete ? getSessionTree(sessionId, false) : getSessionTree(sessionId));
        if (parentOwner.current === owner && treeRequest.current === request) setTree(tree);
      } catch {
        // Tree metadata is best-effort; the transcript works without it.
      }
    },
    [sessionId],
  );

  useEffect(() => {
    void refreshTree();
  }, [refreshTree]);

  useEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!activity.current.visible) return;
      const width = entry?.contentRect.width;
      if (width !== undefined && width <= 0) activeResizeCleanup.current?.();
      setAvailable(width);
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, [activity]);

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!visible || !row) return;
    // Visibility preserves layout, so the last hidden resize may be the only
    // observer notification. Reconcile the same content box on activation.
    const style = getComputedStyle(row);
    const width =
      row.clientWidth - (Number.parseFloat(style.paddingLeft) || 0) - (Number.parseFloat(style.paddingRight) || 0);
    if (width > 0) setAvailable(width);
  }, [visible]);

  useEffect(() => {
    if (available !== undefined) setPanelMotionReady(true);
  }, [available]);

  useLayoutEffect(
    () => () => {
      if (resizeSettleFrame.current !== null) cancelAnimationFrame(resizeSettleFrame.current);
      activeResizeCleanup.current?.(false);
    },
    [],
  );

  useLayoutEffect(() => {
    if (!visible) return;
    const wasMobile = presentedMobile.current;
    presentedMobile.current = isMobile;
    // Hidden breakpoint changes describe geometry, not a user's pane transition.
    // Activation while narrow still enters Chat before the retained view paints.
    if (isMobile && !wasMobile) {
      activeResizeCleanup.current?.();
      setMobileView("chat");
      setPanel(null);
    }
  }, [isMobile, visible]);

  useEffect(() => {
    previousPanel.current = panel;
  }, [panel]);

  // Keep temporary tabs synchronized across the supervised tree, then promote
  // retained invocations as soon as an exact child UUID is known.
  useEffect(() => {
    const sources = [
      { ownerSessionId: sessionId, tools: sessionView.tools },
      ...Object.entries(childViews).map(([ownerSessionId, view]) => ({ ownerSessionId, tools: view.tools })),
    ];
    setTabsState((current) => {
      let next = current;
      for (const source of sources) {
        next = syncRunningSubagentTabs(next, source.tools, source.ownerSessionId);
        for (const tool of source.tools) {
          if (tool.name !== "subagent" || !tool.sessionId) continue;
          const link = tool.sessionLinks?.find(
            (candidate) =>
              candidate.ownerSessionId === (tool.ownerSessionId ?? source.ownerSessionId) &&
              candidate.toolCallId === (tool.toolCallId ?? tool.key) &&
              candidate.childSessionId === tool.sessionId,
          );
          const summary = subagentSummary(tool, source.ownerSessionId, link);
          if (summary) next = promoteSubagentTab(next, summary);
        }
      }
      return next;
    });
    setActiveTab((current) => {
      if (!current.startsWith("tool:")) return current;
      const tab = tabsStateRef.current.tabs.find((candidate) => candidate.key === current);
      const tool = tab
        ? sources
            .find((source) => source.ownerSessionId === tab.ownerSessionId)
            ?.tools.find(
              (candidate) =>
                candidate.key === tab.toolCallId &&
                (candidate.ownerSessionId ?? tab.ownerSessionId) === tab.ownerSessionId &&
                (candidate.step === tab.step || (tab.step === undefined && tab.sessionId === undefined)),
            )
        : sources
            .flatMap((source) => source.tools.map((tool) => ({ source, tool })))
            .find(
              ({ source, tool }) =>
                temporarySubagentTabKey(tool.ownerSessionId ?? source.ownerSessionId, tool.key, tool.step) === current,
            )?.tool;
      return tool?.sessionId ? `session:${tool.sessionId}` : current;
    });
  }, [sessionView.tools, childViews, sessionId]);

  useEffect(() => {
    if (activeTab !== RESEARCH_ASSISTANT_AGENT && !tabsState.tabs.some((tab) => tab.key === activeTab)) {
      setActiveTab(RESEARCH_ASSISTANT_AGENT);
    }
  }, [tabsState.tabs, activeTab]);

  useEffect(() => {
    if (activeTab) transcriptRef.current?.scrollToLatest();
  }, [activeTab]);

  useLayoutEffect(() => {
    if (interactive) return;
    activeResizeCleanup.current?.();
    fileDragDepth.current = 0;
    setFileDragOver(false);
  }, [interactive]);

  const panelMin = Math.max(PANEL_MIN, window.innerWidth / 3);
  const panelMax = available === undefined ? 480 : Math.max(panelMin, available - CHAT_MIN - 8);
  const panelBounds = useRef({ min: panelMin, max: panelMax });
  panelBounds.current = { min: panelMin, max: panelMax };
  const clampPanelWidth = useCallback((width: number) => {
    const { min, max } = panelBounds.current;
    return Math.round(Math.min(max, Math.max(min, width)));
  }, []);
  const defaultPanelWidth = available === undefined ? PANEL_DEFAULT : Math.max(panelMin, Math.round(available / 2));
  const clampedPanelWidth =
    available === undefined
      ? panelWidth
      : panelWidthTouched
        ? Math.max(panelMin, Math.min(panelWidth, panelMax))
        : Math.min(defaultPanelWidth, panelMax);
  const renderedPanelWidth =
    sizing && appliedPanelWidth.current !== null ? clampPanelWidth(appliedPanelWidth.current) : clampedPanelWidth;

  // biome-ignore lint/correctness/useExhaustiveDependencies: Pane identity and visibility are explicit gesture cancellation boundaries.
  useLayoutEffect(() => {
    // Changing or hiding the pane ends its pointer gesture; width preference stays untouched.
    return () => activeResizeCleanup.current?.();
  }, [panel, isMobile]);
  const activeTemporaryTab = activeTab.startsWith("tool:")
    ? tabsState.tabs.find((tab) => tab.key === activeTab)
    : undefined;
  const activeChildId = activeTab.startsWith("session:")
    ? activeTab.slice(8)
    : (activeTemporaryTab?.sessionId ??
      (activeTemporaryTab
        ? childSessionByInvocation.current.get(
            temporarySubagentTabKey(activeTemporaryTab.ownerSessionId, activeTemporaryTab.toolCallId),
          )
        : undefined));
  const activeView = activeChildId ? childViews[activeChildId] : undefined;
  const transcriptView = activeTab === RESEARCH_ASSISTANT_AGENT ? sessionView : activeView;
  const selectedAgent = tabsState.tabs.find((tab) => tab.key === activeTab);
  const transcriptWorking =
    !connection.deleted &&
    status !== "stopped" &&
    !selectedAgent?.awaitingRetry &&
    !transcriptView?.retry &&
    !transcriptView?.llmRecovery &&
    (transcriptView?.activeMessageKey !== undefined ||
      transcriptView?.isStreaming ||
      (activeTab === RESEARCH_ASSISTANT_AGENT ? pendingOutput : selectedAgent?.running));
  const retryAgentLabel =
    activeTab === RESEARCH_ASSISTANT_AGENT
      ? agentDisplayName(t, sessionView.subagentName ?? RESEARCH_ASSISTANT_AGENT)
      : (selectedAgent?.agentId ?? agentDisplayName(t, selectedAgent?.agent ?? activeView?.subagentName ?? "subagent"));
  const refreshRetryTarget = useCallback(() => {
    if (activeChildId) void loadChildRef.current(activeChildId, true);
    else connection.refresh();
  }, [activeChildId, connection.refresh]);
  const returnRetryFocus = useCallback(() => {
    if (!activity.current.interactive) return;
    const selected =
      rowRef.current?.querySelector<HTMLButtonElement>('.er-agent-tab-group button[aria-pressed="true"]') ?? null;
    if (canFocusElement(selected)) selected.focus({ preventScroll: true });
  }, [activity]);
  const history = useTranscriptHistory({
    sessionId,
    childId: activeChildId,
    hydrationRevision: transcriptView?.hydrationRevision ?? 0,
    cursor: transcriptView?.historyCursor,
    disabled: connection.deleted || !transcriptView || (isMobile && mobileView !== "chat"),
    publish(page, cursor, revision) {
      const merge = (view: SessionViewState) =>
        view.hydrationRevision === revision && view.historyCursor === cursor
          ? prependTranscriptPage(view, page, activeChildId ?? sessionId)
          : view;
      if (activeChildId)
        setChildViews((views) =>
          views[activeChildId] ? { ...views, [activeChildId]: merge(views[activeChildId]) } : views,
        );
      else connection.setView(merge);
    },
    refresh() {
      if (activeChildId) void loadChildRef.current(activeChildId, true);
      else connection.refresh();
    },
  });
  const readEntry = useCallback(
    (entryId: string) => {
      if (!activity.current.interactive) return;
      setEntryDetail({ sessionId, childId: activeChildId, entryId, hydration: transcriptView?.hydrationRevision ?? 0 });
    },
    [sessionId, activeChildId, transcriptView?.hydrationRevision, activity],
  );
  const activeMessages = activeTab === RESEARCH_ASSISTANT_AGENT ? sessionView.messages : (activeView?.messages ?? []);
  const activeTools =
    activeTab === RESEARCH_ASSISTANT_AGENT ? sessionView.tools : activeChildId ? (activeView?.tools ?? []) : [];
  const activeSummaries =
    activeTab === RESEARCH_ASSISTANT_AGENT ? sessionView.summaries : (activeView?.summaries ?? []);
  const activeCompletions =
    activeTab === RESEARCH_ASSISTANT_AGENT ? sessionView.completions : (activeView?.completions ?? []);
  const rootAgentStatus: AgentStatus =
    sessionView.error !== null ? "error" : sessionView.isStreaming ? "working" : "idle";
  const rootTools = sessionView.tools;
  const branchMessages = structuredMessages.current.messages;
  const lastUserOrder = useMemo(
    () => branchMessages.findLast((message) => message.role === "user")?.order ?? -1,
    [branchMessages],
  );
  const rootResearchView =
    activeTab === RESEARCH_ASSISTANT_AGENT && !sessionView.subagentName && !connection.deleted && hydrationRevision > 0;
  const emptyResearchView =
    rootResearchView &&
    status === "ready" &&
    !pendingOutput &&
    !sessionView.isStreaming &&
    !sessionView.historyCursor &&
    sessionView.nextOrder === 0 &&
    !backgroundTasks.length;
  const statusByAgent = useMemo(() => {
    const statusPriority: Record<AgentStatus, number> = { idle: 0, error: 1, working: 2 };
    const supervisedTools = [rootTools, ...Object.values(childViews).map((view) => view.tools)]
      .flat()
      .filter((tool) => tool.name === "subagent");
    return supervisedTools.reduce<Record<string, AgentStatus>>(
      (byAgent, tool) => {
        const agent = tool.agentName ?? "subagent";
        const next: AgentStatus = tool.running ? "working" : tool.error ? "error" : "idle";
        const current = byAgent[agent];
        if (current === undefined || statusPriority[next] > statusPriority[current]) byAgent[agent] = next;
        return byAgent;
      },
      { [RESEARCH_ASSISTANT_AGENT]: rootAgentStatus },
    );
  }, [childViews, rootAgentStatus, rootTools]);
  const projectName = filesystemPathName(cwd);
  // The work surface keeps one implementation; the interface version selects the
  // chrome around it (top bar, panel framing, and where the session name sits).
  const chatHidden = isMobile && mobileView !== "chat";
  const composerDisabled =
    !interactive ||
    connection.deleted ||
    accepting ||
    activeTab !== RESEARCH_ASSISTANT_AGENT ||
    sessionView.subagentName !== undefined;

  useEffect(() => {
    const clearDrag = () => {
      fileDragDepth.current = 0;
      setFileDragOver(false);
    };
    clearDrag();
    if (composerDisabled || chatHidden) return;
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("drop", clearDrag);
    return () => {
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("drop", clearDrag);
    };
  }, [composerDisabled, chatHidden]);
  const filesHidden = isMobile ? mobileView !== "files" : panel !== "files";
  const agentsHidden = isMobile ? mobileView !== "agents" : panel !== "agents";
  const panelViewChanged = panel !== null && previousPanel.current !== null && panel !== previousPanel.current;
  const animateFiles = !filesHidden && (isMobile || panelViewChanged);
  const animateAgents = !agentsHidden && (isMobile || panelViewChanged);

  const loadChild = useCallback(
    (childId: string, refresh = false): Promise<void> => {
      if (parentOwner.current.deleted) return Promise.resolve();
      const requestKey = `${sessionId}:${childId}`;
      const inFlight = childRequests.current.get(requestKey);
      if (inFlight) {
        if (refresh) childRefreshPending.current.add(requestKey);
        return inFlight;
      }
      if (!refresh && childLoaded.current.has(requestKey)) return Promise.resolve();

      const owner = parentOwner.current;
      const startRevision = childRevisions.current.get(childId) ?? 0;
      const settledAtStart = childWorking.current.get(childId) === false;
      const startRetryRevision = childRetryRevisions.current.get(childId) ?? 0;
      // Include first reads with no live summary in lifecycle invalidation.
      childRetryRevisions.current.set(childId, startRetryRevision);
      const ownsRequest = () => parentOwner.current === owner && owner.id === sessionId;
      setChildErrors((current) => (current[childId] ? { ...current, [childId]: false } : current));
      const request = getChildSnapshot(sessionId, childId)
        .then((snapshot) => {
          if (!ownsRequest()) return;
          let hydrated = fromSnapshot({
            runtimeConfigurationGeneration: 0,
            toolRunActive:
              childWorking.current.get(childId) ??
              tabsStateRef.current.tabs.some((tab) => tab.sessionId === childId && tab.running),
            session: {
              ...snapshot.session,
              isStreaming: false,
              status: "ready",
            },
            timeline: snapshot.timeline,
            subagents: snapshot.subagents,
            inlineUsage: snapshot.inlineUsage,
            history: snapshot.history,
            automaticRetry: snapshot.automaticRetry,
            llmRecovery: snapshot.llmRecovery,
          });
          for (const [key, event] of pendingSupervisorEvents.current) {
            if (event.ownerSessionId !== childId) continue;
            const replayed = reduceSubagentSupervisorEvent(hydrated, event);
            if (replayed === hydrated) continue;
            hydrated = replayed;
            pendingSupervisorEvents.current.delete(key);
          }
          childLoaded.current.add(requestKey);
          setChildErrors((current) => {
            if (!(childId in current)) return current;
            const next = { ...current };
            delete next[childId];
            return next;
          });
          setChildViews((current) => {
            const seeded = {
              ...hydrated,
              hydrationRevision: (current[childId]?.hydrationRevision ?? 0) + 1,
            };
            const hasNewEvents = (childRevisions.current.get(childId) ?? 0) > startRevision;
            let merged = current[childId]
              ? mergeChildView(seeded, current[childId], !refresh || hasNewEvents, settledAtStart && !hasNewEvents)
              : seeded;
            // A transcript delta need not carry retry state. Only a newer retry
            // replacement, reconnect or deactivation outranks this snapshot's metadata.
            const retryOwner =
              (childRetryRevisions.current.get(childId) ?? 0) > startRetryRevision
                ? (current[childId] ?? emptyView)
                : seeded;
            merged = {
              ...merged,
              retry: retryOwner.retry,
              llmRecovery: retryOwner.llmRecovery,
            };
            if (childWorking.current.get(childId) === false) {
              merged = { ...terminateSessionRun(merged, false, "child"), retry: null, llmRecovery: null };
            }
            return {
              ...current,
              [childId]: { ...merged, hydrationRevision: seeded.hydrationRevision },
            };
          });
        })
        .catch(() => {
          if (!ownsRequest()) return;
          childLoaded.current.delete(requestKey);
          setChildErrors((current) => ({ ...current, [childId]: true }));
        })
        .finally(() => {
          if (!ownsRequest()) return;
          childRequests.current.delete(requestKey);
          if (childRefreshPending.current.delete(requestKey)) {
            void loadChildRef.current(childId, true);
          }
        });
      childRequests.current.set(requestKey, request);
      return request;
    },
    [sessionId],
  );
  loadChildRef.current = loadChild;

  useEffect(() => {
    if (activeChildId) loadChild(activeChildId);
  }, [activeChildId, loadChild]);

  const openSubagentTool = useCallback(
    (toolCallId: string, requestedStep?: number) => {
      if (!activity.current.interactive) return;
      const sourceOwnerSessionId = activeChildId ?? sessionId;
      const sourceTools = activeChildId ? (childViews[activeChildId]?.tools ?? []) : sessionView.tools;
      const tool = sourceTools.find((candidate) => candidate.name === "subagent" && candidate.key === toolCallId);
      if (!tool) return;
      const ownerSessionId = tool.ownerSessionId ?? sourceOwnerSessionId;
      const link =
        requestedStep === undefined
          ? tool.sessionLinks?.length === 1
            ? tool.sessionLinks[0]
            : tool.sessionLinks?.find((candidate) => candidate.step === tool.step)
          : tool.sessionLinks?.find((candidate) => candidate.step === requestedStep);
      const step = link?.step ?? requestedStep ?? tool.step;
      const launchId = link?.launchId ?? tool.launchId;
      const childId =
        link?.childSessionId ??
        (step === tool.step ? tool.sessionId : undefined) ??
        childSessionByInvocation.current.get(temporarySubagentTabKey(ownerSessionId, toolCallId));
      const matches = (tab: SubagentTabsState["tabs"][number]) =>
        matchesSubagentTab(tab, ownerSessionId, toolCallId, step, launchId);
      const existingTab = tabsState.tabs.find(matches);
      setTabsState((current) => {
        let next = current;
        if (!next.tabs.some(matches)) {
          next = {
            ...next,
            tabs: [
              ...next.tabs,
              {
                key: temporarySubagentTabKey(ownerSessionId, toolCallId, step),
                ownerSessionId,
                toolCallId,
                launchId,
                agent: link?.agent ?? tool.agentName ?? "subagent",
                ...((link?.agentId ?? tool.agentId) !== undefined ? { agentId: link?.agentId ?? tool.agentId } : {}),
                ...(step !== undefined ? { step } : {}),
                retained: false,
                running: tool.running,
                error: tool.error,
                ...(tool.latestMessage !== undefined ? { latestMessage: tool.latestMessage } : {}),
              },
            ],
          };
        }
        next = retainSubagentTab(next, ownerSessionId, toolCallId, step, launchId);
        const summary = subagentSummary(tool, sourceOwnerSessionId, link, childId);
        return summary ? promoteSubagentTab(next, summary) : next;
      });
      const key = childId
        ? `session:${childId}`
        : (existingTab?.key ?? temporarySubagentTabKey(ownerSessionId, toolCallId, step));
      setActiveTab(key);
      if (childId) void loadChild(childId);
    },
    [activeChildId, childViews, sessionView.tools, tabsState.tabs, loadChild, sessionId, activity],
  );

  const selectAgentTab = useCallback(
    (key: string) => {
      if (!activity.current.interactive) return;
      if (key === RESEARCH_ASSISTANT_AGENT) {
        setActiveTab(key);
        return;
      }
      const tab = tabsState.tabs.find((candidate) => candidate.key === key);
      if (!tab) return;
      const ownerView = tab.ownerSessionId === sessionId ? sessionView : childViews[tab.ownerSessionId];
      const tool = ownerView?.tools.find(
        (candidate) =>
          candidate.key === tab.toolCallId && (candidate.ownerSessionId ?? tab.ownerSessionId) === tab.ownerSessionId,
      );
      const link = tool?.sessionLinks?.find(
        (candidate) =>
          candidate.ownerSessionId === tab.ownerSessionId &&
          candidate.toolCallId === (tool.toolCallId ?? tool.key) &&
          candidate.step === tab.step,
      );
      const childId =
        tab.sessionId ??
        link?.childSessionId ??
        (tool && tool.step === tab.step ? tool.sessionId : undefined) ??
        childSessionByInvocation.current.get(temporarySubagentTabKey(tab.ownerSessionId, tab.toolCallId));
      setTabsState((current) => {
        const retained = retainSubagentTab(current, tab.ownerSessionId, tab.toolCallId, tab.step, tab.launchId);
        const summary = tool ? subagentSummary(tool, tab.ownerSessionId, link, childId) : undefined;
        return summary ? promoteSubagentTab(retained, summary) : retained;
      });
      setActiveTab(childId ? `session:${childId}` : key);
      if (childId) void loadChild(childId);
    },
    [tabsState.tabs, sessionView, childViews, loadChild, sessionId, activity],
  );

  const closeAgentTab = useCallback((key: string) => {
    setTabsState((current) => closeSubagentTab(current, key));
    setActiveTab((current) => (current === key ? RESEARCH_ASSISTANT_AGENT : current));
  }, []);

  const openBackgroundAgent = useCallback(
    (task: BackgroundTask) => {
      if (!activity.current.interactive || parentOwner.current.deleted || task.kind !== "subagent") return;
      const summary = sessionView.subagentSummaries?.find((child) => child.childSessionId === task.sessionID);
      setTabsState((current) => {
        const existing = current.tabs.find((tab) => tab.sessionId === task.sessionID);
        if (existing)
          return { ...current, tabs: current.tabs.map((tab) => (tab === existing ? { ...tab, retained: true } : tab)) };
        return {
          ...current,
          tabs: [
            ...current.tabs,
            {
              key: `session:${task.sessionID}`,
              sessionId: task.sessionID,
              ownerSessionId: summary?.ownerSessionId ?? sessionId,
              toolCallId: summary?.toolCallId ?? task.id,
              agent: summary?.agent ?? task.agent ?? "subagent",
              agentId: summary?.agentId,
              retained: true,
              running: summary?.status === "working",
              error: summary?.status === "error",
            },
          ],
        };
      });
      setActiveTab(`session:${task.sessionID}`);
      void loadChild(task.sessionID);
      requestAnimationFrame(returnRetryFocus);
    },
    [activity, sessionView.subagentSummaries, sessionId, loadChild, returnRetryFocus],
  );
  const dismissBackground = useCallback(() => {
    if (!activity.current.interactive) return;
    if (!composerDisabled) composerRef.current?.focus();
    else returnRetryFocus();
  }, [activity, composerDisabled, returnRetryFocus]);

  const startResize = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (
        !activity.current.interactive ||
        event.button !== 0 ||
        !event.isPrimary ||
        activeResizeCleanup.current ||
        isMobile ||
        !panelInteractive
      )
        return;
      const handle = event.currentTarget;
      const panelNode = panelRef.current;
      if (!panelNode) return;
      handle.setPointerCapture(event.pointerId);
      event.preventDefault();
      handle.focus({ preventScroll: true });
      if (resizeSettleFrame.current !== null) {
        cancelAnimationFrame(resizeSettleFrame.current);
        resizeSettleFrame.current = null;
      }
      resizing.current = true;
      const pointerId = event.pointerId;
      const startX = event.clientX;
      const startWidth = clampedPanelWidth;
      const transcript = transcriptRef.current;
      transcript?.beginResizeSnapshot();
      appliedPanelWidth.current = startWidth;
      livePanelWidth.current = startWidth;
      setSizing(true);
      const bodyStyle = document.body.style;
      const originalStyles = ["overflow", "overflow-x", "overflow-y"].map((property) => ({
        property,
        value: bodyStyle.getPropertyValue(property),
        priority: bodyStyle.getPropertyPriority(property),
      }));
      const releaseShield = shieldResizeIframes(panelNode);
      const releaseSelection = suppressResizeSelection(bodyStyle);
      bodyStyle.setProperty("overflow", "hidden");
      let frame: number | null = null;
      let moved = false;
      let released = false;

      const applyWidth = () => {
        frame = null;
        if (released) return;
        const width = livePanelWidth.current;
        if (width === null) return;
        const bounded = clampPanelWidth(width);
        appliedPanelWidth.current = bounded;
        panelNode.style.setProperty("--panel-w", `${bounded}px`);
        handle.setAttribute("aria-valuenow", String(bounded));
      };

      const releaseInteraction = () => {
        if (released) return false;
        released = true;
        if (frame !== null) {
          cancelAnimationFrame(frame);
          frame = null;
        }
        transcript?.endResizeSnapshot();
        resizing.current = false;
        releaseShield();
        releaseSelection();
        for (const { property, value, priority } of originalStyles) bodyStyle.setProperty(property, value, priority);
        document.removeEventListener("pointermove", move);
        document.removeEventListener("pointerup", stop);
        document.removeEventListener("pointercancel", cancelPointer);
        handle.removeEventListener("lostpointercapture", cancelPointer);
        document.removeEventListener("keydown", keyDown);
        document.removeEventListener("visibilitychange", visibilityChanged);
        window.removeEventListener("blur", blur);
        activeResizeCleanup.current = null;
        if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
        return true;
      };

      const settleSizing = () => {
        resizeSettleFrame.current = requestAnimationFrame(() => {
          resizeSettleFrame.current = requestAnimationFrame(() => {
            resizeSettleFrame.current = null;
            livePanelWidth.current = null;
            appliedPanelWidth.current = null;
            setSizing(false);
          });
        });
      };

      const stop = (upEvent: PointerEvent) => {
        if (released || upEvent.pointerId !== pointerId) return;
        if (upEvent.clientX !== startX) moved = true;
        if (moved) livePanelWidth.current = clampPanelWidth(startWidth + startX - upEvent.clientX);
        if (frame !== null) {
          cancelAnimationFrame(frame);
          frame = null;
        }
        const width = livePanelWidth.current;
        if (moved && width !== null) {
          applyWidth();
          setPanelWidth(width);
          setPanelWidthTouched(true);
        }
        if (!releaseInteraction()) return;
        settleSizing();
      };

      const cancel = (settle = true) => {
        if (!releaseInteraction()) return;
        const restored = clampPanelWidth(startWidth);
        livePanelWidth.current = restored;
        appliedPanelWidth.current = restored;
        panelNode.style.setProperty("--panel-w", `${restored}px`);
        handle.setAttribute("aria-valuenow", String(restored));
        if (settle) settleSizing();
        else {
          livePanelWidth.current = null;
          appliedPanelWidth.current = null;
        }
      };

      const move = (moveEvent: PointerEvent) => {
        if (released || moveEvent.pointerId !== pointerId) return;
        if ((moveEvent.buttons & 1) === 0) {
          cancel();
          return;
        }
        const next = clampPanelWidth(startWidth + startX - moveEvent.clientX);
        livePanelWidth.current = next;
        moved ||= moveEvent.clientX !== startX;
        if (frame === null) frame = requestAnimationFrame(applyWidth);
      };
      const cancelPointer = (pointerEvent: PointerEvent) => {
        if (pointerEvent.pointerId === pointerId) cancel();
      };
      const blur = () => cancel();
      const visibilityChanged = () => {
        if (document.visibilityState === "hidden") cancel();
      };
      const keyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === "Escape") {
          keyEvent.preventDefault();
          cancel();
        }
      };

      document.addEventListener("pointermove", move);
      document.addEventListener("pointerup", stop);
      document.addEventListener("pointercancel", cancelPointer);
      handle.addEventListener("lostpointercapture", cancelPointer);
      document.addEventListener("keydown", keyDown);
      document.addEventListener("visibilitychange", visibilityChanged);
      window.addEventListener("blur", blur);
      activeResizeCleanup.current = cancel;
    },
    [clampPanelWidth, clampedPanelWidth, isMobile, panelInteractive, activity],
  );

  const resizeWithKeyboard = useCallback(
    (event: React.KeyboardEvent) => {
      if (!activity.current.interactive) return;
      let next: number | undefined;
      if (event.key === "ArrowLeft") next = clampedPanelWidth + 16;
      else if (event.key === "ArrowRight") next = clampedPanelWidth - 16;
      else if (event.key === "Home") next = panelMin;
      else if (event.key === "End") next = panelMax;
      if (next === undefined) return;
      event.preventDefault();
      activeResizeCleanup.current?.();
      setPanelWidth(Math.round(Math.min(panelMax, Math.max(panelMin, next))));
      setPanelWidthTouched(true);
    },
    [clampedPanelWidth, panelMax, panelMin, activity],
  );

  const send = useCallback(
    async (text: string) => {
      if (parentOwner.current.deleted || !activity.current.interactive) return;
      setCommandError(null);
      // UI actions stay local even before command discovery or after a catalog failure.
      const action = /^\/(context|settings)(?:\s|$)/.exec(text.trim())?.[1];
      if (action === "context") {
        setContextOpen(true);
        return;
      }
      if (action === "settings") {
        onOpenSettings();
        return;
      }
      transcriptRef.current?.scrollToLatest();
      const result = await connection.send(text);
      void refreshTree();
      return result;
    },
    [connection.send, refreshTree, activity, onOpenSettings],
  );
  const abort = () => {
    if (activity.current.interactive) return connection.abort();
  };

  const executeCommand = useCallback(
    (command: SkillCommandDto, args: string) => {
      if (parentOwner.current.deleted || !activity.current.interactive) return;
      setCommandError(null);
      if (command.name === "context") {
        setContextOpen(true);
        return;
      }
      if (command.name === "settings") {
        onOpenSettings();
        return;
      }
      if (command.name === "name") {
        setRenameInitialName(args || sessionView.sessionName || "");
        return;
      }
      if (command.name === "history") {
        setHistoryInitialQuery(args);
        setHistoryDialog({});
        void refreshTree(true, historyCheck);
        return;
      }
      if (command.name === "compact") {
        // SSE owns progress; the POST acknowledgement can arrive after completion.
        void compactSession(sessionId, args || undefined).catch((error: unknown) => {
          if (parentOwner.current.deleted) return;
          setCommandError(error instanceof Error ? error.message : String(error));
        });
        return;
      }
      if (command.name === "statistics") {
        setStatisticsOpen(true);
        return;
      }
      return send(args ? `/${command.name} ${args}` : `/${command.name}`);
    },
    [refreshTree, historyCheck, send, sessionId, sessionView.sessionName, activity, onOpenSettings],
  );

  const composerCommands = useMemo<SkillCommandDto[]>(
    () => [
      ...commands.filter(
        (command) => command.source === "skill" || (command.name !== "context" && command.name !== "settings"),
      ),
      { name: "context", source: "extension", description: t("context.title") },
      { name: "settings", source: "extension", description: t("settings.title") },
    ],
    [commands, t],
  );

  const messageStructure = structuredMessages.current.messages;
  const messageMeta = useMemo(
    () => buildMessageTreeMeta(messageStructure, tree?.tree ?? [], tree?.leafId ?? null),
    [messageStructure, tree],
  );

  const onEditMessage = useCallback(
    async (entryId: string, text: string) => {
      if (!activity.current.interactive || parentOwner.current.deleted) return;
      const result = await connection.navigateTree(entryId);
      if (result.cancelled || parentOwner.current.deleted) return;
      // The edit was admitted by this owner. It may finish here after a root
      // switch, without moving any other view's transcript or composer focus.
      transcriptRef.current?.scrollToLatest();
      await connection.send(text);
      void refreshTree();
    },
    [connection.navigateTree, connection.send, refreshTree, activity],
  );

  const onSwitchBranch = useCallback(
    async (entryId: string, direction: -1 | 1) => {
      if (!activity.current.interactive) return;
      const target = tree ? versionTarget(tree.tree, entryId, direction) : undefined;
      if (!target) return;
      await connection.navigateTree(target);
      void refreshTree();
    },
    [connection.navigateTree, tree, refreshTree, activity],
  );

  const togglePanel = (next: Exclude<Panel, null>) => {
    if (!activity.current.interactive) return;
    setPanel((current) => (current === next ? null : next));
  };

  const statusColor =
    status === "error"
      ? "bg-v2-status-error"
      : status === "running" || sessionView.isStreaming
        ? "bg-v2-status-success"
        : "bg-v2-grey-400";
  const statusLabel = connection.deleted
    ? t("work.deleted")
    : status === "error"
      ? t("work.error")
      : status === "running"
        ? t("work.running")
        : status === "stopped"
          ? t("work.stopped")
          : status === "starting"
            ? t("work.starting")
            : t("work.ready");

  const workActions = (
    <>
      <span className="flex shrink-0 items-center gap-1.5 text-[12px] text-v2-text-text-muted min-[820px]:mr-1">
        <span className={`size-1.5 rounded-full ${statusColor}`} aria-hidden />
        {!isMobile && statusLabel}
      </span>
      {!connection.deleted && !sessionView.subagentName ? (
        <WorkTopbarIconButton
          active={contextOpen}
          label={t("context.title")}
          title={t("context.title")}
          onClick={() => {
            if (activity.current.interactive) setContextOpen(true);
          }}
        >
          <Layers3 size={15} aria-hidden />
        </WorkTopbarIconButton>
      ) : null}
      {!isMobile && (
        <>
          <span className="mx-1 h-4 w-px bg-v2-grey-200" aria-hidden />
          <WorkTopbarIconButton
            active={panel === "files"}
            label={t("work.filesBrowser")}
            title={t("work.filesBrowser")}
            onClick={() => togglePanel("files")}
          >
            <FileSearch size={15} />
          </WorkTopbarIconButton>
          <WorkTopbarIconButton
            active={panel === "agents"}
            label={t("work.agentList")}
            title={t("work.agentList")}
            onClick={() => togglePanel("agents")}
          >
            <Bot size={15} />
          </WorkTopbarIconButton>
        </>
      )}
    </>
  );

  return (
    <div className="flex h-full flex-col" data-work-session={id}>
      {shell ? (
        visible && shell.actionsTarget ? (
          createPortal(workActions, shell.actionsTarget)
        ) : null
      ) : (
        <WorkTopbar
          home={{ active: false, onClick: onBack }}
          center={
            <span className="flex min-w-0 items-center gap-1.5">
              {sessionView.sessionName ? (
                <span
                  className="max-w-[40%] truncate text-[13px] font-medium text-v2-text-text-base"
                  title={sessionView.sessionName}
                >
                  {sessionView.sessionName}
                </span>
              ) : null}
              <span className="max-w-full truncate font-mono text-[12px] text-v2-text-text-muted" title={cwd}>
                {isMobile ? projectName : cwd}
              </span>
            </span>
          }
          actions={
            <>
              {workActions}
              <WorkTopbarIconButton
                buttonRef={settingsButtonRef}
                label={t("home.settings")}
                title={t("home.settingsTitle")}
                onClick={() => onOpenSettings()}
              >
                <Settings size={15} />
              </WorkTopbarIconButton>
            </>
          }
        />
      )}
      {connection.deleted && (
        <p role="status" className="border-b border-v2-grey-200 px-4 py-2 text-[13px] text-v2-text-text-muted">
          {t("work.deletedNotice")}
        </p>
      )}
      {statusText && (
        <p
          className="border-b border-v2-grey-200 bg-v2-status-error/5 px-4 py-1.5 text-[13px] text-v2-status-error"
          role="alert"
        >
          {statusText}
        </p>
      )}
      <WorkMobileTabs active={mobileView} onChange={setMobileView} idPrefix={paneId} filesTabRef={filesTabRef} />
      <div
        ref={rowRef}
        data-work-layout
        data-panel-open={panelOpen}
        className={`relative flex min-h-0 flex-1 overflow-x-clip px-2 pb-2 pt-[4px] ${panelOpen ? "gap-2" : "gap-0"} ${
          panelMotionReady ? "transition-[gap] duration-v2-panel ease-v2-panel motion-reduce:transition-none" : ""
        }`}
      >
        <ViewActivityProvider visible={!chatHidden} interactive={!chatHidden}>
          <section
            id={`${paneId}-panel-chat`}
            data-work-pane="chat"
            role="tabpanel"
            aria-labelledby={`${paneId}-tab-chat`}
            hidden={chatHidden}
            className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-v2-background-bg-base"
            onDragEnter={(event) => {
              if (composerDisabled || !event.dataTransfer.types.includes(FILE_PATH_DRAG_TYPE)) return;
              event.preventDefault();
              fileDragDepth.current += 1;
              setFileDragOver(true);
            }}
            onDragOver={(event) => {
              const internal = event.dataTransfer.types.includes(FILE_PATH_DRAG_TYPE);
              if (!internal && !event.dataTransfer.types.includes("Files")) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = internal && !composerDisabled ? "copy" : "none";
            }}
            onDragLeave={() => {
              fileDragDepth.current = Math.max(0, fileDragDepth.current - 1);
              if (fileDragDepth.current === 0) setFileDragOver(false);
            }}
            onDrop={(event) => {
              const internal = event.dataTransfer.types.includes(FILE_PATH_DRAG_TYPE);
              if (!internal && !event.dataTransfer.types.includes("Files")) return;
              event.preventDefault();
              fileDragDepth.current = 0;
              setFileDragOver(false);
              if (composerDisabled || !internal) return;
              const path = readFilePathDrop(event.dataTransfer, cwd);
              if (path !== null) composerRef.current?.insertPath(path);
            }}
          >
            {fileDragOver && !composerDisabled ? (
              <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-[10px] border-2 border-dashed border-v2-blue-600 bg-v2-blue-100/60">
                <span
                  role="status"
                  className="rounded-lg bg-v2-background-bg-base px-4 py-2 text-[13px] font-medium text-v2-blue-600 shadow-sm"
                >
                  {t("composer.dropFilePath")}
                </span>
              </div>
            ) : null}
            <div className="shrink-0 px-2">
              <AgentTabBar
                tabs={tabsState.tabs}
                activeKey={activeTab}
                researchAssistantStatus={
                  sessionView.error !== null ? "error" : sessionView.isStreaming ? "working" : "idle"
                }
                onSelect={selectAgentTab}
                onClose={closeAgentTab}
                onStop={async (key) => {
                  const tab = tabsState.tabs.find((candidate) => candidate.key === key);
                  const ownerView =
                    tab?.ownerSessionId === sessionId ? sessionView : childViews[tab?.ownerSessionId ?? ""];
                  const childId =
                    tab?.sessionId ??
                    (tab
                      ? (ownerView?.tools.find((tool) => tool.key === tab.toolCallId && tool.step === tab.step)
                          ?.sessionId ??
                        childSessionByInvocation.current.get(
                          temporarySubagentTabKey(tab.ownerSessionId, tab.toolCallId),
                        ))
                      : undefined);
                  const task = backgroundTasks.find(
                    (candidate) =>
                      candidate.kind === "subagent" &&
                      candidate.sessionID === childId &&
                      candidate.status === "running",
                  );
                  if (!task) {
                    setCommandError(t("background.unavailable"));
                    return false;
                  }
                  return backgroundControls.cancel(task.id);
                }}
                trailing={
                  activeTab === RESEARCH_ASSISTANT_AGENT && !sessionView.subagentName ? (
                    <ContextCapacity
                      usage={sessionView.contextUsage}
                      compactionState={sessionView.compactionState}
                      compactionPolicy={sessionView.compactionPolicy}
                    />
                  ) : undefined
                }
              />
              {rootResearchView && !emptyResearchView ? (
                <SessionOutputs
                  key={`${sessionId}:${cwd}`}
                  sessionId={sessionId}
                  cwd={cwd}
                  revision={`${hydrationRevision}:${fileEventSequence.current}:${settledRevision}`}
                  onOpen={openTranscriptFile}
                />
              ) : null}
            </div>
            {transcriptView?.retry ? <RetryBanner retry={transcriptView.retry} agentLabel={retryAgentLabel} /> : null}
            <LlmRecoveryBanner
              rootId={sessionId}
              targetSessionId={activeChildId ?? sessionId}
              parentHydrationRevision={hydrationRevision}
              hydrationRevision={transcriptView?.hydrationRevision ?? 0}
              recovery={transcriptView?.llmRecovery}
              agentLabel={retryAgentLabel}
              enabled={!connection.deleted && (status === "ready" || status === "running") && Boolean(transcriptView)}
              refresh={refreshRetryTarget}
              returnFocus={returnRetryFocus}
            />
            {activeChildId && childErrors[activeChildId] ? (
              <p className="px-4 py-3 text-[13px] text-v2-text-text-muted">{t("work.childUnavailable")}</p>
            ) : null}
            <div className="flex min-h-0 w-full flex-1 flex-col">
              <TranscriptFileReferences
                sessionId={sessionId}
                cwd={cwd}
                revision={`${fileEventSequence.current}:${hydrationRevision}:${configurationGeneration}:${contextSignal}`}
                onOpen={openTranscriptFile}
              >
                <ChatTranscript
                  ref={transcriptRef}
                  messages={activeMessages}
                  tools={activeTools}
                  summaries={activeSummaries}
                  completions={activeCompletions}
                  compactionState={transcriptView?.compactionState}
                  emptyHint={activeTab === RESEARCH_ASSISTANT_AGENT ? undefined : t("work.noMessagesYet")}
                  pending={transcriptWorking}
                  onViewDetails={openSubagentTool}
                  messageMeta={activeTab === RESEARCH_ASSISTANT_AGENT ? messageMeta : undefined}
                  onEditMessage={
                    !connection.deleted && activeTab === RESEARCH_ASSISTANT_AGENT ? onEditMessage : undefined
                  }
                  onSwitchBranch={
                    !connection.deleted && activeTab === RESEARCH_ASSISTANT_AGENT ? onSwitchBranch : undefined
                  }
                  steers={activeTab === RESEARCH_ASSISTANT_AGENT ? sessionView.steers : []}
                  hydrationRevision={
                    activeTab === RESEARCH_ASSISTANT_AGENT
                      ? sessionView.hydrationRevision
                      : (activeView?.hydrationRevision ?? 0)
                  }
                  hydrationScope={
                    activeTab === RESEARCH_ASSISTANT_AGENT
                      ? `${sessionId}:root`
                      : `${sessionId}:${activeChildId ?? activeTab}`
                  }
                  showApiUsageDetails={showApiUsageDetails}
                  apiUsage={sessionView.apiUsage}
                  historyCursor={connection.deleted ? undefined : transcriptView?.historyCursor}
                  historyLoading={history.loading}
                  historyError={history.error}
                  onLoadOlder={history.loadOlder}
                  deferredEntries={transcriptView?.deferredEntries}
                  onReadEntry={connection.deleted ? undefined : readEntry}
                />
              </TranscriptFileReferences>
            </div>
            <footer className="sticky bottom-0 z-10 grid w-full shrink-0 grid-cols-[minmax(0,1000px)] justify-center bg-v2-background-bg-base px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))] min-[820px]:pb-5">
              {rootResearchView && !sessionView.retry && !sessionView.llmRecovery ? (
                <ForegroundTaskSummary tools={rootTools} since={lastUserOrder} />
              ) : null}
              {!connection.deleted && !sessionView.subagentName ? (
                <BackgroundTaskControls
                  key={sessionId}
                  rootId={sessionId}
                  leaseId={connection.fileWatchLeaseId}
                  subscribeOutput={connection.subscribeBackgroundOutput}
                  onOpenSubagent={openBackgroundAgent}
                  onDismiss={dismissBackground}
                  tasks={backgroundTasks}
                  pending={backgroundControls.pending}
                  error={backgroundControls.error}
                  disabled={!backgroundEnabled || !interactive}
                  onCancel={backgroundControls.cancel}
                  onPromote={backgroundControls.promote}
                />
              ) : null}
              {activeTab !== RESEARCH_ASSISTANT_AGENT || sessionView.subagentName ? (
                <p className="mb-2 text-[12px] text-v2-text-text-faint">{t("work.subagentLineNote")}</p>
              ) : null}
              <ChatComposer
                showResearchStarters={emptyResearchView}
                onDiscoverSkills={() => onOpenSettings(true)}
                ref={composerRef}
                chatFontSize={preferences.chatFontSize}
                cwd={cwd}
                disabled={composerDisabled}
                streaming={activeTab === RESEARCH_ASSISTANT_AGENT && sessionView.isStreaming}
                canAbort={
                  activeTab === RESEARCH_ASSISTANT_AGENT &&
                  (sessionView.isStreaming || Boolean(sessionView.llmRecovery) || Boolean(sessionView.retry))
                }
                onSend={send}
                onCommand={executeCommand}
                onAbort={abort}
                commands={activeTab === RESEARCH_ASSISTANT_AGENT ? composerCommands : []}
              />
            </footer>
          </section>
        </ViewActivityProvider>

        <section
          ref={panelRef}
          hidden={isMobile && mobileView === "chat"}
          className={`flex h-full min-w-0 w-full flex-col bg-v2-background-bg-base min-[820px]:relative min-[820px]:shrink-0 min-[820px]:w-(--panel-w) ${
            sizing || !panelMotionReady
              ? ""
              : "min-[820px]:transition-[width,opacity] min-[820px]:duration-v2-panel min-[820px]:ease-v2-panel motion-reduce:transition-none"
          } ${
            panelPhase === "open" ? "min-[820px]:opacity-100" : "min-[820px]:w-0 min-[820px]:opacity-0"
          } ${!isMobile && panelInvisible ? "invisible" : ""} ${!isMobile && !panelInteractive ? "pointer-events-none" : ""}`}
          style={{ "--panel-w": `${renderedPanelWidth}px` } as React.CSSProperties}
          aria-label={
            (isMobile ? mobileView === "agents" : panel === "agents") ? t("work.agentList") : t("work.fileBrowser")
          }
        >
          <hr
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t("work.resizePanel")}
            aria-valuemin={Math.round(panelMin)}
            aria-valuemax={Math.round(panelMax)}
            aria-valuenow={Math.round(renderedPanelWidth)}
            title={t("work.resizePanel")}
            onPointerDown={startResize}
            onKeyDown={resizeWithKeyboard}
            className="absolute inset-y-0 left-[-0.5rem] z-30 hidden h-auto w-2 touch-none cursor-col-resize border-0 transition-colors hover:bg-v2-blue-600/10 focus-visible:bg-v2-blue-600/10 min-[820px]:block"
          />
          <div
            id={`${paneId}-panel-files`}
            data-work-pane="files"
            role="tabpanel"
            aria-labelledby={`${paneId}-tab-files`}
            hidden={filesHidden}
            className={`h-full min-h-0 overflow-hidden min-[820px]:border-l min-[820px]:border-v2-grey-200/70 ${animateFiles ? "animate-v2-fade-in motion-reduce:animate-none" : ""}`}
          >
            <ViewActivityProvider visible={!filesHidden} interactive={!filesHidden && (isMobile || panelInteractive)}>
              <FileBrowser
                key={sessionId}
                isMobile={isMobile}
                ref={fileBrowserRef}
                root={cwd}
                loadEnabled={filesLoadEnabled}
                sessionId={sessionId}
                fileWatchLeaseId={connection.fileWatchLeaseId}
                fileEvents={fileEvents.sessionId === sessionId ? fileEvents.pending : EMPTY_FILE_EVENTS}
                onFileEventsConsumed={consumeFileEvents}
              />
            </ViewActivityProvider>
          </div>
          <div
            id={`${paneId}-panel-agents`}
            data-work-pane="agents"
            role="tabpanel"
            aria-labelledby={`${paneId}-tab-agents`}
            hidden={agentsHidden}
            className={`h-full min-h-0 overflow-hidden min-[820px]:border-l min-[820px]:border-v2-grey-200/70 ${animateAgents ? "animate-v2-fade-in motion-reduce:animate-none" : ""}`}
          >
            <ViewActivityProvider visible interactive={!agentsHidden && (isMobile || panelInteractive)}>
              <AgentList
                cwd={cwd}
                statusByAgent={statusByAgent}
                configurationGeneration={configurationGeneration}
                configurationError={configurationError}
              />
            </ViewActivityProvider>
          </div>
        </section>
      </div>
      {renameInitialName !== null ? (
        <RenameSessionDialog
          currentName={renameInitialName}
          onClose={() => setRenameInitialName(null)}
          onSave={(name) => {
            setRenameInitialName(null);
            void renameSession(sessionId, name).catch((error: unknown) => {
              if (parentOwner.current.deleted) return;
              setCommandError(error instanceof Error ? error.message : String(error));
            });
          }}
        />
      ) : null}
      {historyDialog && tree ? (
        <SessionHistoryDialog
          value={tree}
          busy={treeBusy}
          initialQuery={historyInitialQuery}
          onClose={() => setHistoryDialog(null)}
          onRestoreDraft={(text) => composerRef.current?.setDraft(text)}
          onNavigate={async (entryId, options) => {
            const result = await connection.navigateTree(entryId, options);
            void refreshTree();
            return result;
          }}
        />
      ) : null}
      {statisticsOpen ? (
        <ApiUsageStatisticsDialog
          sessionId={sessionId}
          liveStatistics={sessionView.apiUsage}
          onClose={() => setStatisticsOpen(false)}
        />
      ) : null}
      {contextOpen && !connection.deleted && !sessionView.subagentName ? (
        <ContextManagerDialog
          sessionId={sessionId}
          compacting={sessionView.compactionState !== "idle"}
          onCompact={() => compactSession(sessionId)}
          refreshSignal={`${contextSignal}:${configurationGeneration}:${sessionView.runtimeConfigurationGeneration}:${status}:${sessionView.compactionState}`}
          busy={
            status === "running" ||
            status === "starting" ||
            sessionView.isStreaming ||
            sessionView.compactionState !== "idle" ||
            Boolean(sessionView.llmRecovery) ||
            Boolean(sessionView.retry)
          }
          onClose={() => setContextOpen(false)}
        />
      ) : null}
      {entryDetail &&
      !connection.deleted &&
      entryDetail.sessionId === sessionId &&
      entryDetail.childId === activeChildId &&
      entryDetail.hydration === transcriptView?.hydrationRevision ? (
        <TranscriptEntryDialog
          {...entryDetail}
          key={`${sessionId}:${entryDetail.childId}:${entryDetail.entryId}`}
          onClose={() => setEntryDetail(null)}
        />
      ) : null}
    </div>
  );
}
