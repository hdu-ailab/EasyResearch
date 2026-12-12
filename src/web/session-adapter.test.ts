import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importPi } from "../runtime/pi-import";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionFactory, SessionTreeNode } from "@earendil-works/pi-coding-agent";
import { createAgentDefinitionExtension } from "../extensions/agent-definition";
import type { AgentRuntimeBinding } from "../runtime/agent-runtime-binding";
import type {
  AgentSessionNetworkRouter,
  SearchProxyConfiguration,
} from "../runtime/network-routing";
import { excludedLocalShellTools } from "../runtime/platform-tools";
import type { AgentConfig } from "../subagent/agents";
import { SubagentCoordinator, type CoordinatorSessionManager } from "../subagent/coordinator";
import { SubagentSupervisor, type SupervisableAgentSession } from "../subagent/supervisor";
import {
  ConfigurationUnavailableError,
  type LiveConfiguration,
} from "../runtime/live-configuration";
import {
  createPiAgentSessionCreator,
  type ManagedAgentSession,
  PiSessionFactory,
  type InProcessAgentSession,
  type StartSessionOptions,
  type SteerPromptOptions,
} from "./session-adapter";
import { ManualCompactionController } from "./manual-compaction";
import { SessionStatsNotifier } from "./session-stats";

const model = {
  provider: "openai",
  id: "gpt-test",
  reasoning: true,
  contextWindow: 128_000,
} as InProcessAgentSession["model"];

function modelReadiness(selected: InProcessAgentSession["model"] = model) {
  return {
    getAvailableSnapshot: () => selected ? [selected] : [],
    getProvider: (provider: string) => selected?.provider === provider ? { id: provider } : undefined,
    getProviderAuthStatus: (provider: string) => ({ configured: selected?.provider === provider }),
  };
}

class FakeAgentSession implements InProcessAgentSession {
  agent: InProcessAgentSession["agent"] = {
    steeringMode: "one-at-a-time",
    state: { model },
  };
  sessionFile = "/agent/sessions/--project--/session.jsonl";
  sessionId = "session-1";
  sessionName = "Paper";
  isStreaming = false;
  isIdle = true;
  isCompacting = false;
  retryAttempt = 0;
  thinkingLevel: InProcessAgentSession["thinkingLevel"] = "medium";
  model = model;
  messages: AgentMessage[] = [];
  promptTemplates = [{ name: "review", description: "Review", source: "prompt" as const }];
  promptCalls: string[] = [];
  promptError: Error | null = null;
  /** Override for simulating a run that settles later than preflight. */
  promptImpl: ((message: string, options?: SteerPromptOptions) => Promise<void>) | null = null;
  abortCalls = 0;
  abortImpl: () => Promise<void> = async () => {};
  compactCalls: Array<string | undefined> = [];
  compactImpl: () => Promise<void> = async () => {};
  abortCompactionCalls = 0;
  abortBranchSummaryCalls = 0;
  shutdownCalls = 0;
  shutdownImpl: () => Promise<void> = async () => {};
  disposeCalls = 0;
  disposeImpl: () => void = () => {};
  unsubscribeCalls = 0;
  unsubscribeImpl: () => void = () => {};
  subscribeError: Error | null = null;
  clearQueueCalls = 0;
  clearQueueImpl: () => void = () => {};
  steeringMessages: string[] = [];
  thinkingCalls: string[] = [];
  modelCalls: unknown[] = [];
  navigateTreeCalls: string[] = [];
  navigateTreeOptions: Array<Record<string, unknown> | undefined> = [];
  treeFilterMode = "no-tools";
  branchSummarySkipPrompt = true;
  listeners = new Set<(event: unknown) => void>();
  bindCalls: unknown[] = [];
  baseSystemPrompt: string[] = [];
  wakeSystemPrompts: string[][] = [];
  skills = [{ name: "arxiv", description: "arXiv" }];
  contextUsage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  entries: unknown[] = [];

  modelRuntime = {
    getModel: (provider: string, id: string) =>
      provider === "anthropic" && id === "claude-test"
        ? ({ provider, id } as InProcessAgentSession["model"])
        : undefined,
    getAvailableSnapshot: () => this.model ? [this.model] : [],
    getProvider: (provider: string) => ({ id: provider }),
    getProviderAuthStatus: () => ({ configured: true }),
  };

  resourceLoader = {
    getSkills: () => ({
      skills: this.skills,
      diagnostics: [],
    }),
  };

  extensionRunner = {
    emit: async () => { this.shutdownCalls += 1; await this.shutdownImpl(); },
    getRegisteredCommands: () => [
      { invocationName: "clear", description: "Clear", source: "extension" as const },
      { invocationName: "web-tree", description: "Internal tree navigation", source: "extension" as const },
    ],
  };

  sessionManager = {
    getTree: () => [] as SessionTreeNode[],
    getLeafId: () => "leaf-1",
    getEntry: (id: string) => this.entries.find((entry) => (entry as {id?:string})?.id === id),
    getEntries: () => this.entries,
    getBranch: () => this.entries,
  };

  settingsManager = {
    getTreeFilterMode: () => this.treeFilterMode,
    getBranchSummarySkipPrompt: () => this.branchSummarySkipPrompt,
  };

  getSessionStats() {
    return { contextUsage: this.contextUsage };
  }

  subscribe(listener: (event: unknown) => void): () => void {
    if (this.subscribeError) throw this.subscribeError;
    this.listeners.add(listener);
    return () => {
      this.unsubscribeCalls += 1;
      this.unsubscribeImpl();
      this.listeners.delete(listener);
    };
  }

  async prompt(message: string, options?: SteerPromptOptions): Promise<void> {
    if (this.promptImpl) return this.promptImpl(message, options);
    this.promptCalls.push(
      options?.streamingBehavior === "steer" ? `${message} (steer)` : message,
    );
    if (this.promptError) {
      throw this.promptError;
    }
    options?.preflightResult?.(this.isStreaming ? "queued" : "started");
  }

  async abort(): Promise<void> {
    this.abortCalls += 1;
    await this.abortImpl();
    this.isStreaming = false;
  }

  async compact(customInstructions?: string): Promise<void> {
    this.compactCalls.push(customInstructions);
    await this.abort();
    this.isCompacting = true;
    try {
      await this.compactImpl();
    } finally {
      this.isCompacting = false;
    }
  }

  abortCompaction(): void {
    this.abortCompactionCalls += 1;
  }

  abortBranchSummary(): void {
    this.abortBranchSummaryCalls += 1;
  }

  async bindExtensions(bindings: unknown): Promise<void> {
    this.bindCalls.push(bindings);
  }

  async waitForIdle(): Promise<void> {}

  async reload(): Promise<void> {}

  async sendCustomMessage(
    _message: { customType: string; content: string; display: boolean; details?: unknown },
    options: { deliverAs: "steer"; triggerTurn: boolean },
  ): Promise<void> {
    if (options.triggerTurn) this.wakeSystemPrompts.push([...this.baseSystemPrompt]);
  }

  async setModel(next: NonNullable<InProcessAgentSession["model"]>): Promise<void> {
    this.modelCalls.push(next);
    this.model = next;
  }

  setThinkingLevel(level: InProcessAgentSession["thinkingLevel"]): void {
    this.thinkingCalls.push(level);
    this.thinkingLevel = level;
  }

  setSessionName(name: string): void {
    this.sessionName = name;
  }

  async navigateTree(entryId: string, options?: Record<string, unknown>): Promise<{ cancelled: boolean; editorText?: string }> {
    this.navigateTreeCalls.push(entryId);
    this.navigateTreeOptions.push(options);
    return { cancelled: false, editorText: "restored prompt" };
  }

  getSteeringMessages(): readonly string[] {
    return this.steeringMessages;
  }

  clearQueue(): { steering: string[]; followUp: string[] } {
    this.clearQueueCalls += 1;
    this.clearQueueImpl();
    this.steeringMessages = [];
    return { steering: [], followUp: [] };
  }

  dispose(): void {
    this.disposeCalls += 1;
    this.disposeImpl();
  }
}

interface ManagedHarness {
  session: FakeAgentSession;
  binding: AgentRuntimeBinding;
  compaction: ManualCompactionController;
  stats: SessionStatsNotifier;
  coordinator: {
    label: string;
    beginCancellation(): void;
    finishCancellation(): void;
    beginClosing(): void;
    subscribe(listener: (event: unknown) => void): () => void;
    emit(event: unknown): void;
  };
  supervisor: {
    label: string;
    attach: SubagentSupervisor["attach"];
    acquirePromptAdmission(): Promise<() => void>;
    cancelAll(reason: string): Promise<void>;
    abortAll(reason: string): Promise<void>;
    flushNotifications(options?: { triggerTurn?: boolean }): Promise<void>;
    waitForQuiescence(): Promise<void>;
    isQuiescent(): boolean;
    subscribeActivity(listener: (active: boolean) => void): () => void;
    emitActivity(active: boolean): void;
    dispose(): Promise<void>;
  };
}

interface ManagedOverrides {
  coordinator?: {
    beginCancellation?: () => void;
    finishCancellation?: () => void;
    beginClosing?: () => void;
  };
  supervisor?: {
    cancelAll?: (reason: string) => Promise<void>;
    abortAll?: (reason: string) => Promise<void>;
    flushNotifications?: (options?: { triggerTurn?: boolean }) => Promise<void>;
    waitForQuiescence?: () => Promise<void>;
    isQuiescent?: () => boolean;
    dispose?: () => Promise<void>;
  };
}

function managed(
  session: FakeAgentSession,
  label = session.sessionId,
  overrides: ManagedOverrides = {},
  binding = new FakeRuntimeBinding(),
): ManagedHarness & ManagedAgentSession {
  const coordinatorListeners = new Set<(event: unknown) => void>();
  const activityListeners = new Set<(active: boolean) => void>();
  const compaction = new ManualCompactionController();
  compaction.attach(session);
  const stats = new SessionStatsNotifier();
  const harness: ManagedHarness = {
    session,
    compaction,
    stats,
    coordinator: {
      label,
      beginCancellation: overrides.coordinator?.beginCancellation ?? (() => {}),
      finishCancellation: overrides.coordinator?.finishCancellation ?? (() => {}),
      beginClosing: overrides.coordinator?.beginClosing ?? (() => {}),
      subscribe(listener) {
        coordinatorListeners.add(listener);
        return () => coordinatorListeners.delete(listener);
      },
      emit(event) {
        for (const listener of coordinatorListeners) listener(event);
      },
    },
    supervisor: {
      label,
      attach() {},
      acquirePromptAdmission: async () => () => {},
      cancelAll: overrides.supervisor?.cancelAll ?? (async () => {}),
      abortAll: overrides.supervisor?.abortAll ?? (async () => {}),
      flushNotifications: overrides.supervisor?.flushNotifications ?? (async () => {}),
      waitForQuiescence: overrides.supervisor?.waitForQuiescence ?? (async () => {}),
      isQuiescent: overrides.supervisor?.isQuiescent ?? (() => true),
      subscribeActivity(listener) {
        activityListeners.add(listener);
        return () => activityListeners.delete(listener);
      },
      emitActivity(active) {
        for (const listener of activityListeners) listener(active);
      },
      dispose: overrides.supervisor?.dispose ?? (async () => {}),
    },
    binding: binding as unknown as AgentRuntimeBinding,
  };
  return harness as unknown as ManagedHarness & ManagedAgentSession;
}

class FakeRuntimeBinding {
  ensureCalls = 0;
  disposeCalls = 0;
  ensureImpl: (() => Promise<void>) | undefined;
  disposeImpl: (() => Promise<void>) | undefined;
  policy = { triggerPercent: 70, enabled: true };

  async close(): Promise<void> {}

  compactionPolicy() {
    return { ...this.policy };
  }

  async ensureCurrent(): Promise<void> {
    this.ensureCalls += 1;
    await this.ensureImpl?.();
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1;
    await this.disposeImpl?.();
  }
}

function created(session: InProcessAgentSession, binding = new FakeRuntimeBinding()) {
  return managed(session as FakeAgentSession, session.sessionId, {}, binding);
}

describe("PiSessionFactory", () => {
  it("can capture the selected delivery leaf during terminal cleanup after normal session admission has closed", async () => {
    const session = new FakeAgentSession();
    const note = "## Deliverables\n- [Paper](paper.pdf)";
    session.entries = [{id:"leaf-1",parentId:null,type:"message",message:{role:"assistant",stopReason:"stop",content:note}}];
    const adapter = new PiSessionFactory(async () => managed(session)).create({cwd:"/project"});
    await adapter.start();
    let captured: string[] | undefined;
    await adapter.stop((read) => { captured = read().replies; });
    expect(captured).toEqual([note]);
  });
  it("keeps restart and shell harness notices out of live transcript events", async () => {
    const session = new FakeAgentSession();
    const adapter = new PiSessionFactory(async () => managed(session)).create({ cwd: "/project" });
    await adapter.start();
    const events: unknown[] = [];
    adapter.onEvent((event) => events.push(event));
    for (const customType of ["easyresearch:restart", "easyresearch:background-result"]) {
      const message = { role: "custom", customType, display: false, content: "private harness notice", timestamp: 1 };
      for (const listener of session.listeners) {
        listener({ type: "message_start", message });
        listener({ type: "message_end", message });
        listener({ type: "entry_appended", entry: { type: "custom_message", id: customType, ...message } });
      }
    }
    expect(events).toEqual([]);
    await adapter.stop();
  });
  it("interrupts the root without cancelling its independently owned background tree", async () => {
    const session = new FakeAgentSession();
    session.isStreaming = true;
    let childRunning = true;
    const harness = managed(session, "root", {
      supervisor: {
        isQuiescent: () => !childRunning,
        cancelAll: async () => { childRunning = false; },
        abortAll: async () => { childRunning = false; },
      },
    });
    const adapter = new PiSessionFactory(async () => harness).create({ cwd: "/project" });
    await adapter.start();
    await adapter.abort();
    expect(session.isStreaming).toBe(false);
    expect(childRunning).toBe(true);
    expect(adapter.hasBackgroundWork()).toBe(true);
    await adapter.stop();
    expect(childRunning).toBe(false);
  });

  it("still aborts the root when branch-summary cancellation fails", async () => {
    const session = new FakeAgentSession();
    session.abortBranchSummary = () => { throw new Error("branch abort failed"); };
    const adapter = new PiSessionFactory(async () => managed(session)).create({ cwd: "/project" });
    await adapter.start();

    await expect(adapter.abort()).rejects.toThrow("Session stop could not abort active work");
    expect(session.abortCalls).toBe(1);
    session.abortBranchSummary = () => {};
    await adapter.stop();
  });

  it("retains a failed shutdown owner and never repeats shutdown after successful delivery", async () => {
    const session = new FakeAgentSession();
    session.shutdownImpl = async () => {
      if (session.shutdownCalls === 1) throw new Error("shutdown failed");
    };
    session.disposeImpl = () => {
      if (session.disposeCalls === 1) throw new Error("dispose failed");
    };
    const adapter = new PiSessionFactory(async () => managed(session)).create({ cwd: "/project" });
    await adapter.start();

    await expect(adapter.stop()).rejects.toThrow("shutdown failed");
    expect(session.disposeCalls).toBe(0);
    await expect(adapter.stop()).rejects.toThrow("dispose failed");
    await adapter.stop();
    expect(session.shutdownCalls).toBe(2);
    expect(session.disposeCalls).toBe(2);
  });

  it("reports startup and recovery work until the managed runtime settles", async () => {
    const session = new FakeAgentSession();
    let releaseStart!: (runtime: ManagedHarness & ManagedAgentSession) => void;
    const startGate = new Promise<ManagedHarness & ManagedAgentSession>((resolve) => {
      releaseStart = resolve;
    });
    const factory = new PiSessionFactory(async () => startGate);
    const adapter = factory.create({ cwd: "/project" });

    expect(adapter.hasBackgroundWork()).toBe(false);
    const starting = adapter.start();
    expect(adapter.hasBackgroundWork()).toBe(true);
    releaseStart(managed(session));
    await starting;

    expect(adapter.hasBackgroundWork()).toBe(false);
  });

  it("releases startup background ownership after creation fails", async () => {
    const failure = new Error("recovery failed");
    let rejectStart!: (error: Error) => void;
    const startGate = new Promise<ManagedAgentSession>((_resolve, reject) => {
      rejectStart = reject;
    });
    const factory = new PiSessionFactory(async () => startGate);
    const adapter = factory.create({ cwd: "/project" });

    const starting = adapter.start();
    expect(adapter.hasBackgroundWork()).toBe(true);
    rejectStart(failure);
    await expect(starting).rejects.toBe(failure);

    expect(adapter.hasBackgroundWork()).toBe(false);
  });

  it("creates an in-process session with the exact launch options", async () => {
    const created: StartSessionOptions[] = [];
    const session = new FakeAgentSession();
    const factory = new PiSessionFactory(async (options) => {
      created.push(options);
      return managed(session);
    });
    const adapter = factory.create({
      cwd: "/project",
      sessionPath: "/agent/sessions/old.jsonl",
      thinking: "high",
    });

    await adapter.start();

    expect(created).toEqual([
      {
        cwd: "/project",
        sessionPath: "/agent/sessions/old.jsonl",
        thinking: "high",
      },
    ]);
    await expect(adapter.getState()).resolves.toMatchObject({
      sessionId: "session-1",
      sessionFile: session.sessionFile,
      sessionName: "Paper",
      isStreaming: false,
      thinkingLevel: "medium",
      model,
    });
  });

  it("publishes supervisor activity edges through the session event stream", async () => {
    const session = new FakeAgentSession();
    const runtime = managed(session);
    const adapter = new PiSessionFactory(async () => runtime).create({ cwd: "/project" });
    const events: unknown[] = [];
    adapter.onEvent((event) => events.push(event));
    await adapter.start();

    runtime.supervisor.emitActivity(true);
    runtime.supervisor.emitActivity(false);

    expect(events).toEqual([
      { type: "session_activity_changed", active: true },
      { type: "session_activity_changed", active: false },
    ]);
  });

  it("uses direct AgentSession methods and event subscription", async () => {
    const session = new FakeAgentSession();
    const factory = new PiSessionFactory(async () => created(session));
    const adapter = factory.create({ cwd: "/project" });
    const events: unknown[] = [];
    adapter.onEvent((event) => events.push(event));
    await adapter.start();

    await adapter.prompt("hello");
    await adapter.setModel("anthropic", "claude-test");
    await adapter.setThinkingLevel("high");
    session.listeners.forEach((listener) => listener({ type: "agent_start" }));

    expect(session.promptCalls).toEqual(["hello (steer)"]);
    expect(session.modelCalls).toEqual([{ provider: "anthropic", id: "claude-test" }]);
    expect(session.thinkingCalls).toEqual(["high"]);
    expect(events).toContainEqual({ type: "agent_start" });
    await expect(adapter.getTree()).resolves.toEqual({
      tree: [],
      leafId: "leaf-1",
      filterMode: "no-tools",
      skipBranchSummaryPrompt: true,
    });
    await expect(adapter.getCommands()).resolves.toEqual([
      { name: "name", description: "Rename the current session", source: "extension" },
      { name: "history", description: "Browse the current session tree", source: "extension" },
      { name: "compact", description: "Compact the current session context", source: "extension" },
      { name: "statistics", description: "Show API usage statistics", source: "extension" },
      { name: "context", description: "Inspect and edit the current model context", source: "extension" },
      { name: "settings", description: "Open settings", source: "extension" },
      { name: "clear", description: "Clear", source: "extension" },
      { name: "review", description: "Review", source: "prompt" },
      { name: "skill:arxiv", description: "arXiv", source: "skill" },
    ]);
  });

  it("projects only increasing root runtime generations through adapter events and state", async () => {
    const session = new FakeAgentSession();
    let apply!: (generation: number) => void;
    const creator = async (
      _options: StartSessionOptions,
      onApplied?: (generation: number) => void,
    ): Promise<ManagedAgentSession> => {
      apply = onApplied ?? (() => {});
      apply(2);
      apply(2);
      apply(1);
      return created(session);
    };
    const adapter = new PiSessionFactory(creator).create({ cwd: "/project" });
    const events: unknown[] = [];
    adapter.onEvent((event) => events.push(event));

    await adapter.start();

    expect(adapter.getRuntimeConfigurationGeneration()).toBe(2);
    expect(events).toEqual([{ type: "runtime_configuration_applied", generation: 2 }]);

    apply(3);
    apply(3);
    apply(2);

    expect(adapter.getRuntimeConfigurationGeneration()).toBe(3);
    expect(events).toEqual([
      { type: "runtime_configuration_applied", generation: 2 },
      { type: "runtime_configuration_applied", generation: 3 },
    ]);
  });

  it("isolates generation observers and snapshots listener removal during ordered fan-out", async () => {
    const session = new FakeAgentSession();
    let apply!: (generation: number) => void;
    const creator = async (
      _options: StartSessionOptions,
      onApplied?: (generation: number) => void,
    ): Promise<ManagedAgentSession> => {
      apply = onApplied ?? (() => {});
      apply(2);
      return created(session);
    };
    const adapter = new PiSessionFactory(creator).create({ cwd: "/project" });
    let throwingCalls = 0;
    adapter.onEvent(() => {
      throwingCalls += 1;
      throw new Error("observer failed");
    });
    const received: string[] = [];
    let removeThird = () => {};
    adapter.onEvent((event) => {
      const generation = (event as { generation: number }).generation;
      received.push(`second:${generation}`);
      removeThird();
    });
    removeThird = adapter.onEvent((event) => {
      received.push(`third:${(event as { generation: number }).generation}`);
    });

    await expect(adapter.start()).resolves.toBeUndefined();

    expect(adapter.getRuntimeConfigurationGeneration()).toBe(2);
    expect(received).toEqual(["second:2", "third:2"]);

    expect(() => {
      apply(2);
      apply(1);
      apply(3);
    }).not.toThrow();

    expect(adapter.getRuntimeConfigurationGeneration()).toBe(3);
    expect(throwingCalls).toBe(2);
    expect(received).toEqual(["second:2", "third:2", "second:3"]);
  });

  it("forwards native context usage when the runtime stats signal changes", async () => {
    const session = new FakeAgentSession();
    session.contextUsage = { tokens: null, contextWindow: 128_000, percent: null };
    const runtime = created(session);
    const adapter = new PiSessionFactory(async () => runtime).create({ cwd: "/project" });
    const events: unknown[] = [];
    adapter.onEvent((event) => events.push(event));
    await adapter.start();

    runtime.stats.notify();

    expect(events).toContainEqual({
      type: "session_stats_changed",
      contextUsage: { tokens: null, contextWindow: 128_000, percent: null },
      compactionPolicy: { triggerPercent: 70, enabled: true },
    });
  });

  it("projects current message estimates consistently for snapshots and stats until native usage returns", async () => {
    const session = new FakeAgentSession();
    const first: AgentMessage = { role: "user", content: "first", timestamp: 1 };
    const second: AgentMessage = { role: "user", content: "second", timestamp: 2 };
    session.messages = [first, second];
    session.contextUsage = { tokens: null, contextWindow: 100, percent: null };
    const runtime = created(session);
    const adapter = new PiSessionFactory(async () => runtime, (message) => message === first ? 20 : 5)
      .create({ cwd: "/project" });
    const events: unknown[] = [];
    adapter.onEvent((event) => events.push(event));
    await adapter.start();
    try {
      expect(adapter.getContextUsage()).toEqual({ tokens: 25, contextWindow: 100, percent: 25, estimated: true });
      runtime.stats.notify();
      expect(events.at(-1)).toMatchObject({ type: "session_stats_changed", contextUsage: adapter.getContextUsage() });
      expect(session.contextUsage).toEqual({ tokens: null, contextWindow: 100, percent: null });

      session.messages = [second];
      session.contextUsage = { tokens: null, contextWindow: 200, percent: null };
      runtime.stats.notify();
      expect(adapter.getContextUsage()).toEqual({ tokens: 5, contextWindow: 200, percent: 2.5, estimated: true });
      expect(events.at(-1)).toMatchObject({ contextUsage: adapter.getContextUsage() });

      session.messages = [];
      expect(adapter.getContextUsage()).toEqual({ tokens: 0, contextWindow: 200, percent: 0, estimated: true });
      session.contextUsage = { tokens: 40, contextWindow: 200, percent: 20 };
      runtime.stats.notify();
      expect(adapter.getContextUsage()).toEqual(session.contextUsage);
      expect(events.at(-1)).toMatchObject({ contextUsage: session.contextUsage });
      expect((events.at(-1) as { contextUsage: object }).contextUsage).not.toHaveProperty("estimated");
      expect(session.promptCalls).toEqual([]);
    } finally { await adapter.stop(); }
  });

  it.each(["throw", -1, NaN, Infinity, Number.MAX_SAFE_INTEGER] as const)("keeps native unknown when estimation is unusable (%s)", async (value) => {
    const session = new FakeAgentSession();
    session.contextUsage = { tokens: null, contextWindow: 100, percent: null };
    session.messages = [{ role: "user", content: "one", timestamp: 1 }, { role: "user", content: "two", timestamp: 2 }];
    const runtime = created(session);
    const adapter = new PiSessionFactory(async () => runtime, () => {
      if (value === "throw") throw new Error("estimation unavailable");
      return value;
    }).create({ cwd: "/project" });
    const events: unknown[] = [];
    adapter.onEvent((event) => events.push(event));
    await adapter.start();
    try {
      expect(adapter.getContextUsage()).toEqual(session.contextUsage);
      runtime.stats.notify();
      expect(events.at(-1)).toMatchObject({ contextUsage: session.contextUsage });
      session.contextUsage = undefined;
      expect(adapter.getContextUsage()).toBeUndefined();
    } finally { await adapter.stop(); }
  });

  it("tracks native compaction events as background work and visible state", async () => {
    const session = new FakeAgentSession();
    const adapter = new PiSessionFactory(async () => created(session)).create({ cwd: "/project" });
    const events: unknown[] = [];
    adapter.onEvent((event) => events.push(event));
    await adapter.start();

    session.isCompacting = true;
    session.listeners.forEach((listener) => listener({ type: "compaction_start", reason: "threshold" }));
    expect(adapter.hasBackgroundWork()).toBe(true);
    expect(events).toContainEqual({ type: "compaction_state_changed", state: "running" });

    session.isCompacting = false;
    session.listeners.forEach((listener) => listener({ type: "compaction_end", reason: "threshold", aborted: false }));
    expect(adapter.hasBackgroundWork()).toBe(false);
    expect(events).toContainEqual({ type: "compaction_state_changed", state: "idle" });
  });

  it("reserves built-in action names and keeps colliding Skills explicitly addressable", async () => {
    const session = new FakeAgentSession();
    session.skills = [
      { name: "name", description: "Name Skill" },
      { name: "history", description: "History Skill" },
      { name: "compact", description: "Compact Skill" },
    ];
    const adapter = new PiSessionFactory(async () => created(session)).create({ cwd: "/project" });
    await adapter.start();

    const commands = await adapter.getCommands();

    expect(commands.filter((command) => command.source !== "skill").slice(0, 3).map((command) => command.name))
      .toEqual(["name", "history", "compact"]);
    expect(commands.filter((command) => command.source === "skill"))
      .toEqual([
        { name: "skill:name", description: "Name Skill", source: "skill", requiresPrefix: true },
        { name: "skill:history", description: "History Skill", source: "skill", requiresPrefix: true },
        { name: "skill:compact", description: "Compact Skill", source: "skill", requiresPrefix: true },
      ]);
  });

  it.each(["context", "settings"])("reserves /%s ahead of extensions/templates while preserving explicit Skill context", async (name) => {
    const session = new FakeAgentSession();
    session.skills = [{ name, description: "Colliding Skill" }];
    session.promptTemplates = [{ name, description: "Colliding template", source: "prompt" }];
    session.extensionRunner.getRegisteredCommands = () => [{ invocationName: name, description: "Colliding extension", source: "extension" }];
    const adapter = new PiSessionFactory(async () => created(session)).create({ cwd: "/project" });
    await adapter.start();
    try {
      const commands = await adapter.getCommands();
      const reserved = commands.filter((command) => command.name === name);
      expect(reserved).toHaveLength(1);
      expect(reserved[0]?.description).not.toContain("Colliding");
      expect(commands).toContainEqual({ name: `skill:${name}`, description: "Colliding Skill", source: "skill", requiresPrefix: true });
      await expect(adapter.prompt(`/${name}`)).rejects.toMatchObject({ code: "CONTEXT_INVALID" });
      await expect(adapter.prompt(` /${name} arguments`)).rejects.toMatchObject({ code: "CONTEXT_INVALID" });
      expect(session.promptCalls).toEqual([]);
      await adapter.prompt(`@skill:${name} arguments`);
      expect(session.promptCalls).toEqual([`/skill:${name} arguments (steer)`]);
    } finally { await adapter.stop(); }
  });

  it.each(["/customize-easyresearch", "@skill:customize-easyresearch"])("normalizes loaded Skill input %s before prompting Pi", async (invocation) => {
    const session = new FakeAgentSession();
    session.skills = [{ name: "customize-easyresearch", description: "Customize EasyResearch" }];
    const adapter = new PiSessionFactory(async () => created(session)).create({ cwd: "/project" });
    await adapter.start();

    await adapter.prompt(`${invocation} add a medical-review agent`);

    expect(session.promptCalls).toEqual([
      "/skill:customize-easyresearch add a medical-review agent (steer)",
    ]);
  });

  it("resolves friendly Skill commands after applying the latest runtime binding", async () => {
    const session = new FakeAgentSession();
    session.skills = [];
    const binding = new FakeRuntimeBinding();
    binding.ensureImpl = async () => {
      session.skills = [{ name: "autoresearch", description: "Autonomous experiments" }];
    };
    const adapter = new PiSessionFactory(async () => created(session, binding)).create({ cwd: "/project" });
    await adapter.start();

    await adapter.prompt("@skill:autoresearch improve validation F1");

    expect(session.promptCalls).toEqual([
      "/skill:autoresearch improve validation F1 (steer)",
    ]);
  });

  it("preserves native, extension, template, and unknown slash commands", async () => {
    const session = new FakeAgentSession();
    session.skills = [
      { name: "arxiv", description: "arXiv" },
      { name: "clear", description: "Skill colliding with an extension" },
      { name: "review", description: "Skill colliding with a prompt template" },
    ];
    const adapter = new PiSessionFactory(async () => created(session)).create({ cwd: "/project" });
    await adapter.start();

    await adapter.prompt("/skill:arxiv 1706.03762");
    await adapter.prompt("/skill:clear use the colliding Skill");
    await adapter.prompt("/clear all");
    await adapter.prompt("/review draft");
    await adapter.prompt("/unknown request");

    expect(session.promptCalls).toEqual([
      "/skill:arxiv 1706.03762 (steer)",
      "/skill:clear use the colliding Skill (steer)",
      "/clear all (steer)",
      "/review draft (steer)",
      "/unknown request (steer)",
    ]);
    await expect(adapter.getCommands()).resolves.toContainEqual({
      name: "skill:clear",
      description: "Skill colliding with an extension",
      source: "skill",
      requiresPrefix: true,
    });
  });

  it("normalizes explicit Skill context independently of command collisions and preserves unknown mentions", async () => {
    const session = new FakeAgentSession();
    session.skills = [{ name: "clear", description: "Clear Skill" }, { name: "review", description: "Review Skill" }];
    const adapter = new PiSessionFactory(async () => created(session)).create({ cwd: "/project" });
    await adapter.start();
    await adapter.prompt("@skill:clear /clear is prompt context\nkeep this");
    await adapter.prompt("@skill:review");
    await adapter.prompt("@skill:unknown text");
    await adapter.prompt("Read @skill:clear as text");
    expect(session.promptCalls).toEqual([
      "/skill:clear /clear is prompt context\nkeep this (steer)",
      "/skill:review (steer)",
      "@skill:unknown text (steer)",
      "Read @skill:clear as text (steer)",
    ]);
  });

  it("removes the internal web-tree command from chat while preserving typed tree navigation", async () => {
    const session = new FakeAgentSession();
    session.skills = [{ name: "web-tree", description: "A Skill using the reserved name" }];
    const adapter = new PiSessionFactory(async () => created(session)).create({ cwd: "/project" });
    await adapter.start();

    await expect(adapter.prompt("/web-tree navigate entry-7")).rejects.toThrow(/not available/i);
    const result = await (adapter.navigateTree as unknown as (
      entryId: string,
      options: Record<string, unknown>,
    ) => Promise<unknown>)("entry-7", { summarize: true, customInstructions: "focus on evidence" });

    expect(session.promptCalls).toEqual([]);
    expect(session.navigateTreeCalls).toEqual(["entry-7"]);
    expect(session.navigateTreeOptions).toEqual([{ summarize: true, customInstructions: "focus on evidence" }]);
    expect(result).toEqual({ cancelled: false, editorText: "restored prompt", leafId: "leaf-1" });
    await expect(adapter.getCommands()).resolves.not.toContainEqual(
      expect.objectContaining({ name: "web-tree" }),
    );
    await expect(adapter.getCommands()).resolves.toContainEqual({
      name: "skill:web-tree",
      description: "A Skill using the reserved name",
      source: "skill",
      requiresPrefix: true,
    });
  });

  it("refuses tree navigation while the supervisor owns background work", async () => {
    const session = new FakeAgentSession();
    const runtime = managed(session, session.sessionId, {
      supervisor: { isQuiescent: () => false },
    });
    const adapter = new PiSessionFactory(async () => runtime).create({ cwd: "/project" });
    await adapter.start();

    await expect(adapter.navigateTree("entry-7")).rejects.toThrow(/active work/i);
    expect(session.navigateTreeCalls).toEqual([]);
  });

  it("ensures the binding is current before prompting and disposes its ownership", async () => {
    const order: string[] = [];
    const session = new FakeAgentSession();
    const binding = new FakeRuntimeBinding();
    binding.ensureImpl = async () => {
      order.push("ensure");
    };
    session.promptImpl = async (_message, options) => {
      order.push("prompt");
      options?.preflightResult?.("started");
    };
    const factory = new PiSessionFactory(async () => created(session, binding));
    const adapter = factory.create({ cwd: "/project" });
    await adapter.start();

    await adapter.prompt("hello");
    await adapter.stop();

    expect(order).toEqual(["ensure", "prompt"]);
    expect(binding.ensureCalls).toBe(1);
    expect(binding.disposeCalls).toBe(1);
    expect(session.disposeCalls).toBe(1);
  });

  it("disposes the session before the binding runtime on normal stop", async () => {
    const order: string[] = [];
    const session = new FakeAgentSession();
    const binding = new FakeRuntimeBinding();
    session.dispose = () => {
      order.push("session");
      session.disposeCalls += 1;
    };
    binding.disposeImpl = async () => {
      order.push("binding");
    };
    const adapter = new PiSessionFactory(async () => created(session, binding)).create({ cwd: "/project" });
    await adapter.start();

    await adapter.stop();

    expect(order).toEqual(["session", "binding"]);
  });

  it("stops a prompt waiting on configuration before it reaches Pi and waits before disposal", async () => {
    let releaseEnsure!: () => void;
    const ensureGate = new Promise<void>((resolve) => {
      releaseEnsure = resolve;
    });
    const session = new FakeAgentSession();
    const binding = new FakeRuntimeBinding();
    binding.ensureImpl = async () => ensureGate;
    const adapter = new PiSessionFactory(async () => created(session, binding)).create({ cwd: "/project" });
    await adapter.start();

    const promptOutcome = adapter.prompt("hello").then(
      () => ({ status: "resolved" as const }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );
    await vi.waitFor(() => expect(binding.ensureCalls).toBe(1));
    let stopSettled = false;
    const stopping = adapter.stop().then(() => {
      stopSettled = true;
    });
    await Promise.resolve();

    expect(stopSettled).toBe(false);
    expect(session.disposeCalls).toBe(0);
    releaseEnsure();
    await stopping;

    expect(await promptOutcome).toMatchObject({
      status: "rejected",
      error: expect.objectContaining({ message: "Session has stopped" }),
    });
    expect(session.promptCalls).toEqual([]);
    expect(session.disposeCalls).toBe(1);
  });

  it("reapplies stop after agent start when preflight accepted before Pi became active", async () => {
    let releaseAgentStart!: () => void;
    const agentStartGate = new Promise<void>((resolve) => {
      releaseAgentStart = resolve;
    });
    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const session = new FakeAgentSession();
    session.promptImpl = async (_message, options) => {
      options?.preflightResult?.("started");
      await agentStartGate;
      session.isStreaming = true;
      session.listeners.forEach((listener) => listener({ type: "agent_start" }));
      await runGate;
      session.isStreaming = false;
      session.listeners.forEach((listener) => listener({ type: "agent_settled" }));
    };
    session.abort = async () => {
      session.abortCalls += 1;
      if (session.isStreaming) releaseRun();
    };
    const adapter = new PiSessionFactory(async () => created(session)).create({ cwd: "/project" });
    await adapter.start();
    await adapter.prompt("hello");

    let stopSettled = false;
    const stopping = adapter.stop().then(() => {
      stopSettled = true;
    });
    await vi.waitFor(() => expect(session.abortCalls).toBe(1));

    expect(stopSettled).toBe(false);
    expect(session.disposeCalls).toBe(0);

    releaseAgentStart();
    await vi.waitFor(() => expect(session.abortCalls).toBe(2));
    await stopping;

    expect(session.disposeCalls).toBe(1);
  });

  it("releases the creator handoff when event subscription fails", async () => {
    const order: string[] = [];
    const session = new FakeAgentSession();
    session.subscribeError = new Error("subscription failed");
    const binding = new FakeRuntimeBinding();
    session.dispose = () => {
      order.push("session");
      session.disposeCalls += 1;
    };
    binding.disposeImpl = async () => {
      order.push("binding");
    };
    const adapter = new PiSessionFactory(async () => created(session, binding)).create({ cwd: "/project" });

    await expect(adapter.start()).rejects.toThrow("subscription failed");

    expect(binding.disposeCalls).toBe(1);
    expect(session.disposeCalls).toBe(1);
    expect(order).toEqual(["session", "binding"]);
  });

  it("drains retained start cleanup before owning a second failed creation", async () => {
    const firstDispose = vi.fn()
      .mockRejectedValueOnce(new Error("first cleanup failed"))
      .mockResolvedValueOnce(undefined);
    const secondDispose = vi.fn()
      .mockRejectedValueOnce(new Error("second cleanup failed"))
      .mockResolvedValueOnce(undefined);
    const state = retryableStartHarness([firstDispose, secondDispose], new Set([1, 2]));
    const adapter = new PiSessionFactory(state.creator).create({ cwd: "/project" });

    await expect(adapter.start()).rejects.toThrow("resource reload 1 failed");
    await expect(adapter.start()).rejects.toThrow("resource reload 2 failed");
    await adapter.stop();

    expect(state.runtimeAttempts()).toBe(2);
    expect(firstDispose).toHaveBeenCalledTimes(2);
    expect(secondDispose).toHaveBeenCalledTimes(2);
  });

  it("does not create or overwrite another start owner while retained cleanup still fails", async () => {
    const firstDispose = vi.fn()
      .mockRejectedValueOnce(new Error("first cleanup failed"))
      .mockRejectedValueOnce(new Error("first cleanup still failed"))
      .mockResolvedValueOnce(undefined);
    const secondDispose = vi.fn();
    const state = retryableStartHarness([firstDispose, secondDispose], new Set([1]));
    const adapter = new PiSessionFactory(state.creator).create({ cwd: "/project" });

    await expect(adapter.start()).rejects.toThrow("resource reload 1 failed");
    await expect(adapter.start()).rejects.toThrow("first cleanup still failed");
    expect(state.runtimeAttempts()).toBe(1);

    await adapter.start();

    expect(state.runtimeAttempts()).toBe(2);
    expect(firstDispose).toHaveBeenCalledTimes(3);
    await adapter.stop();
    expect(secondDispose).toHaveBeenCalledTimes(1);
  });

  it("retries binding disposal after a failed stop while keeping successful cleanup one-shot", async () => {
    const session = new FakeAgentSession();
    const binding = new FakeRuntimeBinding();
    binding.disposeImpl = vi.fn()
      .mockRejectedValueOnce(new Error("binding disposal failed"))
      .mockResolvedValueOnce(undefined);
    const adapter = new PiSessionFactory(async () => created(session, binding)).create({ cwd: "/project" });
    await adapter.start();

    await expect(adapter.stop()).rejects.toThrow("binding disposal failed");
    await adapter.stop();

    expect(binding.disposeCalls).toBe(2);
    expect(session.disposeCalls).toBe(1);
    expect(session.listeners.size).toBe(0);
  });

  it("retries adapter unsubscription without repeating session or binding disposal", async () => {
    const session = new FakeAgentSession();
    const binding = new FakeRuntimeBinding();
    let unsubscribeCalls = 0;
    session.subscribe = () => () => {
      unsubscribeCalls += 1;
      if (unsubscribeCalls === 1) throw new Error("event unsubscribe failed");
    };
    const adapter = new PiSessionFactory(async () => created(session, binding)).create({ cwd: "/project" });
    await adapter.start();

    await expect(adapter.stop()).rejects.toThrow("event unsubscribe failed");
    await adapter.stop();

    expect(unsubscribeCalls).toBe(2);
    expect(session.disposeCalls).toBe(1);
    expect(binding.disposeCalls).toBe(1);
  });

  it("forwards assistant start shells and delta-only message updates to Web listeners", async () => {
    const session = new FakeAgentSession();
    const factory = new PiSessionFactory(async () => created(session));
    const adapter = factory.create({ cwd: "/project" });
    const events: unknown[] = [];
    const assistant = {
      role: "assistant",
      content: [{ type: "text", text: "all tokens so far" }],
      api: "openai-completions",
      provider: "openai",
      model: "test-model",
      usage: {
        input: 2,
        output: 3,
        cacheRead: 4,
        cacheWrite: 5,
        totalTokens: 14,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
      },
      stopReason: "stop",
      timestamp: 1,
    } satisfies Extract<AgentMessage, { role: "assistant" }>;
    adapter.onEvent((event) => events.push(event));
    await adapter.start();

    session.listeners.forEach((listener) => listener({ type: "message_start", message: assistant }));
    session.listeners.forEach((listener) =>
      listener({
        type: "message_update",
        message: assistant,
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "token",
          partial: assistant,
        },
      }),
    );

    expect(events).toEqual([
      { type: "message_start", message: { ...assistant, content: [] } },
      {
        type: "message_update",
        usage: assistant.usage,
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "token" },
      },
    ]);
  });

  it("forwards coordinator progress but filters hidden status after supervisor observation", async () => {
    const hiddenContent = [
      "<agent_status>",
      "Current time: 2026-08-19T00:00:00.000Z",
      'Error subagent:{"name":"search_0","session_path":"/private/child.jsonl"}',
      "</agent_status>",
      "<agent_handoff>",
      "Agent: search_0",
      "Result: secret handoff",
      "</agent_handoff>",
    ].join("\n");
    const session = new FakeAgentSession();
    session.messages = [
      { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 },
      {
        role: "custom",
        customType: "easyresearch:agent_status",
        content: hiddenContent,
        display: false,
        timestamp: 2,
      } as never,
    ];
    session.steeringMessages = [hiddenContent, "visible user steer"];
    const supervisorObserved: unknown[] = [];
    session.subscribe((event) => supervisorObserved.push(event));
    const runtime = managed(session);
    const factory = new PiSessionFactory(async () => runtime);
    const adapter = factory.create({ cwd: "/project" });
    const events: unknown[] = [];
    adapter.onEvent((event) => events.push(event));
    await adapter.start();

    const progress = {
      type: "subagent_supervisor",
      launchId: "launch-0",
      ownerSessionId: "session-1",
      toolCallId: "tool-0",
      agent: "search",
      agentId: "search_0",
      childSessionId: "child-0",
      status: "working",
    };
    runtime.coordinator.emit(progress);
    const hidden = {
      type: "message_end",
      message: {
        role: "custom",
        customType: "easyresearch:agent_status",
        content: hiddenContent,
        display: false,
      },
    };
    session.listeners.forEach((listener) => listener(hidden));
    session.listeners.forEach((listener) => listener({
      type: "queue_update",
      steering: [hiddenContent, "visible user steer"],
      followUp: [],
    }));
    session.listeners.forEach((listener) => listener({
      type: "agent_end",
      messages: [
        hidden.message,
        { role: "assistant", content: [{ type: "text", text: "visible" }], timestamp: 3 },
      ],
    }));

    expect(supervisorObserved).toContain(hidden);
    expect(events).toEqual([
      progress,
      {
        type: "queue_update",
        steering: ["visible user steer"],
        followUp: [],
      },
      {
        type: "agent_end",
        messages: [{ role: "assistant", content: [{ type: "text", text: "visible" }], timestamp: 3 }],
      },
    ]);
    expect((await adapter.getTranscriptSnapshot()).timeline).toEqual([]);
    expect(adapter.getSteeringMessages()).toEqual(["visible user steer"]);
    expect(JSON.stringify({
      events,
      transcript: await adapter.getTranscriptSnapshot(),
      steering: adapter.getSteeringMessages(),
    }))
      .not.toContain("/private/child.jsonl");
  });

  it("publishes only safe completion metadata after exact root persistence", async () => {
    const session = new FakeAgentSession();
    const adapter = new PiSessionFactory(async () => managed(session)).create({ cwd: "/project" });
    const events: unknown[] = [];
    adapter.onEvent((event) => events.push(event));
    await adapter.start();
    const details = { batchId: "b0", outcomes: [{ launchId: "l0", agentId: "search_0", status: "error", text: "partial body" }] };
    const message = { role: "custom", customType: "easyresearch:agent_status", display: false, content: "/private/child.jsonl", details, timestamp: 1 };
    session.listeners.forEach((listener) => listener({ type: "message_end", message }));
    expect(events).toEqual([]);
    session.entries.push({ type: "custom_message", id: "exact", ...message, timestamp: "2026-09-16T00:00:00.000Z" });
    await Promise.resolve();
    const expected = { kind: "subagent-completion", entryId: "exact", timestamp: "2026-09-16T00:00:00.000Z", ...details };
    expect(events).toEqual([{ type: "timeline_entry_appended", entry: expected }]);
    expect((await adapter.getTranscriptSnapshot()).timeline).toEqual([expected]);
    expect(JSON.stringify(events)).not.toMatch(/private|easyresearch:agent_status/);
    await adapter.stop();
  });

  it("projects stable root message ids and active-branch usage from persisted entries", async () => {
    const session = new FakeAgentSession();
    const message = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "tracked reply" }],
      api: "openai-completions" as const,
      provider: "openai",
      model: "test-model",
      usage: {
        input: 7,
        output: 2,
        cacheRead: 1,
        cacheWrite: 0,
        totalTokens: 10,
        cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0, total: 0.31 },
      },
      stopReason: "stop" as const,
      timestamp: 42,
    };
    session.messages = [message];
    session.entries = [{
      type: "message",
      id: "entry-assistant",
      parentId: null,
      timestamp: "2026-08-25T00:00:00.000Z",
      message,
    }];
    const adapter = new PiSessionFactory(async () => managed(session)).create({ cwd: "/project" });
    await adapter.start();

    expect((await adapter.getTranscriptSnapshot()).timeline).toEqual([{
      kind: "message",
      entryId: "entry-assistant",
      message,
    }]);
    expect((await adapter.getTranscriptSnapshot()).inlineUsage).toEqual([
      expect.objectContaining({
        id: "entry-assistant",
        sessionId: "session-1",
        source: "assistant",
        anchor: { kind: "message", messageEntryId: "entry-assistant" },
      }),
    ]);
  });

  it("restores the complete active-branch timeline and inline usage across compaction", async () => {
    const session = new FakeAgentSession();
    const assistantMessage = (text: string, timestamp: number) => ({
      role: "assistant" as const,
      content: [{ type: "text" as const, text }],
      api: "openai-completions" as const,
      provider: "openai",
      model: "test-model",
      usage: {
        input: 5,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 6,
        cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 },
      },
      stopReason: "stop" as const,
      timestamp,
    });
    const oldMessage = assistantMessage("compacted away", 1);
    const keptMessage = assistantMessage("still visible", 2);
    const oldEntry = {
      type: "message",
      id: "old-assistant",
      parentId: null,
      timestamp: "2026-08-25T00:00:00.000Z",
      message: oldMessage,
    };
    const keptEntry = {
      type: "message",
      id: "kept-assistant",
      parentId: "old-assistant",
      timestamp: "2026-08-25T00:00:01.000Z",
      message: keptMessage,
    };
    const compactionEntry = {
      type: "compaction",
      id: "compaction-entry",
      parentId: "kept-assistant",
      timestamp: "2026-08-25T00:00:02.000Z",
      summary: "Earlier context",
      firstKeptEntryId: "kept-assistant",
      tokensBefore: 100,
      usage: {
        input: 10,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 12,
        cost: { input: 0.2, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.3 },
      },
    };
    const laterMessage = assistantMessage("after compaction", 4);
    const laterEntry = {
      type: "message",
      id: "later-assistant",
      parentId: "compaction-entry",
      timestamp: "2026-08-25T00:00:03.000Z",
      message: laterMessage,
    };
    session.entries = [oldEntry, keptEntry, compactionEntry, laterEntry];
    session.messages = [
      {
        role: "custom",
        customType: "compactionSummary",
        content: "Earlier context",
        display: true,
        timestamp: 3,
      },
      keptMessage,
      laterMessage,
    ] as AgentMessage[];
    const adapter = new PiSessionFactory(async () => managed(session)).create({ cwd: "/project" });
    await adapter.start();

    expect((await adapter.getTranscriptSnapshot()).timeline).toEqual([
      { kind: "message", entryId: "old-assistant", message: oldMessage },
      { kind: "message", entryId: "kept-assistant", message: keptMessage },
      {
        kind: "compaction",
        entryId: "compaction-entry",
        timestamp: "2026-08-25T00:00:02.000Z",
        summary: "Earlier context",
      },
      { kind: "message", entryId: "later-assistant", message: laterMessage },
    ]);
    expect((await adapter.getTranscriptSnapshot()).inlineUsage.map((record) => record.id)).toEqual([
      "old-assistant",
      "kept-assistant",
      "compaction-entry",
      "later-assistant",
    ]);
  });

  it("projects timeline and inline usage from one active-branch read", async () => {
    const session = new FakeAgentSession();
    const message = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "one branch" }],
      api: "openai-completions" as const,
      provider: "openai",
      model: "test-model",
      usage: {
        input: 5,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 6,
        cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 },
      },
      stopReason: "stop" as const,
      timestamp: 1,
    };
    const branch = [{
      type: "message",
      id: "assistant-one",
      parentId: null,
      timestamp: "2026-09-01T00:00:00.000Z",
      message,
    }];
    session.entries = branch;
    const getBranch = vi.fn(() => branch);
    session.sessionManager.getBranch = getBranch;
    const adapter = new PiSessionFactory(async () => managed(session)).create({ cwd: "/project" });
    await adapter.start();
    await expect(adapter.getTranscriptSnapshot()).resolves.toMatchObject({
      timeline: [{ kind: "message", entryId: "assistant-one" }],
      inlineUsage: [{ id: "assistant-one" }],
    });
    expect(getBranch).toHaveBeenCalledOnce();
  });

  it("publishes the exact persisted usage entry after a normal Pi message_end", async () => {
    const session = new FakeAgentSession();
    const adapter = new PiSessionFactory(async () => managed(session)).create({ cwd: "/project" });
    await adapter.start();
    const events: unknown[] = [];
    adapter.onEvent((event) => events.push(event));
    const message = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "live usage" }],
      api: "openai-completions" as const,
      provider: "openai",
      model: "test-model",
      usage: {
        input: 5,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 6,
        cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 },
      },
      stopReason: "stop" as const,
      timestamp: 42,
    };
    const entry = {
      type: "message",
      id: "persisted-assistant",
      parentId: null,
      timestamp: "2026-08-30T00:00:00.000Z",
      message,
    };

    session.listeners.forEach((listener) => listener({ type: "message_end", message }));
    session.entries.push(entry);

    await vi.waitFor(() => expect(events).toEqual([
      { type: "message_end", message },
      { type: "entry_appended", entry },
    ]));
  });

  it("leaves persisted compaction publication to the session-timeline extension", async () => {
    const session = new FakeAgentSession();
    const adapter = new PiSessionFactory(async () => managed(session)).create({ cwd: "/project" });
    await adapter.start();
    const events: unknown[] = [];
    adapter.onEvent((event) => events.push(event));
    const usage = {
      input: 20,
      output: 4,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 24,
      cost: { input: 0.2, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.3 },
    };
    const entry = {
      type: "compaction",
      id: "persisted-compaction",
      parentId: null,
      timestamp: "2026-08-30T00:00:00.000Z",
      summary: "summary",
      firstKeptEntryId: "kept",
      tokensBefore: 100,
      usage,
    };
    session.entries.push(entry);
    const event = {
      type: "compaction_end",
      reason: "manual",
      result: {
        summary: "summary",
        firstKeptEntryId: "kept",
        tokensBefore: 100,
        estimatedTokensAfter: 24,
        usage,
      },
      aborted: false,
      willRetry: false,
    };

    session.listeners.forEach((listener) => listener(event));

    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(events).toEqual([event]);
  });

  it("performs each public Stop as reusable cancellation and reserves terminal teardown for stop", async () => {
    const session = new FakeAgentSession();
    session.isStreaming = true;
    session.steeringMessages = ["queued user steer"];
    const order: string[] = [];
    session.clearQueueImpl = () => order.push("session.clearQueue");
    session.abortImpl = async () => {
      order.push("session.abort");
    };
    session.unsubscribeImpl = () => order.push("session.unsubscribe");
    session.disposeImpl = () => order.push("session.dispose");
    const beginClosing = vi.fn(() => order.push("coordinator.beginClosing"));
    const abortAll = vi.fn(async () => {
      order.push("supervisor.abortAll");
    });
    const dispose = vi.fn(async () => {
      order.push("supervisor.dispose");
    });
    const runtime = managed(session, session.sessionId, {
      coordinator: {
        beginCancellation: () => order.push("coordinator.beginCancellation"),
        finishCancellation: () => order.push("coordinator.finishCancellation"),
        beginClosing,
      },
      supervisor: {
        cancelAll: async () => {
          order.push("supervisor.cancelAll");
        },
        abortAll,
        flushNotifications: async () => {
          order.push("supervisor.flushNoTrigger");
        },
        dispose,
      },
    });
    const factory = new PiSessionFactory(async () => runtime);
    const adapter = factory.create({ cwd: "/project" });
    await adapter.start();

    await adapter.abort();

    expect(order).toEqual(["session.abort"]);
    expect(session.steeringMessages).toEqual(["queued user steer"]);
    expect(session.abortCalls).toBe(1);
    expect(session.disposeCalls).toBe(0);
    expect(session.listeners.size).toBeGreaterThan(0);
    await expect(adapter.getState()).resolves.toMatchObject({ sessionId: "session-1", isStreaming: false });

    await adapter.prompt("new run");
    session.isStreaming = true;
    await adapter.abort();
    expect(order.slice(1)).toEqual(["session.abort"]);
    expect(session.clearQueueCalls).toBe(0);
    expect(session.abortCalls).toBe(2);
    expect(beginClosing).not.toHaveBeenCalled();
    expect(abortAll).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();

    await adapter.stop();
    expect(order.slice(2)).toEqual([
      "coordinator.beginClosing",
      "session.clearQueue",
      "session.abort",
      "supervisor.abortAll",
      "supervisor.flushNoTrigger",
      "supervisor.dispose",
      "session.unsubscribe",
      "session.dispose",
    ]);
  });

  it("does not wait for or rewrite a descendant notification when interrupting the root", async () => {
    const session = new FakeAgentSession();
    let releaseDescendants!: () => void;
    const descendantsSettled = new Promise<void>((resolve) => {
      releaseDescendants = resolve;
    });
    let pendingBatch = "natural-batch";
    let stopResolved = false;
    const runtime = managed(session, session.sessionId, {
      supervisor: {
        cancelAll: async () => {
          await descendantsSettled;
          pendingBatch = "cancelled-batch";
        },
      },
    });
    const factory = new PiSessionFactory(async () => runtime);
    const adapter = factory.create({ cwd: "/project" });
    await adapter.start();

    const stopping = adapter.abort().then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(pendingBatch).toBe("natural-batch");
    await stopping;
    expect(stopResolved).toBe(true);
    expect(pendingBatch).toBe("natural-batch");
    releaseDescendants();
  });

  it("shares concurrent cancellation and retries after a failed cancellation without reopening early", async () => {
    const session = new FakeAgentSession();
    let releaseCancellation!: () => void;
    const cancellationGate = new Promise<void>((resolve) => {
      releaseCancellation = resolve;
    });
    const failure = new Error("root cancellation failed");
    let cancelAttempt = 0;
    const beginCancellation = vi.fn();
    const finishCancellation = vi.fn();
    const cancelAll = vi.fn(async () => {});
    session.abortImpl = async () => {
      cancelAttempt += 1;
      if (cancelAttempt === 1) {
        await cancellationGate;
        throw failure;
      }
    };
    const adapter = new PiSessionFactory(async () => managed(session, session.sessionId, {
      coordinator: { beginCancellation, finishCancellation },
      supervisor: { cancelAll },
    })).create({ cwd: "/project" });
    await adapter.start();

    const first = adapter.abort();
    const concurrent = adapter.abort();
    await vi.waitFor(() => expect(cancelAttempt).toBe(1));
    expect(session.abortCalls).toBe(1);
    releaseCancellation();
    await expect(Promise.all([first, concurrent])).rejects.toThrow("Session stop could not abort active work");
    expect(finishCancellation).not.toHaveBeenCalled();

    await expect(adapter.abort()).resolves.toBeUndefined();
    expect(beginCancellation).not.toHaveBeenCalled();
    expect(session.clearQueueCalls).toBe(0);
    expect(session.abortCalls).toBe(2);
    expect(cancelAll).not.toHaveBeenCalled();
    expect(finishCancellation).not.toHaveBeenCalled();
  });

  it("serializes terminal stop behind an active reusable cancellation", async () => {
    const session = new FakeAgentSession();
    let releaseSessionAbort!: () => void;
    const sessionAbortGate = new Promise<void>((resolve) => {
      releaseSessionAbort = resolve;
    });
    session.abortImpl = async () => {
      if (session.abortCalls === 1) await sessionAbortGate;
    };
    const order: string[] = [];
    const runtime = managed(session, session.sessionId, {
      coordinator: {
        beginCancellation: () => order.push("beginCancellation"),
        finishCancellation: () => order.push("finishCancellation"),
        beginClosing: () => order.push("beginClosing"),
      },
      supervisor: {
        cancelAll: async () => {
          order.push("cancelAll");
        },
        abortAll: async () => {
          order.push("abortAll");
        },
      },
    });
    const adapter = new PiSessionFactory(async () => runtime).create({ cwd: "/project" });
    await adapter.start();

    const cancelling = adapter.abort();
    await vi.waitFor(() => expect(session.abortCalls).toBe(1));
    const stopping = adapter.stop();
    await Promise.resolve();
    expect(session.abortCalls).toBe(1);
    expect(order).toEqual([]);

    releaseSessionAbort();
    await Promise.all([cancelling, stopping]);
    expect(session.abortCalls).toBe(2);
    expect(order).toEqual([
      "beginClosing",
      "abortAll",
    ]);
  });

  it("performs the same durable cleanup before stop unsubscribes and disposes", async () => {
    const session = new FakeAgentSession();
    const order: string[] = [];
    session.clearQueueImpl = () => order.push("session.clearQueue");
    session.abortImpl = async () => {
      order.push("session.abort");
    };
    session.unsubscribeImpl = () => order.push("session.unsubscribe");
    session.disposeImpl = () => order.push("session.dispose");
    const runtime = managed(session, session.sessionId, {
      coordinator: { beginClosing: () => order.push("coordinator.beginClosing") },
      supervisor: {
        abortAll: async () => {
          order.push("supervisor.abortAll");
        },
        flushNotifications: async () => {
          order.push("supervisor.flushNoTrigger");
        },
        dispose: async () => {
          order.push("supervisor.dispose");
        },
      },
    });
    const factory = new PiSessionFactory(async () => runtime);
    const adapter = factory.create({ cwd: "/project" });
    await adapter.start();

    await adapter.stop();
    await adapter.stop();

    expect(order).toEqual([
      "coordinator.beginClosing",
      "session.clearQueue",
      "session.abort",
      "supervisor.abortAll",
      "supervisor.flushNoTrigger",
      "supervisor.dispose",
      "session.unsubscribe",
      "session.dispose",
    ]);
    expect(session.listeners.size).toBe(0);
    await expect(adapter.getState()).rejects.toThrow("not started");
  });

  it.each([
    "coordinator closing",
    "queue clear",
    "session abort",
    "supervisor abort",
    "notification flush",
    "supervisor dispose",
    "listener removal",
    "session dispose",
  ] as const)(
    "attempts every root cleanup and retries only failed %s ownership",
    async (failedStep) => {
      const session = new FakeAgentSession();
      session.isStreaming = true;
      const failure = new Error(`${failedStep} failed`);
      let fail = true;
      const failOnce = () => {
        if (!fail) return;
        fail = false;
        throw failure;
      };
      const coordinatorClosing = vi.fn(() => {
        if (failedStep === "coordinator closing") failOnce();
      });
      if (failedStep === "queue clear") session.clearQueueImpl = failOnce;
      if (failedStep === "session abort") session.abortImpl = async () => failOnce();
      if (failedStep === "listener removal") session.unsubscribeImpl = failOnce;
      if (failedStep === "session dispose") session.disposeImpl = failOnce;
      const supervisorAbort = vi.fn(async () => {
        if (failedStep === "supervisor abort") failOnce();
      });
      const notificationFlush = vi.fn(async () => {
        if (failedStep === "notification flush") failOnce();
      });
      const supervisorDispose = vi.fn(async () => {
        if (failedStep === "supervisor dispose") failOnce();
      });
      const factory = new PiSessionFactory(async () => managed(
        session,
        session.sessionId,
        {
          coordinator: { beginClosing: coordinatorClosing },
          supervisor: {
            abortAll: supervisorAbort,
            flushNotifications: notificationFlush,
            dispose: supervisorDispose,
          },
        },
      ));
      const adapter = factory.create({ cwd: "/project" });
      await adapter.start();

      if (failedStep === "session abort") {
        await expect(adapter.stop()).rejects.toThrow("Session stop could not abort active work");
      } else {
        await expect(adapter.stop()).rejects.toBe(failure);
      }
      const counts = () => ({
        coordinator: coordinatorClosing.mock.calls.length,
        clearQueue: session.clearQueueCalls,
        abort: session.abortCalls,
        supervisorAbort: supervisorAbort.mock.calls.length,
        notificationFlush: notificationFlush.mock.calls.length,
        supervisorDispose: supervisorDispose.mock.calls.length,
        unsubscribe: session.unsubscribeCalls,
        dispose: session.disposeCalls,
      });
      expect(counts()).toEqual({
        coordinator: 1,
        clearQueue: 1,
        abort: 1,
        supervisorAbort: 1,
        notificationFlush: 1,
        supervisorDispose: 1,
        unsubscribe: 1,
        dispose: 1,
      });

      await adapter.stop();
      const expected = (step: typeof failedStep) => step === failedStep ? 2 : 1;
      expect(counts()).toEqual({
        coordinator: expected("coordinator closing"),
        clearQueue: expected("queue clear"),
        abort: expected("session abort"),
        supervisorAbort: expected("supervisor abort"),
        notificationFlush: expected("notification flush"),
        supervisorDispose: expected("supervisor dispose"),
        unsubscribe: expected("listener removal"),
        dispose: expected("session dispose"),
      });

      await adapter.stop();
      expect(counts()).toEqual({
        coordinator: expected("coordinator closing"),
        clearQueue: expected("queue clear"),
        abort: expected("session abort"),
        supervisorAbort: expected("supervisor abort"),
        notificationFlush: expected("notification flush"),
        supervisorDispose: expected("supervisor dispose"),
        unsubscribe: expected("listener removal"),
        dispose: expected("session dispose"),
      });
    },
  );

  it("reports all root cleanup failures after attempting every sibling", async () => {
    const session = new FakeAgentSession();
    session.isStreaming = true;
    const failures = [
      new Error("coordinator closing failed"),
      new Error("queue clear failed"),
      new Error("session abort failed"),
      new Error("supervisor abort failed"),
      new Error("notification flush failed"),
      new Error("supervisor dispose failed"),
      new Error("listener removal failed"),
      new Error("session dispose failed"),
    ];
    session.clearQueueImpl = () => { throw failures[1]; };
    session.abortImpl = async () => { throw failures[2]; };
    session.unsubscribeImpl = () => { throw failures[6]; };
    session.disposeImpl = () => { throw failures[7]; };
    const coordinatorClosing = vi.fn(() => { throw failures[0]; });
    const supervisorAbort = vi.fn(async () => { throw failures[3]; });
    const notificationFlush = vi.fn(async () => { throw failures[4]; });
    const supervisorDispose = vi.fn(async () => { throw failures[5]; });
    const factory = new PiSessionFactory(async () => managed(
      session,
      session.sessionId,
      {
        coordinator: { beginClosing: coordinatorClosing },
        supervisor: {
          abortAll: supervisorAbort,
          flushNotifications: notificationFlush,
          dispose: supervisorDispose,
        },
      },
    ));
    const adapter = factory.create({ cwd: "/project" });
    await adapter.start();

    const cleanupError = await adapter.stop().then(
      () => undefined,
      (error) => error as AggregateError,
    );

    expect(cleanupError).toBeInstanceOf(AggregateError);
    expect(cleanupError?.errors).toEqual([
      failures[0],
      failures[1],
      expect.objectContaining({ message: "Session stop could not abort active work. Retry stop." }),
      ...failures.slice(3),
    ]);
    expect({
      coordinator: coordinatorClosing.mock.calls.length,
      clearQueue: session.clearQueueCalls,
      abort: session.abortCalls,
      supervisorAbort: supervisorAbort.mock.calls.length,
      notificationFlush: notificationFlush.mock.calls.length,
      supervisorDispose: supervisorDispose.mock.calls.length,
      unsubscribe: session.unsubscribeCalls,
      dispose: session.disposeCalls,
    }).toEqual({
      coordinator: 1,
      clearQueue: 1,
      abort: 1,
      supervisorAbort: 1,
      notificationFlush: 1,
      supervisorDispose: 1,
      unsubscribe: 1,
      dispose: 1,
    });
  });

  it("returns a safe abort failure without waiting forever, then retries the live prompt", async () => {
    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const session = new FakeAgentSession();
    const binding = new FakeRuntimeBinding();
    session.promptImpl = async (_message, options) => {
      options?.preflightResult?.("started");
      session.isStreaming = true;
      session.isIdle = false;
      await runGate;
      session.isStreaming = false;
      session.isIdle = true;
      session.listeners.forEach((listener) => listener({ type: "agent_settled" }));
    };
    session.abort = vi.fn()
      .mockRejectedValueOnce(new Error("SECRET abort failure at /private/session.jsonl"))
      .mockImplementationOnce(async () => {
        releaseRun();
      });
    const adapter = new PiSessionFactory(async () => created(session, binding)).create({ cwd: "/project" });
    await adapter.start();
    await adapter.prompt("hello");

    let firstStopOutcome: { error?: unknown } | undefined;
    void adapter.stop().then(
      () => {
        firstStopOutcome = {};
      },
      (error: unknown) => {
        firstStopOutcome = { error };
      },
    );
    await vi.waitFor(() => expect(firstStopOutcome).toBeDefined());

    expect(firstStopOutcome?.error).toBeInstanceOf(Error);
    expect((firstStopOutcome?.error as Error).message).toMatch(/stop|abort/i);
    expect((firstStopOutcome?.error as Error).message).not.toContain("SECRET");
    expect((firstStopOutcome?.error as Error).message).not.toContain("/private/session.jsonl");
    expect(session.disposeCalls).toBe(1);
    expect(binding.disposeCalls).toBe(1);

    await adapter.stop();

    expect(session.abort).toHaveBeenCalledTimes(2);
    expect(session.disposeCalls).toBe(1);
    expect(binding.disposeCalls).toBe(1);
  });

  it("retries a failed stop abort before one-shot session disposal", async () => {
    const session = new FakeAgentSession();
    session.isStreaming = true;
    session.abort = vi.fn()
      .mockRejectedValueOnce(new Error("abort failed"))
      .mockImplementationOnce(async () => {
        session.isStreaming = false;
      });
    const adapter = new PiSessionFactory(async () => created(session)).create({ cwd: "/project" });
    await adapter.start();

    await expect(adapter.stop()).rejects.toThrow(/stop|abort/i);
    expect(session.disposeCalls).toBe(1);

    await adapter.stop();

    expect(session.abort).toHaveBeenCalledTimes(2);
    expect(session.disposeCalls).toBe(1);
  });

  it("rejects unknown models and invalid thinking levels", async () => {
    const session = new FakeAgentSession();
    const factory = new PiSessionFactory(async () => created(session));
    const adapter = factory.create({ cwd: "/project" });
    await adapter.start();

    await expect(adapter.setModel("missing", "model")).rejects.toThrow("Unknown model");
    await expect(adapter.setThinkingLevel("extreme")).rejects.toThrow("Invalid thinking level");
  });
});

function researchAssistant(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "research-assistant",
    description: "Research Assistant",
    enabled: true,
    builtin: true,
    tools: ["read", "subagent"],
    effectiveTools: ["read", "subagent"],
    subagents: ["search"],
    skills: ["research-project-workflow"],
    effectiveSkills: ["research-project-workflow"],
    effectiveSkillPaths: ["/skills/research-project-workflow"],
    missingSkills: [],
    model: "openai/gpt-test",
    thinking: "high",
    systemPrompt: "Current Research Assistant body",
    source: "global",
    filePath: "/private/research-assistant.md",
    ...overrides,
  };
}

function fakeSettingsManager<T extends object>(base: T): T & {
  getCompactionSettings(): { enabled: boolean; reserveTokens: number; keepRecentTokens: number };
  applyOverrides(overrides: { compaction: { enabled: boolean; reserveTokens: number; keepRecentTokens: number } }): void;
} {
  let compaction = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
  return Object.assign(base, {
    getRetrySettings: () => ({ enabled: true, maxRetries: 3, baseDelayMs: 2000 }),
    getGlobalSettings: () => ({}),
    getProjectSettings: () => ({}),
    getCompactionSettings: () => ({ ...compaction }),
    applyOverrides: (overrides: { compaction: typeof compaction }) => {
      compaction = { ...overrides.compaction };
    },
  });
}

function liveConfiguration(agent: AgentConfig = researchAssistant()): LiveConfiguration {
  return {
    generation: 1,
    availabilityEpoch: 1,
    error: null,
    compactionPolicy: { triggerPercent: 70, globalEnabled: true, globalKeepRecentTokens: 20_000 },
    apiUsageSettings: { showApiUsageDetails: false },
    sessionTitleSettings: { autoSessionTitle: true },
    providerTimeoutSettings: { timeoutMs: 3_600_000, source: "default" },
    skillPolicy: { enableDotAgentsSkill: false },
    start: async () => {},
    synchronize: async () => ({ status: "unchanged", generation: 1, availabilityEpoch: 1, error: null }),
    acquireProject: async (cwd) => ({ cwd, release: async () => {} }),
    isCurrent: (generation) => generation === 1,
    notify: async () => ({ status: "unchanged", generation: 1, availabilityEpoch: 1, error: null }),
    resolveAgents: async () => [agent],
    subscribe: () => () => {},
    close: async () => {},
  };
}

function mutableLiveConfiguration(initial: AgentConfig) {
  let generation = 1;
  let agent = initial;
  const listeners = new Set<(event: {
    type: "config.updated";
    generation: number;
    agentsChanged: boolean;
    modelsChanged: boolean;
    skillsChanged: boolean;
    runtimeChanged: boolean;
  }) => void>();
  const base = liveConfiguration(initial);
  const live: LiveConfiguration = {
    ...base,
    get generation() {
      return generation;
    },
    isCurrent: (candidate) => candidate === generation,
    resolveAgents: async () => [agent],
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    live,
    publishSkills(next: AgentConfig) {
      agent = next;
      generation += 1;
      for (const listener of [...listeners]) {
        listener({
          type: "config.updated",
          generation,
          agentsChanged: false,
          modelsChanged: false,
          skillsChanged: true,
          runtimeChanged: true,
        });
      }
    },
  };
}

class RootResourceHost {
  skillPaths: string[] = [];
  reloadCalls = 0;
  private readonly handlers = new Map<
    string,
    Array<(event: unknown, context: unknown) => unknown | Promise<unknown>>
  >();

  constructor(private readonly options: { extensionFactories: unknown[] }) {}

  async reload(): Promise<void> {
    this.reloadCalls += 1;
    this.handlers.clear();
    for (const entry of this.options.extensionFactories as Array<{ factory: ExtensionFactory }>) {
      await entry.factory({
        getAllTools: () => [],
        on: (event: string, handler: (event: unknown, context: unknown) => unknown | Promise<unknown>) => {
          const handlers = this.handlers.get(event) ?? [];
          handlers.push(handler);
          this.handlers.set(event, handlers);
        },
        setActiveTools: () => {},
      } as never);
    }
  }

  async discover(reason: "startup" | "reload"): Promise<void> {
    const results = [];
    for (const handler of this.handlers.get("resources_discover") ?? []) {
      results.push(await handler({ cwd: "/project", reason }, { cwd: "/project" }));
    }
    this.skillPaths = results.flatMap((result) =>
      result && typeof result === "object" && Array.isArray((result as { skillPaths?: unknown }).skillPaths)
        ? (result as { skillPaths: string[] }).skillPaths
        : []
    );
  }
}

function bindableSession(calls: Array<{ name: string; value?: unknown }>) {
  const session = new FakeAgentSession();
  session.bindExtensions = async (bindings) => {
    session.bindCalls.push(bindings);
    calls.push({ name: "bind-extensions", value: bindings });
  };
  session.reload = async () => {
    calls.push({ name: "sessionReload" });
  };
  return session;
}

function runtimeOwnerDeps() {
  const listeners = new Set<(event: unknown) => void>();
  return {
    createCoordinator: () => ({
      registerRecovery: () => () => {},
      bindResearchAssistantState: () => {},
      beginCancellation: () => {},
      finishCancellation: () => {},
      beginClosing: () => {},
      subscribe(listener: (event: unknown) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as never),
    recoverSubagentTree: async () => {},
    createDirectChildSupervisor: () => ({
      attach: () => {},
      acquirePromptAdmission: async () => () => {},
      hasPendingNotifications: () => false,
      runtimeBecameCoherent: () => {},
      recoverBackground: async () => {},
      suspendAll: async () => {},
      cancelAll: async () => {},
      abortAll: async () => {},
      flushNotifications: async () => {},
      isQuiescent: () => true,
      subscribeActivity: () => () => {},
      dispose: async () => {},
    } as never),
  };
}

function retryableStartHarness(
  disposals: Array<ReturnType<typeof vi.fn>>,
  failingResourceAttempts: ReadonlySet<number>,
) {
  let runtimeAttempts = 0;
  const session = bindableSession([]);
  const journal: CoordinatorSessionManager = {
    getSessionId: () => session.sessionId,
    getSessionFile: () => session.sessionFile,
    getEntries: () => [],
    appendCustomEntry: () => "entry",
  };
  const creator = createPiAgentSessionCreator({
    agentDir: "/agent",
    liveConfiguration: liveConfiguration(),
    ...runtimeOwnerDeps(),
    createExtensionFactories: () => [],
    createSessionManager: () => journal,
    openSessionManager: () => journal,
    createSettingsManager: () => fakeSettingsManager({}),
    createModelRuntime: async () => {
      const attempt = ++runtimeAttempts;
      return {
        refresh: async () => {},
        getModel: () => model,
        ...modelReadiness(model),
        getError: () => undefined,
        dispose: disposals[attempt - 1],
      };
    },
    createResourceLoader: () => {
      const attempt = runtimeAttempts;
      return {
        reload: async () => {
          if (failingResourceAttempts.has(attempt)) {
            throw new Error(`resource reload ${attempt} failed`);
          }
        },
      };
    },
    createAgentSession: async () => ({ session }),
    resolveAutomaticModel: async () => undefined,
  } as never);
  return { creator, runtimeAttempts: () => runtimeAttempts };
}

describe("createPiAgentSessionCreator", () => {
  function creatorHarness() {
    const calls: Array<{ name: string; value?: unknown }> = [];
    const createdOptions: Record<string, unknown>[] = [];
    const extensionRuntimes: Array<{
      coordinator: unknown;
      supervisor: unknown;
      binding: AgentRuntimeBinding;
      networkRouter?: AgentSessionNetworkRouter;
      stats: SessionStatsNotifier;
      publishTimelineEntry: (entry: unknown) => void;
    }> = [];
    const coordinators: Array<{
      manager: unknown;
      bindResearchAssistantState: ReturnType<typeof vi.fn>;
      registerRecovery: () => () => void;
      live?: { model(): string | undefined; thinking(): string | undefined };
    }> = [];
    const supervisors: Array<{
      coordinator: unknown;
      attached: FakeAgentSession[];
      turnGuards: Array<(() => Promise<void>) | undefined>;
      runtimeCoherentCalls: number;
      disposeCalls: number;
      attach(session: FakeAgentSession, ensureTriggeredTurnReady?: () => Promise<void>): void;
      dispose(): Promise<void>;
    }> = [];
    let sessionSequence = 0;
    const controls = {
      supervisorDispose: async (): Promise<void> => {},
      prepareSession: (_session: FakeAgentSession): void => {},
      recover: async (): Promise<void> => {},
    };
    const assistant = researchAssistant({
      systemPrompt: "Project Research Assistant body",
      effectiveSkillPaths: ["/accepted/project/research-project-workflow"],
    });
    const live = liveConfiguration(assistant);
    const rawSettings = fakeSettingsManager({ kind: "settings" });
    const modelRuntime = {
      refresh: async (options: unknown) => calls.push({ name: "model-refresh", value: options }),
      getModel: (provider: string, id: string) => provider === "openai" && id === "gpt-test" ? model : undefined,
      ...modelReadiness(model),
      getError: () => undefined,
      dispose: async () => {
        calls.push({ name: "model-dispose" });
      },
    };
    const manager = (kind: "new" | "open", value: string) => ({
      kind,
      value,
      entries: [] as unknown[],
      getSessionId: () => `${kind}-${value}`,
      getSessionFile: () => kind === "open" ? value : `/sessions/${value}.jsonl`,
      getEntries() {
        return this.entries;
      },
      appendCustomEntry(customType: string, data?: unknown) {
        this.entries.push({ type: "custom", customType, data });
        return `entry-${this.entries.length}`;
      },
    });
    const deps = {
      agentDir: "/agent",
      liveConfiguration: live,
      createSessionManager: (cwd: string) => {
        calls.push({ name: "session-manager", value: cwd });
        return manager("new", cwd);
      },
      openSessionManager: (path: string) => {
        calls.push({ name: "session-manager", value: path });
        return manager("open", path);
      },
      createCoordinator: (sessionManager: unknown) => {
        const coordinator: (typeof coordinators)[number] = {
          manager: sessionManager,
          registerRecovery: () => () => {},
          bindResearchAssistantState: vi.fn((live: { model(): string | undefined; thinking(): string | undefined }) => {
            coordinator.live = live;
            calls.push({ name: "bind-live", value: live });
          }),
        };
        coordinators.push(coordinator);
        calls.push({ name: "coordinator", value: coordinator });
        return coordinator;
      },
      recoverSubagentTree: async (options: { coordinator: unknown; expectedCwd: string }) => {
        calls.push({ name: "recovery", value: options });
        await controls.recover();
      },
      createDirectChildSupervisor: (coordinator: unknown) => {
        const supervisor = {
          coordinator,
          attached: [] as FakeAgentSession[],
          turnGuards: [] as Array<(() => Promise<void>) | undefined>,
          runtimeCoherentCalls: 0,
          disposeCalls: 0,
          attach(session: FakeAgentSession, ensureTriggeredTurnReady?: () => Promise<void>) {
            this.attached.push(session);
            this.turnGuards.push(ensureTriggeredTurnReady);
            calls.push({ name: "attach", value: session });
          },
          runtimeBecameCoherent() {
            this.runtimeCoherentCalls += 1;
          },
          async dispose() {
            this.disposeCalls += 1;
            await controls.supervisorDispose();
          },
        };
        supervisors.push(supervisor);
        calls.push({ name: "supervisor", value: supervisor });
        return supervisor;
      },
      createExtensionFactories: (runtime: {
        coordinator: unknown;
        supervisor: unknown;
        binding: AgentRuntimeBinding;
        networkRouter?: AgentSessionNetworkRouter;
        stats: SessionStatsNotifier;
        publishTimelineEntry: (entry: unknown) => void;
      }) => {
        extensionRuntimes.push(runtime);
        calls.push({ name: "extensions", value: runtime });
        return [{ name: "research-assistant", runtime }];
      },
      createSettingsManager: (cwd: string, agentDir: string) => {
        calls.push({ name: "settings", value: { cwd, agentDir } });
        return rawSettings;
      },
      createModelRuntime: async (agentDir: string) => {
        calls.push({ name: "models", value: agentDir });
        return modelRuntime;
      },
      resolveAutomaticModel: async () => undefined,
      createResourceLoader: (options: {
        appendSystemPromptOverride?: (base: string[]) => string[];
        [key: string]: unknown;
      }) => {
        calls.push({ name: "loader", value: options });
        return {
          options,
          reload: async (reloadOptions?: { resolveProjectTrust?: () => Promise<boolean> }) => {
            calls.push({ name: "reload", value: await reloadOptions?.resolveProjectTrust?.() });
          },
        };
      },
      createAgentSession: async (options: Record<string, unknown>) => {
        createdOptions.push(options);
        const session = new FakeAgentSession();
        sessionSequence += 1;
        session.sessionId = `session-${sessionSequence}`;
        session.thinkingLevel = options.thinkingLevel as InProcessAgentSession["thinkingLevel"];
        controls.prepareSession(session);
        const loader = options.resourceLoader as {
          options?: { appendSystemPromptOverride?: (base: string[]) => string[] };
        };
        session.baseSystemPrompt = loader.options?.appendSystemPromptOverride?.([]) ?? [];
        const originalBind = session.bindExtensions.bind(session);
        session.bindExtensions = async (bindings) => {
          calls.push({ name: "bind-extensions", value: bindings });
          await originalBind(bindings);
        };
        calls.push({ name: "pi-session", value: session });
        return { session };
      },
    };
    return {
      deps,
      calls,
      createdOptions,
      extensionRuntimes,
      coordinators,
      supervisors,
      assistant,
      controls,
      rawSettings,
    };
  }

  it("constructs one managed root in ownership-safe order with the effective body in the base prompt", async () => {
    const harness = creatorHarness();
    const creator = createPiAgentSessionCreator(harness.deps as never);

    const managedRoot = await creator({ cwd: "/project", thinking: "high" });

    expect(managedRoot).toMatchObject({
      session: { sessionId: "session-1" },
      coordinator: harness.coordinators[0],
      supervisor: harness.supervisors[0],
      binding: expect.any(Object),
    });
    const loaderOptions = harness.calls.find(({ name }) => name === "loader")?.value as {
      appendSystemPromptOverride(base: string[]): string[];
      additionalSkillPaths: string[];
      extensionFactories: Array<{ name: string }>;
      settingsManager: unknown;
    };
    expect(loaderOptions).toMatchObject({
      cwd: "/project",
      agentDir: "/agent",
      noSkills: true,
      additionalSkillPaths: [],
    });
    const prompt = loaderOptions.appendSystemPromptOverride(["Pi base"]);
    expect(prompt[0]).toBe("Pi base");
    expect(prompt.at(-1)).toBe("Project Research Assistant body");
    expect(new Set(prompt).size).toBe(prompt.length);
    expect(loaderOptions.extensionFactories).toContainEqual(expect.objectContaining({ name: "research-assistant" }));
    expect(harness.calls.find(({ name }) => name === "model-refresh")?.value).toEqual({ allowNetwork: false });
    expect(managedRoot.binding.skillPaths()).toEqual(["/accepted/project/research-project-workflow"]);
    expect(harness.createdOptions[0]?.settingsManager).toBe(harness.rawSettings);
    expect(loaderOptions.settingsManager).toBe(harness.rawSettings);
    expect((harness.createdOptions[0]?.settingsManager as {
      getCompactionSettings(): { reserveTokens: number; keepRecentTokens: number };
    }).getCompactionSettings()).toMatchObject({
      reserveTokens: 38_400,
      keepRecentTokens: 20_000,
    });
    expect(harness.createdOptions[0]).toMatchObject({
      excludeTools: excludedLocalShellTools(process.platform),
    });
    expect(harness.createdOptions[0]).not.toHaveProperty("tools");
    const order = harness.calls.map(({ name }) => name);
    expect(order.indexOf("session-manager")).toBeLessThan(order.indexOf("coordinator"));
    expect(order.indexOf("coordinator")).toBeLessThan(order.indexOf("recovery"));
    expect(order.indexOf("recovery")).toBeLessThan(order.indexOf("supervisor"));
    expect(order.indexOf("supervisor")).toBeLessThan(order.indexOf("extensions"));
    expect(order.indexOf("extensions")).toBeLessThan(order.indexOf("pi-session"));
    expect(order.indexOf("pi-session")).toBeLessThan(order.indexOf("bind-live"));
    expect(order.indexOf("bind-live")).toBeLessThan(order.indexOf("attach"));
    expect(order.indexOf("attach")).toBeLessThan(order.indexOf("bind-extensions"));

    const live = harness.coordinators[0]!.live!;
    expect(live.model()).toBe("openai/gpt-test");
    expect(live.thinking()).toBe("high");
    const liveSession = managedRoot.session as FakeAgentSession;
    liveSession.model = { provider: "anthropic", id: "claude-live" } as InProcessAgentSession["model"];
    liveSession.thinkingLevel = "xhigh";
    expect(live.model()).toBe("anthropic/claude-live");
    expect(live.thinking()).toBe("xhigh");

    await managedRoot.session.sendCustomMessage(
      { customType: "easyresearch:agent_status", content: "done", display: false },
      { deliverAs: "steer", triggerTurn: true },
    );
    const wakePrompts = (managedRoot.session as FakeAgentSession).wakeSystemPrompts;
    expect(wakePrompts).toHaveLength(1);
    expect(wakePrompts[0]?.at(-1)).toBe("Project Research Assistant body");
    expect(new Set(wakePrompts[0]).size).toBe(wakePrompts[0]?.length);
  });

  it("passes the exact session network router to the root extension runtime", async () => {
    const harness = creatorHarness();
    const router: AgentSessionNetworkRouter = {
      appliedSearchRoute: Object.freeze({
        policyFingerprint: "opaque-search-route",
        applyProxyConfiguration: (target: SearchProxyConfiguration) => {
          target.useProxy = false;
        },
        invalidError: () => undefined,
        sanitizeError: (error: unknown) => error instanceof Error ? error.message : String(error),
      }),
      decorateModelRuntime: (runtime) => runtime,
      withScope: (_scope, operation) => operation(),
    };
    Object.assign(harness.deps, { networkRouter: router });

    await createPiAgentSessionCreator(harness.deps as never)({ cwd: "/project" });

    expect(harness.extensionRuntimes[0]?.networkRouter).toBe(router);
  });

  it("decorates initial and safe-boundary root runtime candidates before model selection", async () => {
    const harness = creatorHarness();
    const state = mutableLiveConfiguration(researchAssistant({ systemPrompt: "Root generation one." }));
    harness.deps.liveConfiguration = state.live;
    let runtimeSequence = 0;
    harness.deps.createModelRuntime = async () => {
      const selected = {
        ...model!,
        name: `raw-root-${++runtimeSequence}`,
      } as NonNullable<InProcessAgentSession["model"]> & { name: string };
      return {
        refresh: async (_options: unknown) => 0,
        getModel: (provider: string, id: string) =>
          provider === selected.provider && id === selected.id ? selected : undefined,
        ...modelReadiness(selected),
        getError: () => undefined,
        dispose: async () => {},
      };
    };
    Object.assign(harness.deps, {
      networkRouter: {
        appliedSearchRoute: Object.freeze({
          policyFingerprint: "direct",
          applyProxyConfiguration(target: SearchProxyConfiguration) {
            target.useProxy = false;
          },
          invalidError: () => undefined,
          sanitizeError: (error: unknown) => error instanceof Error ? error.message : String(error),
        }),
        withScope: (_scope: "llm" | "search", operation: () => unknown) => operation(),
        decorateModelRuntime<T extends object>(runtime: T): T {
          const candidate = runtime as T & {
            getModel(provider: string, id: string): (typeof model & { name: string }) | undefined;
          };
          return {
            ...runtime,
            getModel(provider: string, id: string) {
              const selected = candidate.getModel(provider, id);
              return selected ? { ...selected, name: `routed-${selected.name}` } : undefined;
            },
          } as T;
        },
      },
    });

    const managedRoot = await createPiAgentSessionCreator(harness.deps as never)({ cwd: "/project" });

    expect(harness.createdOptions[0]?.model).toMatchObject({ name: "routed-raw-root-1" });

    state.publishSkills(researchAssistant({ systemPrompt: "Root generation two." }));

    await vi.waitFor(() => {
      expect((managedRoot.session.agent.state.model as typeof model & { name?: string }).name)
        .toBe("routed-raw-root-2");
    });
    expect(runtimeSequence).toBe(2);
    await managedRoot.binding.dispose();
  });

  it("forwards committed root binding generations to its per-runtime projection callback", async () => {
    const harness = creatorHarness();
    const initial = researchAssistant({
      effectiveSkillPaths: ["/accepted/project/research-project-workflow"],
    });
    const state = mutableLiveConfiguration(initial);
    harness.deps.liveConfiguration = state.live;
    const applied: number[] = [];
    const creator = createPiAgentSessionCreator(harness.deps as never) as unknown as (
      options: StartSessionOptions,
      onApplied: (generation: number) => void,
    ) => Promise<ManagedAgentSession>;

    await creator({ cwd: "/project" }, (generation) => applied.push(generation));

    expect(applied).toEqual([1]);

    state.publishSkills(researchAssistant({
      effectiveSkillPaths: ["/accepted/global/research-project-workflow"],
    }));

    await vi.waitFor(() => expect(applied).toEqual([1, 2]));
  });

  it("owns one exact-cwd project registration until root binding disposal", async () => {
    const harness = creatorHarness();
    const release = vi.fn(async () => {});
    const acquireProject = vi.fn(async (cwd: string) => ({ cwd, release }));
    harness.deps.liveConfiguration.acquireProject = acquireProject;
    const creator = createPiAgentSessionCreator(harness.deps as never);

    const managedRoot = await creator({ cwd: "/project" });

    expect(acquireProject).toHaveBeenCalledOnce();
    expect(acquireProject).toHaveBeenCalledWith("/project");
    expect(release).not.toHaveBeenCalled();

    await managedRoot.binding.dispose();
    await managedRoot.binding.dispose();

    expect(release).toHaveBeenCalledOnce();
  });

  it("attaches a root wake guard that waits for idle before binding catch-up", async () => {
    const harness = creatorHarness();
    const order: string[] = [];
    harness.controls.prepareSession = (session) => {
      session.waitForIdle = async () => {
        order.push("idle");
        session.isIdle = true;
      };
    };
    const managedRoot = await createPiAgentSessionCreator(harness.deps as never)({ cwd: "/project" });
    const guard = harness.supervisors[0]?.turnGuards[0];
    expect(guard).toBeTypeOf("function");
    const ensureCurrent = vi.spyOn(managedRoot.binding, "ensureCurrent").mockImplementation(async () => {
      order.push("binding");
    });
    const session = managedRoot.session as FakeAgentSession;
    session.isIdle = false;

    await guard?.();

    expect(order).toEqual(["idle", "binding"]);
    expect(ensureCurrent).toHaveBeenCalledOnce();
  });

  it("lets the real root wake guard recover a transient triggered batch on its bounded retry", async () => {
    const directory = mkdtempSync(join(tmpdir(), "easyresearch-owned-wake-"));
    const cwd = join(directory, "project");
    mkdirSync(cwd);
    vi.stubEnv("EASYRESEARCH_CODING_AGENT_DIR", join(directory, "agent"));
    let supervisor: SubagentSupervisor | undefined;
    try {
      const harness = creatorHarness();
      const managedRoot = await createPiAgentSessionCreator(harness.deps as never)({ cwd });
      const guard = harness.supervisors[0]?.turnGuards[0];
      expect(guard).toBeTypeOf("function");
      const session = managedRoot.session as FakeAgentSession;
      let guardAttempts = 0;
      session.isIdle = false;
      session.waitForIdle = async () => {
        guardAttempts += 1;
        if (guardAttempts === 1) throw new Error("transient root readiness failure");
        session.isIdle = true;
      };
      const pi = await importPi();
      const manager = pi.SessionManager.create(cwd, join(directory, "sessions"));
      session.sessionId = manager.getSessionId();
      session.sessionFile = manager.getSessionFile()!;
      const coordinator = new SubagentCoordinator(manager);
      const child = pi.SessionManager.create(cwd, join(directory, "sessions"));
      child.appendMessage({ role: "user", content: "Owned notification fixture", timestamp: Date.now() });
      const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
      child.appendMessage(fauxAssistantMessage("Fixture child finished"));
      const agent = researchAssistant({ name: "fixture-child", subagents: [] });
      const reservation = coordinator.reserveDispatch({ ownerSessionId: session.sessionId,
        toolCallId: "fixture-child-call", requested: agent.name, catalog: { all: [agent], available: [agent] } });
      coordinator.recordMaterialized(reservation, { childSessionId: child.getSessionId(), sessionPath: child.getSessionFile()! });
      coordinator.recordLaunchAcknowledged(reservation.launchId);
      coordinator.recordTerminal({ launchId: reservation.launchId, status: "complete" });
      coordinator.recordNotificationBatch({
        batchId: "root-triggered-batch",
        ownerSessionId: session.sessionId,
        launchIds: [reservation.launchId],
        content: "root hidden handoff",
        triggerTurn: true,
      });
      const scheduled: Array<() => void> = [];
      supervisor = new SubagentSupervisor({
        coordinator,
        launchStage: async () => {
          throw new Error("not used");
        },
        schedule: (run) => scheduled.push(run),
      });
      const sent: string[] = [];
      session.sendCustomMessage = async (message) => {
        sent.push(message.content);
        const persisted = { role: "custom", ...message };
        session.entries.push(persisted);
        for (const listener of session.listeners) listener({ type: "message_end", message: persisted });
      };
      supervisor.attach(session as unknown as SupervisableAgentSession, guard);

      scheduled.shift()?.();
      await vi.waitFor(() => {
        expect(guardAttempts).toBe(1);
        expect(scheduled).toHaveLength(1);
      });

      scheduled.shift()?.();
      await vi.waitFor(() => expect(sent).toEqual(["root hidden handoff"]));
      expect(guardAttempts).toBe(2);
      await supervisor.waitForQuiescence();
    } finally {
      await supervisor?.dispose();
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reloads an idle root from accepted Skill paths instead of raw home-policy settings", async () => {
    const harness = creatorHarness();
    const initial = researchAssistant({
      effectiveSkillPaths: ["/accepted/project/research-project-workflow"],
    });
    const state = mutableLiveConfiguration(initial);
    harness.deps.liveConfiguration = state.live;
    Object.assign(harness.rawSettings, {
      getGlobalSettings: () => ({ easyresearch: { enable_dot_agents_skill: true } }),
    });
    let resourceHost: RootResourceHost | undefined;
    harness.deps.createExtensionFactories = (({ binding }: { binding: AgentRuntimeBinding }) => [
      { name: "agent-definition", factory: createAgentDefinitionExtension(binding) },
    ]) as unknown as typeof harness.deps.createExtensionFactories;
    harness.deps.createResourceLoader = ((options: { extensionFactories: unknown[] }) => {
      resourceHost = new RootResourceHost(options);
      return resourceHost;
    }) as unknown as typeof harness.deps.createResourceLoader;
    harness.controls.prepareSession = (session) => {
      session.bindExtensions = async (bindings) => {
        session.bindCalls.push(bindings);
        await resourceHost?.discover("startup");
      };
      session.reload = async () => {
        await resourceHost?.reload();
        await resourceHost?.discover("reload");
      };
    };
    const creator = createPiAgentSessionCreator(harness.deps as never);
    const managedRoot = await creator({ cwd: "/project" });

    expect(managedRoot.binding.skillPaths()).toEqual(["/accepted/project/research-project-workflow"]);
    expect(resourceHost?.skillPaths).toEqual(["/accepted/project/research-project-workflow"]);

    state.publishSkills(researchAssistant({
      effectiveSkillPaths: ["/accepted/global/research-project-workflow"],
    }));

    await vi.waitFor(() => expect(resourceHost?.skillPaths).toEqual(["/accepted/global/research-project-workflow"]));
    expect(resourceHost?.reloadCalls).toBe(2);
    expect(harness.supervisors[0]?.runtimeCoherentCalls).toBe(1);
  });

  it("uses batched Pi steering for the root runtime and restores it after reload", async () => {
    const harness = creatorHarness();
    harness.controls.prepareSession = (session) => {
      session.reload = async () => {
        session.agent.steeringMode = "one-at-a-time";
      };
    };
    const creator = createPiAgentSessionCreator(harness.deps as never);

    const managedRoot = await creator({ cwd: "/project" });
    const session = managedRoot.session as FakeAgentSession;
    const bindings = session.bindCalls[0] as {
      commandContextActions: { reload(): Promise<void> };
    };

    expect(session.agent.steeringMode).toBe("all");
    await bindings.commandContextActions.reload();
    expect(session.agent.steeringMode).toBe("all");
  });

  it("opens a persisted root with the current Agent thinking level", async () => {
    const harness = creatorHarness();
    const creator = createPiAgentSessionCreator(harness.deps as never);

    const result = await creator({ cwd: "/project", sessionPath: "/sessions/old.jsonl", thinking: "max" });

    expect(harness.createdOptions[0]).toMatchObject({
      sessionManager: { kind: "open", value: "/sessions/old.jsonl" },
      thinkingLevel: "high",
    });
    expect(result.binding).toBeDefined();
  });

  it("finishes recovery before a resumed root constructs extensions or accepts work", async () => {
    const harness = creatorHarness();
    let releaseRecovery!: () => void;
    const recoveryGate = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    harness.controls.recover = () => recoveryGate;
    const creator = createPiAgentSessionCreator(harness.deps as never);

    const creating = creator({ cwd: "/project", sessionPath: "/sessions/old.jsonl" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(harness.calls.at(-1)?.name).toBe("recovery");
    expect(harness.calls.map(({ name }) => name)).not.toContain("supervisor");
    expect(harness.calls.map(({ name }) => name)).not.toContain("extensions");
    releaseRecovery();
    await creating;
    const order = harness.calls.map(({ name }) => name);
    expect(order.indexOf("recovery")).toBeLessThan(order.indexOf("extensions"));
    expect(order.indexOf("recovery")).toBeLessThan(order.indexOf("bind-extensions"));
  });

  it("never shares coordinator, supervisor, or extension state between root runtimes", async () => {
    const harness = creatorHarness();
    const creator = createPiAgentSessionCreator(harness.deps as never);

    const first = await creator({ cwd: "/project-a" });
    const second = await creator({ cwd: "/project-b" });

    expect(first.coordinator).not.toBe(second.coordinator);
    expect(first.supervisor).not.toBe(second.supervisor);
    expect(first.compaction).not.toBe(second.compaction);
    expect(first.stats).not.toBe(second.stats);
    expect(harness.extensionRuntimes).toEqual([
      expect.objectContaining({
        coordinator: first.coordinator,
        supervisor: first.supervisor,
        binding: first.binding,
        compaction: first.compaction,
        stats: first.stats,
      }),
      expect.objectContaining({
        coordinator: second.coordinator,
        supervisor: second.supervisor,
        binding: second.binding,
        compaction: second.compaction,
        stats: second.stats,
      }),
    ]);
    expect(harness.extensionRuntimes[0]?.publishTimelineEntry)
      .not.toBe(harness.extensionRuntimes[1]?.publishTimelineEntry);
  });

  it("disposes the unbound supervisor when extension construction fails", async () => {
    const harness = creatorHarness();
    harness.deps.createExtensionFactories = () => {
      throw new Error("extension construction failed");
    };
    const creator = createPiAgentSessionCreator(harness.deps as never);

    await expect(creator({ cwd: "/project" })).rejects.toThrow("extension construction failed");
    expect(harness.supervisors[0]?.disposeCalls).toBe(1);
  });

  it("preserves construction and cleanup failures in deterministic cleanup order", async () => {
    const harness = creatorHarness();
    const failures = [
      new Error("extension binding failed"),
      new Error("supervisor disposal failed"),
      new Error("session disposal failed"),
    ];
    const order: string[] = [];
    harness.controls.supervisorDispose = async () => {
      order.push("supervisor");
      throw failures[1];
    };
    harness.controls.prepareSession = (session) => {
      session.bindExtensions = async () => {
        order.push("binding");
        throw failures[0];
      };
      session.disposeImpl = () => {
        order.push("session");
        throw failures[2];
      };
    };
    const creator = createPiAgentSessionCreator(harness.deps as never);

    const adapter = new PiSessionFactory(creator).create({ cwd: "/project" });
    const error = await adapter.start().then(
      () => undefined,
      (failure) => failure as AggregateError,
    );

    expect(error).toBeInstanceOf(AggregateError);
    expect(error?.errors).toEqual(failures);
    expect(order).toEqual(["binding", "supervisor", "session"]);
    expect(harness.supervisors[0]?.disposeCalls).toBe(1);
  });

  it("rejects generation zero before creating resources or a malformed AgentSession", async () => {
    const createResourceLoader = vi.fn(() => ({ reload: async () => {} }));
    const createAgentSession = vi.fn(async () => ({ session: bindableSession([]) }));
    const unavailable: LiveConfiguration = {
      ...liveConfiguration(),
      generation: 0,
      error: "safe configuration error",
      isCurrent: () => false,
      resolveAgents: async () => {
        throw new ConfigurationUnavailableError();
      },
    };
    const creator = createPiAgentSessionCreator({
      agentDir: "/agent",
      liveConfiguration: unavailable,
      ...runtimeOwnerDeps(),
      createExtensionFactories: () => [],
      createSessionManager: () => ({} as never),
      openSessionManager: () => ({} as never),
      createSettingsManager: () => fakeSettingsManager({}),
      createModelRuntime: async () => ({
        refresh: async () => {},
        getModel: () => undefined,
        ...modelReadiness(undefined),
        getError: () => undefined,
      }),
      createResourceLoader,
      createAgentSession,
      resolveAutomaticModel: async () => undefined,
    });

    await expect(creator({ cwd: "/project" })).rejects.toThrow(/No valid configuration/i);
    expect(createResourceLoader).not.toHaveBeenCalled();
    expect(createAgentSession).not.toHaveBeenCalled();
  });

  it("disposes binding ownership when resource loading fails before session creation", async () => {
    const disposeRuntime = vi.fn();
    const releaseProject = vi.fn(async () => {});
    const live = liveConfiguration();
    live.acquireProject = async (cwd) => ({ cwd, release: releaseProject });
    const createAgentSession = vi.fn(async () => ({ session: bindableSession([]) }));
    const creator = createPiAgentSessionCreator({
      agentDir: "/agent",
      liveConfiguration: live,
      ...runtimeOwnerDeps(),
      createExtensionFactories: () => [],
      createSessionManager: () => ({} as never),
      openSessionManager: () => ({} as never),
      createSettingsManager: () => fakeSettingsManager({}),
      createModelRuntime: async () => ({
        refresh: async () => {},
        getModel: () => model,
        ...modelReadiness(model),
        getError: () => undefined,
        dispose: disposeRuntime,
      }),
      createResourceLoader: () => ({
        reload: async () => {
          throw new Error("resource reload failed");
        },
      }),
      createAgentSession,
      resolveAutomaticModel: async () => undefined,
    });

    await expect(creator({ cwd: "/project" })).rejects.toThrow("resource reload failed");

    expect(disposeRuntime).toHaveBeenCalledTimes(1);
    expect(releaseProject).toHaveBeenCalledTimes(1);
    expect(createAgentSession).not.toHaveBeenCalled();
  });

  it("disposes the Pi session even when binding cleanup also fails after attach rejection", async () => {
    let generation = 1;
    let currentAgent = researchAssistant({ systemPrompt: "v1" });
    const live: LiveConfiguration = {
      get generation() {
        return generation;
      },
      availabilityEpoch: 1,
      error: null,
      compactionPolicy: { triggerPercent: 70, globalEnabled: true, globalKeepRecentTokens: 20_000 },
      apiUsageSettings: { showApiUsageDetails: false },
      sessionTitleSettings: { autoSessionTitle: true },
      providerTimeoutSettings: { timeoutMs: 3_600_000, source: "default" },
      skillPolicy: { enableDotAgentsSkill: false },
      start: async () => {},
      synchronize: async () => ({ status: "unchanged", generation, availabilityEpoch: 1, error: null }),
      acquireProject: async (cwd) => ({ cwd, release: async () => {} }),
      notify: async () => ({ status: "unchanged", generation, availabilityEpoch: 1, error: null }),
      isCurrent: (candidate) => candidate === generation,
      resolveAgents: async () => [currentAgent],
      subscribe: () => () => {
        throw new Error("unsubscribe failed");
      },
      close: async () => {},
    };
    const calls: Array<{ name: string; value?: unknown }> = [];
    const session = bindableSession(calls);
    session.bindExtensions = async () => {
      currentAgent = researchAssistant({ systemPrompt: "v2" });
      generation = 2;
    };
    session.reload = async () => {
      throw new Error("reload failed");
    };
    const creator = createPiAgentSessionCreator({
      agentDir: "/agent",
      liveConfiguration: live,
      ...runtimeOwnerDeps(),
      createExtensionFactories: () => [],
      createSessionManager: () => ({} as never),
      openSessionManager: () => ({} as never),
      createSettingsManager: () => fakeSettingsManager({}),
      createModelRuntime: async () => ({
        refresh: async () => {},
        getModel: () => model,
        ...modelReadiness(model),
        getError: () => undefined,
      }),
      createResourceLoader: () => ({ reload: async () => {} }),
      createAgentSession: async () => ({ session }),
      resolveAutomaticModel: async () => undefined,
    });

    await expect(creator({ cwd: "/project" })).rejects.toThrow();

    expect(session.disposeCalls).toBe(1);
  });

  it("disposes a partially constructed creator session before its stable runtime binding", async () => {
    const order: string[] = [];
    const live: LiveConfiguration = {
      ...liveConfiguration(),
      subscribe: () => {
        throw new Error("attach failed");
      },
    };
    const session = bindableSession([]);
    session.dispose = () => {
      order.push("session");
    };
    const creator = createPiAgentSessionCreator({
      agentDir: "/agent",
      liveConfiguration: live,
      ...runtimeOwnerDeps(),
      createExtensionFactories: () => [],
      createSessionManager: () => ({} as never),
      openSessionManager: () => ({} as never),
      createSettingsManager: () => fakeSettingsManager({}),
      createModelRuntime: async () => ({
        refresh: async () => {},
        getModel: () => model,
        ...modelReadiness(model),
        getError: () => undefined,
        dispose: () => {
          order.push("binding");
        },
      }),
      createResourceLoader: () => ({ reload: async () => {} }),
      createAgentSession: async () => ({ session }),
      resolveAutomaticModel: async () => undefined,
    });

    await expect(creator({ cwd: "/project" })).rejects.toThrow("attach failed");

    expect(order).toEqual(["session", "binding"]);
  });

  it("hands failed creator cleanup to the adapter for deterministic retry", async () => {
    let generation = 1;
    let currentAgent = researchAssistant({ systemPrompt: "v1" });
    let unsubscribeCalls = 0;
    const live: LiveConfiguration = {
      get generation() {
        return generation;
      },
      availabilityEpoch: 1,
      error: null,
      compactionPolicy: { triggerPercent: 70, globalEnabled: true, globalKeepRecentTokens: 20_000 },
      apiUsageSettings: { showApiUsageDetails: false },
      sessionTitleSettings: { autoSessionTitle: true },
      providerTimeoutSettings: { timeoutMs: 3_600_000, source: "default" },
      skillPolicy: { enableDotAgentsSkill: false },
      start: async () => {},
      synchronize: async () => ({ status: "unchanged", generation, availabilityEpoch: 1, error: null }),
      acquireProject: async (cwd) => ({ cwd, release: async () => {} }),
      notify: async () => ({ status: "unchanged", generation, availabilityEpoch: 1, error: null }),
      isCurrent: (candidate) => candidate === generation,
      resolveAgents: async () => [currentAgent],
      subscribe: () => () => {
        unsubscribeCalls += 1;
        if (unsubscribeCalls === 1) throw new Error("unsubscribe failed");
      },
      close: async () => {},
    };
    const session = bindableSession([]);
    session.bindExtensions = async () => {
      currentAgent = researchAssistant({ systemPrompt: "v2" });
      generation = 2;
    };
    session.reload = async () => {
      throw new Error("reload failed");
    };
    session.dispose = vi.fn()
      .mockImplementationOnce(() => {
        throw new Error("session disposal failed");
      })
      .mockImplementationOnce(() => {});
    const creator = createPiAgentSessionCreator({
      agentDir: "/agent",
      liveConfiguration: live,
      ...runtimeOwnerDeps(),
      createExtensionFactories: () => [],
      createSessionManager: () => ({} as never),
      openSessionManager: () => ({} as never),
      createSettingsManager: () => fakeSettingsManager({}),
      createModelRuntime: async () => ({
        refresh: async () => {},
        getModel: () => model,
        ...modelReadiness(model),
        getError: () => undefined,
      }),
      createResourceLoader: () => ({ reload: async () => {} }),
      createAgentSession: async () => ({ session }),
      resolveAutomaticModel: async () => undefined,
    });
    const adapter = new PiSessionFactory(creator).create({ cwd: "/project" });

    await expect(adapter.start()).rejects.toThrow();
    expect(unsubscribeCalls).toBe(0);
    expect(session.dispose).toHaveBeenCalledTimes(1);

    await expect(adapter.stop()).rejects.toThrow("unsubscribe failed");

    expect(unsubscribeCalls).toBe(1);
    expect(session.dispose).toHaveBeenCalledTimes(2);

    await adapter.stop();

    expect(unsubscribeCalls).toBe(2);
    expect(session.dispose).toHaveBeenCalledTimes(2);
  });
});

describe("DirectSessionAdapter steer lifecycle (ADR-083)", () => {
  it("exposes pending steering messages from the Pi session", async () => {
    const session = new FakeAgentSession();
    session.steeringMessages = ["note one", "note two"];
    const factory = new PiSessionFactory(async () => created(session));
    const adapter = factory.create({ cwd: "/project" });
    await adapter.start();

    expect(adapter.getSteeringMessages()).toEqual(["note one", "note two"]);
  });

  it("keeps a user steer containing literal supervisor tag names visible", async () => {
    const literal = "Please preserve <agent_status>status</agent_status> and <agent_handoff>handoff</agent_handoff>.";
    const session = new FakeAgentSession();
    session.steeringMessages = [literal];
    const factory = new PiSessionFactory(async () => created(session));
    const adapter = factory.create({ cwd: "/project" });
    const events: unknown[] = [];
    adapter.onEvent((event) => events.push(event));
    await adapter.start();

    session.listeners.forEach((listener) => listener({
      type: "queue_update",
      steering: [literal],
      followUp: [],
    }));

    expect(adapter.getSteeringMessages()).toEqual([literal]);
    expect(events).toContainEqual({ type: "queue_update", steering: [literal], followUp: [] });
  });

  it("leaves queued user and hidden supervisor steers intact when the run settles", async () => {
    const session = new FakeAgentSession();
    session.steeringMessages = ["undelivered note"];
    const runtime = managed(session, session.sessionId, {
      supervisor: { isQuiescent: () => false },
    });
    const factory = new PiSessionFactory(async () => runtime);
    const adapter = factory.create({ cwd: "/project" });
    const events: unknown[] = [];
    adapter.onEvent((event) => events.push(event));
    await adapter.start();

    runtime.coordinator.emit({
      type: "subagent_supervisor",
      agentId: "search_0",
      status: "working",
    });
    session.listeners.forEach((listener) => listener({ type: "agent_settled" }));

    expect(session.clearQueueCalls).toBe(0);
    expect(adapter.getSteeringMessages()).toEqual(["undelivered note"]);
    expect(adapter.hasBackgroundWork()).toBe(true);
    expect(events).toEqual([
      { type: "subagent_supervisor", agentId: "search_0", status: "working" },
      { type: "agent_settled" },
    ]);
  });

  it("does not clear the queue for unrelated events", async () => {
    const session = new FakeAgentSession();
    const factory = new PiSessionFactory(async () => created(session));
    const adapter = factory.create({ cwd: "/project" });
    await adapter.start();

    session.listeners.forEach((listener) => listener({ type: "agent_start" }));

    expect(session.clearQueueCalls).toBe(0);
  });

  it("resolves the Web prompt at preflight acceptance, not at run settlement (ADR-083)", async () => {
    const session = new FakeAgentSession();
    let runSettled = false;
    let preflightAccepted = false;
    const runGate = (() => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    })();
    session.promptImpl = async (_message, options) => {
      options?.preflightResult?.("started");
      preflightAccepted = true;
      await runGate.promise;
      runSettled = true;
    };
    const factory = new PiSessionFactory(async () => created(session));
    const adapter = factory.create({ cwd: "/project" });
    await adapter.start();

    const webPrompt = adapter.prompt("steer note");
    // The Web request must resolve as soon as the prompt is accepted, before
    // the underlying run settles (which would hold the composer disabled).
    await webPrompt;

    expect(preflightAccepted).toBe(true);
    expect(runSettled).toBe(false);
    runGate.release();
  });

  it("renames a live root without a selected model or a prompt", async () => {
    const session = new FakeAgentSession();
    session.model = undefined;
    session.agent.state.model = undefined;
    const adapter = new PiSessionFactory(async () => created(session)).create({ cwd: "/project" });
    await adapter.start();
    try {
      await expect(adapter.prompt("/name Paper v2")).resolves.toBe("handled");
      expect(session.sessionName).toBe("Paper v2");
      await expect(adapter.prompt("/name  lazyresearch:search")).rejects.toMatchObject({ status: 400 });
      expect(session.sessionName).toBe("Paper v2");
      expect(session.promptCalls).toEqual([]);
    } finally { await adapter.stop(); }
  });

  it("distinguishes a handled command from an actual steer and only promotes on queueing", async () => {
    const session = new FakeAgentSession();
    const runtime = created(session);
    const promote = vi.fn(async () => {});
    const adapter = new PiSessionFactory(async () => runtime).create({ cwd: "/project" });
    await adapter.start();
    try {
      Object.assign(runtime, { shellManager: { promote, hasWork: () => false } });
      session.promptImpl = async (text, options) => options?.preflightResult?.(text === "/clear" ? "handled" : "queued");
      await expect(adapter.prompt("/clear")).resolves.toBe("handled");
      expect(promote).not.toHaveBeenCalled();
      await adapter.prompt("new user steer");
      expect(promote).toHaveBeenCalledWith(session.sessionId);
    } finally { delete runtime.shellManager; await adapter.stop(); }
  });

  it("rejects the Web prompt with MODEL_REQUIRED before Pi preflight", async () => {
    const session = new FakeAgentSession();
    session.model = undefined;
    session.agent.state.model = undefined;
    const factory = new PiSessionFactory(async () => created(session));
    const adapter = factory.create({ cwd: "/project" });
    await adapter.start();

    await expect(adapter.prompt("hello")).rejects.toMatchObject({ code: "MODEL_REQUIRED" });
    expect(session.promptCalls).toEqual([]);
  });

  it("preserves admitted steers when only the current run is interrupted", async () => {
    const session = new FakeAgentSession();
    session.steeringMessages = ["queued note"];
    const factory = new PiSessionFactory(async () => created(session));
    const adapter = factory.create({ cwd: "/project" });
    await adapter.start();

    await adapter.abort();

    expect(session.clearQueueCalls).toBe(0);
    expect(session.abortCalls).toBe(1);
    expect(adapter.getSteeringMessages()).toEqual(["queued note"]);
  });

});
