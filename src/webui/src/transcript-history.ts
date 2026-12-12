import type { TranscriptPageDto } from "../../web/contracts";
import {
  fromSnapshot,
  reconcileSubagentPeriods,
  reserveToolKey,
  type SessionViewState,
  type ToolView,
} from "./session-reducer";

/** New rows can still be estimated when the visible range index changes. The
 * header inset is part of the reading fold, like OpenCode V2's scrollMargin. */
export function shouldAdjustTranscriptRow(input: {
  introduced: boolean;
  index: number;
  end: number;
  firstVisible?: number;
  offset: number;
  adjustments: number;
  header: number;
}): boolean {
  return input.introduced
    ? input.end <= input.offset + input.adjustments + input.header
    : input.firstVisible !== undefined && input.index < input.firstVisible;
}

/** Publish old immutable entries without replaying or replacing live deltas. */
export function prependTranscriptPage(
  state: SessionViewState,
  page: TranscriptPageDto,
  sessionId: string,
): SessionViewState {
  const older = fromSnapshot({
    session: { id: sessionId, cwd: "", isStreaming: false, status: "ready", sessionName: state.sessionName },
    runtimeConfigurationGeneration: state.runtimeConfigurationGeneration,
    subagents: state.subagentSummaries ?? [],
    ...page,
  });
  const currentRows = [...state.messages, ...state.tools, ...state.summaries, ...state.completions];
  const offset = Math.min(0, ...currentRows.map((row) => row.order)) - older.nextOrder;
  const messageIds = new Set(state.messages.map((row) => row.entryId ?? row.key));
  const summaryIds = new Set(state.summaries.map((row) => row.entryId));
  const completionIds = new Set(state.completions.map((row) => row.key));
  // Only the final assistant batch can straddle the cut. Completed calls in
  // distinct entries must never collapse just because a provider reused an ID.
  const boundary = page.timeline.findLast(
    (entry) => entry.kind === "message" && (entry.message.role === "assistant" || entry.message.role === "user"),
  );
  const tools = [...state.tools];
  const keys = new Set(tools.map((tool) => tool.key));
  const call = (tool: ToolView) => JSON.stringify([tool.callEntryId, tool.toolCallId, tool.name]);
  const seenCalls = new Set(tools.filter((tool) => tool.callEntryId).map(call));
  const seenResults = new Set(tools.map((tool) => tool.resultEntryId));
  for (const old of older.tools) {
    // Ignore synthetic working placeholders from the older page and exact replays.
    const entry = old.callEntryId ?? old.resultEntryId;
    if (
      !entry ||
      (old.callEntryId && seenCalls.has(call(old))) ||
      (old.resultEntryId && seenResults.has(old.resultEntryId))
    )
      continue;
    const split = old.callEntryId === boundary?.entryId && !old.resultEntryId && old.toolCallId;
    const index =
      split || old.launchId
        ? tools.findIndex((tool) => {
            if (tool.callEntryId || tool.toolCallId !== old.toolCallId || tool.name !== old.name) return false;
            if (!tool.resultEntryId) return !!tool.summaryOnly && !!old.launchId && tool.launchId === old.launchId;
            return !!split;
          })
        : -1;
    const current = tools[index];
    if (current) {
      tools[index] = {
        ...current,
        summaryOnly: undefined,
        args: current.args ?? old.args,
        agentName: current.agentName ?? old.agentName,
        skillName: current.skillName ?? old.skillName,
        taskDescription: current.taskDescription ?? old.taskDescription,
        callEntryId: old.callEntryId,
        resultEntryId: current.resultEntryId ?? old.resultEntryId,
        apiUsage: current.apiUsage ?? old.apiUsage,
        order: old.order + offset,
      };
    } else {
      tools.push({ ...old, key: reserveToolKey(keys, old.key, entry), order: old.order + offset });
    }
  }
  const usageIds = new Set((state.inlineUsage ?? []).map((record) => record.id));
  return {
    ...state,
    messages: [
      ...older.messages
        .filter((row) => !messageIds.has(row.entryId ?? row.key))
        .map((row) => ({ ...row, order: row.order + offset })),
      ...state.messages,
    ],
    tools: reconcileSubagentPeriods(tools.sort((a, b) => a.order - b.order)),
    summaries: [
      ...older.summaries
        .filter((row) => !summaryIds.has(row.entryId))
        .map((row) => ({ ...row, order: row.order + offset })),
      ...state.summaries,
    ],
    completions: [
      ...older.completions
        .filter((row) => !completionIds.has(row.key))
        .map((row) => ({ ...row, order: row.order + offset })),
      ...state.completions,
    ],
    inlineUsage: [
      ...(older.inlineUsage ?? []).filter((record) => !usageIds.has(record.id)),
      ...(state.inlineUsage ?? []),
    ],
    deferredEntries: { ...older.deferredEntries, ...state.deferredEntries },
    historyCursor: page.history?.cursor,
    messageStructureRevision: state.messageStructureRevision + 1,
  };
}
