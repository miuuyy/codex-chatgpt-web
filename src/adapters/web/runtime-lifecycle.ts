import type { Page } from "playwright-core";
import type { CodexParsedRequest } from "../../types";
import type {
  LauncherAcquisitionKind,
  LauncherBrowserConnection,
} from "../../launcher-browser-host";
import {
  closeLauncherBrowserTurn,
  endLauncherBrowserTurn,
  heartbeatLauncherBrowserTurn,
  resolveLauncherDescriptorPath,
  startLauncherBrowserTurn,
} from "./launcher-runtime";
import type { LocalBrowserRuntime } from "./local-browser-runtime";
import { PerformanceTurnContext } from "./execution/performance-turn-context";
import type {
  WebProviderDefinition,
  WebTurnFinalStatus,
} from "./definition";

export interface WebRuntimeLifecycleOps {
  resolveDescriptorPath: typeof resolveLauncherDescriptorPath;
  startTurn: typeof startLauncherBrowserTurn;
  endTurn: typeof endLauncherBrowserTurn;
  heartbeatTurn: typeof heartbeatLauncherBrowserTurn;
  closeTurn: typeof closeLauncherBrowserTurn;
}

const defaultLifecycleOps: WebRuntimeLifecycleOps = {
  resolveDescriptorPath: resolveLauncherDescriptorPath,
  startTurn: startLauncherBrowserTurn,
  endTurn: endLauncherBrowserTurn,
  heartbeatTurn: heartbeatLauncherBrowserTurn,
  closeTurn: closeLauncherBrowserTurn,
};

export interface AcquiredWebTurnSurface {
  performanceContext?: PerformanceTurnContext;
  descriptorPath?: string;
  launcherConnection: LauncherBrowserConnection | null;
  page: Page | null;
  surfaceId?: string;
  leaseConversationId?: string;
  launcherReused: boolean;
  acquisitionKind?: LauncherAcquisitionKind;
  leaseStarted: boolean;
  heartbeat?: () => Promise<void>;
}

export async function acquireWebTurnSurface(options: {
  definition: WebProviderDefinition;
  localBrowser?: LocalBrowserRuntime;
  turnTraceId: string;
  conversationKey?: string;
  connectorIdentity?: string;
  omitConnectorIdentity?: boolean;
  conversationIntent?: "new" | "resume" | "unknown";
  initialUrl?: string;
  profileId?: string;
  abortSignal?: AbortSignal;
  ops?: Partial<WebRuntimeLifecycleOps>;
}): Promise<AcquiredWebTurnSurface> {
  const {
    definition,
    localBrowser,
    turnTraceId,
    conversationKey,
    connectorIdentity: overrideConnectorIdentity,
    omitConnectorIdentity,
    initialUrl,
    profileId,
    abortSignal,
  } = options;
  const ops: WebRuntimeLifecycleOps = {
    ...defaultLifecycleOps,
    ...options.ops,
  };

  const manageInEngine =
    definition.policies?.manageLauncherLeaseInEngine ?? true;
  if (!manageInEngine) {
    return {
      launcherConnection: null,
      page: null,
      launcherReused: false,
      leaseStarted: false,
    };
  }

  const descriptorPath = ops.resolveDescriptorPath(
    definition.browser.descriptorPath,
    definition.browser.descriptorSubdirs,
  );
  let launcherConnection: LauncherBrowserConnection | null = null;
  let page: Page | null = null;
  let surfaceId: string | undefined;
  let leaseConversationId: string | undefined;
  let launcherReused = false;
  let acquisitionKind: LauncherAcquisitionKind | undefined;
  let leaseStarted = false;
  let launcherError: Error | null = null;

  if (descriptorPath) {
    try {
      const session = await ops.startTurn({
        descriptorPath,
        activity: {
          phase: "start",
          traceId: turnTraceId,
          helperPid: process.pid,
          ...(conversationKey
            ? {
                conversationKey,
                ...(!omitConnectorIdentity &&
                (overrideConnectorIdentity || definition.browser.connectorIdentity)
                  ? {
                      connectorIdentity:
                        overrideConnectorIdentity || definition.browser.connectorIdentity,
                    }
                  : {}),
              }
            : {}),
          provider: definition.browser.launcherProviderId,
          requireRetainedConversation: false,
          ...(options.conversationIntent
            ? { conversationIntent: options.conversationIntent }
            : {}),
          ...(initialUrl ? { initialUrl } : {}),
          ...(profileId ? { profileId } : {}),
        },
        signal: abortSignal,
        resolveSurfaceId: definition.browser.resolveSurfaceId,
      });
      if (session) {
        leaseStarted = true;
        surfaceId = session.surfaceId;
        leaseConversationId = session.conversationId;
        launcherReused = session.reused;
        acquisitionKind = session.acquisitionKind;
        launcherConnection = session.connection;
        page = session.connection.page;
      }
    } catch (err) {
      launcherError = err instanceof Error ? err : new Error(String(err));
      if (definition.policies?.launcherFailureMode === "fallback-local") {
        console.warn(
          `[${definition.logPrefix}] Không thể kết nối Launcher qua CDP: ${launcherError.message}. Sẽ thử local Chrome.`,
        );
      } else {
        console.error(
          `[${definition.logPrefix}] Không thể kết nối Launcher CDP:`,
          err,
        );
      }
    }
  }

  if (!page) {
    const failureMode =
      definition.policies?.launcherFailureMode ?? "fail-closed";
    if (descriptorPath && failureMode === "fail-closed") {
      throw new Error(
        `[${definition.logPrefix}] Không thể kết nối với Launcher browser tab${launcherError ? `: ${launcherError.message}` : "."}`,
      );
    }
    if (!localBrowser) {
      throw new Error(
        `[${definition.logPrefix}] Không có LocalBrowserRuntime khả dụng để mở trình duyệt.`,
      );
    }
    page = await localBrowser.ensurePage();
  }

  return {
    descriptorPath: descriptorPath ?? undefined,
    ...(page && leaseStarted
      ? { performanceContext: PerformanceTurnContext.get(page) }
      : {}),
    launcherConnection,
    page,
    surfaceId,
    leaseConversationId,
    launcherReused,
    ...(acquisitionKind ? { acquisitionKind } : {}),
    leaseStarted,
    heartbeat:
      descriptorPath && leaseStarted
        ? () =>
            ops.heartbeatTurn({
              descriptorPath,
              activity: {
                phase: "heartbeat",
                traceId: turnTraceId,
                helperPid: process.pid,
                refreshViewport: false,
              },
              signal: abortSignal,
              onError: heartbeatError => {
                console.warn(
                  `[${definition.logPrefix}] Không thể gửi heartbeat tới launcher:`,
                  heartbeatError,
                );
              },
            })
        : undefined,
  };
}

export async function releaseWebTurnSurface(options: {
  definition: WebProviderDefinition;
  acquired: AcquiredWebTurnSurface;
  turnTraceId: string;
  finalStatus: WebTurnFinalStatus;
  activeConversationId?: string;
  conversationKey?: string;
  parsed?: CodexParsedRequest;
  hasPriorAssistantReply?: boolean;
  hasToolResults?: boolean;
  retainOverride?: boolean;
  abortSignal?: AbortSignal;
  ops?: Partial<WebRuntimeLifecycleOps>;
}): Promise<void> {
  const {
    definition,
    acquired,
    turnTraceId,
    finalStatus,
    activeConversationId,
    conversationKey,
    parsed,
    hasPriorAssistantReply,
    hasToolResults,
    abortSignal,
  } = options;
  const ops: WebRuntimeLifecycleOps = {
    ...defaultLifecycleOps,
    ...options.ops,
  };

  const manageInEngine =
    definition.policies?.manageLauncherLeaseInEngine ?? true;
  if (!manageInEngine) return;

  if (acquired.descriptorPath && acquired.leaseStarted) {
    const metrics = acquired.performanceContext;
    metrics?.setModel(parsed?.modelId);
    const binding = options.retainOverride === false
      ? {
          connectorBound: false,
          conversationId: activeConversationId,
          retain: false,
        }
      : options.retainOverride === true
      ? {
          connectorBound: false,
          retain: finalStatus === "completed",
        }
      : definition.conversation.resolveEndTurnBinding
      ? definition.conversation.resolveEndTurnBinding({
          finalStatus,
          activeConversationId,
          conversationKey,
          parsed,
          hasPriorAssistantReply,
          hasToolResults,
        })
      : {
          connectorBound: finalStatus === "completed",
          conversationId: activeConversationId,
          retain: true,
        };

    await ops.endTurn({
      descriptorPath: acquired.descriptorPath,
      activity: {
        phase: "end",
        traceId: turnTraceId,
        helperPid: process.pid,
        provider: definition.browser.launcherProviderId,
        status: finalStatus,
        ...(metrics ? { performance: metrics.snapshot() } : {}),
        retain: binding.retain ?? true,
        connectorBound: binding.connectorBound,
        ...(binding.conversationId
          ? { conversationId: binding.conversationId }
          : {}),
      },
      // Request cancellation must stop browser work, but must not cancel the
      // terminal phase=end cleanup. Reusing an already-aborted signal here
      // prevents Launcher from releasing the running surface, so the next
      // turn cannot match a ready retained conversation and opens a new tab.
      // Không truyền abortSignal của request: SSE stream đóng ngay sau sự kiện
      // `done` khiến req.signal bị hủy trong lúc phase=end còn đang gửi (fetch bị
      // AbortError), Launcher giữ tab ở trạng thái running và từ chối lượt sau
      // ("conversation is currently active with another turn"). phase=end đã có
      // timeout riêng (LAUNCHER_TURN_END_TIMEOUT_MS).
      signal: undefined,
      onError: releaseErr => {
        console.warn(
          `[${definition.logPrefix}] Không thể gửi phase=end tới launcher:`,
          releaseErr,
        );
      },
    });
  }

  if (definition.policies?.closeLauncherConnectionOnEnd ?? true) {
    await ops.closeTurn(acquired.launcherConnection);
  }
  if (acquired.page) {
    PerformanceTurnContext.detach(acquired.page, acquired.performanceContext);
  }
}
