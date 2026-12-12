import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { BackgroundTask } from "../background/contracts";
import type { ToolDiagnosticDto } from "../runtime/tool-diagnostics";
export type { ToolDiagnosticDto } from "../runtime/tool-diagnostics";
export type { BackgroundTask, BackgroundTasksChangedEvent } from "../background/contracts";
import type {
  SubagentJobStatus,
  SubagentSupervisorEvent,
} from "../subagent/contracts";

export interface SessionSummaryDto {
  id: string;
  path: string;
  cwd: string;
  name?: string;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
}

export interface StatusDto {
  bootId: string;
  agentDir: string;
  homeDir: string;
  sessions: SessionSummaryDto[];
  activeSessions: ActiveSessionDto[];
}

export interface RuntimeRestartRequestDto {
  force: boolean;
}

export interface SessionDeletionRequestDto {
  force?: boolean;
  expectedCwds?: string[];
}

export interface WorkspaceDeletionRequestDto extends SessionDeletionRequestDto {
  cwd: string;
}

export interface SessionBusyDto {
  code: "SESSION_BUSY";
  error: string;
  affectedCwds?: string[];
}

export interface WorkspaceBusyDto {
  code: "WORKSPACE_BUSY";
  error: string;
  affectedCwds?: string[];
}

export interface SessionHistoryConflictDto {
  code: "SESSION_HISTORY_CONFLICT";
  error: string;
}

export interface SessionDeletedEventDto {
  type: "session_deleted";
  sessionId: string;
}

export interface WorkspaceMutationResultDto {
  cwd: string;
  sessionIds: string[];
}

export interface RuntimeRestartAcceptedDto {
  accepted: true;
  bootId: string;
}

export interface RuntimeRestartBusyDto {
  code: "RUNTIME_BUSY";
  activeSessions: number;
  authFlowActive: boolean;
}

export interface RuntimeRestartingDto {
  code: "RUNTIME_RESTARTING";
}

export type RuntimeRestartResultDto =
  | RuntimeRestartAcceptedDto
  | RuntimeRestartBusyDto
  | RuntimeRestartingDto;

export interface UpdateCheckDto {
  /** Non-null only when npm's latest dist-tag is newer than this build. */
  latestVersion: string | null;
}

export interface ActiveSessionDto {
  id: string;
  cwd: string;
  sessionFile?: string;
  sessionName?: string;
  isStreaming: boolean;
  status: "starting" | "ready" | "running" | "stopped" | "error";
  error?: string;
}

export interface SessionSnapshotDto {
  session: ActiveSessionDto;
  backgroundTasks?: BackgroundTask[];
  automaticRetry?: AutomaticRetryDto | null;
  llmRecovery?: LlmRecoveryDto | null;
  runtimeConfigurationGeneration: number;
  timeline: TranscriptTimelineEntryDto[];
  history?: TranscriptHistoryDto;
  subagents: SubagentSessionSummaryDto[];
  /** Present only on an SSE snapshot; scoped to that exact EventSource. */
  fileWatchLeaseId?: string;
  contextUsage?: ContextUsageDto;
  inlineUsage?: ApiUsageRecordDto[];
  apiUsage?: ApiUsageStatisticsDto;
  compactionPolicy: CompactionPolicyDto;
  compactionState?: CompactionStateDto;
  /** Pending steer messages not yet delivered into the agent context
   * (ADR-083); omitted or empty for historical/stopped sessions. */
  steering?: string[];
}

export interface AutomaticRetryDto {
  source: "agent" | "compaction" | "branchSummary";
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  remainingMs: number;
  errorMessage: string;
}

export interface LlmRecoveryDto {
  targetSessionId: string;
  failureId: string;
  failedEntryId: string;
  status: "available" | "starting";
}

export interface LlmRetryStateEventDto {
  type: "llm_retry_state";
  targetSessionId: string;
  automaticRetry: AutomaticRetryDto | null;
  llmRecovery: LlmRecoveryDto | null;
}

export interface LlmRetryAcceptedDto {
  accepted: true;
  targetSessionId: string;
  failureId: string;
}

export type SubagentCompletionEntryDto = import("../subagent/notifications").SubagentCompletionEntry;

export interface TranscriptHistoryDto {
  /** Opaque, branch-anchored cursor for entries preceding this window. */
  cursor?: string;
}

export interface TranscriptPageDto {
  timeline: TranscriptTimelineEntryDto[];
  inlineUsage?: ApiUsageRecordDto[];
  history?: TranscriptHistoryDto;
}

export type TranscriptTimelineEntryDto = (
  | { kind: "message"; entryId: string; message: AgentMessage }
  | { kind: "compaction"; entryId: string; timestamp: string; summary?: string }
  | { kind: "branch-summary"; entryId: string; timestamp: string; summary?: string }
  | SubagentCompletionEntryDto
) & { /** Presentation preview only; the full public entry is available over HTTP. */ deferred?: { bytes: number } };

export interface TimelineEntryAppendedEventDto {
  type: "timeline_entry_appended";
  entry: Exclude<TranscriptTimelineEntryDto, { kind: "message" }>;
  apiUsageRecord?: ApiUsageRecordDto;
}

export interface ContextUsageDto {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
  /** Pi message-size fallback while post-compaction usage is unavailable; not billing usage. */
  estimated?: boolean;
}

export interface ApiUsageDto {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  reasoning?: number;
  totalTokens: number;
  cacheHitRate: number | null;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

export interface ApiUsageTotalsDto {
  records: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  reasoning: number;
  totalTokens: number;
  cacheHitRate: number | null;
  cost: ApiUsageDto["cost"];
}

export type ApiUsageAnchorDto =
  | { kind: "message"; messageEntryId: string }
  | { kind: "tool"; toolCallId: string }
  | { kind: "standalone"; afterEntryId?: string };

export interface ApiUsageRecordDto {
  id: string;
  sessionId: string;
  source: "assistant" | "tool" | "compaction" | "branch-summary" | "title" | "usage";
  timestamp: string;
  anchor: ApiUsageAnchorDto;
  provider?: string;
  model?: string;
  usage: ApiUsageDto;
}

export interface ApiUsageModelSummaryDto {
  key: string;
  provider?: string;
  model?: string;
  kind: "model" | "internal";
  totals: ApiUsageTotalsDto;
}

export interface ApiUsageSessionSummaryDto {
  sessionId: string;
  parentSessionId?: string;
  agent?: string;
  agentId?: string;
  direct: ApiUsageTotalsDto;
  subtree: ApiUsageTotalsDto;
  models: ApiUsageModelSummaryDto[];
}

export interface ApiUsageStatisticsDto {
  rootSessionId: string;
  total: ApiUsageTotalsDto;
  sessions: ApiUsageSessionSummaryDto[];
  partial: boolean;
  warnings: Array<{
    sessionId: string;
    agentId?: string;
    reason: "unreadable-descendant";
  }>;
}

export type CompactionStateDto = "idle" | "queued" | "running";

export interface CompactionPolicyDto {
  triggerPercent: number;
  enabled: boolean;
}

export interface CompactionSettingsDto {
  triggerPercent: number;
  globalEnabled: boolean;
}

export interface ProviderTimeoutSettingsDto {
  timeoutMs: number;
  source: "provider" | "httpIdle" | "default";
}

export interface ProviderTimeoutSettingsPatchDto {
  timeoutMs: number | null;
}

export interface CompactionSettingsPatchDto {
  triggerPercent: number;
}

export interface ApiUsageSettingsDto {
  showApiUsageDetails: boolean;
}

export type ApiUsageSettingsPatchDto = ApiUsageSettingsDto;

export interface SessionTitleSettingsDto {
  autoSessionTitle: boolean;
}

export type NetworkProxyScopeDto = "all" | "llm" | "search";
export type NetworkProxySettingsFieldDto = "settings" | NetworkProxyScopeDto;
export type NetworkProxySettingsSourceDto = "configured" | "all" | "environment" | "direct";

export interface NetworkProxyValuesDto {
  all?: string;
  llm?: string;
  search?: string;
}

export interface NetworkProxySourcesDto {
  all: Exclude<NetworkProxySettingsSourceDto, "all">;
  llm: NetworkProxySettingsSourceDto;
  search: NetworkProxySettingsSourceDto;
}

export interface NetworkProxySettingsErrorDto {
  code: "NETWORK_PROXY_INVALID";
  field: NetworkProxySettingsFieldDto;
}

export interface NetworkProxySettingsDto {
  configured: NetworkProxyValuesDto;
  appliedConfigured: NetworkProxyValuesDto;
  sources: NetworkProxySourcesDto;
  errors: NetworkProxySettingsErrorDto[];
  restartRequired: boolean;
}

export interface NetworkProxySettingsPatchDto {
  all?: string | null;
  llm?: string | null;
  search?: string | null;
}

export interface NetworkProxyTestRequestDto {
  scope: NetworkProxyScopeDto;
  proxyUrl: string;
}

export type NetworkProxyTestOutcomeDto =
  | "success"
  | "invalid-config"
  | "cancelled"
  | "timeout"
  | "tls"
  | "proxy-connect"
  | "proxy-response"
  | "target-response";

export interface NetworkProxyTestResultDto {
  ok: boolean;
  outcome: NetworkProxyTestOutcomeDto;
  status?: number;
  elapsedMs: number;
}

export interface CompactionRequestResultDto {
  state: "queued" | "running";
}

export interface SessionStatsChangedEventDto {
  type: "session_stats_changed";
  contextUsage?: ContextUsageDto;
  compactionPolicy: CompactionPolicyDto;
}

export interface SessionActivityChangedEventDto {
  type: "session_activity_changed";
  status: "ready" | "running";
  isStreaming: boolean;
}

export interface RuntimeConfigurationAppliedEvent {
  type: "runtime_configuration_applied";
  generation: number;
}

export interface ApiUsageChangedEventDto {
  type: "api_usage_changed";
  statistics: ApiUsageStatisticsDto;
}

export interface CompactionStateChangedEventDto {
  type: "compaction_state_changed";
  state: CompactionStateDto;
}

export interface SkillCommandDto {
  name: string;
  description?: string;
  source: "extension" | "prompt" | "skill";
  /** Skills only: use `/skill:<name>` because another command owns the short form. */
  requiresPrefix?: boolean;
}

export interface WebTreeEntryDto {
  id: string;
  parentId: string | null;
  /** Mirrors the transcript bubble roles; non-bubble entries map to `other`. */
  role: "user" | "assistant" | "other";
  kind:
    | "user"
    | "assistant"
    | "tool"
    | "bash"
    | "message"
    | "custom-message"
    | "compaction"
    | "branch-summary"
    | "model-change"
    | "thinking-change"
    | "session-info"
    | "custom"
    | "label"
    | "other";
  text: string;
  label?: string;
  labelTimestamp?: string;
  stopReason?: string;
  errorMessage?: string;
  tokensBefore?: number;
  /** Compaction entries only: the kept context starts at this entry. */
  firstKeptEntryId?: string;
}

export interface SessionTreeDto {
  tree: WebTreeEntryDto[];
  leafId: string | null;
  filterMode: "default" | "no-tools" | "user-only" | "labeled-only" | "all";
  skipBranchSummaryPrompt: boolean;
}

export interface TreeNavigationOptionsDto {
  summarize?: boolean;
  customInstructions?: string;
}

export interface TreeNavigationResultDto {
  cancelled: boolean;
  editorText?: string;
  leafId: string | null;
  branchRevision?: number;
}

export interface SessionBranchChangedEvent {
  type: "session_branch_changed";
  sessionId: string;
  leafId: string | null;
  branchRevision: number;
}

export interface SubagentSessionSummaryDto {
  ownerSessionId: string;
  toolCallId: string;
  agent: string;
  childSessionId: string;
  status: SubagentJobStatus;
  automaticRetry?: AutomaticRetryDto | null;
  llmRecovery?: LlmRecoveryDto | null;
  /** Absent only for persisted links created before ADR-087. */
  launchId?: string;
  /** Absent only when persisted legacy history has no alias. */
  agentId?: string;
  latestMessage?: string;
  /** Persisted legacy chain display only; new jobs omit it. */
  step?: number;
}

export type SubagentSupervisorEventDto = SubagentSupervisorEvent;

export interface ChildSessionSnapshotDto {
  automaticRetry?: AutomaticRetryDto | null;
  llmRecovery?: LlmRecoveryDto | null;
  session: {
    id: string;
    cwd: string;
    sessionName?: string;
  };
  timeline: TranscriptTimelineEntryDto[];
  history?: TranscriptHistoryDto;
  inlineUsage?: ApiUsageRecordDto[];
  subagents: SubagentSessionSummaryDto[];
}

export interface DirectoryEntryDto {
  name: string;
  path: string;
}

export interface DirectoryListingDto {
  path: string;
  entries: DirectoryEntryDto[];
}

export interface FileEntryDto extends DirectoryEntryDto {
  kind: "file" | "directory";
}

/** Maximum actual bytes accepted by one Work file upload (1 GiB). */
export const FILE_UPLOAD_LIMIT = 1024 * 1024 * 1024;

export interface FileUploadResultDto {
  entry: FileEntryDto & { kind: "file" };
}

export interface FileRenameResultDto extends FileUploadResultDto {
  oldPath: string;
}

export type FileWatcherEventKind = "add" | "change" | "unlink";

export interface FileWatcherEvent {
  type: "file.watcher.updated";
  properties: { file: string; event: FileWatcherEventKind };
}

export interface ConfigurationUpdatedEvent {
  type: "config.updated";
  generation: number;
  agentsChanged: boolean;
  modelsChanged: boolean;
  skillsChanged: boolean;
  runtimeChanged: boolean;
  availabilityEpoch?: number;
  availabilityChanged?: true;
  /** Present only when ADR-098 display state changed after startup. */
  apiUsageChanged?: true;
  /** Successful runtime registry publication; does not require a resource reload. */
  toolsChanged?: true;
  projectWatchLeaseId?: string;
}

export interface ConfigurationErrorEvent {
  type: "config.error";
  generation: number;
  availabilityEpoch?: number;
  message: string;
  projectWatchLeaseId?: string;
}

export type ConfigurationEvent = ConfigurationUpdatedEvent | ConfigurationErrorEvent;

export interface PublicConfigurationUpdatedEvent extends ConfigurationUpdatedEvent {
  bootId: string;
}

export interface PublicConfigurationErrorEvent extends ConfigurationErrorEvent {
  bootId: string;
}

/** Public `/api/config/events` envelope; internal configuration events remain boot-agnostic. */
export type PublicConfigurationEvent = PublicConfigurationUpdatedEvent | PublicConfigurationErrorEvent;

export interface FileContentDto {
  path: string;
  content: string;
  byteCount: number;
  truncated: boolean;
  /** True when content is binary or non-UTF-8; `content` is then empty. */
  binary: boolean;
}

export interface AgentDto {
  name: string;
  description: string;
  enabled: boolean;
  builtin: boolean;
  source: "global" | "bundled";
  filePath: string;
  model?: string;
  effectiveModel?: string;
  thinking?: ThinkingLevel;
  tools?: string[];
  effectiveTools: string[];
  toolDiagnostics?: ToolDiagnosticDto[];
  toolDiagnosticsTruncated?: boolean;
  subagents?: string[];
  skills?: string[];
  effectiveSkills: string[];
  missingSkills: string[];
}

export interface AgentResourceDto extends AgentDto {
  content?: string;
  modelRepair?: {
    requested: string;
    applied?: string;
    inherited: boolean;
  };
}

export type AgentConfigurationPatch = {
  model?: string | null;
  thinking?: ThinkingLevel | null;
};

export interface SkillResourceDto {
  name: string;
  description?: string;
  enabled?: boolean;
  canDelete?: boolean;
  source: "bundled" | "global" | "project" | "home";
  path: string;
  skillPath: string;
  content?: string;
  marketplaceId?: string;
}

export type ConfigScope = "global" | "project";

export interface ConfigEntryDto {
  name: string;
  path: string;
  type: "file" | "directory";
}

export interface ModelOptionDto {
  provider: string;
  id: string;
  reasoning: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  available: boolean;
  authRequired: boolean;
}

// ---- Provider auth gateway (ADR-065) --------------------------------------

export interface AuthProviderInfoDto {
  id: string;
  name: string;
  authMethods: ("api_key" | "oauth")[];
  connectable: boolean;
  authStatus: { configured: boolean; source?: string };
  source?: string;
  hint?: string;
  /** True when the provider is declared in `models.json` (custom provider). */
  modelsJson: boolean;
  noAuth?: true;
}

export interface AuthProvidersResponseDto {
  providers: AuthProviderInfoDto[];
}

export interface AuthLoginRequestDto {
  providerId: string;
  type: "api_key" | "oauth";
}

export interface AuthLoginResponseDto {
  flowId: string;
}

export interface AuthLogoutRequestDto {
  providerId: string;
}

export interface AuthRespondRequestDto {
  value: string;
}

export type AuthFlowEventDto =
  | {
      type: "prompt";
      kind: "text" | "secret" | "select" | "manual_code";
      message: string;
      placeholder?: string;
      options?: { id: string; label: string; description?: string }[];
    }
  | {
      type: "notify";
      event:
        | { kind: "info"; message: string; links?: { url: string; label?: string }[] }
        | { kind: "auth_url"; url: string; instructions?: string }
        | {
            kind: "device_code";
            userCode: string;
            verificationUri: string;
            intervalSeconds?: number;
            expiresInSeconds?: number;
          }
        | { kind: "progress"; message: string };
    }
  | {
      type: "done";
      credential: { type: "api_key" } | { type: "oauth"; expires: number };
      warning?: string;
    }
  | { type: "error"; message: string; reason?: "aborted" | "timeout" | "reject" };
export interface ResearchFileDto {
  title: string;
  path: string;
}

export interface SessionDeliverablesDto {
  files: ResearchFileDto[];
  stage?: { title: string; plan: ResearchFileDto; evidence: ResearchFileDto };
  partial: boolean;
}
