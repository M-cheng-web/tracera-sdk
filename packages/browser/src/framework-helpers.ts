import type { JsonObject } from "@tracera/protocol";
import type { TraceraClient } from "./types";

export type VueErrorHandler = (
  err: unknown,
  instance: unknown,
  info: string,
) => void;

/**
 * Thin Vue 3 `app.config.errorHandler` wrapper that reports component errors
 * via `client.reportError` and forwards to any pre-existing handler.
 */
export function createVueErrorHandler(
  client: Pick<TraceraClient, "reportError">,
  options: Readonly<{ previousHandler?: VueErrorHandler }> = {},
): VueErrorHandler {
  return (err, instance, info) => {
    try {
      const attrs: JsonObject = {
        framework: "vue",
        ...(typeof info === "string" && info.trim()
          ? { lifecycleHook: info.trim().slice(0, 120) }
          : {}),
      };
      const componentName =
        instance &&
        typeof instance === "object" &&
        "$options" in instance &&
        (instance as { $options?: { name?: unknown; __name?: unknown } }).$options
          ? String(
              (instance as { $options?: { name?: unknown; __name?: unknown } })
                .$options?.name ??
                (instance as { $options?: { name?: unknown; __name?: unknown } })
                  .$options?.__name ??
                "",
            ).trim()
          : "";
      if (componentName) {
        attrs.componentName = componentName.slice(0, 120);
      }
      client.reportError(err, { severity: "error", attributes: attrs });
    } catch {
      // Reporting errors must never disrupt Vue error propagation.
    }
    options.previousHandler?.(err, instance, info);
  };
}

/**
 * Thin React ErrorBoundary helper for `componentDidCatch(error, errorInfo)`.
 */
export function captureReactError(
  client: Pick<TraceraClient, "reportError">,
  error: unknown,
  errorInfo?: Readonly<{ componentStack?: string | null }>,
): void {
  try {
    const componentStack =
      typeof errorInfo?.componentStack === "string"
        ? errorInfo.componentStack.trim().slice(0, 1_500)
        : "";
    client.reportError(error, {
      severity: "error",
      attributes: {
        framework: "react",
        ...(componentStack ? { componentStack } : {}),
      },
    });
  } catch {
    // Reporting errors must never throw inside React ErrorBoundary.
  }
}
