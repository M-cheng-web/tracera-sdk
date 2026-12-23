import {
  randomId,
  resolveFinalRequestHeaders,
  type ResolveRequestHeaders,
  type Transport,
} from "@tracera/internal-core";
import { utf8ByteLength, type resolveSdkRoutes } from "@tracera/protocol";
import { safeJsonResponse } from "../platform/response";

type SdkRoutes = ReturnType<typeof resolveSdkRoutes>;

export const BROWSER_KEEPALIVE_BUDGET_BYTES = 48 * 1024;
const GZIP_MIN_PAYLOAD_BYTES = 2 * 1024;
const MAX_TRANSIENT_RETRIES = 2;
const BASE_RETRY_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 2_000;

async function tryCompressGzip(
  text: string,
): Promise<Uint8Array | null> {
  const GzipStream = (
    globalThis as { CompressionStream?: typeof CompressionStream }
  ).CompressionStream;
  if (typeof GzipStream !== "function") return null;
  try {
    const raw = new TextEncoder().encode(text);
    const stream = new GzipStream("gzip");
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const chunks: Uint8Array[] = [];
    const readAll = (async () => {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        if (part.value) chunks.push(part.value);
      }
    })();
    await writer.write(raw);
    await writer.close();
    await readAll;
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    if (total === 0 || total >= raw.byteLength) return null;
    const output = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return output;
  } catch {
    return null;
  }
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1_000);
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return null;
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createBrowserCollectTransport(options: Readonly<{
  fetch: typeof fetch;
  routes: SdkRoutes;
  accessKey?: string | undefined;
  resolveRequestHeaders?: ResolveRequestHeaders | undefined;
  diagnostic?: ((code: string, message?: string) => void) | undefined;
}>): Transport {
  return async (body, signal, transportOptions) => {
    const keepalive = transportOptions.keepalive === true;
    const bodyBytes = utf8ByteLength(body);
    if (keepalive && bodyBytes > BROWSER_KEEPALIVE_BUDGET_BYTES) {
      options.diagnostic?.(
        "KEEPALIVE_BUDGET_EXCEEDED",
        "Skipped keepalive flush batch exceeding the 48 KiB browser budget.",
      );
      return {};
    }

    let requestBody: BodyInit = body;
    let compressed = false;
    if (!keepalive && bodyBytes >= GZIP_MIN_PAYLOAD_BYTES) {
      const gzipped = await tryCompressGzip(body);
      if (gzipped) {
        requestBody = gzipped as unknown as BodyInit;
        compressed = true;
      }
    }

    const batchRequestId = randomId("req");
    const headers = resolveFinalRequestHeaders({
      kind: "collect",
      url: options.routes.collectUrl,
      method: "POST",
      defaultHeaders: {
        "content-type": "application/json",
        "x-request-id": batchRequestId,
        ...(compressed ? { "content-encoding": "gzip" } : {}),
        ...(options.accessKey
          ? { "x-tracera-access-key": options.accessKey }
          : {}),
      },
      hook: options.resolveRequestHeaders,
      diagnostic: options.diagnostic,
    });
    if (!headers) return {};
    // A hook may return a fresh object. Without this header the server could
    // not decode the body, so fall back to plain JSON.
    if (compressed && headers["content-encoding"] !== "gzip") requestBody = body;

    const maxAttempts = keepalive ? 1 : 1 + MAX_TRANSIENT_RETRIES;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (!keepalive && signal.aborted) return {};
      const response = await options.fetch(options.routes.collectUrl, {
        method: "POST",
        headers,
        body: requestBody,
        ...(keepalive ? { keepalive: true } : { signal }),
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });

      if (!keepalive && (response.status === 429 || response.status === 503)) {
        const retryAfter = parseRetryAfterMs(response.headers?.get("retry-after"));
        if (retryAfter !== null && retryAfter > MAX_RETRY_DELAY_MS) {
          return { retryAfterMs: retryAfter };
        }
        if (attempt + 1 >= maxAttempts) return {};
        const delay =
          retryAfter ??
          Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * (attempt + 1));
        const resumed = await sleepWithSignal(delay, signal);
        if (!resumed) return {};
        continue;
      }

      if (keepalive || !transportOptions.readControl) return {};
      // Gateway errors, empty 202s and non-JSON bodies carry no control data.
      if (!response.ok) return {};
      const controlBody = await safeJsonResponse(response);
      if (controlBody === null) return {};
      const requestId = response.headers.get("x-request-id");
      return {
        body: controlBody,
        ...(requestId ? { requestId } : {}),
      };
    }
    return {};
  };
}
