import {
  safeMessage,
  stripControlChars,
  type CheckRequest,
} from "@tracera/internal-core";
import { tryPatchHostMethod } from "./helpers";
import { createMiniAppRequestWrapper } from "./request-wrapper";
import type {
  MiniAppCoreClient,
  MiniAppGlobalHooks,
  MiniAppHostApi,
  MiniAppIntegrationHandle,
  MiniAppRequest,
  RequestInstrumentationState,
} from "./types";

/** Hosts keep a backgrounded app alive for about five seconds. */
export const BACKGROUND_FLUSH_BUDGET_MS = 4_000;

function wrapLifecycle(
  definition: Record<string, unknown>,
  name: string,
  callback: (host: unknown, args: unknown[]) => void,
): Record<string, unknown> {
  const original = definition[name];
  // The base library also reads inherited handlers, so copy them as well.
  const wrapped: Record<string, unknown> = {};
  for (const key in definition) wrapped[key] = definition[key];
  wrapped[name] = function (this: unknown, ...args: unknown[]) {
    let result: unknown;
    try {
      result =
        typeof original === "function"
          ? original.apply(this, args)
          : undefined;
    } finally {
      try {
        callback(this, args);
      } catch {
        // Instrumentation must never replace a host lifecycle result/error.
      }
    }
    return result;
  };
  return wrapped;
}

export function installMiniAppIntegrations(
  input: Readonly<{
    client: MiniAppCoreClient;
    api: MiniAppHostApi;
    globals: MiniAppGlobalHooks;
    checkRequest?: CheckRequest;
    integrations?: Readonly<{
      lifecycle?: boolean;
      pages?: boolean;
      http?: boolean;
      errors?: boolean;
      memoryWarning?: boolean;
      networkStatus?: boolean;
      performance?: boolean;
    }>;
    now?: () => number;
  }>,
): MiniAppIntegrationHandle {
  const now = input.now ?? Date.now;
  const originalApp =
    typeof input.globals.App === "function" ? input.globals.App : undefined;
  const originalPage =
    typeof input.globals.Page === "function" ? input.globals.Page : undefined;
  const originalComponent =
    typeof input.globals.Component === "function"
      ? input.globals.Component
      : undefined;
  const originalBehavior =
    typeof input.globals.Behavior === "function"
      ? input.globals.Behavior
      : undefined;
  const originalRequest = input.api.request;
  const cleanups: Array<() => void> = [];
  const loadedRoutes = new WeakMap<object, string>();
  const pageStartedAt = new WeakMap<object, number>();
  const knownObjectBehaviors = new WeakMap<object, Record<string, unknown>>();
  const knownTokenBehaviors = new Map<string, Record<string, unknown>>();
  const MAX_TRACKED_TOKEN_BEHAVIORS = 512;
  let active = true;
  let requestInstrumentation: RequestInstrumentationState = "disabled";

  const wrapRequest = createMiniAppRequestWrapper({
    client: input.client,
    api: input.api,
    ...(input.checkRequest ? { checkRequest: input.checkRequest } : {}),
    now,
    isActive: () => active,
  });

  try {
    if ((input.integrations?.lifecycle ?? true) && originalApp) {
      const patchedApp = (definition: Record<string, unknown>) => {
        if (!definition || typeof definition !== "object") {
          return originalApp.call(input.globals, definition);
        }
        let wrapped = wrapLifecycle(definition, "onLaunch", () => {
          input.client.appStart("cold", now());
        });
        wrapped = wrapLifecycle(wrapped, "onShow", () => {
          input.client.appForeground("app_show", now());
        });
        wrapped = wrapLifecycle(wrapped, "onHide", () => {
          input.client.pageHide("pagehide", now());
          input.client.appBackground("app_hide", now());
          void input.client.flush(BACKGROUND_FLUSH_BUDGET_MS);
        });
        return originalApp.call(input.globals, wrapped);
      };
      const patched = tryPatchHostMethod(input.globals, "App", patchedApp);
      if (patched.ok) {
        cleanups.push(patched.restore);
      } else {
        input.client.recordDiagnostic("APP_HOOK_READONLY");
      }
    }
    if (input.integrations?.pages ?? true) {
      const readInstanceRoute = (host: unknown): string => {
        const raw =
          host &&
          typeof host === "object" &&
          typeof (host as { route?: unknown }).route === "string"
            ? (host as { route: string }).route
            : "";
        return stripControlChars(raw).trim();
      };
      if (originalPage) {
        const patchedPage = (definition: Record<string, unknown>) => {
          if (!definition || typeof definition !== "object") {
            return originalPage.call(input.globals, definition);
          }
          const readRoute = (host: unknown): string => {
            const fromHost = readInstanceRoute(host);
            if (fromHost) return fromHost;
            const raw =
              typeof definition.route === "string" ? definition.route : "";
            return stripControlChars(raw).trim();
          };
          let wrapped = wrapLifecycle(definition, "onLoad", (host) => {
            const route = readRoute(host);
            if (route && host && typeof host === "object") {
              loadedRoutes.set(host, route);
              pageStartedAt.set(host, now());
            }
          });
          wrapped = wrapLifecycle(wrapped, "onShow", (host) => {
            const route =
              host && typeof host === "object"
                ? (loadedRoutes.get(host) ?? readRoute(host))
                : readRoute(host);
            if (route) input.client.pageShow(route, now());
          });
          wrapped = wrapLifecycle(wrapped, "onReady", (host) => {
            if (!host || typeof host !== "object") return;
            const route = loadedRoutes.get(host);
            const startedAt = pageStartedAt.get(host);
            if (route && startedAt !== undefined) {
              input.client.pageRender(
                route,
                Math.max(0, now() - startedAt),
                now(),
              );
              pageStartedAt.delete(host);
            }
          });
          wrapped = wrapLifecycle(wrapped, "onHide", () => {
            input.client.pageHide("pagehide", now());
          });
          wrapped = wrapLifecycle(wrapped, "onUnload", (host) => {
            input.client.pageHide("navigation", now());
            if (host && typeof host === "object") {
              loadedRoutes.delete(host);
              pageStartedAt.delete(host);
            }
          });
          return originalPage.call(input.globals, wrapped);
        };
        const patched = tryPatchHostMethod(input.globals, "Page", patchedPage);
        if (patched.ok) {
          cleanups.push(patched.restore);
        } else {
          input.client.recordDiagnostic("PAGE_HOOK_READONLY");
        }
      }
      if (originalBehavior) {
        const patchedBehavior = (definition: Record<string, unknown>) => {
          const token = originalBehavior.call(input.globals, definition);
          if (definition && typeof definition === "object") {
            if (token && typeof token === "object") {
              knownObjectBehaviors.set(token, definition);
            } else if (typeof token === "string" && token.length > 0) {
              if (
                !knownTokenBehaviors.has(token) &&
                knownTokenBehaviors.size >= MAX_TRACKED_TOKEN_BEHAVIORS
              ) {
                const oldestKey = knownTokenBehaviors.keys().next().value;
                if (oldestKey !== undefined) {
                  knownTokenBehaviors.delete(oldestKey);
                }
              }
              knownTokenBehaviors.set(token, definition);
            }
          }
          return token;
        };
        const patched = tryPatchHostMethod(
          input.globals,
          "Behavior",
          patchedBehavior,
        );
        if (patched.ok) {
          cleanups.push(patched.restore);
        }
      }
      if (originalComponent) {
        const COMPONENT_PAGE_HOOKS = [
          "onLoad",
          "onShow",
          "onReady",
          "onHide",
          "onUnload",
        ] as const;
        type ComponentPageHook = (typeof COMPONENT_PAGE_HOOKS)[number];

        const lookupBehaviorDefinition = (
          entry: unknown,
        ): Record<string, unknown> | undefined => {
          if (entry && typeof entry === "object") {
            return knownObjectBehaviors.get(entry);
          }
          if (typeof entry === "string") {
            return knownTokenBehaviors.get(entry);
          }
          return undefined;
        };

        const inspectComponentBehaviors = (
          behaviors: unknown,
        ): {
          hasOpaqueBehavior: boolean;
          inheritedMethods: Partial<
            Record<ComponentPageHook, (...args: unknown[]) => unknown>
          >;
        } => {
          const inheritedMethods: Partial<
            Record<ComponentPageHook, (...args: unknown[]) => unknown>
          > = {};
          let hasOpaqueBehavior = false;
          if (!Array.isArray(behaviors) || behaviors.length === 0) {
            return { hasOpaqueBehavior, inheritedMethods };
          }
          const visited = new Set<unknown>();
          const walk = (list: unknown[]) => {
            for (const entry of list) {
              if (entry === null || entry === undefined || visited.has(entry)) {
                continue;
              }
              visited.add(entry);
              // WeChat built-in string behaviors (e.g. "wx://form-field") never define page methods.
              if (typeof entry === "string" && entry.startsWith("wx://")) {
                continue;
              }
              const def = lookupBehaviorDefinition(entry);
              if (!def) {
                hasOpaqueBehavior = true;
                continue;
              }
              if (Array.isArray(def.behaviors)) {
                walk(def.behaviors);
              }
              const methods =
                def.methods && typeof def.methods === "object"
                  ? (def.methods as Record<string, unknown>)
                  : undefined;
              if (methods) {
                for (const hookName of COMPONENT_PAGE_HOOKS) {
                  const candidate = methods[hookName];
                  if (typeof candidate === "function") {
                    inheritedMethods[hookName] = candidate as (
                      ...args: unknown[]
                    ) => unknown;
                  }
                }
              }
            }
          };
          walk(behaviors);
          return { hasOpaqueBehavior, inheritedMethods };
        };

        const hookCallbacks: Record<
          ComponentPageHook,
          (host: unknown) => void
        > = {
          onLoad: (host) => {
            const route = readInstanceRoute(host);
            if (route && host && typeof host === "object") {
              loadedRoutes.set(host, route);
              pageStartedAt.set(host, now());
            }
          },
          onShow: (host) => {
            if (!host || typeof host !== "object") return;
            const route = loadedRoutes.get(host) ?? readInstanceRoute(host);
            if (route) input.client.pageShow(route, now());
          },
          onReady: (host) => {
            if (!host || typeof host !== "object") return;
            const route = loadedRoutes.get(host);
            const startedAt = pageStartedAt.get(host);
            if (route && startedAt !== undefined) {
              input.client.pageRender(
                route,
                Math.max(0, now() - startedAt),
                now(),
              );
              pageStartedAt.delete(host);
            }
          },
          onHide: (host) => {
            if (!host || typeof host !== "object") return;
            if (loadedRoutes.has(host) || readInstanceRoute(host).length > 0) {
              input.client.pageHide("pagehide", now());
            }
          },
          onUnload: (host) => {
            if (!host || typeof host !== "object") return;
            if (loadedRoutes.has(host) || readInstanceRoute(host).length > 0) {
              input.client.pageHide("navigation", now());
              loadedRoutes.delete(host);
              pageStartedAt.delete(host);
            }
          },
        };

        const patchedComponent = (definition: Record<string, unknown>) => {
          if (!definition || typeof definition !== "object") {
            return originalComponent.call(input.globals, definition);
          }
          const base: Record<string, unknown> = {};
          for (const key in definition) base[key] = definition[key];
          const hasRawMethods =
            Boolean(definition.methods) &&
            typeof definition.methods === "object";
          const rawMethods: Record<string, unknown> = hasRawMethods
            ? (definition.methods as Record<string, unknown>)
            : {};
          const { hasOpaqueBehavior, inheritedMethods } =
            inspectComponentBehaviors(definition.behaviors);

          let wrappedMethods: Record<string, unknown> = {};
          for (const key in rawMethods) wrappedMethods[key] = rawMethods[key];
          let wrappedAnyMethod = false;
          let skippedOpaqueMethod = false;

          for (const hookName of COMPONENT_PAGE_HOOKS) {
            const ownHandler = rawMethods[hookName];
            if (typeof ownHandler === "function") {
              wrappedMethods = wrapLifecycle(
                wrappedMethods,
                hookName,
                hookCallbacks[hookName],
              );
              wrappedAnyMethod = true;
            } else if (inheritedMethods[hookName]) {
              // Preserve the resolved behavior method by chaining it inside our wrapper
              // instead of shadowing it with a blank method on base.methods.
              const seeded: Record<string, unknown> = {
                ...wrappedMethods,
                [hookName]: inheritedMethods[hookName],
              };
              wrappedMethods = wrapLifecycle(
                seeded,
                hookName,
                hookCallbacks[hookName],
              );
              wrappedAnyMethod = true;
            } else if (hasOpaqueBehavior) {
              // Do not shadow unknown/pre-registered behavior methods (zero-intrusion guarantee).
              skippedOpaqueMethod = true;
            } else {
              wrappedMethods = wrapLifecycle(
                wrappedMethods,
                hookName,
                hookCallbacks[hookName],
              );
              wrappedAnyMethod = true;
            }
          }
          if (skippedOpaqueMethod) {
            input.client.recordDiagnostic("COMPONENT_OPAQUE_BEHAVIOR_SKIPPED");
          }
          if (hasRawMethods || wrappedAnyMethod) {
            base.methods = wrappedMethods;
          }
          return originalComponent.call(input.globals, base);
        };
        const patched = tryPatchHostMethod(
          input.globals,
          "Component",
          patchedComponent,
        );
        if (patched.ok) {
          cleanups.push(patched.restore);
        } else {
          input.client.recordDiagnostic("COMPONENT_HOOK_READONLY");
        }
      }
    }
    const errorListener = (error: unknown) => {
      if (!active) return;
      input.client.reportJavaScriptError(error);
    };
    const rejectionListener = (event: { reason?: unknown }) => {
      if (!active) return;
      input.client.reportUnhandledRejection(event?.reason);
    };
    const memoryWarningListener = (result?: Readonly<{ level?: unknown }>) => {
      if (!active) return;
      const level =
        typeof result?.level === "number" && Number.isFinite(result.level)
          ? result.level
          : undefined;
      const warning = new Error(
        level !== undefined
          ? `WeChat memory warning (level ${level})`
          : "WeChat memory warning",
      );
      warning.name = "MemoryWarning";
      delete warning.stack;
      input.client.reportError(
        warning,
        {
          source: "wx.onMemoryWarning",
          ...(level !== undefined ? { level } : {}),
        },
        "warning",
      );
    };
    if (input.integrations?.errors ?? true) {
      if (typeof input.api.onError === "function") {
        try {
          input.api.onError(errorListener);
          cleanups.push(() => {
            if (typeof input.api.offError === "function") {
              input.api.offError(errorListener);
            }
          });
        } catch (error) {
          input.client.recordDiagnostic(
            "ERROR_INTEGRATION_FAILED",
            safeMessage(error),
          );
        }
      }
      if (typeof input.api.onUnhandledRejection === "function") {
        try {
          input.api.onUnhandledRejection(rejectionListener);
          cleanups.push(() => {
            if (typeof input.api.offUnhandledRejection === "function") {
              input.api.offUnhandledRejection(rejectionListener);
            }
          });
        } catch (error) {
          input.client.recordDiagnostic(
            "REJECTION_INTEGRATION_FAILED",
            safeMessage(error),
          );
        }
      }
      if (input.integrations?.memoryWarning ?? true) {
        if (typeof input.api.onMemoryWarning === "function") {
          try {
            input.api.onMemoryWarning(memoryWarningListener);
            cleanups.push(() => {
              if (typeof input.api.offMemoryWarning === "function") {
                input.api.offMemoryWarning(memoryWarningListener);
              }
            });
          } catch (error) {
            input.client.recordDiagnostic(
              "MEMORY_WARNING_INTEGRATION_FAILED",
              safeMessage(error),
            );
          }
        }
      }
    }

    const normalizeNetworkType = (
      result: Readonly<{ networkType?: unknown; isConnected?: unknown }>,
    ): string | undefined => {
      if (result.isConnected === false) return "none";
      const value = result.networkType;
      if (typeof value !== "string") return undefined;
      const normalized = stripControlChars(value).trim().toLowerCase();
      return normalized && normalized.length <= 80 ? normalized : undefined;
    };
    const updateNetwork = (
      result: Readonly<{ networkType?: unknown; isConnected?: unknown }>,
    ) => {
      if (!active) return;
      const networkType = normalizeNetworkType(result);
      if (networkType) input.client.updateSystemMeta({ networkType });
    };
    if (input.integrations?.networkStatus ?? true) {
      if (typeof input.api.getNetworkType === "function") {
        try {
          input.api.getNetworkType({ success: updateNetwork });
        } catch (error) {
          input.client.recordDiagnostic(
            "NETWORK_TYPE_QUERY_FAILED",
            safeMessage(error),
          );
        }
      }
      if (typeof input.api.onNetworkStatusChange === "function") {
        try {
          input.api.onNetworkStatusChange(updateNetwork);
          cleanups.push(() => {
            try {
              if (typeof input.api.offNetworkStatusChange === "function") {
                input.api.offNetworkStatusChange(updateNetwork);
              }
            } catch (error) {
              input.client.recordDiagnostic(
                "NETWORK_STATUS_CLEANUP_FAILED",
                safeMessage(error),
              );
            }
          });
        } catch (error) {
          input.client.recordDiagnostic(
            "NETWORK_STATUS_INTEGRATION_FAILED",
            safeMessage(error),
          );
        }
      }
    }

    if (
      (input.integrations?.performance ?? true) &&
      typeof input.api.getPerformance === "function"
    ) {
      let observer:
        | Readonly<{
            observe(options: Readonly<{ entryTypes: string[] }>): void;
            disconnect(): void;
          }>
        | undefined;
      let reported = false;
      const observe = (entries: unknown) => {
        if (!active || reported) return;
        let values: unknown;
        try {
          values = Array.isArray(entries)
            ? entries
            : entries &&
                typeof entries === "object" &&
                typeof (entries as { getEntries?: unknown }).getEntries ===
                  "function"
              ? (entries as { getEntries(): unknown }).getEntries()
              : [entries];
        } catch (error) {
          input.client.recordDiagnostic(
            "PERFORMANCE_ENTRY_READ_FAILED",
            safeMessage(error),
          );
          return;
        }
        if (!Array.isArray(values)) return;
        for (const entry of values) {
          if (!entry || typeof entry !== "object") continue;
          const record = entry as Record<string, unknown>;
          if (record.entryType !== "navigation") continue;
          const appLaunchTime = record.appLaunchTime;
          const entryName =
            typeof record.name === "string"
              ? record.name.replace(/[-_\s]/gu, "").toLowerCase()
              : "";
          if (entryName !== "applaunch" && typeof appLaunchTime !== "number") {
            continue;
          }
          const duration =
            typeof appLaunchTime === "number" &&
            Number.isFinite(appLaunchTime) &&
            appLaunchTime > 0
              ? appLaunchTime
              : typeof record.duration === "number" &&
                  Number.isFinite(record.duration) &&
                  record.duration > 0
                ? record.duration
                : undefined;
          if (duration === undefined) continue;
          reported = true;
          input.client.appStartPerformance("cold", duration, now());
          return;
        }
      };
      try {
        const manager = input.api.getPerformance();
        // Check already-buffered navigation entries in an isolated try/catch so a host
        // lacking or throwing on getEntriesByType/getEntries never blocks observer install.
        try {
          if (typeof manager?.getEntriesByType === "function") {
            observe(manager.getEntriesByType("navigation"));
          } else if (typeof manager?.getEntries === "function") {
            observe(manager.getEntries());
          }
        } catch (bufferError) {
          input.client.recordDiagnostic(
            "PERFORMANCE_BUFFER_READ_FAILED",
            safeMessage(bufferError),
          );
        }
        if (!reported && typeof manager?.createObserver === "function") {
          observer = manager.createObserver(observe);
          if (
            typeof observer?.observe !== "function" ||
            typeof observer.disconnect !== "function"
          ) {
            observer = undefined;
            input.client.recordDiagnostic("PERFORMANCE_OBSERVER_INVALID");
          } else {
            observer.observe({ entryTypes: ["navigation"] });
            cleanups.push(() => {
              try {
                observer?.disconnect();
              } catch (error) {
                input.client.recordDiagnostic(
                  "PERFORMANCE_OBSERVER_CLEANUP_FAILED",
                  safeMessage(error),
                );
              }
              observer = undefined;
            });
          }
        }
      } catch (error) {
        try {
          observer?.disconnect();
        } catch {
          // A partially installed optional observer must not block initialization.
        }
        observer = undefined;
        input.client.recordDiagnostic(
          "PERFORMANCE_INTEGRATION_FAILED",
          safeMessage(error),
        );
      }
    }

    if (input.integrations?.http ?? true) {
      const patchedRequest = wrapRequest(originalRequest);
      const patched = tryPatchHostMethod(
        input.api as { request: MiniAppRequest },
        "request",
        patchedRequest,
      );
      if (patched.ok) {
        requestInstrumentation = "patched";
        cleanups.push(patched.restore);
      } else {
        requestInstrumentation = "readonly_host";
        input.client.recordDiagnostic(
          "READONLY_HOST",
          "Host request API is readonly; use client.wrapRequest() to instrument requests.",
        );
      }
    } else {
      requestInstrumentation = "disabled";
    }
    input.client.setRequestInstrumentation?.(requestInstrumentation);

    return Object.freeze({
      wrapRequest,
      requestInstrumentation,
      restore: () => {
        if (!active) return;
        active = false;
        for (const cleanup of [...cleanups].reverse()) {
          try {
            cleanup();
          } catch (error) {
            input.client.recordDiagnostic(
              "INTEGRATION_CLEANUP_FAILED",
              safeMessage(error),
            );
          }
        }
        cleanups.length = 0;
      },
    });
  } catch (error) {
    active = false;
    for (const cleanup of [...cleanups].reverse()) {
      try {
        cleanup();
      } catch {
        // Continue restoring every host owner after partial installation.
      }
    }
    cleanups.length = 0;
    throw error;
  }
}
