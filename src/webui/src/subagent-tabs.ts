import type { SubagentSessionSummaryDto } from "../../web/contracts";
import type { ToolView } from "./session-reducer";

export interface SubagentTabState {
  key: string;
  ownerSessionId: string;
  /** View-local invocation key; the native ID alone can recur in a later turn. */
  toolCallId: string;
  /** Acknowledged busy period, shared by running follow-ups and stable across hydration. */
  launchId?: string;
  agent: string;
  step?: number;
  sessionId?: string;
  /** Opaque, user-facing Agent invocation id supplied by the supervisor. */
  agentId?: string;
  retained: boolean;
  running: boolean;
  error: boolean;
  awaitingRetry?: boolean;
  latestMessage?: string;
}

export interface SubagentTabsState {
  tabs: SubagentTabState[];
  hiddenRunningToolCalls: string[];
}

function invocationKey(ownerSessionId: string, toolCallId: string, step?: number, launchId?: string): string {
  if (launchId && step === undefined) return `launch:${encodeURIComponent(ownerSessionId)}:${launchId}`;
  return JSON.stringify(step === undefined ? [ownerSessionId, toolCallId] : [ownerSessionId, toolCallId, step]);
}

function tabIdentity(tab: SubagentTabState): string {
  return invocationKey(tab.ownerSessionId, tab.toolCallId, tab.step, tab.launchId);
}

export function temporarySubagentTabKey(ownerSessionId: string, toolCallId: string, step?: number): string {
  const owner = encodeURIComponent(ownerSessionId);
  const tool = encodeURIComponent(toolCallId);
  return step === undefined ? `tool:${owner}:${tool}` : `tool:${owner}:${tool}:${step}`;
}

export function matchesSubagentTab(
  tab: SubagentTabState,
  ownerSessionId: string,
  toolCallId: string,
  step?: number,
  launchId?: string,
): boolean {
  if (tab.ownerSessionId !== ownerSessionId || tab.step !== step) return false;
  if (step === undefined && launchId && tab.launchId) return tab.launchId === launchId;
  return tab.toolCallId === toolCallId;
}

function ownerSessionIdOf(tool: ToolView, fallbackOwnerSessionId: string): string {
  return tool.ownerSessionId ?? fallbackOwnerSessionId;
}

function isWorking(tool: ToolView): boolean {
  return tool.running && !tool.done;
}

function isSupervisorTerminal(tool: ToolView): boolean {
  return tool.supervised === true && tool.done;
}

function isUnmappedLaunchFailure(tool: ToolView): boolean {
  return tool.done && tool.error && tool.sessionId === undefined;
}

function withStep<T extends { step?: number }>(value: T, step?: number): T {
  const { step: _previous, ...rest } = value;
  return (step === undefined ? rest : { ...rest, step }) as T;
}

function updateTabFromTool(tab: SubagentTabState, tool: ToolView, step = tool.step): SubagentTabState {
  return withStep(
    {
      ...tab,
      toolCallId: tool.key,
      launchId: tool.launchId,
      agent: tool.agentName ?? tab.agent,
      awaitingRetry: tool.llmRecovery?.status === "available",
      ...(tool.agentId !== undefined ? { agentId: tool.agentId } : {}),
      ...(tool.latestMessage !== undefined ? { latestMessage: tool.latestMessage } : {}),
    },
    step,
  );
}

export function syncRunningSubagentTabs(
  state: SubagentTabsState,
  tools: ToolView[],
  fallbackOwnerSessionId: string,
): SubagentTabsState {
  const subagents = tools.filter((tool) => tool.name === "subagent");
  const byInvocation = new Map<string, ToolView>();
  const identity = (tool: ToolView) =>
    invocationKey(ownerSessionIdOf(tool, fallbackOwnerSessionId), tool.key, tool.step, tool.launchId);
  for (const tool of subagents) {
    const owner = ownerSessionIdOf(tool, fallbackOwnerSessionId);
    // The row alias bridges a pending tab to its first acknowledgement.
    byInvocation.set(invocationKey(owner, tool.key, tool.step), tool);
    const period = identity(tool);
    if (!byInvocation.has(period)) byInvocation.set(period, tool);
  }
  const ownerPrefix = `launch:${encodeURIComponent(fallbackOwnerSessionId)}:`;
  const hidden = new Set<string>();
  for (const key of state.hiddenRunningToolCalls) {
    const tool = byInvocation.get(key);
    if (!tool) {
      if (!key.startsWith(ownerPrefix)) hidden.add(key);
    } else if (!isSupervisorTerminal(tool) && !isUnmappedLaunchFailure(tool)) {
      hidden.add(identity(tool));
    }
  }

  const updated = state.tabs.flatMap((tab) => {
    let tool = byInvocation.get(tabIdentity(tab));
    let migratedFirstStep = false;
    if (!tool && !tab.launchId && tab.step === undefined && !tab.sessionId) {
      const sameTool = subagents.filter(
        (candidate) =>
          ownerSessionIdOf(candidate, fallbackOwnerSessionId) === tab.ownerSessionId &&
          candidate.key === tab.toolCallId,
      );
      if (sameTool.length === 1) {
        tool = sameTool[0];
        migratedFirstStep = tool?.step !== undefined;
      }
    }
    if (!tool) {
      // Active launches outside the transcript window have summary placeholders.
      if (!tab.launchId || tab.ownerSessionId !== fallbackOwnerSessionId || !tab.running) return [tab];
      return tab.retained ? [{ ...tab, running: false, awaitingRetry: false }] : [];
    }

    const ownerSessionId = ownerSessionIdOf(tool, fallbackOwnerSessionId);
    const toolCallId = tool.key;
    if (isUnmappedLaunchFailure(tool)) return [];
    if (isSupervisorTerminal(tool)) {
      if (!tab.retained || (!tab.sessionId && !tool.sessionId)) return [];
      return [
        {
          ...updateTabFromTool(tab, tool),
          running: false,
          error: tool.error,
        },
      ];
    }
    if (!isWorking(tool)) return [updateTabFromTool(tab, tool)];
    if (hidden.has(identity(tool))) return [];
    return [
      {
        ...updateTabFromTool(tab, tool),
        key:
          tab.sessionId || migratedFirstStep ? tab.key : temporarySubagentTabKey(ownerSessionId, toolCallId, tool.step),
        ownerSessionId,
        toolCallId,
        running: true,
        error: false,
      },
    ];
  });

  // Two provisional rows can resolve to the same job. Keep the tab that the
  // user retained, including its UUID, instead of exposing a second Stop action.
  const represented = new Map<string, SubagentTabState>();
  for (const tab of updated) {
    const key = tabIdentity(tab);
    const prior = represented.get(key);
    if (!prior || (tab.retained && !prior.retained)) represented.set(key, tab);
  }
  for (const tool of subagents) {
    if (!isWorking(tool)) continue;
    const ownerSessionId = ownerSessionIdOf(tool, fallbackOwnerSessionId);
    const toolCallId = tool.key;
    const key = identity(tool);
    if (represented.has(key) || hidden.has(key)) continue;
    represented.set(key, {
      key: temporarySubagentTabKey(ownerSessionId, toolCallId, tool.step),
      ownerSessionId,
      toolCallId,
      launchId: tool.launchId,
      agent: tool.agentName ?? "subagent",
      ...(tool.agentId !== undefined ? { agentId: tool.agentId } : {}),
      ...(tool.step !== undefined ? { step: tool.step } : {}),
      retained: false,
      running: true,
      error: false,
      awaitingRetry: tool.llmRecovery?.status === "available",
      ...(tool.latestMessage !== undefined ? { latestMessage: tool.latestMessage } : {}),
    });
  }

  return { tabs: [...represented.values()], hiddenRunningToolCalls: [...hidden] };
}

export function retainSubagentTab(
  state: SubagentTabsState,
  ownerSessionId: string,
  toolCallId: string,
  step?: number,
  launchId?: string,
): SubagentTabsState {
  const match = state.tabs.find((tab) => matchesSubagentTab(tab, ownerSessionId, toolCallId, step, launchId));
  if (!match) return state;
  const key = tabIdentity(match);
  return {
    tabs: state.tabs.map((tab) => (tab === match ? { ...tab, retained: true } : tab)),
    hiddenRunningToolCalls: state.hiddenRunningToolCalls.filter((id) => id !== key),
  };
}

export function promoteSubagentTab(state: SubagentTabsState, link: SubagentSessionSummaryDto): SubagentTabsState {
  const existingUuid = state.tabs.find((tab) => tab.sessionId === link.childSessionId);
  const matched = state.tabs.find(
    (tab) =>
      matchesSubagentTab(tab, link.ownerSessionId, link.toolCallId, link.step, link.launchId) &&
      (!tab.sessionId || tab.sessionId === link.childSessionId),
  );
  if (existingUuid) {
    if (!matched) return state;
    return {
      ...state,
      tabs: state.tabs.flatMap((tab) => {
        if (tab === matched && tab !== existingUuid) return [];
        if (tab !== existingUuid) return [tab];
        return [
          withStep(
            {
              ...existingUuid,
              ownerSessionId: link.ownerSessionId,
              toolCallId: matched.toolCallId,
              launchId: link.launchId ?? matched.launchId,
              agent: link.agent,
              ...(link.agentId !== undefined ? { agentId: link.agentId } : {}),
              retained: true,
              running: link.status === "working",
              error: link.status === "error",
              awaitingRetry: link.llmRecovery?.status === "available",
              latestMessage: link.latestMessage ?? matched.latestMessage ?? existingUuid.latestMessage,
            },
            link.step,
          ),
        ];
      }),
    };
  }
  if (!matched?.retained) return state;
  return {
    ...state,
    tabs: state.tabs.map((tab) =>
      tab === matched
        ? withStep(
            {
              ...tab,
              key: `session:${link.childSessionId}`,
              sessionId: link.childSessionId,
              ownerSessionId: link.ownerSessionId,
              launchId: link.launchId ?? tab.launchId,
              agent: link.agent,
              ...(link.agentId !== undefined ? { agentId: link.agentId } : {}),
              running: link.status === "working",
              error: link.status === "error",
              awaitingRetry: link.llmRecovery?.status === "available",
              ...(link.latestMessage !== undefined ? { latestMessage: link.latestMessage } : {}),
            },
            link.step,
          )
        : tab,
    ),
  };
}

export function closeSubagentTab(state: SubagentTabsState, key: string): SubagentTabsState {
  const closed = state.tabs.find((tab) => tab.key === key);
  if (!closed) return state;
  return {
    tabs: state.tabs.filter((tab) => tab.key !== key),
    hiddenRunningToolCalls: closed.running
      ? [...new Set([...state.hiddenRunningToolCalls, tabIdentity(closed)])]
      : state.hiddenRunningToolCalls,
  };
}

export function childTabLabel(tab: SubagentTabState, allTabs: SubagentTabState[]): string {
  if (tab.agentId !== undefined) return tab.agentId;
  const duplicateAgent =
    tab.sessionId !== undefined &&
    allTabs.some((other) => other !== tab && other.sessionId !== undefined && other.agent === tab.agent);
  return duplicateAgent && tab.sessionId ? `${tab.agent} · ${tab.sessionId.slice(0, 8)}` : tab.agent;
}
