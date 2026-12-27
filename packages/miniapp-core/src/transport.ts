import {
  resolveFinalRequestHeaders,
  stripControlChars,
  type ResolveRequestHeaders,
  type Transport,
} from "@tracera/internal-core";
import type {
  MiniAppAdapter,
  MiniAppRequestResult,
  MiniAppRequestTask,
} from "./types";

function readHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  target: string,
): string | undefined {
  if (!headers) return undefined;
  const lower = target.toLowerCase();
  const value = Object.entries(headers).find(
    ([name]) => name.toLowerCase() === lower,
  )?.[1];
  return typeof value === "string" ? value : undefined;
}

function parseRetryAfterMs(headerValue: string | undefined): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1_000);
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return undefined;
}

export function createMiniAppTransport(
  input: Readonly<{
    adapter: MiniAppAdapter;
    collectUrl: string;
    accessKey?: string;
    resolveRequestHeaders?: ResolveRequestHeaders;
    diagnostic: (code: string, message?: string) => void;
  }>,
): Transport {
  return (body, signal, transportOptions) =>
    new Promise((resolve, reject) => {
      const headers = resolveFinalRequestHeaders({
        kind: "collect",
        url: input.collectUrl,
        method: "POST",
        defaultHeaders: {
          "content-type": "application/json",
          ...(input.accessKey
            ? { "x-tracera-access-key": input.accessKey }
            : {}),
        },
        ...(input.resolveRequestHeaders
          ? { hook: input.resolveRequestHeaders }
          : {}),
        diagnostic: input.diagnostic,
      });
      if (!headers) {
        resolve({});
        return;
      }
      let settled = false;
      let task: MiniAppRequestTask | undefined;
      const cleanup = () => signal.removeEventListener("abort", onAbort);
      const onAbort = () => {
        task?.abort?.();
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error("MINIAPP_REQUEST_ABORTED"));
        }
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const result = input.adapter.request({
          url: input.collectUrl,
          method: "POST",
          header: headers,
          headers,
          data: body,
          success(response: MiniAppRequestResult) {
            if (settled) return;
            settled = true;
            cleanup();
            const status = response.statusCode;
            if (status === 429 || status === 503) {
              const retryAfterMs = parseRetryAfterMs(
                readHeaderCaseInsensitive(response.header, "retry-after"),
              );
              resolve(retryAfterMs !== undefined ? { retryAfterMs } : {});
              return;
            }
            if (!transportOptions.readControl) {
              resolve({});
              return;
            }
            // Gateway errors and empty or non-JSON bodies carry no control data.
            if (
              (status !== undefined && (status < 200 || status > 299)) ||
              !response.data ||
              typeof response.data !== "object"
            ) {
              resolve({});
              return;
            }
            const requestId = readHeaderCaseInsensitive(
              response.header,
              "x-request-id",
            );
            const cleanRequestId = requestId
              ? stripControlChars(requestId).trim()
              : undefined;
            resolve({
              body: response.data,
              ...(cleanRequestId ? { requestId: cleanRequestId } : {}),
            });
          },
          fail(response: MiniAppRequestResult) {
            if (settled) return;
            settled = true;
            cleanup();
            reject(
              new Error(
                response.errMsg?.slice(0, 300) || "MINIAPP_REQUEST_FAILED",
              ),
            );
          },
        });
        task =
          result && typeof result === "object"
            ? (result as MiniAppRequestTask)
            : undefined;
        if (signal.aborted) task?.abort?.();
      } catch (error) {
        settled = true;
        cleanup();
        reject(error);
      }
    });
}
