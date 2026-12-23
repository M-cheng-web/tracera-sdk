import {
  stripControlChars,
  type CheckRequest,
  type EventCandidate,
  type RuntimeContextSnapshot,
} from "@tracera/internal-core";
import {
  createMiniAppRequestWrapper,
  tryPatchHostMethod,
  type MiniAppHostApi,
  type MiniAppRequest,
  type MiniAppRequestWrapperFact,
  type RequestInstrumentationState,
} from "@tracera/miniapp-core";
import {
  parsePortableHttpUrl,
  sanitizeUrl,
  type resolveSdkRoutes,
} from "@tracera/protocol";
import type { UniLike, UniRequestFn } from "./types";

type SdkRoutes = ReturnType<typeof resolveSdkRoutes>;

export type UniRequestCollectorHandle = Readonly<{
  restore: () => void;
  wrapRequest: <T extends UniRequestFn>(requestFn: T) => T;
  status: RequestInstrumentationState;
}>;

function normalizePosixPath(pathname: string): string {
  const segments = pathname.split("/");
  const resolved: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      resolved.pop();
    } else {
      resolved.push(segment);
    }
  }
  return `/${resolved.join("/")}`;
}

export function resolveUniRequestUrl(
  rawUrl: unknown,
  baseUrl?: string,
): string | null {
  if (typeof rawUrl !== "string") return null;
  const cleaned = stripControlChars(rawUrl).trim();
  if (!cleaned) return null;
  if (/^https?:\/\//iu.test(cleaned)) {
    return sanitizeUrl(cleaned);
  }
  const effectiveBase =
    baseUrl ??
    (typeof globalThis.location?.href === "string" &&
    /^https?:\/\//iu.test(globalThis.location.href)
      ? globalThis.location.href
      : undefined);
  if (!effectiveBase) return null;
  const direct = sanitizeUrl(cleaned, effectiveBase);
  if (direct) return direct;
  const parsedBase = parsePortableHttpUrl(effectiveBase);
  if (!parsedBase || /^\/\//u.test(cleaned)) return null;
  const withoutFragment = cleaned.split("#", 1)[0] ?? "";
  const withoutQuery = withoutFragment.split("?", 1)[0] ?? "";
  const baseDirectory = parsedBase.pathname.replace(/[^/]*$/u, "");
  const combined = withoutQuery.startsWith("/")
    ? withoutQuery
    : `${baseDirectory}${withoutQuery}`;
  return sanitizeUrl(`${parsedBase.origin}${normalizePosixPath(combined)}`);
}

function nowMonotonic(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

export function installUniRequestCollector(
  options: Readonly<{
    uni: UniLike;
    routes: SdkRoutes;
    enabled?: boolean;
    baseUrl?: string;
    checkRequest?: CheckRequest;
    captureContext: () => RuntimeContextSnapshot;
    isEnabled: (url: string) => boolean;
    warn: (code: string, message?: string) => void;
    emit: (candidate: EventCandidate, context: RuntimeContextSnapshot) => void;
  }>,
): UniRequestCollectorHandle {
  let active = true;
  const runtime = options.uni as unknown as { request: UniLike["request"] };
  const originalRequest = runtime.request;

  const internalUrls = [
    options.routes.collectUrl,
    options.routes.collectVerifyUrl,
    options.routes.beaconUrl,
    options.routes.artifactTicketUrl.replace(/\/upload-tickets$/u, ""),
    options.routes.pageSpyApiUrl,
  ]
    .map((value) => parsePortableHttpUrl(value))
    .filter((value): value is NonNullable<typeof value> => value !== null);

  const isInternalUrl = (candidate: string): boolean => {
    const url = parsePortableHttpUrl(candidate);
    if (!url) return false;
    return internalUrls.some(
      (endpoint) =>
        url.origin === endpoint.origin &&
        (url.pathname === endpoint.pathname ||
          url.pathname.startsWith(`${endpoint.pathname}/`)),
    );
  };

  const sharedWrapRequest = createMiniAppRequestWrapper({
    api: options.uni as unknown as MiniAppHostApi,
    ...(options.checkRequest ? { checkRequest: options.checkRequest } : {}),
    now: Date.now,
    nowMonotonic,
    isActive: () => active,
    resolveUrl: (rawUrl) => resolveUniRequestUrl(rawUrl, options.baseUrl),
    isInternalUrl,
    captureContext: options.captureContext,
    shouldCaptureHttp: options.isEnabled,
    recordDiagnostic: options.warn,
    onHttpFact(fact: MiniAppRequestWrapperFact) {
      options.emit(
        {
          type: "network",
          name: "http",
          occurredAt: fact.occurredAt,
          data: {
            url: fact.url,
            method: fact.method,
            status: fact.status,
            durationMs: fact.durationMs,
            transportState: fact.transportState,
            outcome: fact.outcome,
            outcomeSource: fact.outcomeSource,
            ...(fact.outcomeMessage !== undefined
              ? { outcomeMessage: fact.outcomeMessage }
              : {}),
            ...(fact.requestId !== undefined
              ? { requestId: fact.requestId }
              : {}),
            ...(fact.traceId !== undefined ? { traceId: fact.traceId } : {}),
          },
        },
        fact.context,
      );
    },
  });

  const wrapRequest = <T extends UniRequestFn>(requestFn: T): T =>
    sharedWrapRequest(requestFn as unknown as MiniAppRequest) as unknown as T;

  if (options.enabled === false) {
    return Object.freeze({
      wrapRequest,
      status: "disabled" as const,
      restore: () => {
        active = false;
      },
    });
  }

  // Tree-shaken H5 builds rewrite `uni.request` calls, so patching a stand-in
  // object passed by the application would observe nothing.
  const hostUni = (globalThis as { uni?: unknown }).uni;
  if (hostUni && typeof hostUni === "object" && hostUni !== options.uni) {
    options.warn(
      "READONLY_HOST",
      "The supplied uni object is not the host uni; use client.wrapRequest() to instrument requests.",
    );
    return Object.freeze({
      wrapRequest,
      status: "readonly_host" as const,
      restore: () => {
        active = false;
      },
    });
  }

  const patchedRequest = wrapRequest(originalRequest);
  const patchResult = tryPatchHostMethod(runtime, "request", patchedRequest);
  if (!patchResult.ok) {
    options.warn(
      "READONLY_HOST",
      "uni.request is readonly; use client.wrapRequest() to instrument requests.",
    );
    return Object.freeze({
      wrapRequest,
      status: "readonly_host" as const,
      restore: () => {
        active = false;
      },
    });
  }

  return Object.freeze({
    wrapRequest,
    status: "patched" as const,
    restore: () => {
      active = false;
      patchResult.restore();
    },
  });
}
