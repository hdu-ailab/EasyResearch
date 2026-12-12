import type {
  ConfigurationRefreshRequest,
  ConfigurationRefreshResult,
  ProjectWatchReplacement,
  ProjectWatchReplacementResult,
} from "../../web/configuration-project-watches";
import type {
  ActiveSessionDto,
  AgentConfigurationPatch,
  AgentDto,
  AgentResourceDto,
  ApiUsageSettingsDto,
  ApiUsageSettingsPatchDto,
  ApiUsageStatisticsDto,
  AuthProviderInfoDto,
  ChildSessionSnapshotDto,
  CompactionRequestResultDto,
  CompactionSettingsDto,
  CompactionSettingsPatchDto,
  ConfigEntryDto,
  ConfigScope,
  DirectoryEntryDto,
  DirectoryListingDto,
  FileContentDto,
  FileEntryDto,
  FileRenameResultDto,
  FileUploadResultDto,
  LlmRetryAcceptedDto,
  NetworkProxySettingsDto,
  NetworkProxySettingsPatchDto,
  NetworkProxyTestRequestDto,
  NetworkProxyTestResultDto,
  ProviderTimeoutSettingsDto,
  ProviderTimeoutSettingsPatchDto,
  PublicConfigurationEvent,
  RuntimeRestartAcceptedDto,
  RuntimeRestartBusyDto,
  SessionBusyDto,
  SessionDeletionRequestDto,
  SessionHistoryConflictDto,
  SessionSnapshotDto,
  SessionTitleSettingsDto,
  SessionTreeDto,
  SkillCommandDto,
  StatusDto,
  TranscriptPageDto,
  TranscriptTimelineEntryDto,
  TreeNavigationOptionsDto,
  TreeNavigationResultDto,
  UpdateCheckDto,
  WorkspaceBusyDto,
  WorkspaceMutationResultDto,
} from "../../web/contracts";
import {
  type ModelOption,
  parseActiveSession,
  parseAgentResource,
  parseAgentResources,
  parseAgents,
  parseApiUsageSettings,
  parseApiUsageStatistics,
  parseAuthLoginResponse,
  parseAuthProviderList,
  parseChildSnapshot,
  parseCompactionRequestResult,
  parseCompactionSettings,
  parseConfigEntries,
  parseConfigFile,
  parseConfigProjects,
  parseConfigurationEvent,
  parseConfigurationRefreshResult,
  parseDirectories,
  parseDirectoryRoots,
  parseEntries,
  parseFileContent,
  parseFileRenameResult,
  parseFileUploadResult,
  parseLlmRetryAccepted,
  parseModels,
  parseNetworkProxySettings,
  parseNetworkProxyTestResult,
  parseProjectWatchReplacementResult,
  parseProviderTimeoutSettings,
  parseRuntimeRestartAccepted,
  parseSessionSnapshot,
  parseSessionTitleSettings,
  parseSessionTree,
  parseSkillCommands,
  parseSkillResource,
  parseSkillResources,
  parseStatus,
  parseTimelineEntry,
  parseTranscriptPage,
  parseTreeNavigationResult,
  parseUpdateCheck,
  parseWorkspaceResult,
} from "./api/parsers";
import { routes } from "./api/routes";
import {
  ApiError,
  type AuthFlowHandlers,
  connectAuthFlow,
  connectEventStream,
  requestBytes,
  requestJson,
  requestUpload,
  requestVoid,
  type SessionEventHandlers,
  type UploadOptions,
} from "./api/transport";

export type {
  ConfigurationRefreshRequest,
  ConfigurationRefreshResult,
  ProjectWatchReplacement,
  ProjectWatchReplacementResult,
} from "../../web/configuration-project-watches";
export {
  cancelBackgroundTask,
  getBackgroundTasks,
  getShellOutput,
  promoteBackgroundTasks,
  replaceBackgroundOutputWatches,
} from "./api/background";
export { applyContextEdits, getContextItemText, getSessionContext, previewContextEdits } from "./api/context";
export { resolveFileReferences } from "./api/file-references";
export {
  createHtmlPreview,
  HTML_SOURCE_MAX_BYTES,
  type HtmlPreviewCapability,
  readHtmlPreviewSource,
  releaseHtmlPreview,
} from "./api/html-preview";
export { mediaPreviewUrl } from "./api/preview-routes";
export type { AuthFlowHandlers, SessionEventHandlers } from "./api/transport";
export { ApiError, RawFileSizeError } from "./api/transport";

export function isUnknownSession(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && workspaceMissingCwd(error) === null;
}

export function workspaceMissingCwd(error: unknown): string | null {
  if (!(error instanceof ApiError) || !error.details || typeof error.details !== "object") return null;
  const details = error.details as { code?: unknown; cwd?: unknown };
  return details.code === "WORKSPACE_MISSING" && typeof details.cwd === "string" && details.cwd.trim()
    ? details.cwd
    : null;
}

export function isWorkspaceBusy(error: unknown): boolean {
  return parseWorkspaceBusyError(error) !== null;
}

export function parseWorkspaceBusyError(error: unknown): WorkspaceBusyDto | null {
  return parseHistoryOperationError(error, "WORKSPACE_BUSY");
}

export function parseSessionHistoryConflict(error: unknown): SessionHistoryConflictDto | null {
  return parseHistoryOperationError(error, "SESSION_HISTORY_CONFLICT");
}

function parseHistoryOperationError<
  Code extends SessionBusyDto["code"] | WorkspaceBusyDto["code"] | SessionHistoryConflictDto["code"],
>(error: unknown, code: Code): { code: Code; error: string; affectedCwds?: string[] } | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const details = error.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const source = details as Record<string, unknown>;
  if (source.code !== code || typeof source.error !== "string") return null;
  if (code === "SESSION_HISTORY_CONFLICT" || source.affectedCwds === undefined) return { code, error: source.error };
  // A malformed scope list must not authorize stopping undisclosed work.
  if (
    !Array.isArray(source.affectedCwds) ||
    !source.affectedCwds.every((cwd) => typeof cwd === "string" && cwd.trim())
  ) {
    return null;
  }
  return { code, error: source.error, affectedCwds: [...new Set<string>(source.affectedCwds)] };
}

export function validateWorkspace(cwd: string): Promise<void> {
  return requestVoid(routes.workspace("validate"), json("POST", { cwd }));
}

export function deleteWorkspace(
  cwd: string,
  force: boolean,
  expectedCwds?: string[],
): Promise<WorkspaceMutationResultDto> {
  return requestJson(
    routes.workspaces(),
    parseWorkspaceResult,
    json("DELETE", { cwd, force, expectedCwds: force ? expectedCwds : undefined }),
  );
}

export function renameWorkspace(cwd: string, name: string, force: boolean): Promise<WorkspaceMutationResultDto> {
  return requestJson(routes.workspace("rename"), parseWorkspaceResult, json("POST", { cwd, name, force }));
}

export function relocateWorkspace(cwd: string, directory: string, force: boolean): Promise<WorkspaceMutationResultDto> {
  return requestJson(routes.workspace("relocate"), parseWorkspaceResult, json("POST", { cwd, directory, force }));
}

/** Only explicit relocation can recreate an empty, never-persisted session. */
export async function resumeRelocatedSession(id: string, cwd: string): Promise<ActiveSessionDto> {
  const status = await listStatus();
  const history = status.sessions.find((session) => session.id === id);
  if (history) return openSession(history.path);
  const active = status.activeSessions.find((session) => session.id === id);
  if (active) return active;
  return createSession(cwd);
}

function json(method: "POST" | "PUT" | "PATCH" | "DELETE", body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

export function listStatus(options: { signal?: AbortSignal } = {}): Promise<StatusDto> {
  return requestJson(routes.status(), parseStatus, {
    method: "GET",
    cache: "no-store",
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

export function checkForUpdate(): Promise<UpdateCheckDto> {
  return requestJson(routes.updateCheck(), parseUpdateCheck);
}

export function listAgents(cwd?: string, signal?: AbortSignal): Promise<AgentDto[]> {
  return requestJson(routes.agents(cwd), parseAgents, signal ? { signal } : undefined);
}

export function patchAgent(name: string, patch: AgentConfigurationPatch): Promise<AgentDto> {
  return requestJson(routes.agentConfiguration(name), parseAgentResource, json("PATCH", patch));
}

export function getCompactionSettings(): Promise<CompactionSettingsDto> {
  return requestJson(routes.compactionSettings(), parseCompactionSettings);
}

export function getProviderTimeoutSettings(): Promise<ProviderTimeoutSettingsDto> {
  return requestJson(routes.providerTimeoutSettings(), parseProviderTimeoutSettings);
}

export function patchProviderTimeoutSettings(
  patch: ProviderTimeoutSettingsPatchDto,
): Promise<ProviderTimeoutSettingsDto> {
  return requestJson(routes.providerTimeoutSettings(), parseProviderTimeoutSettings, json("PATCH", patch));
}

export function patchCompactionSettings(patch: CompactionSettingsPatchDto): Promise<CompactionSettingsDto> {
  return requestJson(routes.compactionSettings(), parseCompactionSettings, json("PATCH", patch));
}

export function getApiUsageSettings(): Promise<ApiUsageSettingsDto> {
  return requestJson(routes.apiUsageSettings(), parseApiUsageSettings, {
    method: "GET",
    cache: "no-store",
  });
}

export function getSessionTitleSettings(): Promise<SessionTitleSettingsDto> {
  return requestJson(routes.sessionTitleSettings(), parseSessionTitleSettings, { method: "GET", cache: "no-store" });
}

export function patchSessionTitleSettings(patch: SessionTitleSettingsDto): Promise<SessionTitleSettingsDto> {
  return requestJson(routes.sessionTitleSettings(), parseSessionTitleSettings, json("PATCH", patch));
}

export function patchApiUsageSettings(patch: ApiUsageSettingsPatchDto): Promise<ApiUsageSettingsDto> {
  return requestJson(routes.apiUsageSettings(), parseApiUsageSettings, json("PATCH", patch));
}

export function getNetworkProxySettings(): Promise<NetworkProxySettingsDto> {
  return requestJson(routes.networkProxySettings(), parseNetworkProxySettings);
}

export function patchNetworkProxySettings(patch: NetworkProxySettingsPatchDto): Promise<NetworkProxySettingsDto> {
  return requestJson(routes.networkProxySettings(), parseNetworkProxySettings, json("PATCH", patch));
}

export function testNetworkProxy(request: NetworkProxyTestRequestDto): Promise<NetworkProxyTestResultDto> {
  return requestJson(routes.networkProxyTest(), parseNetworkProxyTestResult, json("POST", request));
}

export function restartRuntime(force: boolean): Promise<RuntimeRestartAcceptedDto> {
  return requestJson(routes.runtimeRestart(), parseRuntimeRestartAccepted, json("POST", { force }));
}

export function parseRuntimeBusyError(error: unknown): RuntimeRestartBusyDto | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const details = error.details;
  if (details === null || typeof details !== "object" || Array.isArray(details)) return null;
  const source = details as Record<string, unknown>;
  if (
    Object.keys(source).length !== 3 ||
    source.code !== "RUNTIME_BUSY" ||
    !Number.isSafeInteger(source.activeSessions) ||
    (source.activeSessions as number) < 0 ||
    typeof source.authFlowActive !== "boolean"
  ) {
    return null;
  }
  return {
    code: "RUNTIME_BUSY",
    activeSessions: source.activeSessions as number,
    authFlowActive: source.authFlowActive,
  };
}

export function listAgentResources(): Promise<AgentResourceDto[]> {
  return requestJson(routes.agentResources(), parseAgentResources);
}
export function readAgentResource(name: string): Promise<AgentResourceDto> {
  return requestJson(routes.agentResource(name), parseAgentResource);
}
export function writeAgentResource(name: string, content: string): Promise<AgentResourceDto> {
  return requestJson(routes.agentResource(name), parseAgentResource, json("PUT", { content }));
}
export function createAgentResource(name: string): Promise<AgentResourceDto> {
  return requestJson(routes.agentResources(), parseAgentResource, json("POST", { name }));
}
export function listSkillResources(signal?: AbortSignal) {
  return requestJson(routes.skillResources(), parseSkillResources, { signal });
}
export function readSkillResource(name: string, signal?: AbortSignal) {
  return requestJson(routes.skillResource(name), parseSkillResource, { signal });
}
export function writeSkillResource(name: string, content: string) {
  return requestJson(routes.skillResource(name), parseSkillResource, json("PUT", { content }));
}
export function patchSkillResource(name: string, enabled: boolean) {
  return requestJson(routes.skillResource(name), parseSkillResource, json("PATCH", { enabled }));
}
export function deleteSkillResource(name: string) {
  return requestJson(
    routes.skillResource(name),
    (value) => {
      if (
        !value ||
        typeof value !== "object" ||
        !("deleted" in value) ||
        value.deleted !== true ||
        !("name" in value) ||
        value.name !== name
      )
        throw new Error("Invalid Skill deletion response");
      return { deleted: true as const, name };
    },
    json("DELETE", {}),
  );
}

export function listModels(): Promise<ModelOption[]> {
  return requestJson(routes.models(), parseModels);
}

export interface ProviderDeletionResult {
  providerId: string;
  credentialsRemoved: boolean;
  cacheRemoved: boolean;
  warnings: string[];
}

export function deleteProvider(providerId: string): Promise<ProviderDeletionResult> {
  return requestJson(
    routes.authProvider(providerId),
    (value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Invalid API response: provider deletion");
      }
      const source = value as Record<string, unknown>;
      if (
        typeof source.providerId !== "string" ||
        typeof source.credentialsRemoved !== "boolean" ||
        typeof source.cacheRemoved !== "boolean" ||
        !Array.isArray(source.warnings) ||
        source.warnings.some((warning) => typeof warning !== "string")
      )
        throw new Error("Invalid API response: provider deletion");
      return {
        providerId: source.providerId,
        credentialsRemoved: source.credentialsRemoved,
        cacheRemoved: source.cacheRemoved,
        warnings: source.warnings as string[],
      };
    },
    { method: "DELETE" },
  );
}

export function renameSession(id: string, name: string): Promise<void> {
  return requestVoid(routes.sessionName(id), json("PUT", { name }));
}

export function deleteSession(id: string, force = false, expectedCwds?: string[]): Promise<void> {
  const request: SessionDeletionRequestDto = {
    force,
    expectedCwds: force ? expectedCwds : undefined,
  };
  return requestVoid(routes.deleteSession(id), json("DELETE", request));
}

export function parseSessionBusyError(error: unknown): SessionBusyDto | null {
  return parseHistoryOperationError(error, "SESSION_BUSY");
}

export function listDirectories(path: string): Promise<DirectoryListingDto> {
  return requestJson(routes.directories(path), parseDirectories);
}

export function listDirectoryRoots(): Promise<DirectoryEntryDto[]> {
  return requestJson(routes.directoryRoots(), parseDirectoryRoots);
}

export function createDirectory(path: string): Promise<{ path: string }> {
  return requestJson(
    routes.createDirectory(),
    (value) => {
      if (!value || typeof value !== "object" || typeof (value as { path?: unknown }).path !== "string") {
        throw new Error("Invalid API response: created directory");
      }
      return value as { path: string };
    },
    json("POST", { path }),
  );
}

export function listEntries(path: string, signal?: AbortSignal): Promise<FileEntryDto[]> {
  return requestJson(routes.entries(path), parseEntries, { signal });
}

export function replaceFileWatchDirectories(
  id: string,
  leaseId: string,
  revision: number,
  directories: readonly string[],
): Promise<void> {
  return requestVoid(routes.fileWatches(id, leaseId), json("PUT", { revision, directories }));
}

export function readFileContent(path: string): Promise<FileContentDto> {
  return requestJson(routes.file(path), parseFileContent);
}

/** URL for the MIME-correct, Range-capable raw bytes endpoint. */
export function rawFileUrl(path: string, revision?: number): string {
  return routes.rawFile(path, revision);
}

export function downloadFileUrl(path: string): string {
  return routes.downloadFile(path);
}

export function uploadFile(
  cwd: string,
  directory: string,
  file: File,
  options?: UploadOptions,
): Promise<FileUploadResultDto> {
  return requestUpload(routes.uploadFile(cwd, directory, file.name), file, parseFileUploadResult, options);
}

export function renameFile(cwd: string, path: string, name: string): Promise<FileRenameResultDto> {
  return requestJson(routes.renameFile(), parseFileRenameResult, json("POST", { cwd, path, name }));
}

export function readRawFileBytes(
  path: string,
  options: { maxBytes: number; signal?: AbortSignal },
): Promise<ArrayBuffer> {
  return requestBytes(routes.rawFile(path), options);
}

export function createSession(cwd: string): Promise<ActiveSessionDto> {
  return requestJson(routes.createSession(), parseActiveSession, json("POST", { cwd }));
}

export function openSession(path: string): Promise<ActiveSessionDto> {
  return requestJson(routes.openSession(), parseActiveSession, json("POST", { path }));
}

export function getSnapshot(id: string): Promise<SessionSnapshotDto> {
  return requestJson(routes.snapshot(id), parseSessionSnapshot);
}

export function getTranscriptPage(
  id: string,
  cursor: string,
  childId?: string,
  signal?: AbortSignal,
): Promise<TranscriptPageDto> {
  return requestJson(routes.history(id, childId, cursor), parseTranscriptPage, { signal, cache: "no-store" });
}

export function getTranscriptEntry(
  id: string,
  entryId: string,
  childId?: string,
  signal?: AbortSignal,
): Promise<TranscriptTimelineEntryDto> {
  return requestJson(routes.transcriptEntry(id, entryId, childId), parseTimelineEntry, { signal, cache: "no-store" });
}

export function getApiUsageStatistics(id: string): Promise<ApiUsageStatisticsDto> {
  return requestJson(routes.statistics(id), parseApiUsageStatistics);
}

export function getChildSnapshot(parentId: string, childId: string): Promise<ChildSessionSnapshotDto> {
  return requestJson(routes.childSnapshot(parentId, childId), parseChildSnapshot);
}

export function sendPrompt(id: string, message: string): Promise<{ handled: true } | undefined> {
  return requestJson(
    routes.messages(id),
    (value) => {
      if (!value || typeof value !== "object" || !("ok" in value) || value.ok !== true)
        throw new Error("Invalid prompt acknowledgement");
      if (!("handled" in value)) return;
      if (value.handled !== true) throw new Error("Invalid prompt disposition");
      return { handled: true as const };
    },
    json("POST", { message }),
  );
}

/** Admission only. A failed or cancelled view request never reopens/resends a prompt. */
export async function retryModelRequest(
  rootId: string,
  request: { targetSessionId: string; failureId: string },
  signal?: AbortSignal,
): Promise<LlmRetryAcceptedDto> {
  const { targetSessionId, failureId } = request;
  const accepted = await requestJson(
    routes.retry(rootId),
    (value) => {
      const accepted = parseLlmRetryAccepted(value);
      if (accepted.targetSessionId !== targetSessionId || accepted.failureId !== failureId) {
        throw new Error("Invalid API response: mismatched retry acceptance");
      }
      return accepted;
    },
    { ...json("POST", { targetSessionId, failureId }), signal },
  );
  if (!accepted) throw new ApiError(502, { error: "Invalid API response" });
  return accepted;
}

export function llmRetryConflict(
  error: unknown,
): "LLM_RETRY_STALE" | "LLM_RETRY_UNAVAILABLE" | "LLM_RETRY_BUSY" | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const details = error.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const code = (details as { code?: unknown }).code;
  return code === "LLM_RETRY_STALE" || code === "LLM_RETRY_UNAVAILABLE" || code === "LLM_RETRY_BUSY" ? code : null;
}

export function getSessionCommands(id: string): Promise<SkillCommandDto[]> {
  return requestJson(routes.commands(id), parseSkillCommands);
}

export function getSessionTree(id: string, preview = true): Promise<SessionTreeDto> {
  return requestJson(routes.tree(id, preview), parseSessionTree);
}

export function navigateSessionTree(
  id: string,
  entryId: string,
  options: TreeNavigationOptionsDto = {},
): Promise<TreeNavigationResultDto> {
  return requestJson(routes.treeNavigate(id), parseTreeNavigationResult, json("POST", { entryId, ...options }));
}

export function compactSession(id: string, customInstructions?: string): Promise<CompactionRequestResultDto> {
  return requestJson(
    routes.compact(id),
    parseCompactionRequestResult,
    json("POST", customInstructions === undefined ? {} : { customInstructions }),
  );
}

export function abortSession(id: string): Promise<void> {
  return requestVoid(routes.abort(id), { method: "POST" });
}

export function stopSession(id: string): Promise<void> {
  return requestVoid(routes.stop(id), { method: "POST" });
}

export function touchSession(id: string): Promise<void> {
  return requestVoid(routes.touch(id), { method: "POST" });
}

export function restartSession(id: string): Promise<ActiveSessionDto> {
  return requestJson(routes.restart(id), parseActiveSession, { method: "POST" });
}

export function listConfig(scope: ConfigScope, cwd?: string, path?: string): Promise<ConfigEntryDto[]> {
  return requestJson(routes.config(scope, cwd, path), parseConfigEntries);
}

export function listConfigProjects() {
  return requestJson(routes.configProjects(), parseConfigProjects);
}

export function readConfigFile(scope: ConfigScope, cwd?: string, path?: string) {
  return requestJson(routes.configFile(scope, cwd, path), parseConfigFile);
}

export function writeConfigFile(
  scope: ConfigScope,
  cwd: string | undefined,
  path: string,
  content: string,
): Promise<{
  ok: true;
  configuration?: {
    status: string;
    generation: number;
    availabilityEpoch: number;
    error: string | null;
  };
}> {
  return requestJson(
    routes.writeConfigFile(),
    (value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Invalid API response: config write");
      }
      const source = value as Record<string, unknown>;
      if (source.ok !== true) throw new Error("Invalid API response: config write");
      if (source.configuration === undefined) return { ok: true };
      if (!source.configuration || typeof source.configuration !== "object" || Array.isArray(source.configuration)) {
        throw new Error("Invalid API response: config write configuration");
      }
      const configuration = source.configuration as Record<string, unknown>;
      if (
        typeof configuration.status !== "string" ||
        typeof configuration.generation !== "number" ||
        typeof configuration.availabilityEpoch !== "number" ||
        (configuration.error !== null && typeof configuration.error !== "string")
      )
        throw new Error("Invalid API response: config write configuration");
      return {
        ok: true,
        configuration: {
          status: configuration.status,
          generation: configuration.generation,
          availabilityEpoch: configuration.availabilityEpoch,
          error: configuration.error,
        },
      };
    },
    json("PUT", { scope, cwd, path, content }),
  );
}

export function createConfigDirectory(scope: ConfigScope, cwd: string | undefined, path: string): Promise<void> {
  return requestVoid(routes.createConfigDirectory(), json("POST", { scope, cwd, path }));
}

export function connectSessionEvents(id: string, handlers: SessionEventHandlers): () => void {
  return connectEventStream(routes.events(id), handlers);
}

export interface ConfigurationEventHandlers {
  onEvent: (event: PublicConfigurationEvent) => void;
  onError: () => void;
}

export function connectConfigurationEvents(handlers: ConfigurationEventHandlers): () => void {
  return connectEventStream(routes.configurationEvents(), {
    onEvent: (value) => {
      try {
        handlers.onEvent(parseConfigurationEvent(value));
      } catch {
        handlers.onError();
      }
    },
    onError: handlers.onError,
  });
}

export function replaceConfigurationProjectWatches(
  leaseId: string,
  request: ProjectWatchReplacement,
): Promise<ProjectWatchReplacementResult> {
  return requestJson(
    routes.configurationProjectWatches(leaseId),
    parseProjectWatchReplacementResult,
    json("PUT", request),
  );
}

export function refreshConfigurationResources(
  request: ConfigurationRefreshRequest = {},
): Promise<ConfigurationRefreshResult> {
  return requestJson(routes.configurationRefresh(), parseConfigurationRefreshResult, json("POST", request));
}

// ---- Provider auth (ADR-065) ---------------------------------------------

export function listAuthProviders(): Promise<AuthProviderInfoDto[]> {
  return requestJson(routes.authProviders(), parseAuthProviderList);
}

export function startAuthFlow(req: { providerId: string; type: "api_key" | "oauth" }): Promise<{ flowId: string }> {
  return requestJson(routes.authLogin(), parseAuthLoginResponse, json("POST", req));
}

export function respondAuthFlow(flowId: string, value: string): Promise<void> {
  return requestVoid(routes.authFlowRespond(flowId), json("POST", { value }));
}

export function cancelAuthFlow(flowId: string): Promise<void> {
  return requestVoid(routes.authFlowCancel(flowId), { method: "POST" });
}

export function logoutProvider(providerId: string): Promise<void> {
  return requestVoid(routes.authLogout(), json("POST", { providerId }));
}

export function authFlowEventSource(flowId: string, handlers: AuthFlowHandlers): () => void {
  return connectAuthFlow(flowId, handlers);
}
export { getSessionDeliverables } from "./api/session-deliverables";
