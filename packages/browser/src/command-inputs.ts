import {
  SDK_VERSION,
  deepFreeze,
  safeClone,
  type EventCandidate,
  type RuntimeContextSnapshot,
} from "@tracera/internal-core";
import {
  canonicalJsonBytes,
  parseJsonObject,
  type CollectionPolicyStateV2,
  type CollectMetaV2,
  type JsonObject,
  type TrafficAttributionV2,
} from "@tracera/protocol";
import { createErrorData } from "./collectors/errors";
import { currentPageUrl } from "./session-controller";
import type {
  ClientContextSnapshot,
  ResolvedTraceraOptions,
} from "./types";
import type { AtomicViewState } from "./view-controller";

const MAX_TAG_BYTES = 32 * 1024;

export function freezeJson(value: JsonObject): JsonObject {
  return deepFreeze(safeClone(value)) as JsonObject;
}

export function baseBrowserEvent(
  type: EventCandidate["type"],
  name: string,
  data: JsonObject,
  url = currentPageUrl(),
): EventCandidate {
  return { type, name, ...(url ? { pageUrl: url } : {}), data };
}

export function buildTrackCandidate(
  name: string,
  data: JsonObject,
  options: Readonly<{ attributes?: JsonObject }>,
): EventCandidate | null {
  try {
    if (
      typeof name !== "string" ||
      !options ||
      typeof options !== "object" ||
      Array.isArray(options)
    ) {
      return null;
    }
    return {
      ...baseBrowserEvent("custom", name, parseJsonObject(data)),
      ...(options.attributes
        ? { attributes: parseJsonObject(options.attributes) }
        : {}),
    };
  } catch {
    return null;
  }
}

export function buildReportErrorCandidate(
  error: unknown,
  options: Readonly<{
    severity?: "warning" | "error" | "fatal";
    attributes?: JsonObject;
    fingerprint?: readonly string[];
  }>,
): EventCandidate | null {
  try {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      return null;
    }
    const severity = options.severity ?? "error";
    if (!["warning", "error", "fatal"].includes(severity)) {
      return null;
    }
    let fingerprint: readonly string[] | undefined;
    if (options.fingerprint !== undefined) {
      if (
        !Array.isArray(options.fingerprint) ||
        options.fingerprint.length === 0 ||
        options.fingerprint.length > 8 ||
        options.fingerprint.some(
          (part) =>
            typeof part !== "string" ||
            !part.trim() ||
            part !== part.trim() ||
            Array.from(part).length > 160,
        )
      ) {
        return null;
      }
      fingerprint = Object.freeze([...options.fingerprint]);
    }
    const extra =
      options.attributes === undefined
        ? undefined
        : parseJsonObject(options.attributes);
    return {
      ...baseBrowserEvent(
        "error",
        "handled",
        createErrorData(
          error,
          severity,
          fingerprint ? { fingerprint: [...fingerprint] } : undefined,
        ),
      ),
      ...(extra ? { attributes: extra } : {}),
    };
  } catch {
    return null;
  }
}

export function buildReportMetricCandidate(
  name: string,
  value: number,
  options: Readonly<{ unit?: string; attributes?: JsonObject }>,
): EventCandidate | null {
  try {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      return null;
    }
    return {
      ...baseBrowserEvent("performance", "custom_metric", {
        metricName: name,
        value,
        ...(options.unit ? { unit: options.unit.slice(0, 40) } : {}),
      }),
      ...(options.attributes
        ? { attributes: parseJsonObject(options.attributes) }
        : {}),
    };
  } catch {
    return null;
  }
}

export function parseReportPageViewOptions(
  options: Readonly<{
    url?: string;
    route?: string;
    key?: string;
    name?: string;
    referrer?: string;
    attributes?: JsonObject;
  }>,
): Readonly<{
  url?: string;
  route?: string;
  key?: string;
  name?: string;
  referrer?: string;
  attributes?: JsonObject;
}> | null {
  try {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      return null;
    }
    if (
      [options.url, options.route, options.referrer].some(
        (value) => value !== undefined && typeof value !== "string",
      )
    ) {
      return null;
    }
    if (
      options.key !== undefined &&
      (typeof options.key !== "string" ||
        !options.key.trim() ||
        options.key !== options.key.trim() ||
        Array.from(options.key).length > 240)
    ) {
      return null;
    }
    if (
      options.name !== undefined &&
      (typeof options.name !== "string" ||
        !options.name.trim() ||
        options.name !== options.name.trim() ||
        Array.from(options.name).length > 120)
    ) {
      return null;
    }
    return {
      ...(options.url !== undefined ? { url: options.url } : {}),
      ...(options.route !== undefined ? { route: options.route } : {}),
      ...(options.key !== undefined ? { key: options.key } : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.referrer !== undefined ? { referrer: options.referrer } : {}),
      ...(options.attributes !== undefined
        ? { attributes: parseJsonObject(options.attributes) }
        : {}),
    };
  } catch {
    return null;
  }
}

export function parseSetUserInput(
  user: Readonly<{ id: string; name?: string }> | null,
): Readonly<{ id: string | null; name: string | undefined }> | null {
  const id = user?.id ?? null;
  const name = user?.name;
  if (
    id !== null &&
    (typeof id !== "string" ||
      !id.trim() ||
      id !== id.trim() ||
      Array.from(id).length > 200)
  ) {
    return null;
  }
  if (
    name !== undefined &&
    (typeof name !== "string" ||
      !name.trim() ||
      name !== name.trim() ||
      Array.from(name).length > 200)
  ) {
    return null;
  }
  return { id, name: id === null ? undefined : name };
}

export function mergeBrowserTags(
  current: JsonObject,
  updates: Readonly<Record<string, JsonObject[string] | null | undefined>>,
): JsonObject | null {
  try {
    const next: JsonObject = { ...current };
    for (const [key, value] of Object.entries(updates)) {
      if (value === undefined || value === null) delete next[key];
      else next[key] = value;
    }
    const parsed = parseJsonObject(next);
    if (canonicalJsonBytes(parsed) > MAX_TAG_BYTES) return null;
    return freezeJson(parsed);
  } catch {
    return null;
  }
}

export function buildBrowserMetaBase(
  input: Readonly<{
    options: ResolvedTraceraOptions;
    sessionId: string;
    clientId: string;
    userId: string | undefined;
    userName: string | undefined;
    tags: JsonObject;
    attribution: TrafficAttributionV2 | undefined;
    collectionPolicy: CollectionPolicyStateV2;
  }>,
): Omit<CollectMetaV2, "sentAt"> {
  const nav = navigator as Navigator & {
    connection?: { effectiveType?: string };
  };
  return {
    sdkName: "@tracera/browser",
    sdkVersion: SDK_VERSION,
    runtimePlatform: "web",
    sessionId: input.sessionId,
    clientId: input.clientId,
    ...(input.userId ? { userId: input.userId } : {}),
    ...(input.userName ? { userName: input.userName } : {}),
    ...(input.options.environment
      ? { environment: input.options.environment }
      : {}),
    ...(input.options.appVersion ? { appVersion: input.options.appVersion } : {}),
    ...(nav.connection?.effectiveType
      ? { networkType: nav.connection.effectiveType.slice(0, 80) }
      : {}),
    screenWidth: Math.max(0, Math.round(screen.width)),
    screenHeight: Math.max(0, Math.round(screen.height)),
    tags: input.tags,
    ...(input.attribution === undefined
      ? {}
      : { attribution: input.attribution }),
    collectionPolicy: input.collectionPolicy,
  };
}

export function buildClientContextSnapshot(
  input: Readonly<{
    clientId: string;
    sessionId: string;
    viewId: string;
    view: AtomicViewState | null;
    userId: string | undefined;
    userName: string | undefined;
    options: ResolvedTraceraOptions;
  }>,
): ClientContextSnapshot {
  const pageUrl = input.view?.pageUrl ?? currentPageUrl();
  return Object.freeze({
    clientId: input.clientId,
    sessionId: input.sessionId,
    viewId: input.viewId,
    ...(input.userId ? { userId: input.userId } : {}),
    ...(input.userName ? { userName: input.userName } : {}),
    ...(input.options.environment ? { environment: input.options.environment } : {}),
    ...(input.options.appVersion ? { appVersion: input.options.appVersion } : {}),
    ...(input.view?.route ? { route: input.view.route } : {}),
    ...(input.view?.pageIdentity
      ? { pageIdentity: input.view.pageIdentity }
      : {}),
    ...(pageUrl ? { pageUrl } : {}),
  });
}

export function buildPipelineContextSnapshot(
  input: Readonly<{
    revision: number;
    viewId: string;
    view: AtomicViewState | null;
    options: ResolvedTraceraOptions;
    sessionId: string;
    clientId: string;
    userId: string | undefined;
    userName: string | undefined;
    tags: JsonObject;
    attribution: TrafficAttributionV2 | undefined;
    collectionPolicy: CollectionPolicyStateV2;
  }>,
): RuntimeContextSnapshot {
  const pageUrl = input.view?.pageUrl ?? currentPageUrl();
  return Object.freeze({
    revision: input.revision,
    ...(input.view?.pageIdentity ? { pageIdentity: input.view.pageIdentity } : {}),
    meta: buildBrowserMetaBase(input),
    viewId: input.viewId,
    ...(pageUrl ? { pageUrl } : {}),
    ...(input.view?.route ? { route: input.view.route } : {}),
  });
}

export function runCleanups(
  cleanups: readonly (() => void)[],
  onError?: (error: unknown) => void,
): void {
  for (const cleanup of [...cleanups].reverse()) {
    try {
      cleanup();
    } catch (error) {
      onError?.(error);
    }
  }
}
