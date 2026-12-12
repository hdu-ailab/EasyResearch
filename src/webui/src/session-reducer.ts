import type { AgentSessionEvent, MessageUpdateEvent } from "@earendil-works/pi-coding-agent";
import type { BackgroundTask } from "../../background/contracts";
import type {
  ApiUsageRecordDto,
  ApiUsageStatisticsDto,
  AutomaticRetryDto,
  CompactionPolicyDto,
  CompactionStateDto,
  ContextUsageDto,
  LlmRecoveryDto,
  LlmRetryStateEventDto,
  RuntimeConfigurationAppliedEvent,
  SessionSnapshotDto,
  SubagentSessionSummaryDto,
  SubagentSupervisorEventDto,
  TimelineEntryAppendedEventDto,
  TranscriptTimelineEntryDto,
} from "../../web/contracts";
import { RESEARCH_ASSISTANT_AGENT } from "./agent-identity";

/** Latest live activity of a running subagent from a dedicated supervisor event. */
export type SubagentActivity =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string; active: boolean }
  | { kind: "tool"; name: string; args?: string; state: "running" | "done" | "error" };

export interface ToolView {
  /** Unique within the rendered transcript, including repeated provider IDs. */
  key: string;
  /** Pi correlates results within a tool batch; a later assistant can reuse this ID. */
  toolCallId?: string;
  name: string;
  running: boolean;
  done: boolean;
  error: boolean;
  /** Display-only missing result after interruption, never a synthetic Pi result. */
  interrupted?: boolean;
  /** Session that owns this supervised launch. */
  ownerSessionId?: string;
  /** Stable supervisor launch identity. */
  launchId?: string;
  /** User-facing opaque Agent invocation id, such as `search_0`. */
  agentId?: string;
  /** True after launch acknowledgement or persisted supervisor hydration. */
  supervised?: boolean;
  /** A launch outside this history window, pending its actual tool entry. */
  summaryOnly?: boolean;
  /** Live authority only; historical error rows cannot supply this checkpoint. */
  llmRecovery?: LlmRecoveryDto | null;
  /** Compact string of the call arguments, e.g. `ls -la`. */
  args?: string;
  /** Compact string of the tool output, shown in the expanded body. */
  output?: string;
  /** Complete latest assistant message from a `subagent` tool. */
  latestMessage?: string;
  /** Latest live activity from the running subagent. */
  latestActivity?: SubagentActivity;
  /** Persisted legacy chain step; current launches are single-child. */
  step?: number;
  /** Agent name for `subagent` tool rows. */
  agentName?: string;
  /** Short label from current subagent admission input, separate from its prompt. */
  taskDescription?: string;
  /** Skill name when a `read` tool call loads a SKILL.md (like the TUI's
   * `[skill] <label>` classification); the transcript renders a skill card. */
  skillName?: string;
  /** Exact persisted child session UUID for this invocation. */
  sessionId?: string;
  /** Persisted child mappings, including legacy chain steps. */
  sessionLinks?: SubagentSessionSummaryDto[];
  /** Position in the shared message/tool stream; tools interleave with messages. */
  order: number;
  /** Native entries for this invocation, including across a history-page split. */
  callEntryId?: string;
  resultEntryId?: string;
  apiUsage?: ApiUsageRecordDto;
}

export interface SessionMessageView {
  key: string;
  /** Stable Pi identity used to deduplicate snapshot/live overlap when available. */
  identity?: string;
  /** Persisted Pi entry id, attached after live `message_end` when necessary. */
  entryId?: string;
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  /** Pi message creation time in Unix milliseconds, not the entry persistence time. */
  timestamp?: number;
  /** Reasoning/thinking content, rendered as a collapsible block. */
  reasoning?: string;
  /** True only while the current assistant reasoning block is streaming. */
  isThinking?: boolean;
  streaming: boolean;
  error: boolean;
  /** Agent that produced this message; undefined means the assistant. */
  agentId?: string;
  /** Position in the shared message/tool stream; tools interleave with messages. */
  order: number;
  /** Display label overriding the role-based default (e.g. subagent-line dispatches). */
  label?: string;
  /** Skill command expansion (`/skill:name args`) detected on user messages;
   * the transcript renders a compact card instead of the expanded content
   * (ADR-066). */
  skillInvocation?: { name: string; args?: string };
  apiUsage?: ApiUsageRecordDto;
  usageOnly?: boolean;
}

export interface SessionSummaryView {
  key: string;
  entryId: string;
  kind: "compaction" | "branch-summary";
  summary?: string;
  order: number;
  apiUsage?: ApiUsageRecordDto;
}

type CompletionEntry = Extract<TranscriptTimelineEntryDto, { kind: "subagent-completion" }>;
export type SessionCompletionView = Omit<CompletionEntry, "outcomes"> &
  CompletionEntry["outcomes"][number] & {
    key: string;
    order: number;
  };

function completionRows(entry: CompletionEntry, nextOrder: number): SessionCompletionView[] {
  const { outcomes, ...batch } = entry;
  return outcomes.map((outcome, index) => ({
    ...batch,
    ...outcome,
    key: `completion:${JSON.stringify([entry.batchId, outcome.launchId])}`,
    order: nextOrder + index,
  }));
}

export interface SessionViewState {
  messages: SessionMessageView[];
  tools: ToolView[];
  summaries: SessionSummaryView[];
  completions: SessionCompletionView[];
  /** Increments whenever an authoritative snapshot seeds transcript history. */
  hydrationRevision: number;
  /** Changes when message rows or their persisted ancestry change within a hydration. */
  messageStructureRevision: number;
  /** True while an agent run is active, independently of message streaming. */
  isStreaming: boolean;
  error: string | null;
  /** In-progress retry of this view's model request or native summary. */
  retry: RetryView | null;
  llmRecovery?: LlmRecoveryDto | null;
  /** Agent name when this session line is a `easyresearch:` subagent line. */
  subagentName?: string;
  /** Pi session display name; unset falls back to the first-message title. */
  sessionName?: string;
  /** Next value of the shared message/tool stream counter. */
  nextOrder: number;
  /** Key of the assistant message currently streaming; set at message_start,
   * cleared at message_end. message_update deltas key to this because the
   * 0.84 RPC wire no longer carries the cumulative `message` field. */
  activeMessageKey?: string;
  /** Steer messages queued for the active run but not yet delivered into the
   * agent context (ADR-083); replaced wholesale by `queue_update` and cleared
   * when the run ends. */
  steers: SteerView[];
  runtimeConfigurationGeneration: number;
  /** Persisted supervisor summaries from the latest snapshot, including nested owners. */
  subagentSummaries?: SubagentSessionSummaryDto[];
  /** Owned work is independent of the current root run and transcript branch. */
  backgroundTasks?: BackgroundTask[];
  contextUsage?: ContextUsageDto;
  compactionPolicy: CompactionPolicyDto;
  compactionState: CompactionStateDto;
  inlineUsage?: ApiUsageRecordDto[];
  apiUsage?: ApiUsageStatisticsDto;
  historyCursor?: string;
  /** Full public entry reads are explicit; these bytes describe previewed entries. */
  deferredEntries?: Record<string, number>;
}

export interface SteerView {
  key: string;
  text: string;
  skillInvocation?: { name: string; args?: string };
}

export interface RetryView {
  source?: AutomaticRetryDto["source"];
  attempt: number;
  maxAttempts: number;
  errorMessage: string;
  endsAt: number;
}

export function automaticRetryView(retry: AutomaticRetryDto | null | undefined): RetryView | null {
  return retry ? { ...retry, endsAt: Date.now() + retry.remainingMs } : null;
}

/** ADR-022: named subagent session lines share this prefix (`subagent/tool.ts`). */
const SUBAGENT_SESSION_PREFIX = "easyresearch:";

const emptyState: SessionViewState = {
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

type SessionSnapshotInput = Omit<SessionSnapshotDto, "compactionPolicy"> & {
  backgroundTasks?: BackgroundTask[];
  compactionPolicy?: CompactionPolicyDto;
  /** Child history has no live run flag; its supervisor supplies tool ownership. */
  toolRunActive?: boolean;
};

type UnknownMessage = {
  role?: string;
  id?: unknown;
  timestamp?: unknown;
  content?: unknown;
  errorMessage?: unknown;
  stopReason?: unknown;
  agentId?: unknown;
  customType?: unknown;
};

/**
 * Split a message's content blocks into display text and reasoning.
 * Thinking blocks render as a separate collapsible reasoning block;
 * everything else becomes the message body.
 */
function splitContent(message: UnknownMessage): { text: string; reasoning: string } {
  const content = message.content;
  const errorText = typeof message.errorMessage === "string" ? `⚠ ${message.errorMessage}` : "";
  const withError = (text: string) => [text.trim() ? text : "", errorText].filter(Boolean).join("\n\n");
  if (typeof content === "string") return { text: withError(content), reasoning: "" };
  if (Array.isArray(content)) {
    const texts: string[] = [];
    const reasoning: string[] = [];
    for (const block of content) {
      if (block && typeof block === "object") {
        const b = block as { type?: string; text?: unknown; thinking?: unknown };
        if (b.type === "thinking" && typeof b.thinking === "string") {
          reasoning.push(b.thinking);
        } else if (b.type === "toolCall" || b.type === "tool_result") {
          // tool calls and results render as tool rows, not message text
        } else if (typeof b.text === "string") {
          texts.push(b.text);
        }
      }
    }
    const text = texts.join("\n\n");
    const joinedReasoning = reasoning.join("\n\n");
    if (text.trim() || joinedReasoning) {
      return { text: withError(text), reasoning: joinedReasoning };
    }
  }
  if (errorText) return { text: errorText, reasoning: "" };
  return { text: "", reasoning: "" };
}

function keyFor(message: { role?: unknown; id?: unknown; timestamp?: unknown }, fallback: number): string {
  return identityFor(message) ?? String(fallback);
}

const EXPANDED_SKILL_INVOCATION_PATTERN = /^<skill name="([^"]+)"[^>]*>[\s\S]*?<\/skill>(?:\s+([\s\S]*))?$/;
const LITERAL_SKILL_INVOCATION_PATTERN = /^\/skill:([^\s]+)(?:\s+([\s\S]*))?$/;

export function parseSkillInvocation(text: string): { name: string; args?: string } | undefined {
  const match = text.startsWith("<skill name=")
    ? EXPANDED_SKILL_INVOCATION_PATTERN.exec(text)
    : text.startsWith("/skill:")
      ? LITERAL_SKILL_INVOCATION_PATTERN.exec(text)
      : null;
  if (!match) return undefined;
  const name = match[1] ?? "";
  const args = match[2]?.trim();
  if (!name) return undefined;
  return { name, ...(args ? { args } : {}) };
}

function identityFor(message: { role?: unknown; id?: unknown; timestamp?: unknown }): string | undefined {
  if (message.id !== undefined && message.id !== null) return String(message.id);
  if (message.timestamp === undefined || message.timestamp === null) return undefined;
  const role = typeof message.role === "string" && message.role ? message.role : "message";
  return `${role}:${String(message.timestamp)}`;
}

function timestampFor(message: { timestamp?: unknown }): number | undefined {
  return typeof message.timestamp === "number" && Number.isFinite(new Date(message.timestamp).getTime())
    ? message.timestamp
    : undefined;
}

function assistantUpdateOf(
  event: MessageUpdateEvent,
):
  | { kind: "text"; delta: string }
  | { kind: "text-start" }
  | { kind: "thinking-start" }
  | { kind: "thinking"; delta: string; complete?: boolean }
  | undefined {
  const update = event.assistantMessageEvent;
  if (update?.type === "text_delta" && typeof update.delta === "string") {
    return { kind: "text", delta: update.delta };
  }
  if (update?.type === "text_start") {
    return { kind: "text-start" };
  }
  if (update?.type === "thinking_start") {
    return { kind: "thinking-start" };
  }
  if (update?.type === "thinking_delta" && typeof update.delta === "string") {
    return { kind: "thinking", delta: update.delta };
  }
  if (update?.type === "thinking_end" && typeof update.content === "string") {
    return { kind: "thinking", delta: update.content, complete: true };
  }
  return undefined;
}

/** Compact string for a tool call's arguments (prefers the command/query). */
function compactArgs(args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  if (typeof args === "object") {
    const a = args as Record<string, unknown>;
    if (typeof a.command === "string") return a.command;
    if (typeof a.query === "string") return a.query;
    if (typeof a.pattern === "string") return a.pattern;
    if (typeof a.filePath === "string") return a.filePath;
    if (typeof a.path === "string") return a.path;
    if (typeof a.description === "string") return a.description;
  }
  const text = typeof args === "string" ? args : JSON.stringify(args);
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}

/** Skill name when a read tool call loads a SKILL.md file: the parent
 * directory name, mirroring the pi TUI's `[skill] <label>` classification.
 * Accepts the raw args object (`{ path }`) or a pre-compacted path string;
 * absolute and relative paths both work. */
export function readSkillName(args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  const raw =
    typeof args === "string"
      ? args
      : typeof (args as { path?: unknown }).path === "string"
        ? (args as { path: string }).path
        : undefined;
  if (typeof raw !== "string" || !/[\\/]SKILL\.md$/u.test(raw)) return undefined;
  const dir = raw.slice(0, -"/SKILL.md".length);
  const lastSlash = Math.max(dir.lastIndexOf("/"), dir.lastIndexOf("\\"));
  return lastSlash === -1 ? undefined : dir.slice(lastSlash + 1) || undefined;
}

/** Current admission input and legacy single/chain calls share one presentation. */
function subagentInputOfToolCall(args: unknown): Pick<ToolView, "agentName" | "taskDescription"> {
  if (args === undefined || args === null) return {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return {};
    }
  }
  if (!args || typeof args !== "object") return {};
  const a = args as Record<string, unknown>;
  if (typeof a.agent === "string" && a.agent)
    return {
      agentName: a.agent,
      ...(typeof a.description === "string" && a.description.trim() ? { taskDescription: a.description } : {}),
    };
  if (Array.isArray(a.chain) && a.chain.length > 0) {
    const first = a.chain[0] as { agent?: unknown } | undefined;
    if (typeof first?.agent === "string" && first.agent) return { agentName: first.agent };
  }
  return {};
}

/** Extract text from Pi tool result values without applying presentation limits. */
function outputText(result: unknown): string | undefined {
  if (typeof result === "string") return result;
  if (Array.isArray(result)) {
    const text = result
      .map((block) =>
        block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
          ? (block as { text: string }).text
          : "",
      )
      .filter(Boolean)
      .join("\n");
    return text || undefined;
  }
  if (result && typeof result === "object") {
    const value = result as Record<string, unknown>;
    return (
      outputText(value.content) ??
      (typeof value.output === "string" ? value.output : undefined) ??
      (typeof value.stdout === "string" ? value.stdout : undefined)
    );
  }
  return undefined;
}

/** Compact extracted tool text for generic transcript presentation. */
function compactOutput(result: unknown): string | undefined {
  const text = outputText(result);
  if (!text) return undefined;
  return text.length > 2000 ? `${text.slice(0, 1997)}…` : text;
}

function usableText(text: string | undefined): string | undefined {
  return text?.trim() ? text : undefined;
}

/** Label to apply to a message on a subagent line: dispatches come from the
 * assistant, replies belong to the agent running that line. */
function labelFor(role: string, subagentName?: string): string | undefined {
  if (!subagentName) return undefined;
  return role === "user" ? RESEARCH_ASSISTANT_AGENT : subagentName;
}

function subagentNameOf(snapshot: Pick<SessionSnapshotDto, "session">): string | undefined {
  const name = snapshot.session?.sessionName;
  if (typeof name !== "string" || !name.startsWith(SUBAGENT_SESSION_PREFIX)) return undefined;
  const agent = name.slice(SUBAGENT_SESSION_PREFIX.length);
  return agent.length > 0 ? agent : undefined;
}

function isDirectBashExecution(message: UnknownMessage): boolean {
  return message.role === "bashExecution";
}

/** Tool results render as tool rows driven by `tool_execution_*` events and the
 * assistant message's toolCall blocks; their live `message_start` replay must
 * not produce a `system` bubble duplicating the tool row. Mirrors the snapshot
 * path, which folds toolResult messages into tool rows only. */
function isToolResultMessage(message: UnknownMessage): boolean {
  return message.role === "toolResult";
}

const AGENT_STATUS_CUSTOM_TYPE = "easyresearch:agent_status";

/** Hidden Research Assistant context status entries (ADR-082): strictly
 * model-visible, never rendered in the transcript. */
function isAgentStatusMessage(message: UnknownMessage): boolean {
  return message.role === "custom" && message.customType === AGENT_STATUS_CUSTOM_TYPE;
}

function failedAssistant(message: UnknownMessage): boolean {
  return message.stopReason === "aborted" || message.stopReason === "error" || Boolean(message.errorMessage);
}

function interruptTool(tool: ToolView): ToolView {
  return { ...tool, running: false, done: true, error: true, interrupted: true };
}

export function reserveToolKey(keys: Set<string>, id: string, entry: string | number): string {
  let key = id;
  let suffix = 0;
  while (keys.has(key)) key = JSON.stringify(["tool", id, entry, suffix++]);
  keys.add(key);
  return key;
}

/** A result belongs to one invocation; an assistant entry may contain several calls. */
export function toolEntryKeys(tool: ToolView): string[] {
  const keys: string[] = [];
  if (tool.resultEntryId) keys.push(`tool:result:${tool.resultEntryId}`);
  if (tool.callEntryId && tool.toolCallId) {
    keys.push(`tool:call:${JSON.stringify([tool.callEntryId, tool.toolCallId, tool.name])}`);
  }
  return keys;
}

function matchesCall(tool: ToolView, id: string, name?: string) {
  return !tool.summaryOnly && (tool.toolCallId ?? tool.key) === id && (!name || tool.name === name);
}

function liveTool(keys: Set<string>, order: number, toolCallId: string, name: string, args: unknown): ToolView {
  return {
    key: reserveToolKey(keys, toolCallId, order),
    toolCallId,
    name,
    running: true,
    done: false,
    error: false,
    args: compactArgs(args),
    ...(name === "subagent" ? subagentInputOfToolCall(args) : {}),
    skillName: name === "read" ? readSkillName(args) : undefined,
    order,
  };
}

export function fromSnapshot(snapshot: SessionSnapshotInput, hydrationRevision = 1): SessionViewState {
  const subagentName = subagentNameOf(snapshot);
  const sessionName =
    snapshot.session.sessionName !== undefined && snapshot.session.sessionName !== null
      ? snapshot.session.sessionName
      : undefined;
  const isStreaming = snapshot.session.isStreaming;
  const state: SessionViewState = {
    messages: [],
    tools: [],
    summaries: [],
    completions: [],
    hydrationRevision,
    messageStructureRevision: Math.max(1, hydrationRevision),
    isStreaming,
    error: null,
    retry: automaticRetryView(snapshot.automaticRetry),
    llmRecovery: snapshot.llmRecovery ?? null,
    subagentName,
    ...(sessionName !== undefined ? { sessionName } : {}),
    nextOrder: 0,
    steers: (snapshot.steering ?? []).map((text, index) => createSteerView(text, `steer:${index}`)),
    runtimeConfigurationGeneration: snapshot.runtimeConfigurationGeneration,
    subagentSummaries: snapshot.subagents ?? [],
    backgroundTasks: snapshot.backgroundTasks ?? [],
    ...(snapshot.contextUsage !== undefined ? { contextUsage: snapshot.contextUsage } : {}),
    compactionPolicy: snapshot.compactionPolicy ?? { triggerPercent: 70, enabled: true },
    compactionState: snapshot.compactionState ?? "idle",
    inlineUsage: [],
    ...(snapshot.apiUsage === undefined ? {} : { apiUsage: snapshot.apiUsage }),
    ...(snapshot.history?.cursor === undefined ? {} : { historyCursor: snapshot.history.cursor }),
    deferredEntries: Object.fromEntries(
      snapshot.timeline.flatMap((entry) => (entry.deferred ? [[entry.entryId, entry.deferred.bytes]] : [])),
    ),
  };
  const next = () => state.nextOrder++;
  let cursorCandidate: SessionMessageView | undefined;
  const currentBatch = new Set<ToolView>();
  const toolKeys = new Set<string>();
  const calls = new Map<string, ToolView[]>();
  const completionEntries = new Set<string>();
  const completionBatches = new Set<string>();
  snapshot.timeline.forEach((timelineEntry, index) => {
    if (timelineEntry.kind === "subagent-completion") {
      if (!completionEntries.has(timelineEntry.entryId) && !completionBatches.has(timelineEntry.batchId)) {
        completionEntries.add(timelineEntry.entryId);
        completionBatches.add(timelineEntry.batchId);
        const rows = completionRows(timelineEntry, state.nextOrder);
        state.completions.push(...rows);
        state.nextOrder += rows.length;
      }
      // This observational notification is not a caller message or tool-batch boundary.
      return;
    }
    cursorCandidate = undefined;
    if (timelineEntry.kind !== "message") {
      currentBatch.clear();
      calls.clear();
      state.summaries.push({
        key: `summary:${timelineEntry.entryId}`,
        entryId: timelineEntry.entryId,
        kind: timelineEntry.kind,
        ...(timelineEntry.summary === undefined ? {} : { summary: timelineEntry.summary }),
        order: next(),
      });
      return;
    }
    const messageIdentity = identityFor(timelineEntry.message as UnknownMessage);
    const message = { ...timelineEntry.message, id: timelineEntry.entryId };
    if (isDirectBashExecution(message as UnknownMessage)) return;
    if (isAgentStatusMessage(message as UnknownMessage)) {
      currentBatch.clear();
      calls.clear();
      return;
    }
    if (message.role === "toolResult") {
      const toolMessage = message as unknown as { toolCallId?: unknown; toolName?: unknown; isError?: unknown };
      const id = String(toolMessage.toolCallId ?? index);
      const candidates = calls.get(id);
      const matchesName = (candidate: ToolView) =>
        typeof toolMessage.toolName !== "string" || candidate.name === toolMessage.toolName;
      const tool =
        candidates?.findLast((candidate) => !candidate.done && matchesName(candidate)) ??
        candidates?.findLast(matchesName);
      const toolName = tool?.name ?? (typeof toolMessage.toolName === "string" ? toolMessage.toolName : "tool");
      const launch = toolName === "subagent" && !toolMessage.isError ? subagentLaunchIdentity(message, id) : undefined;
      const text = outputText(message.content);
      const subagentText = usableText(text);
      const output = compactOutput(message.content);
      if (tool) {
        tool.running = false;
        tool.done = true;
        tool.error = Boolean(toolMessage.isError);
        tool.resultEntryId = identityFor(message as UnknownMessage);
        if (tool.name === "subagent") {
          if (launch) {
            tool.launchId = launch.launchId;
            tool.ownerSessionId = launch.ownerSessionId;
            tool.sessionId = launch.childSessionId;
          }
          if (subagentText) tool.latestMessage = subagentText;
          const admitted = admittedSubagentResult(message);
          if (admitted) {
            tool.sessionId = admitted.sessionId;
            tool.latestMessage = admitted.latestMessage;
          }
        } else if (output) {
          tool.output = output;
        }
      } else {
        const unmatched: ToolView = {
          key: reserveToolKey(toolKeys, id, timelineEntry.entryId),
          ...(typeof toolMessage.toolCallId === "string" && toolMessage.toolCallId
            ? { toolCallId: toolMessage.toolCallId }
            : {}),
          name: toolName,
          ...(launch
            ? { launchId: launch.launchId, ownerSessionId: launch.ownerSessionId, sessionId: launch.childSessionId }
            : {}),
          running: false,
          done: true,
          error: Boolean(toolMessage.isError),
          resultEntryId: identityFor(message as UnknownMessage),
          ...(toolName === "subagent" ? (subagentText ? { latestMessage: subagentText } : {}) : { output }),
          order: next(),
        };
        if (toolName === "subagent") {
          const admitted = admittedSubagentResult(message);
          if (admitted) {
            unmatched.sessionId = admitted.sessionId;
            unmatched.latestMessage = admitted.latestMessage;
          }
        }
        state.tools.push(unmatched);
        calls.set(id, [...(candidates ?? []), unmatched]);
      }
      return;
    }
    const role = message.role === "user" || message.role === "assistant" ? message.role : "system";
    if (role === "assistant" || role === "user") {
      currentBatch.clear();
      calls.clear();
    }
    const { text, reasoning } = splitContent(message as UnknownMessage);
    const content = (message as { content?: unknown }).content;
    const toolCallBlocks = Array.isArray(content)
      ? content.filter((block): block is { type?: string; id?: unknown; name?: unknown; arguments?: unknown } =>
          Boolean(block && typeof block === "object" && (block as { type?: string }).type === "toolCall"),
        )
      : [];
    const order = next();
    const nextMessage: SessionMessageView = {
      key: timelineEntry.entryId,
      identity: messageIdentity ?? timelineEntry.entryId,
      entryId: timelineEntry.entryId,
      role,
      text,
      timestamp: timestampFor(message),
      isThinking: false,
      streaming: false,
      error: failedAssistant(message),
      agentId:
        typeof (message as { agentId?: unknown }).agentId === "string"
          ? ((message as { agentId?: unknown }).agentId as string)
          : undefined,
      order,
    };
    const label = labelFor(role, subagentName);
    if (label) nextMessage.label = label;
    if (reasoning) nextMessage.reasoning = reasoning;
    if (role === "user") {
      const skill = parseSkillInvocation(text);
      if (skill) nextMessage.skillInvocation = skill;
    }
    // A message made only of tool calls renders as tool rows, not a bubble.
    if (text || reasoning || nextMessage.error || toolCallBlocks.length === 0) {
      state.messages.push(nextMessage);
      if (role === "assistant" && !nextMessage.error && toolCallBlocks.length === 0) cursorCandidate = nextMessage;
    }
    if (role === "assistant") {
      for (const b of toolCallBlocks) {
        const toolCallId = typeof b.id === "string" && b.id ? b.id : undefined;
        const id = String(b.id ?? b.name ?? index);
        const tool: ToolView = {
          key: reserveToolKey(toolKeys, id, timelineEntry.entryId),
          ...(toolCallId ? { toolCallId } : {}),
          name: typeof b.name === "string" ? b.name : "tool",
          running: false,
          done: false,
          error: false,
          callEntryId: identityFor(message as UnknownMessage),
          args: compactArgs(b.arguments),
          ...(b.name === "subagent" ? subagentInputOfToolCall(b.arguments) : {}),
          skillName: b.name === "read" ? readSkillName(b.arguments) : undefined,
          order: next(),
        };
        state.tools.push(tool);
        if (!nextMessage.error) currentBatch.add(tool);
        const batch = calls.get(id);
        if (batch) batch.push(tool);
        else calls.set(id, [tool]);
      }
    }
  });
  state.tools = state.tools.map((tool) =>
    tool.done
      ? tool
      : (snapshot.toolRunActive ?? isStreaming) && currentBatch.has(tool)
        ? { ...tool, running: true }
        : interruptTool(tool),
  );
  if (isStreaming && cursorCandidate) {
    state.activeMessageKey = cursorCandidate.key;
    cursorCandidate.streaming = true;
  }
  return applyInlineUsage(
    applySubagentSummaries(
      hydrateSubagentSummaryOwner(
        state,
        (snapshot.subagents ?? []).filter((child) => child.status === "working"),
        snapshot.session.id,
      ),
      snapshot.subagents ?? [],
      snapshot.session.id,
    ),
    snapshot.inlineUsage ?? [],
  );
}

function applyInlineUsage(state: SessionViewState, records: readonly ApiUsageRecordDto[]): SessionViewState {
  const existingIds = new Set((state.inlineUsage ?? []).map((record) => record.id));
  const additions = records.filter((record) => !existingIds.has(record.id));
  if (additions.length === 0) return state;
  let messages = state.messages.map((message) => ({ ...message }));
  let tools = state.tools.map((tool) => ({ ...tool }));
  let summaries = state.summaries.map((summary) => ({ ...summary }));
  let completions = state.completions;
  let nextOrder = state.nextOrder;
  const messagesByIdentity = new Map<string, SessionMessageView>();
  const messageAnchorOrders = new Map<string, number>();
  const toolsByCallId = new Map<string, ToolView>();
  const toolsByResultEntry = new Map<string, ToolView>();
  const toolAnchorOrders = new Map<string, number>();
  const firstCallOrders = new Map<string, number>();
  const summariesById = new Map<string, SessionSummaryView>();
  const completionAnchorOrders = new Map<string, number>();
  for (const completion of completions) completionAnchorOrders.set(completion.entryId, completion.order);
  // Preserve array-first matching across all aliases, not field-first priority.
  const indexMessage = (message: SessionMessageView) => {
    for (const key of [message.key, message.identity]) {
      if (key !== undefined && !messageAnchorOrders.has(key)) messageAnchorOrders.set(key, message.order);
    }
    for (const key of [message.entryId, message.identity, message.key]) {
      if (key !== undefined && !messagesByIdentity.has(key)) messagesByIdentity.set(key, message);
    }
  };
  for (const message of messages) indexMessage(message);
  for (const tool of tools) {
    const callId = tool.toolCallId ?? tool.key;
    if (!toolsByCallId.has(callId)) toolsByCallId.set(callId, tool);
    if (tool.resultEntryId) toolsByResultEntry.set(tool.resultEntryId, tool);
    for (const key of [tool.resultEntryId, tool.callEntryId]) {
      if (key !== undefined && !toolAnchorOrders.has(key)) toolAnchorOrders.set(key, tool.order);
    }
    if (tool.callEntryId !== undefined) {
      firstCallOrders.set(
        tool.callEntryId,
        Math.min(firstCallOrders.get(tool.callEntryId) ?? Number.POSITIVE_INFINITY, tool.order),
      );
    }
  }
  for (const summary of summaries) {
    if (!summariesById.has(summary.entryId)) summariesById.set(summary.entryId, summary);
  }
  for (const record of additions) {
    const summary = summariesById.get(record.id);
    if (summary) {
      summary.apiUsage = record;
      continue;
    }
    const anchor = record.anchor;
    if (anchor.kind === "message") {
      const message = messagesByIdentity.get(anchor.messageEntryId);
      if (message) {
        message.apiUsage = record;
        continue;
      }
      const toolOrder = firstCallOrders.get(anchor.messageEntryId) ?? Number.POSITIVE_INFINITY;
      const usageMessage: SessionMessageView = {
        key: `usage:${record.id}`,
        role: "assistant",
        text: "",
        streaming: false,
        error: false,
        usageOnly: true,
        apiUsage: record,
        order: Number.isFinite(toolOrder) ? toolOrder - 0.5 : nextOrder++,
      };
      messages.push(usageMessage);
      indexMessage(usageMessage);
      continue;
    }
    if (anchor.kind === "tool") {
      // Usage belongs to a persisted result. Provider call IDs can repeat across turns.
      const tool = toolsByResultEntry.get(record.id) ?? toolsByCallId.get(anchor.toolCallId);
      if (tool) tool.apiUsage = record;
      continue;
    }
    const anchorOrder =
      anchor.afterEntryId === undefined
        ? undefined
        : (messageAnchorOrders.get(anchor.afterEntryId) ??
          toolAnchorOrders.get(anchor.afterEntryId) ??
          completionAnchorOrders.get(anchor.afterEntryId));
    const usageMessage: SessionMessageView = {
      key: `usage:${record.id}`,
      identity: record.id,
      role: "system",
      text: "",
      streaming: false,
      error: false,
      usageOnly: true,
      apiUsage: record,
      order: anchorOrder === undefined ? nextOrder++ : anchorOrder + 0.5,
    };
    messages.push(usageMessage);
    indexMessage(usageMessage);
  }
  const ordered = [
    ...messages.map((value) => ({ kind: "message" as const, value })),
    ...tools.map((value) => ({ kind: "tool" as const, value })),
    ...summaries.map((value) => ({ kind: "summary" as const, value })),
    ...completions.map((value) => ({ kind: "completion" as const, value })),
  ]
    .sort((left, right) => left.value.order - right.value.order)
    .map((entry, order) => ({ ...entry, value: { ...entry.value, order } }));
  messages = ordered.filter((entry) => entry.kind === "message").map((entry) => entry.value as SessionMessageView);
  tools = ordered.filter((entry) => entry.kind === "tool").map((entry) => entry.value as ToolView);
  summaries = ordered.filter((entry) => entry.kind === "summary").map((entry) => entry.value as SessionSummaryView);
  completions = ordered
    .filter((entry) => entry.kind === "completion")
    .map((entry) => entry.value as SessionCompletionView);
  return {
    ...state,
    messages,
    tools,
    summaries,
    completions,
    messageStructureRevision: state.messageStructureRevision + (messages.length === state.messages.length ? 0 : 1),
    nextOrder: ordered.length,
    inlineUsage: [...(state.inlineUsage ?? []), ...additions],
  };
}

export function replaceApiUsageStatistics(state: SessionViewState, apiUsage: ApiUsageStatisticsDto): SessionViewState {
  return { ...state, apiUsage };
}

function attachPersistedEntryId(state: SessionViewState, value: unknown): SessionViewState {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return state;
  const entry = value as { id?: unknown; type?: unknown; message?: unknown };
  if ((entry.type === "compaction" || entry.type === "branch_summary") && typeof entry.id === "string") {
    if (state.summaries.some((summary) => summary.entryId === entry.id)) return state;
    const summary = value as { summary?: unknown };
    return {
      ...state,
      summaries: [
        ...state.summaries,
        {
          key: `summary:${entry.id}`,
          entryId: entry.id,
          kind: entry.type === "compaction" ? "compaction" : "branch-summary",
          ...(typeof summary.summary === "string" ? { summary: summary.summary } : {}),
          order: state.nextOrder,
        },
      ],
      nextOrder: state.nextOrder + 1,
    };
  }
  if (
    entry.type !== "message" ||
    typeof entry.id !== "string" ||
    entry.message === null ||
    typeof entry.message !== "object"
  ) {
    return state;
  }
  const message = entry.message as UnknownMessage & { toolCallId?: unknown; toolName?: string };
  const identity = identityFor(message);
  let changed = false;
  const messages = state.messages.map((candidate) => {
    if (identity === undefined || candidate.identity !== identity || candidate.entryId === entry.id) return candidate;
    changed = true;
    return { ...candidate, entryId: entry.id as string };
  });
  const messageStructureRevision = state.messageStructureRevision + (changed ? 1 : 0);
  let tools = state.tools;
  const content = message.content;
  if (message.role === "assistant" && Array.isArray(content)) {
    const targets = new Set<ToolView>();
    for (const block of content) {
      if (block?.type !== "toolCall" || typeof block.id !== "string") continue;
      const target = state.tools.findLast((tool) => matchesCall(tool, block.id, block.name) && !targets.has(tool));
      if (target && !target.callEntryId) targets.add(target);
    }
    if (targets.size) {
      changed = true;
      tools = state.tools.map((tool) => (targets.has(tool) ? { ...tool, callEntryId: entry.id as string } : tool));
    }
  } else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
    const id = message.toolCallId;
    const target = state.tools.findLast((tool) => matchesCall(tool, id, message.toolName));
    if (target && !target.resultEntryId) {
      changed = true;
      tools = state.tools.map((tool) => (tool === target ? { ...tool, resultEntryId: entry.id as string } : tool));
    }
  }
  return changed ? { ...state, messages, tools, messageStructureRevision } : state;
}

function rejectedAdmission(tool: ToolView): boolean {
  return tool.done && tool.error && !tool.interrupted && !tool.supervised && !tool.sessionId;
}

// The journal covers the entire session, while the current timeline may be
// only a suffix. An older off-page launch can have the same provider call ID.
function awaitingPagedAdmission(state: SessionViewState, tool: ToolView): boolean {
  return !!state.historyCursor && !tool.summaryOnly && !tool.launchId && !tool.sessionId && !tool.resultEntryId;
}

export function applySubagentSummaries(
  state: SessionViewState,
  summaries: SubagentSessionSummaryDto[],
  ownerSessionId?: string,
): SessionViewState {
  if (summaries.length === 0) return state;
  const byToolCall = new Map<string, SubagentSessionSummaryDto[]>();
  const byLaunch = new Map<string, SubagentSessionSummaryDto>();
  const claimed = new Set(state.tools.map((tool) => tool.launchId));
  for (const summary of summaries) {
    if (ownerSessionId !== undefined && summary.ownerSessionId !== ownerSessionId) continue;
    if (summary.launchId) byLaunch.set(summary.launchId, summary);
    if (summary.launchId && claimed.has(summary.launchId) && summary.step === undefined) continue;
    const links = byToolCall.get(summary.toolCallId) ?? [];
    links.push(summary);
    byToolCall.set(summary.toolCallId, links);
  }
  let changed = false;
  const tools = state.tools.map((tool) => {
    if (tool.name !== "subagent" || !tool.toolCallId || rejectedAdmission(tool) || awaitingPagedAdmission(state, tool))
      return tool;
    // A follow-up reports the original job, whose toolCallId may differ from
    // this invocation. Only unclaimed summaries can use the legacy ID fallback.
    const launch = tool.launchId ? byLaunch.get(tool.launchId) : undefined;
    const candidates =
      tool.launchId && tool.step === undefined ? (launch ? [launch] : []) : byToolCall.get(tool.toolCallId);
    if (!candidates?.length) return tool;
    const links = candidates.filter(
      (link) =>
        (!tool.ownerSessionId || link.ownerSessionId === tool.ownerSessionId) &&
        (!tool.sessionId || !link.launchId || link.step !== undefined || link.childSessionId === tool.sessionId),
    );
    const summary = links.findLast((link) => link.status === "working") ?? links.at(-1);
    if (!summary) return tool;
    changed = true;
    const terminal = summary.status !== "working";
    return {
      ...tool,
      ownerSessionId: summary.ownerSessionId,
      launchId: summary.launchId,
      agentId: summary.agentId,
      supervised: true,
      running: !terminal,
      done: terminal,
      error: summary.status === "error",
      interrupted: undefined,
      agentName: summary.agent,
      sessionId: summary.childSessionId,
      sessionLinks: links,
      llmRecovery: summary.llmRecovery ?? null,
      ...(summary.step !== undefined ? { step: summary.step } : {}),
      latestMessage: usableText(summary.latestMessage),
      latestActivity: terminal ? undefined : tool.latestActivity,
    };
  });
  return changed ? { ...state, tools } : state;
}

export function hydrateSubagentSummaryOwner(
  state: SessionViewState,
  summaries: SubagentSessionSummaryDto[],
  ownerSessionId: string,
): SessionViewState {
  const owned = summaries.filter((summary) => summary.ownerSessionId === ownerSessionId);
  if (owned.length === 0) return state;
  const hydrated = applySubagentSummaries(state, owned, ownerSessionId);
  const represented = new Set<string>();
  const identity = (id: string, launchId?: string, step?: number) =>
    launchId && step === undefined ? `launch:${launchId}` : `call:${id}`;
  for (const tool of hydrated.tools) {
    if (tool.name === "subagent" && tool.toolCallId)
      represented.add(identity(tool.toolCallId, tool.launchId, tool.step));
  }
  const keys = new Set(state.tools.map((tool) => tool.key));
  let nextOrder = state.nextOrder;
  const placeholders: ToolView[] = [];
  for (const summary of owned) {
    const invocation = identity(summary.toolCallId, summary.launchId, summary.step);
    if (represented.has(invocation)) continue;
    represented.add(invocation);
    placeholders.push({
      key: reserveToolKey(keys, summary.toolCallId, invocation),
      toolCallId: summary.toolCallId,
      summaryOnly: true,
      ...(summary.step === undefined && summary.launchId ? { launchId: summary.launchId } : {}),
      name: "subagent",
      running: false,
      done: false,
      error: false,
      ownerSessionId,
      order: nextOrder++,
    });
  }
  if (!placeholders.length) return hydrated;
  const projected = applySubagentSummaries({ ...state, tools: placeholders }, owned, ownerSessionId);
  return { ...hydrated, tools: [...hydrated.tools, ...projected.tools], nextOrder };
}

interface SubagentLaunchIdentity {
  launchId: string;
  ownerSessionId: string;
  toolCallId: string;
  agent: string;
  agentId: string;
  childSessionId: string;
}

/** Native admission identity is available before the child's first model response.
 * Legacy job envelopes remain supported below; history never infers live work
 * solely from an old acknowledgement. */
function admittedSubagentResult(
  result: unknown,
): { sessionId: string; running: boolean; error: boolean; latestMessage?: string } | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const outer = result as Record<string, unknown>;
  const value =
    outer.details && typeof outer.details === "object" && !Array.isArray(outer.details)
      ? (outer.details as Record<string, unknown>)
      : outer;
  if (typeof value.sessionID !== "string" || !value.sessionID.trim()) return undefined;
  if (!["running", "working", "completed", "complete", "cancelled", "error"].includes(String(value.status)))
    return undefined;
  return {
    sessionId: value.sessionID,
    running: value.status === "running" || value.status === "working",
    error: value.status === "error" || value.status === "cancelled",
    ...(typeof value.output === "string" && value.output.trim() ? { latestMessage: value.output } : {}),
  };
}

function subagentLaunchIdentity(result: unknown, expectedToolCallId: string): SubagentLaunchIdentity | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const details = (result as { details?: unknown }).details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const value = details as {
    mode?: unknown;
    background?: unknown;
    job?: unknown;
    sessionID?: unknown;
    status?: unknown;
  };
  if (value.mode !== "single" || value.background !== true || !value.job || typeof value.job !== "object") {
    return undefined;
  }
  const job = value.job as Record<string, unknown>;
  if (job.status !== "working") return undefined;
  // A steer joins the original reservation. Accept its different provider ID
  // only with the native admission's confirmation of the same running child.
  if (value.sessionID !== undefined && value.sessionID !== job.childSessionId) return undefined;
  if (job.toolCallId !== expectedToolCallId && !(value.status === "running" && value.sessionID === job.childSessionId))
    return undefined;
  const keys = ["launchId", "ownerSessionId", "toolCallId", "agent", "agentId", "childSessionId"] as const;
  if (keys.some((key) => typeof job[key] !== "string" || !(job[key] as string).trim())) return undefined;
  return {
    launchId: job.launchId as string,
    ownerSessionId: job.ownerSessionId as string,
    toolCallId: job.toolCallId as string,
    agent: job.agent as string,
    agentId: job.agentId as string,
    childSessionId: job.childSessionId as string,
  };
}

export function sameSubagentPeriod(tool: ToolView, job: SubagentLaunchIdentity): boolean {
  return (
    tool.name === "subagent" &&
    tool.launchId === job.launchId &&
    tool.ownerSessionId === job.ownerSessionId &&
    tool.sessionId === job.childSessionId
  );
}

/** A history read may reveal more calls for a launch that already settled.
 * Drop its synthetic placeholder, but apply the report to every actual call. */
export function reconcileSubagentPeriods(tools: ToolView[]): ToolView[] {
  const reports = new Map<string, ToolView>();
  const materialized = new Set<string>();
  for (const tool of tools) {
    if (!tool.launchId) continue;
    if (!tool.summaryOnly) materialized.add(tool.launchId);
    if (tool.supervised && (tool.summaryOnly || tool.done) && !reports.get(tool.launchId)?.done) {
      reports.set(tool.launchId, tool);
    }
  }
  if (!reports.size) return tools;
  return tools.flatMap((tool) => {
    const report = tool.launchId ? reports.get(tool.launchId) : undefined;
    if (!report || report.ownerSessionId !== tool.ownerSessionId || report.sessionId !== tool.sessionId) return [tool];
    if (tool.summaryOnly && tool.launchId && materialized.has(tool.launchId)) return [];
    if (report === tool || (tool.supervised && tool.done)) return [tool];
    return [
      {
        ...tool,
        supervised: true,
        running: report.running,
        done: report.done,
        error: report.error,
        interrupted: undefined,
        latestMessage: report.latestMessage,
        latestActivity: report.latestActivity,
        llmRecovery: report.llmRecovery,
      },
    ];
  });
}

function applyToolResult(
  state: SessionViewState,
  toolCallId: string,
  isError: boolean,
  result: unknown,
  toolName?: string,
): SessionViewState {
  const launch = !isError ? subagentLaunchIdentity(result, toolCallId) : undefined;
  const target = state.tools.findLast(
    (tool) =>
      matchesCall(tool, toolCallId, toolName) && (!launch || !tool.launchId || tool.launchId === launch.launchId),
  );
  if (!target) return state;
  const tools = state.tools.map((tool) => {
    if (tool !== target) return tool;
    if (tool.name === "subagent" && launch) {
      if (tool.supervised) return tool;
      // A joined acknowledgement may follow the period's only terminal
      // frame. Share progress/status, never the other invocation's entries.
      const joined = state.tools.findLast((row) => row.supervised && sameSubagentPeriod(row, launch));
      return {
        ...tool,
        ownerSessionId: launch.ownerSessionId,
        launchId: launch.launchId,
        agentId: launch.agentId,
        supervised: true,
        running: joined?.running ?? true,
        done: joined?.done ?? false,
        error: joined?.error ?? false,
        interrupted: undefined,
        agentName: launch.agent,
        sessionId: launch.childSessionId,
        latestMessage: joined?.latestMessage,
        latestActivity: joined?.latestActivity,
        llmRecovery: joined?.llmRecovery,
      };
    }
    const admitted = tool.name === "subagent" && !isError ? admittedSubagentResult(result) : undefined;
    if (admitted) {
      if (tool.supervised) return tool;
      return { ...tool, ...admitted, supervised: true, done: !admitted.running, interrupted: undefined };
    }
    const finalText = usableText(outputText(result));
    const output = compactOutput(result);
    return {
      ...tool,
      running: false,
      done: true,
      error: isError,
      interrupted: undefined,
      ...(tool.name === "subagent" ? (finalText ? { latestMessage: finalText } : {}) : output ? { output } : {}),
    };
  });
  const replacesPlaceholder = launch && state.tools.some((row) => row.summaryOnly && sameSubagentPeriod(row, launch));
  return { ...state, tools: replacesPlaceholder ? reconcileSubagentPeriods(tools) : tools };
}

function childMessageText(message: unknown): string {
  const content = (message as { content?: unknown }).content;
  const parts: unknown[] = typeof content === "string" ? [content] : Array.isArray(content) ? content : [];
  return parts
    .map((part) => {
      if (typeof part === "string") return part;
      if (part === null || typeof part !== "object" || !("type" in part) || part.type !== "text") return "";
      const text = (part as { text?: unknown }).text;
      return typeof text === "string" ? text : "";
    })
    .filter((text) => text.trim().length > 0)
    .join("\n\n");
}

function applySubagentEventActivity(
  event: AgentSessionEvent,
  current: SubagentActivity | undefined,
): SubagentActivity | undefined {
  switch (event.type) {
    case "tool_execution_start": {
      const start = event as unknown as { toolName?: unknown; args?: unknown };
      const args = compactArgs(start.args);
      return {
        kind: "tool",
        name: typeof start.toolName === "string" && start.toolName ? start.toolName : "tool",
        ...(args !== undefined ? { args } : {}),
        state: "running",
      };
    }
    case "tool_execution_end": {
      const end = event as unknown as { toolName?: unknown; isError?: unknown };
      const name =
        typeof end.toolName === "string" && end.toolName
          ? end.toolName
          : current?.kind === "tool"
            ? current.name
            : "tool";
      return {
        kind: "tool",
        name,
        ...(current?.kind === "tool" && current.args !== undefined ? { args: current.args } : {}),
        state: end.isError ? "error" : "done",
      };
    }
    case "message_start":
    case "message_end": {
      const message = (event as { message?: { role?: string } }).message;
      const text = childMessageText(message);
      if (!text && event.type === "message_start" && message?.role === "assistant") return undefined;
      if (!text && event.type === "message_end" && message?.role === "assistant") {
        const { reasoning } = splitContent(message as UnknownMessage);
        if (reasoning) return { kind: "thinking", text: reasoning, active: false };
        return current?.kind === "thinking" ? undefined : current;
      }
      return text ? { kind: "text", text } : current;
    }
    case "message_update": {
      const update = assistantUpdateOf(event as MessageUpdateEvent);
      if (update?.kind === "thinking-start") return { kind: "thinking", text: "", active: true };
      if (update?.kind === "thinking") {
        if (!update.delta && !update.complete) return current;
        return {
          kind: "thinking",
          text: update.complete ? update.delta : (current?.kind === "thinking" ? current.text : "") + update.delta,
          active: !update.complete,
        };
      }
      if (update?.kind === "text-start" && current?.kind === "thinking") return undefined;
      if (update?.kind !== "text" || !update.delta) return current;
      return { kind: "text", text: current?.kind === "text" ? current.text + update.delta : update.delta };
    }
    case "agent_end":
    case "agent_settled":
      return current?.kind === "thinking" ? { ...current, active: false } : current;
    default:
      return current;
  }
}

export function reduceSubagentSupervisorEvent(
  state: SessionViewState,
  event: SubagentSupervisorEventDto,
): SessionViewState {
  const known = state.tools.some((tool) => sameSubagentPeriod(tool, event));
  const pending = known
    ? undefined
    : state.tools.findLast(
        (tool) =>
          tool.name === "subagent" &&
          !tool.launchId &&
          !rejectedAdmission(tool) &&
          tool.toolCallId === event.toolCallId &&
          (!tool.ownerSessionId || tool.ownerSessionId === event.ownerSessionId) &&
          (!tool.sessionId || tool.sessionId === event.childSessionId),
      );
  if (!known && !pending) return state;
  let changed = false;
  const tools = state.tools.map((tool) => {
    if (tool !== pending && !sameSubagentPeriod(tool, event)) return tool;
    if (tool.supervised && tool.done) return tool;
    changed = true;
    const terminal = event.status !== "working";
    const latestMessage = usableText(event.latestMessage);
    const latestActivity = terminal
      ? undefined
      : event.event
        ? applySubagentEventActivity(event.event as unknown as AgentSessionEvent, tool.latestActivity)
        : tool.latestActivity;
    return {
      ...tool,
      ownerSessionId: event.ownerSessionId,
      launchId: event.launchId,
      agentId: event.agentId,
      supervised: true,
      running: !terminal,
      done: terminal,
      error: event.status === "error",
      interrupted: undefined,
      agentName: event.agent,
      sessionId: event.childSessionId,
      latestMessage: latestMessage ?? tool.latestMessage,
      latestActivity,
      llmRecovery: terminal
        ? null
        : event.event?.type === "llm_retry_state"
          ? (event.event.llmRecovery as LlmRecoveryDto | null)
          : tool.llmRecovery,
    };
  });
  return changed ? { ...state, tools } : state;
}

function createSteerView(text: string, keyPrefix = `steer:${Math.random().toString(36).slice(2)}`): SteerView {
  const skillInvocation = parseSkillInvocation(text);
  if (!skillInvocation) return { key: `${keyPrefix}:${text}`, text };
  const compactText = `/skill:${skillInvocation.name}${skillInvocation.args ? ` ${skillInvocation.args}` : ""}`;
  return { key: `${keyPrefix}:${compactText}`, text: compactText, skillInvocation };
}

/**
 * Reconcile the current steer rows with a fresh `queue_update` list. Rows are
 * matched in order by content so delivered steers (removed from the queue)
 * keep stable React keys and never replay their mount animation; new texts get
 * fresh keys.
 */
function syncSteers(current: SteerView[], texts: readonly string[]): SteerView[] {
  const pool = current.slice();
  const next: SteerView[] = [];
  for (const rawText of texts) {
    const candidate = createSteerView(rawText);
    const index = pool.findIndex((steer) => steer.text === candidate.text);
    const matched = pool[index];
    if (matched !== undefined) {
      next.push(matched);
      pool.splice(index, 1);
    } else {
      next.push(candidate);
    }
  }
  return next;
}

/** Rehydrate authoritative snapshot state while retaining subagent metadata
 * that is keyed by the persisted tool invocation. */
export function mergeSnapshot(state: SessionViewState, snapshot: SessionSnapshotInput): SessionViewState {
  const next = fromSnapshot(snapshot, state.hydrationRevision + 1);
  const scopedKey = (ownerSessionId: string, toolCallId: string) => `${ownerSessionId}\u0000${toolCallId}`;
  const priorSubagents = new Map<string, ToolView>();
  const priorLaunches = new Map<string, ToolView>();
  const priorEntries = new Map<string, ToolView>();
  for (const tool of state.tools) {
    if (tool.name === "subagent" && tool.toolCallId !== undefined) {
      for (const key of toolEntryKeys(tool)) priorEntries.set(key, tool);
      priorSubagents.set(scopedKey(tool.ownerSessionId ?? snapshot.session.id, tool.toolCallId), tool);
      if (tool.launchId) priorLaunches.set(tool.launchId, tool);
    }
  }
  // An open tab may still be waiting for its first acknowledgement. Reserve
  // its exact entry's live key before the snapshot can give it to an older
  // invocation outside the previously observed window.
  const matched = new Map<ToolView, ToolView>();
  const keys = new Set<string>();
  const claimedLaunches = new Set<string>();
  for (const tool of next.tools) {
    if (tool.name !== "subagent") continue;
    if (tool.launchId) claimedLaunches.add(tool.launchId);
    const prior = toolEntryKeys(tool)
      .map((entry) => priorEntries.get(entry))
      .find(Boolean);
    if (prior && !keys.has(prior.key)) {
      matched.set(tool, prior);
      keys.add(prior.key);
    }
  }
  next.tools = next.tools.map((row) => {
    const previous = matched.get(row);
    const renderKey = previous?.key ?? reserveToolKey(keys, row.key, row.callEntryId ?? row.resultEntryId ?? row.order);
    const tool = renderKey === row.key ? row : { ...row, key: renderKey };
    if (tool.name !== "subagent" || tool.toolCallId === undefined) return tool;
    const ownerSessionId = tool.ownerSessionId ?? snapshot.session.id;
    const key = scopedKey(ownerSessionId, tool.toolCallId);
    const prior = previous ?? (tool.launchId ? priorLaunches.get(tool.launchId) : undefined) ?? priorSubagents.get(key);
    if (
      !prior ||
      (!previous && awaitingPagedAdmission(next, tool)) ||
      (!previous && !tool.launchId && prior.launchId && claimedLaunches.has(prior.launchId)) ||
      (rejectedAdmission(tool) && (prior.done || tool.latestMessage !== undefined)) ||
      (prior.ownerSessionId && prior.ownerSessionId !== ownerSessionId) ||
      (tool.sessionId && prior.sessionId && tool.sessionId !== prior.sessionId) ||
      (tool.launchId && prior.launchId && tool.launchId !== prior.launchId) ||
      (tool.resultEntryId && prior.resultEntryId && tool.resultEntryId !== prior.resultEntryId) ||
      (tool.callEntryId && prior.callEntryId && tool.callEntryId !== prior.callEntryId)
    )
      return tool;
    const summary = tool.sessionLinks?.findLast((link) => link.status === "working") ?? tool.sessionLinks?.at(-1);
    const compatible =
      summary === undefined ||
      (summary.step === prior.step && (prior.sessionId === undefined || summary.childSessionId === prior.sessionId));
    const preserveLiveSupervised = compatible && summary === undefined && prior.supervised && !prior.done;
    if (prior.supervised && prior.done && (!tool.done || tool.running)) {
      return {
        ...tool,
        ownerSessionId: prior.ownerSessionId,
        launchId: prior.launchId,
        agentId: prior.agentId,
        supervised: true,
        running: false,
        done: true,
        error: prior.error,
        agentName: prior.agentName,
        sessionId: prior.sessionId,
        sessionLinks: prior.sessionLinks ?? tool.sessionLinks,
        step: prior.step,
        latestMessage: prior.latestMessage,
        latestActivity: undefined,
      };
    }
    return {
      ...tool,
      ...(compatible &&
      (!tool.done || preserveLiveSupervised) &&
      usableText(tool.latestMessage) === undefined &&
      usableText(prior.latestMessage) !== undefined
        ? { latestMessage: prior.latestMessage }
        : {}),
      ...(compatible &&
      (!tool.done || preserveLiveSupervised) &&
      prior.latestActivity !== undefined &&
      prior.latestActivity.kind !== "thinking"
        ? { latestActivity: prior.latestActivity }
        : {}),
      ...(compatible && summary === undefined && prior.agentName !== undefined ? { agentName: prior.agentName } : {}),
      ...(compatible && summary?.step === undefined && prior.step !== undefined ? { step: prior.step } : {}),
      ...(compatible && summary === undefined && prior.sessionId !== undefined ? { sessionId: prior.sessionId } : {}),
      ...(compatible && summary === undefined && prior.ownerSessionId !== undefined
        ? { ownerSessionId: prior.ownerSessionId }
        : {}),
      ...(compatible && summary === undefined && prior.launchId !== undefined ? { launchId: prior.launchId } : {}),
      ...(compatible && summary === undefined && prior.agentId !== undefined ? { agentId: prior.agentId } : {}),
      ...(compatible && summary === undefined && prior.supervised
        ? {
            supervised: true,
            running: prior.running,
            done: prior.done,
            error: prior.error,
          }
        : {}),
      ...(compatible && tool.sessionLinks === undefined && prior.sessionLinks !== undefined
        ? { sessionLinks: prior.sessionLinks }
        : {}),
    };
  });
  next.tools = reconcileSubagentPeriods(next.tools);
  return next;
}

export function terminateSessionRun(
  state: SessionViewState,
  clearError = false,
  source: "root" | "child" = "root",
): SessionViewState {
  return {
    ...state,
    isStreaming: false,
    error: clearError ? null : state.error,
    retry: state.retry?.source && state.retry.source !== "agent" ? state.retry : null,
    // Root compaction belongs to its controller and may continue after agent_settled.
    compactionState: source === "child" ? "idle" : state.compactionState,
    activeMessageKey: undefined,
    messages: state.messages.map((message) => ({ ...message, isThinking: false, streaming: false })),
    tools: state.tools.map((tool) => (tool.supervised || tool.done ? tool : interruptTool(tool))),
    steers: [],
  };
}

export function terminateDeletedSession(state: SessionViewState): SessionViewState {
  return {
    ...terminateSessionRun(state, true),
    backgroundTasks: [],
    compactionState: "idle",
    retry: null,
    llmRecovery: null,
    tools: state.tools.map((tool) => (tool.done ? tool : interruptTool(tool))),
  };
}

/**
 * Pure session event reducer. Streaming assistant text is updated in place on
 * each `message_update` token delta; `agent_settled` clears the streaming
 * flag. Tool activity is reflected in `activity` rather than as a message.
 */
export function reduceSessionEvent(
  state: SessionViewState,
  event: AgentSessionEvent | RuntimeConfigurationAppliedEvent | TimelineEntryAppendedEventDto | LlmRetryStateEventDto,
  source: "root" | "child" = "root",
): SessionViewState {
  switch (event.type) {
    case "llm_retry_state":
      return {
        ...state,
        retry: automaticRetryView(event.automaticRetry),
        llmRecovery: event.llmRecovery,
      };
    case "compaction_start":
      return source !== "child" || state.compactionState === "running"
        ? state
        : { ...state, compactionState: "running" };
    case "compaction_end": {
      if (source !== "child") return state;
      const next = state.compactionState === "idle" ? state : { ...state, compactionState: "idle" as const };
      const error = event.errorMessage?.trim();
      if (event.aborted || !error) return next;
      // Native compaction events have no event id. An observed start distinguishes
      // repeated failures; without a start, do not duplicate the last failure notice.
      const previous = state.messages.findLast((message) => message.key.startsWith("compaction-error:"));
      if (state.compactionState === "idle" && previous?.text === error) return next;
      return {
        ...next,
        messages: [
          ...next.messages,
          {
            key: `compaction-error:${state.hydrationRevision}:${state.nextOrder}`,
            role: "system",
            text: error,
            streaming: false,
            error: true,
            order: state.nextOrder,
          },
        ],
        messageStructureRevision: state.messageStructureRevision + 1,
        nextOrder: state.nextOrder + 1,
      };
    }
    case "runtime_configuration_applied":
      return event.generation <= state.runtimeConfigurationGeneration
        ? state
        : { ...state, runtimeConfigurationGeneration: event.generation };
    case "agent_start":
      return { ...state, isStreaming: true };
    case "entry_appended": {
      const appended = event as unknown as { entry?: unknown; apiUsageRecord?: ApiUsageRecordDto };
      let next = attachPersistedEntryId(state, appended.entry);
      if (appended.apiUsageRecord !== undefined) next = applyInlineUsage(next, [appended.apiUsageRecord]);
      return next;
    }
    case "timeline_entry_appended": {
      if (event.entry.kind === "subagent-completion") {
        const entry = event.entry;
        if (state.completions.some((row) => row.entryId === entry.entryId || row.batchId === entry.batchId))
          return state;
        const rows = completionRows(entry, state.nextOrder);
        return { ...state, completions: [...state.completions, ...rows], nextOrder: state.nextOrder + rows.length };
      }
      const appended = event as unknown as {
        entry?: { kind?: unknown; entryId?: unknown; summary?: unknown };
        apiUsageRecord?: ApiUsageRecordDto;
      };
      const entry = appended.entry;
      if (
        !entry ||
        (entry.kind !== "compaction" && entry.kind !== "branch-summary") ||
        typeof entry.entryId !== "string"
      )
        return state;
      let next = state;
      if (!state.summaries.some((summary) => summary.entryId === entry.entryId)) {
        next = {
          ...state,
          summaries: [
            ...state.summaries,
            {
              key: `summary:${entry.entryId}`,
              entryId: entry.entryId,
              kind: entry.kind,
              ...(typeof entry.summary === "string" ? { summary: entry.summary } : {}),
              order: state.nextOrder,
            },
          ],
          nextOrder: state.nextOrder + 1,
        };
      }
      return appended.apiUsageRecord === undefined ? next : applyInlineUsage(next, [appended.apiUsageRecord]);
    }
    case "message_start": {
      const message = event.message as UnknownMessage;
      if (isDirectBashExecution(message) || isToolResultMessage(message) || isAgentStatusMessage(message)) return state;
      const identity = identityFor(message);
      if (identity !== undefined && state.messages.some((candidate) => candidate.identity === identity)) return state;
      const role = message.role === "user" || message.role === "assistant" ? message.role : "system";
      const errorMessage = message.errorMessage;
      const { text, reasoning } = splitContent(message);
      const key = keyFor(message, state.messages.length);
      const next: SessionViewState = {
        ...state,
        error: typeof errorMessage === "string" && errorMessage ? errorMessage : null,
        nextOrder: state.nextOrder + 1,
        messageStructureRevision: state.messageStructureRevision + 1,
      };
      // Another assistant response closes the previous native tool batch.
      // A supervised child may still be working independently of its caller.
      if (role === "assistant" && state.tools.some((tool) => tool.running && !tool.supervised)) {
        next.tools = state.tools.map((tool) => (tool.running && !tool.supervised ? interruptTool(tool) : tool));
      }
      const view: SessionMessageView = {
        key,
        ...(identity !== undefined ? { identity } : {}),
        role,
        text,
        timestamp: timestampFor(message),
        isThinking: false,
        streaming: role === "assistant",
        error: Boolean(errorMessage),
        agentId: typeof message.agentId === "string" ? message.agentId : undefined,
        order: state.nextOrder,
      };
      const label = labelFor(role, state.subagentName);
      if (label) view.label = label;
      if (reasoning) view.reasoning = reasoning;
      if (role === "user") {
        const skill = parseSkillInvocation(text);
        if (skill) view.skillInvocation = skill;
      }
      next.messages = [...state.messages, view];
      next.activeMessageKey = role === "assistant" ? key : undefined;
      return next;
    }
    case "message_update": {
      const update = assistantUpdateOf(event);
      if (!update) return state;
      let currentState = state;
      if (currentState.activeMessageKey === undefined && !currentState.messages.some((message) => message.streaming)) {
        if (!currentState.isStreaming) return currentState;
        const messageKeys = new Set(currentState.messages.map((message) => message.key));
        let suffix = currentState.nextOrder;
        while (messageKeys.has(`stream:${suffix}`)) suffix += 1;
        const key = `stream:${suffix}`;
        currentState = {
          ...currentState,
          activeMessageKey: key,
          nextOrder: currentState.nextOrder + 1,
          messageStructureRevision: currentState.messageStructureRevision + 1,
          messages: [
            ...currentState.messages,
            {
              key,
              role: "assistant",
              text: "",
              isThinking: false,
              streaming: true,
              error: false,
              order: currentState.nextOrder,
              ...(labelFor("assistant", currentState.subagentName)
                ? { label: labelFor("assistant", currentState.subagentName) }
                : {}),
            },
          ],
        };
      }
      const key = currentState.activeMessageKey;
      let lastIndex = -1;
      if (key !== undefined) {
        for (let i = currentState.messages.length - 1; i >= 0; i--) {
          if (currentState.messages[i]?.key === key) {
            lastIndex = i;
            break;
          }
        }
      }
      if (lastIndex === -1) {
        // fallback: last streaming message (no active key or row already cleared)
        for (let i = currentState.messages.length - 1; i >= 0; i--) {
          if (currentState.messages[i]?.streaming) {
            lastIndex = i;
            break;
          }
        }
      }
      if (lastIndex === -1) return currentState;
      if (
        (update.kind === "text" && !update.delta) ||
        (update.kind === "thinking" && !update.delta && !update.complete)
      )
        return currentState;
      const target = currentState.messages[lastIndex];
      if (!target) return currentState;
      const nextMessages = [...currentState.messages];
      nextMessages[lastIndex] =
        update.kind === "text"
          ? {
              ...target,
              text: target.text + update.delta,
              isThinking: false,
              streaming: true,
            }
          : update.kind === "text-start"
            ? {
                ...target,
                isThinking: false,
                streaming: true,
              }
            : update.kind === "thinking-start"
              ? {
                  ...target,
                  isThinking: true,
                  streaming: true,
                }
              : {
                  ...target,
                  reasoning: update.complete ? update.delta : (target.reasoning ?? "") + update.delta,
                  isThinking: !update.complete,
                  streaming: true,
                };
      return { ...currentState, messages: nextMessages };
    }
    case "message_end": {
      const message = event.message as UnknownMessage;
      if (isDirectBashExecution(message) || isAgentStatusMessage(message)) return state;
      if (isToolResultMessage(message)) {
        // Parallel results can be persisted after reconnect missed execution_end.
        const result = event.message as { toolCallId: string; isError: boolean; toolName?: string };
        return applyToolResult(state, result.toolCallId, result.isError, result, result.toolName);
      }
      const identity = identityFor(message);
      const anonymousCursor =
        message.role === "assistant" && state.activeMessageKey !== undefined && identity !== undefined
          ? state.messages.find(
              (candidate) => candidate.key === state.activeMessageKey && candidate.identity === undefined,
            )
          : undefined;
      const hydratedMessage = anonymousCursor
        ? state.messages.find((candidate) => candidate.role === "assistant" && candidate.identity === identity)
        : undefined;
      // Child history can arrive before message_end identifies a missing-start cursor.
      const messages = hydratedMessage
        ? state.messages.filter((candidate) => candidate !== anonymousCursor)
        : state.messages;
      const key =
        hydratedMessage?.key ??
        state.activeMessageKey ??
        (identity === undefined
          ? undefined
          : state.messages.find((candidate) => candidate.role === "assistant" && candidate.identity === identity)?.key);
      const { text, reasoning } = splitContent(message);
      const content = message.content;
      const hasToolCall = Array.isArray(content)
        ? content.some(
            (block) => block && typeof block === "object" && (block as { type?: string }).type === "toolCall",
          )
        : false;
      const error = failedAssistant(message);
      const omitToolCallOnlyRow = message.role === "assistant" && hasToolCall && !text && !reasoning && !error;
      let nextMessages = omitToolCallOnlyRow
        ? key === undefined
          ? messages
          : messages.filter((m) => m.key !== key)
        : messages.map((m) =>
            key !== undefined && m.key === key
              ? {
                  ...m,
                  ...(identity !== undefined ? { identity } : {}),
                  text,
                  timestamp: timestampFor(message) ?? m.timestamp,
                  ...(reasoning ? { reasoning } : { reasoning: undefined }),
                  isThinking: false,
                  streaming: false,
                  error,
                  ...(m.role === "user" && parseSkillInvocation(text)
                    ? { skillInvocation: parseSkillInvocation(text) }
                    : {}),
                }
              : m,
          );
      if (
        !omitToolCallOnlyRow &&
        message.role === "assistant" &&
        !nextMessages.some((candidate) => candidate.key === key)
      ) {
        const existingIndex = identity ? nextMessages.findIndex((candidate) => candidate.identity === identity) : -1;
        const finalMessage: SessionMessageView = {
          key: keyFor(message, state.nextOrder),
          ...(identity !== undefined ? { identity } : {}),
          role: "assistant",
          text,
          timestamp: timestampFor(message),
          ...(reasoning ? { reasoning } : {}),
          isThinking: false,
          streaming: false,
          error,
          order: existingIndex >= 0 ? (nextMessages[existingIndex]?.order ?? state.nextOrder) : state.nextOrder,
          ...(labelFor("assistant", state.subagentName) ? { label: labelFor("assistant", state.subagentName) } : {}),
        };
        nextMessages =
          existingIndex >= 0
            ? nextMessages.map((candidate, index) => (index === existingIndex ? finalMessage : candidate))
            : [...nextMessages, finalMessage];
      }
      let nextOrder = nextMessages.length > state.messages.length ? state.nextOrder + 1 : state.nextOrder;
      let tools = state.tools;
      if (message.role === "assistant" && hasToolCall && Array.isArray(content)) {
        tools = [...tools];
        const keys = new Set(tools.map((tool) => tool.key));
        for (const block of content) {
          if (block?.type !== "toolCall" || typeof block.id !== "string") continue;
          // Pi can append the assistant entry before tool_execution_start. Establish
          // this occurrence now so its entry cannot rebind an older, completed row.
          const existing = state.tools.findLastIndex((tool) => matchesCall(tool, block.id, block.name));
          const previous = state.tools[existing];
          if (previous?.running && !previous.supervised) {
            if (error) tools[existing] = interruptTool(previous);
            continue;
          }
          const tool = liveTool(keys, nextOrder++, block.id, block.name ?? "tool", block.arguments);
          tools.push(error ? interruptTool(tool) : tool);
        }
      }
      return {
        ...state,
        messages: nextMessages,
        tools,
        messageStructureRevision:
          state.messageStructureRevision + (nextMessages.length === state.messages.length ? 0 : 1),
        nextOrder,
        activeMessageKey: undefined,
      };
    }
    case "session_info_changed": {
      const name = (event as { name?: unknown }).name;
      return { ...state, sessionName: typeof name === "string" ? name : undefined };
    }
    case "auto_retry_start": {
      const { attempt, maxAttempts, delayMs, errorMessage } = event;
      if (
        !Number.isSafeInteger(attempt) ||
        attempt < 1 ||
        !Number.isSafeInteger(maxAttempts) ||
        maxAttempts < attempt ||
        !Number.isFinite(delayMs) ||
        delayMs < 0 ||
        typeof errorMessage !== "string"
      )
        return state;
      return {
        ...state,
        retry: {
          source: "agent",
          attempt,
          maxAttempts,
          errorMessage,
          endsAt: Date.now() + delayMs,
        },
      };
    }
    case "auto_retry_end":
      return state.retry?.source && state.retry.source !== "agent" ? state : { ...state, retry: null };
    case "tool_execution_start": {
      const { toolCallId, toolName, args } = event as unknown as {
        toolCallId: string;
        toolName: string;
        args?: unknown;
      };
      const existing = state.tools.findLast((tool) => matchesCall(tool, toolCallId, toolName));
      if (existing && !existing.supervised && (existing.running || existing.interrupted)) {
        if (existing.running) return state;
        return {
          ...state,
          tools: state.tools.map((tool) =>
            tool === existing
              ? {
                  ...tool,
                  running: true,
                  done: false,
                  error: false,
                  interrupted: undefined,
                  args: compactArgs(args) ?? tool.args,
                }
              : tool,
          ),
        };
      }
      return {
        ...state,
        nextOrder: state.nextOrder + 1,
        tools: [
          ...state.tools,
          liveTool(new Set(state.tools.map((tool) => tool.key)), state.nextOrder, toolCallId, toolName, args),
        ],
      };
    }
    case "tool_execution_end": {
      const { toolCallId, isError, result } = event as unknown as {
        toolCallId: string;
        isError?: boolean;
        result?: unknown;
      };
      return applyToolResult(state, toolCallId, Boolean(isError), result, event.toolName);
    }
    case "tool_execution_update": {
      const { toolCallId, partialResult } = event as unknown as {
        toolCallId: string;
        partialResult?: { content?: unknown };
      };
      const output = compactOutput(partialResult?.content);
      if (!output) return state;
      const target = state.tools.findLast((tool) => matchesCall(tool, toolCallId, event.toolName));
      if (!target?.running || target.name === "subagent") return state;
      return { ...state, tools: state.tools.map((tool) => (tool === target ? { ...tool, output } : tool)) };
    }
    case "agent_settled": {
      return terminateSessionRun(state, true, source);
    }
    case "queue_update": {
      const steering = (event as { steering?: unknown }).steering;
      if (!Array.isArray(steering)) return state;
      const texts = steering.filter((text): text is string => typeof text === "string");
      if (texts.length === 0) return state.steers.length === 0 ? state : { ...state, steers: [] };
      return { ...state, steers: syncSteers(state.steers, texts) };
    }
    default:
      return state;
  }
}

export { emptyState };
