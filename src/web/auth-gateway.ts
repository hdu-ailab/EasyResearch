import {
  assembleProviderInfo,
  singleFlightGuard,
  summarizeCredential,
  framePromptEvent,
  frameNotifyEvent,
  type AuthProviderInfoDto,
  type SingleFlightGuard,
  type CredentialSummary,
} from "./auth-gateway-logic";
import { createAuthFlowStore, type AuthFlowStore } from "./auth-flow-store";
import { scheduleTimeout } from "../runtime/long-timeout";
import type { AuthFlowEventDto, ModelOptionDto } from "./contracts";
import type { Logger } from "../runtime/logger";

// Type-only imports of Pi SDK types (erased at compile time; safe before
// `importPi()` has bootstrapped the easyresearch identity).
// `AuthStatus` isn't exported at the `@earendil-works/pi-coding-agent`
// package root (it lives in `core/provider-composer.ts`), so we mirror its
// expected shape here. authorize against the real type via the
// `AuthModelRuntime` consumer below.
import type {
  AuthInteraction,
  AuthPrompt,
  AuthEvent,
  Credential,
  AuthCheck,
  AuthOperationOptions,
} from "@earendil-works/pi-ai";

export interface AuthStatusLike {
  configured: boolean;
  source?: string;
  label?: string;
}

export type AuthFlowId = string;
export type AuthType = "api_key" | "oauth";

const SAFE_LOGOUT_SYNCHRONIZATION_ERROR =
  "Credential removal was saved, but local model state could not be synchronized.";

export interface AuthGatewaySettings {
  /** Flow timeout in ms. `0` disables it; `-1` never expires. Default 10 min. */
  timeoutMs: number;
  /** Optional info/warn logger (ADR-039). Secrets are never logged. */
  logger?: Pick<Logger, "info" | "warn">;
  /** Provider ids declared in `models.json` (custom providers), for pinning. */
  modelsJsonProviderIds?: () => Promise<ReadonlySet<string>>;
  /** Provider ids captured by the same transaction as the accepted runtime. */
  acceptedModelsJsonProviderIds?: () => ReadonlySet<string>;
  /** Explicit keyless custom providers captured with the accepted runtime. */
  acceptedNoAuthProviderIds?: () => ReadonlySet<string>;
  /**
   * Daemon-owned accepted-catalog synchronization. When present, routine
   * readers must not refresh the accepted runtime in place.
   */
  synchronizeCatalog?: () => Promise<void>;
  /** Publish a daemon availability epoch after credentials change. */
  onModelsChanged?: () => Promise<void>;
  /** Auth mutations must not refresh the daemon's accepted provider catalog. */
  createAuthRuntime?: (providerId: string) => Promise<AuthOperationRuntime>;
}

export interface AuthOperationRuntime {
  readonly runtime: Pick<AuthModelRuntime, "login" | "logout">;
  dispose(): void | Promise<void>;
}

/** Minimal view of `ModelRuntime` this gateway relies on. */
export interface AuthModelRuntime {
  getProviders(): readonly { id: string; name: string; auth?: any }[];
  getProvider(providerId: string): { id: string; name: string; auth?: any } | undefined;
  getModels(): Iterable<{
    provider: string;
    id: string;
    reasoning: boolean;
    thinkingLevelMap?: Record<string, string | null>;
  }>;
  getAvailableSnapshot(): readonly {
    provider: string;
    id: string;
    reasoning: boolean;
    thinkingLevelMap?: Record<string, string | null>;
  }[];
  getAvailable(): Promise<ReturnType<AuthModelRuntime["getAvailableSnapshot"]>>;
  getError(): string | undefined;
  getProviderAuthStatus(providerId: string): AuthStatusLike;
  checkAuth(providerId: string): Promise<AuthCheck | undefined>;
  login(providerId: string, type: AuthType, interaction: AuthInteraction): Promise<Credential>;
  logout(providerId: string, options?: AuthOperationOptions): Promise<void>;
  refresh(options: {
    allowNetwork?: boolean;
    providers?: readonly string[];
    signal?: AbortSignal;
  }): Promise<{ aborted: boolean; errors: ReadonlyMap<string, Error> }>;
}

export class AuthGatewayError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "AuthGatewayError";
  }
}

export interface PreflightRequest {
  flowId: AuthFlowId;
  providerId: string;
  type: AuthType;
}

export type RunFlowRequest = PreflightRequest;

export interface AuthGateway {
  refreshCatalog(): Promise<void>;
  listModels(): Promise<ModelOptionDto[]>;
  listProviders(): Promise<AuthProviderInfoDto[]>;
  preflight(req: PreflightRequest): Promise<void>;
  runFlow(req: RunFlowRequest): Promise<void>;
  logout(providerId: string): Promise<void>;
  withProviderDeletion<T>(providerId: string, operation: () => Promise<T>): Promise<T>;
  activeFlow(): AuthFlowId | null;
  store(): AuthFlowStore;
  /**
   * Used by tests to seed the single-flight lock with an externally-tracked
   * flowId. Production paths use `preflight`/`runFlow` only.
   */
  markExternalControl(flowId: AuthFlowId, ctrl: AbortController): void;
  shutdown(): Promise<void>;
  beginShutdown(): void;
}

export function createAuthGateway(
  runtime: AuthModelRuntime,
  store: AuthFlowStore = createAuthFlowStore(),
  settings: AuthGatewaySettings = { timeoutMs: 600_000 },
): AuthGateway {
  const guard = singleFlightGuard();
  const externalAbortMap = new Map<AuthFlowId, { controller: AbortController; providerId?: string }>();
  const { logger } = settings;
  let refreshPromise: Promise<void> | undefined;
  let modelsJsonProviderIds: ReadonlySet<string> = new Set();
  let noAuthProviderIds: ReadonlySet<string> = new Set();
  const activeOperations = new Set<Promise<unknown>>();
  const providerOperations = new Map<string, Promise<void>>();
  const shutdownController = new AbortController();
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | undefined;

  const shutdownError = (): AuthGatewayError =>
    new AuthGatewayError(503, "provider authentication is shutting down");

  const trackOperation = <T>(operation: Promise<T>): Promise<T> => {
    activeOperations.add(operation);
    void operation.then(
      () => activeOperations.delete(operation),
      () => activeOperations.delete(operation),
    );
    return operation;
  };

  const ownOperation = <T>(start: () => Promise<T>): Promise<T> => {
    if (shuttingDown) return Promise.reject(shutdownError());
    return trackOperation(start());
  };

  const serializeProviderOperation = async <T>(
    providerId: string,
    signal: AbortSignal,
    operation: () => Promise<T>,
  ): Promise<T> => {
    const previous = providerOperations.get(providerId) ?? Promise.resolve();
    const settled = Promise.withResolvers<void>();
    // A cancelled waiter may release early, but its successors still wait for
    // the preceding operation rather than overtaking it.
    const tail = previous.then(() => settled.promise);
    providerOperations.set(providerId, tail);
    void tail.then(() => {
      if (providerOperations.get(providerId) === tail) providerOperations.delete(providerId);
    });
    const aborted = Promise.withResolvers<never>();
    const onAbort = () => aborted.reject(signal.reason);
    try {
      signal.throwIfAborted();
      signal.addEventListener("abort", onAbort, { once: true });
      await Promise.race([previous, aborted.promise]);
      signal.throwIfAborted();
      return await operation();
    } finally {
      signal.removeEventListener("abort", onAbort);
      settled.resolve();
    }
  };

  const assertRuntimeHealthy = (): void => {
    const semanticError = runtime.getError();
    if (semanticError) {
      throw new Error("Model catalog refresh failed", { cause: semanticError });
    }
  };

  const acquireAuthRuntime = async (providerId: string): Promise<AuthOperationRuntime> => {
    if (settings.createAuthRuntime) return settings.createAuthRuntime(providerId);
    if (settings.synchronizeCatalog) throw new Error("An isolated authentication runtime is required.");
    return { runtime, dispose() {} };
  };

  const refreshLocal = (): Promise<void> =>
    refreshPromise ??= (async () => {
      let synchronizedProviderIds: ReadonlySet<string>;
      if (settings.synchronizeCatalog) {
        await settings.synchronizeCatalog();
        synchronizedProviderIds = settings.acceptedModelsJsonProviderIds?.() ?? new Set();
      } else {
        const result = await runtime.refresh({ allowNetwork: false });
        if (result.aborted || result.errors.size > 0) throw firstRefreshError(result);
        assertRuntimeHealthy();
        synchronizedProviderIds = settings.modelsJsonProviderIds
          ? await settings.modelsJsonProviderIds()
          : new Set();
      }
      modelsJsonProviderIds = synchronizedProviderIds;
      noAuthProviderIds = settings.acceptedNoAuthProviderIds?.() ?? new Set();
    })()
      .finally(() => {
        refreshPromise = undefined;
      });

  const preflight = async (req: PreflightRequest): Promise<void> => {
    if (!guard.tryAcquire(req.flowId)) throw new AuthGatewayError(409, "another auth flow is active");
    const shutdownCtrl = new AbortController();
    externalAbortMap.set(req.flowId, { controller: shutdownCtrl, providerId: req.providerId });
    try {
      // Own cancellation before catalog sync, but keep that sync outside the
      // credential queue: deletion's configuration acceptance must not wait on it.
      await refreshLocal();
      if (shuttingDown) throw shutdownError();
      const provider = runtime.getProvider(req.providerId);
      if (!provider) throw new AuthGatewayError(404, `unknown provider: ${req.providerId}`);
      if (shutdownCtrl.signal.aborted) throw new AuthGatewayError(409, "Authentication was cancelled.");
      if (noAuthProviderIds.has(req.providerId)) {
        throw new AuthGatewayError(400, `provider ${req.providerId} is a no-auth endpoint`);
      }
      const auth = provider.auth ?? {};
      const hasMethod =
        (req.type === "api_key" && auth.apiKey) || (req.type === "oauth" && auth.oauth);
      if (!hasMethod) {
        throw new AuthGatewayError(400, `provider ${req.providerId} has no ${req.type} auth method`);
      }
      store.create(req.flowId, shutdownCtrl.signal);
    } catch (error) {
      externalAbortMap.delete(req.flowId);
      guard.release(req.flowId);
      throw error;
    }
  };

  const executeFlow = async (req: RunFlowRequest): Promise<void> => {
    if (guard.active() !== req.flowId) {
      throw new AuthGatewayError(409, "auth flow was not reserved");
    }
    const rec = store.get(req.flowId);
    if (!rec) throw new AuthGatewayError(409, "auth flow was not registered");
    logger?.info("auth login start", { provider: req.providerId, type: req.type, flowId: req.flowId });

    let timedOut = false;
    let cancelTimeout: (() => void) | undefined;
    if (settings.timeoutMs > 0) {
      cancelTimeout = scheduleTimeout(settings.timeoutMs, () => {
        timedOut = true;
        rec.abortController.abort();
      });
    }

    const interaction: AuthInteraction = {
      signal: rec.abortController.signal,
      prompt(p: AuthPrompt) {
        const ev = framePromptEvent(p as never) as never as AuthFlowEventDto;
        store.emitPrompt(req.flowId, ev);
        return store.awaitRespond(req.flowId);
      },
      notify(e: AuthEvent) {
        store.emit(req.flowId, {
          type: "notify",
          event: frameNotifyEvent(e as never) as never,
        });
      },
    };
    try {
      const credential = await serializeProviderOperation(req.providerId, rec.abortController.signal, async () => {
        const operation = await acquireAuthRuntime(req.providerId);
        try {
          return await operation.runtime.login(req.providerId, req.type, interaction);
        } finally {
          await operation.dispose();
        }
      });
      let warning: string | undefined;
      // Only unmanaged catalogs may refresh in place. The daemon's isolated
      // native auth collection commits credentials; availability is published below.
      if (!settings.synchronizeCatalog) {
        try {
          const res = await runtime.refresh({ providers: [req.providerId], signal: AbortSignal.timeout(15_000) });
          if (res.aborted) warning = "Catalog refresh timed out; models may not refresh until restart.";
          else if (res.errors.size > 0) warning = "Credential saved; models may not refresh until restart.";
        } catch {
          warning = "Credential saved; models may not refresh until restart.";
        }
      }
      try {
        await settings.onModelsChanged?.();
      } catch {
        warning ??= "Credential saved; models may not refresh until restart.";
      }
      const summary = summarizeCredential(credential as never) as never as CredentialSummary;
      store.terminate(req.flowId, {
        type: "done",
        credential: summary as never,
        warning,
      });
      logger?.info("auth login done", {
        provider: req.providerId,
        flowId: req.flowId,
        outcome: warning ? "sync-error" : "ok",
      });
    } catch (err) {
      if (isCredentialSynchronizationError(err, "login")) {
        // Credential committed, local snapshot sync failed (ADR-065). Success
        // with a warning, never an error.
        const committed = (err as { credential?: Credential }).credential;
        const summary = (committed
          ? summarizeCredential(committed as never)
          : { type: "api_key" }) as never as CredentialSummary;
        try {
          await settings.onModelsChanged?.();
        } catch {
          // The credential is already committed; retain warning-only semantics.
        }
        store.terminate(req.flowId, {
          type: "done",
          credential: summary,
          warning: "Credential saved; models may not refresh until restart.",
        });
        logger?.info("auth login done", { provider: req.providerId, flowId: req.flowId, outcome: "sync-error" });
      } else {
        const reason: "aborted" | "timeout" | "reject" = timedOut
          ? "timeout"
          : err instanceof DOMException && err.name === "AbortError"
            ? "aborted"
            : "reject";
        store.terminate(req.flowId, {
          type: "error",
          message: err instanceof Error ? err.message : String(err),
          reason,
        });
      }
    } finally {
      cancelTimeout?.();
      guard.release(req.flowId);
      externalAbortMap.delete(req.flowId);
    }
  };

  const runFlow = (req: RunFlowRequest): Promise<void> => {
    if (shuttingDown) {
      const rec = store.get(req.flowId);
      rec?.abortController.abort();
      if (rec && !rec.terminated) {
        store.terminate(req.flowId, {
          type: "error",
          message: "Authentication was cancelled.",
          reason: "aborted",
        });
      }
      guard.release(req.flowId);
      externalAbortMap.delete(req.flowId);
      return Promise.resolve();
    }
    return trackOperation(executeFlow(req));
  };

  return {
    refreshCatalog: () => ownOperation(refreshLocal),
    listModels: () => ownOperation(async () => {
      await refreshLocal();
      const available = new Set(
        runtime.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`),
      );
      return [...runtime.getModels()].map((model) => ({
        provider: model.provider,
        id: model.id,
        reasoning: model.reasoning,
        thinkingLevelMap: model.thinkingLevelMap ? { ...model.thinkingLevelMap } : undefined,
        available: available.has(`${model.provider}\0${model.id}`),
        authRequired:
          !available.has(`${model.provider}\0${model.id}`)
          && !runtime.getProviderAuthStatus(model.provider).configured,
      }));
    }),
    listProviders: () => ownOperation(async () => {
      await refreshLocal();
      const providers = runtime.getProviders();
      const out: AuthProviderInfoDto[] = [];
      for (const p of providers) {
        if (noAuthProviderIds.has(p.id)) {
          out.push({
            ...assembleProviderInfo(
              { ...p, auth: {} },
              { configured: true, source: "no-auth endpoint" },
              undefined,
              modelsJsonProviderIds,
            ),
            noAuth: true,
          });
          continue;
        }
        const status = runtime.getProviderAuthStatus(p.id);
        let authCheck: AuthCheck | undefined;
        try {
          authCheck = await runtime.checkAuth(p.id);
        } catch {
          authCheck = undefined;
        }
        out.push(
          assembleProviderInfo(
            p as never,
            { configured: status?.configured ?? false, source: status?.source },
            authCheck as never,
            modelsJsonProviderIds,
          ),
        );
      }
      return out;
    }),
    preflight: (req) => ownOperation(() => preflight(req)),
    runFlow,
    logout: (providerId) => ownOperation(() => serializeProviderOperation(providerId, shutdownController.signal, async () => {
      await refreshLocal();
      if (!runtime.getProvider(providerId)) {
        throw new AuthGatewayError(404, `unknown provider: ${providerId}`);
      }
      if (noAuthProviderIds.has(providerId)) return;
      const operation = await acquireAuthRuntime(providerId);
      try {
        try {
          await operation.runtime.logout(providerId, { signal: shutdownController.signal });
        } catch (error) {
          if (!isCredentialSynchronizationError(error, "logout")) throw error;
          try {
            await settings.onModelsChanged?.();
          } catch {
            // Credential removal already committed; preserve the fixed safe error.
          }
          throw new AuthGatewayError(500, SAFE_LOGOUT_SYNCHRONIZATION_ERROR);
        }
        try {
          await settings.onModelsChanged?.();
        } catch {
          throw new AuthGatewayError(500, SAFE_LOGOUT_SYNCHRONIZATION_ERROR);
        }
        logger?.info("auth logout", { provider: providerId, outcome: "ok" });
      } finally {
        await operation.dispose();
      }
    })),
    withProviderDeletion: (providerId, operation) => ownOperation(() => {
      // Reserve before cancellation: later logins must wait through catalog and
      // credential cleanup, including when an older flow has not started yet.
      const deletion = serializeProviderOperation(providerId, shutdownController.signal, operation);
      for (const [flowId, owner] of externalAbortMap) {
        if (owner.providerId === providerId) {
          owner.controller.abort();
          store.cancel(flowId);
        }
      }
      return deletion;
    }),
    activeFlow: () => guard.active(),
    store: () => store,
    markExternalControl(flowId, ctrl) {
      externalAbortMap.set(flowId, { controller: ctrl });
      guard.tryAcquire(flowId);
    },
    beginShutdown() { shuttingDown = true; },
    shutdown() {
      if (shutdownPromise) return shutdownPromise;
      shuttingDown = true;
      shutdownController.abort();
      for (const { controller } of externalAbortMap.values()) controller.abort();
      shutdownPromise = Promise.allSettled([...activeOperations]).then(async () => {
        await Promise.all(providerOperations.values());
        externalAbortMap.clear();
      });
      return shutdownPromise;
    },
  };
}

// Silence the unused-import lint when `SingleFlightGuard`/`CredentialSummary`
// type helpers are referenced only via JSDoc; they are exported above for
// external test consumers.
export type { SingleFlightGuard, CredentialSummary };

/**
 * Detect Pi's `CredentialSynchronizationError` by name and committed-credential
 * shape, avoiding a value import of `@earendil-works/pi-coding-agent` (which
 * would violate the bootstrap boundary). Login carries its committed
 * credential; logout deliberately carries `undefined` after removal commits.
 */
function isCredentialSynchronizationError(err: unknown, operation: "login" | "logout"): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    name?: unknown;
    providerId?: unknown;
    operation?: unknown;
    credential?: unknown;
  };
  return (
    e.name === "CredentialSynchronizationError" &&
    typeof e.providerId === "string" &&
    e.operation === operation &&
    (operation === "logout" ? e.credential === undefined : typeof e.credential === "object")
  );
}

function firstRefreshError(result: {
  aborted: boolean;
  errors: ReadonlyMap<string, Error>;
}): Error {
  const error = result.errors.values().next().value;
  return error ?? new Error("Model catalog refresh aborted");
}
