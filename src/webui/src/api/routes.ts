import type { ConfigScope } from "../../../web/contracts";

const API_ROOT = "/api";

const session = (id: string) => `${API_ROOT}/sessions/${encodeURIComponent(id)}`;

export const routes = {
  status: () => `${API_ROOT}/status`,
  workspaces: () => `${API_ROOT}/workspaces`,
  workspace: (action: "validate" | "rename" | "relocate") => `${API_ROOT}/workspaces/${action}`,
  updateCheck: () => `${API_ROOT}/update-check`,
  update: () => `${API_ROOT}/update`,
  updateAction: () => `${API_ROOT}/update/action`,
  updateEvents: () => `${API_ROOT}/update/events`,
  agents: (cwd?: string) => {
    const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
    return `${API_ROOT}/agents${query}`;
  },
  agentConfiguration: (name: string) => `${API_ROOT}/agents/${encodeURIComponent(name)}`,
  agentResources: () => `${API_ROOT}/agent-resources`,
  agentResource: (name: string) => `${API_ROOT}/agent-resources/${encodeURIComponent(name)}`,
  skillResources: () => `${API_ROOT}/skill-resources`,
  skillMarket: (q: string, view: string) => `${API_ROOT}/skill-marketplace?${new URLSearchParams({ q, view })}`,
  skillMarketDetail: (id: string) => `${API_ROOT}/skill-marketplace/detail?${new URLSearchParams({ id })}`,
  skillMarketDescription: (id: string) => `${API_ROOT}/skill-marketplace/description?${new URLSearchParams({ id })}`,
  skillMarketInstall: () => `${API_ROOT}/skill-marketplace/install`,
  skillResource: (name: string) => `${API_ROOT}/skill-resources/${encodeURIComponent(name)}`,
  models: () => `${API_ROOT}/models`,
  configurationEvents: () => `${API_ROOT}/config/events`,
  configurationProjectWatches: (leaseId: string) => `${API_ROOT}/config/project-watches/${encodeURIComponent(leaseId)}`,
  configurationRefresh: () => `${API_ROOT}/config/refresh`,
  compactionSettings: () => `${API_ROOT}/settings/compaction`,
  providerTimeoutSettings: () => `${API_ROOT}/settings/provider-timeout`,
  apiUsageSettings: () => `${API_ROOT}/settings/api-usage`,
  sessionTitleSettings: () => `${API_ROOT}/settings/session-title`,
  networkProxySettings: () => `${API_ROOT}/settings/network-proxy`,
  networkProxyTest: () => `${API_ROOT}/settings/network-proxy/test`,
  runtimeRestart: () => `${API_ROOT}/runtime/restart`,
  sessionName: (id: string) => `${session(id)}/name`,
  deleteSession: session,
  directoryRoots: () => `${API_ROOT}/directories/roots`,
  directories: (path: string) => `${API_ROOT}/directories?${new URLSearchParams({ path }).toString()}`,
  createDirectory: () => `${API_ROOT}/directories`,
  entries: (path: string) => `${API_ROOT}/entries?${new URLSearchParams({ path }).toString()}`,
  file: (path: string) => `${API_ROOT}/file?${new URLSearchParams({ path }).toString()}`,
  rawFile: (path: string, revision?: number) => {
    const query = new URLSearchParams({ path });
    if (revision !== undefined) query.set("revision", String(revision));
    return `${API_ROOT}/file/raw?${query.toString()}`;
  },
  downloadFile: (path: string) => `${API_ROOT}/file/raw?${new URLSearchParams({ path, download: "1" }).toString()}`,
  uploadFile: (cwd: string, directory: string, name: string) =>
    `${API_ROOT}/file/upload?${new URLSearchParams({ cwd, directory, name }).toString()}`,
  renameFile: () => `${API_ROOT}/file/rename`,
  createSession: () => `${API_ROOT}/sessions`,
  openSession: () => `${API_ROOT}/sessions/open`,
  snapshot: (id: string) => `${session(id)}/snapshot`,
  deliverables: (id: string) => `${session(id)}/deliverables`,
  background: (id: string) => `${session(id)}/background`,
  backgroundOutput: (id: string, taskId: string, cursor?: number, limit = 65536) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor !== undefined) query.set("cursor", String(cursor));
    return `${session(id)}/background/${encodeURIComponent(taskId)}/output?${query}`;
  },
  backgroundOutputWatches: (id: string, leaseId: string) =>
    `${session(id)}/background-output-watches/${encodeURIComponent(leaseId)}`,
  cancelBackgroundTask: (id: string, taskId: string) =>
    `${session(id)}/background/${encodeURIComponent(taskId)}/cancel`,
  fileReferences: (id: string) => `${session(id)}/file-references/resolve`,
  history: (id: string, childId?: string, cursor?: string) =>
    `${session(id)}${childId === undefined ? "" : `/subagents/${encodeURIComponent(childId)}`}/history${cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`}`,
  transcriptEntry: (id: string, entryId: string, childId?: string) =>
    `${session(id)}${childId === undefined ? "" : `/subagents/${encodeURIComponent(childId)}`}/history/${encodeURIComponent(entryId)}`,
  statistics: (id: string) => `${session(id)}/statistics`,
  context: (id: string) => `${session(id)}/context`,
  contextEdit: (id: string, operation: "preview" | "apply") => `${session(id)}/context/${operation}`,
  contextItem: (id: string, revision: string, itemId: string, view: "original" | "current", offset: number) =>
    `${session(id)}/context/item?${new URLSearchParams({ revision, itemId, view, offset: String(offset) })}`,
  childSnapshot: (parentId: string, childId: string) =>
    `${session(parentId)}/subagents/${encodeURIComponent(childId)}/snapshot`,
  messages: (id: string) => `${session(id)}/messages`,
  retry: (id: string) => `${session(id)}/retry`,
  commands: (id: string) => `${session(id)}/commands`,
  tree: (id: string, preview = true) => `${session(id)}/tree${preview ? "?preview=1" : ""}`,
  treeNavigate: (id: string) => `${session(id)}/tree/navigate`,
  compact: (id: string) => `${session(id)}/compact`,
  abort: (id: string) => `${session(id)}/abort`,
  stop: (id: string) => `${session(id)}/stop`,
  touch: (id: string) => `${session(id)}/touch`,
  restart: (id: string) => `${session(id)}/restart`,
  events: (id: string) => `${session(id)}/events`,
  fileWatches: (id: string, leaseId: string) => `${session(id)}/file-watches/${encodeURIComponent(leaseId)}`,
  config: (scope: ConfigScope, cwd?: string, path?: string) => {
    const params = new URLSearchParams({ scope });
    if (cwd) params.set("cwd", cwd);
    if (path) params.set("path", path);
    return `${API_ROOT}/config?${params.toString()}`;
  },
  configProjects: () => `${API_ROOT}/config/projects`,
  configFile: (scope: ConfigScope, cwd?: string, path?: string) => {
    const params = new URLSearchParams({ scope });
    if (cwd) params.set("cwd", cwd);
    if (path) params.set("path", path);
    return `${API_ROOT}/config/file?${params.toString()}`;
  },
  writeConfigFile: () => `${API_ROOT}/config/file`,
  createConfigDirectory: () => `${API_ROOT}/config/directory`,
  authProviders: () => `${API_ROOT}/auth/providers`,
  authProvider: (providerId: string) => `${API_ROOT}/auth/providers/${encodeURIComponent(providerId)}`,
  authLogin: () => `${API_ROOT}/auth/login`,
  authFlowEvents: (flowId: string) => `${API_ROOT}/auth/flows/${encodeURIComponent(flowId)}/events`,
  authFlowRespond: (flowId: string) => `${API_ROOT}/auth/flows/${encodeURIComponent(flowId)}/respond`,
  authFlowCancel: (flowId: string) => `${API_ROOT}/auth/flows/${encodeURIComponent(flowId)}/cancel`,
  authLogout: () => `${API_ROOT}/auth/logout`,
};
