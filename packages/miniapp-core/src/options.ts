import {
  SESSION_DEFAULT_IDLE_TIMEOUT_MS,
  SESSION_MAX_IDLE_TIMEOUT_MS,
  SESSION_MIN_IDLE_TIMEOUT_MS,
  defaultSessionScope,
  normalizeLocalCollectionPolicy,
  type LocalCollectionPolicy,
  type SessionStorageAdapter,
} from "@tracera/internal-core";
import {
  TRACERA_EVENT_CAPABILITY_PROFILE,
  parseJsonObject,
  resolveSdkRoutes,
  utf8ByteLength,
  type JsonObject,
  type SdkRoutes,
  type TraceraEventCapabilityProfile,
} from "@tracera/protocol";

const MAX_TAG_BYTES = 32 * 1024;
import { boundedInteger, strictText } from "./helpers";
import type { MiniAppCoreOptions } from "./types";

export type ResolvedMiniAppOptions = Readonly<{
  routes: SdkRoutes;
  authentication: "tracera" | "custom";
  accessKey?: string;
  environment?: string;
  appVersion?: string;
  sdkName: "@tracera/wechat-miniapp" | "@tracera/uniapp";
  capabilityProfile: TraceraEventCapabilityProfile;
  localCollection: LocalCollectionPolicy;
  optedOut: boolean;
  idleTimeoutMs: number;
  sessionScope: string;
  sessionStorage?: SessionStorageAdapter;
  userId?: string;
  userName?: string;
  tags: JsonObject;
  maxEvents: number;
  flushIntervalMs: number;
}>;

export function normalizeMiniAppOptions(
  options: MiniAppCoreOptions,
): ResolvedMiniAppOptions {
  if (
    !options?.adapter?.runtime ||
    typeof options.adapter.request !== "function"
  ) {
    throw new TypeError("adapter is required");
  }
  const routes = resolveSdkRoutes(options.serverUrl);
  const authentication = options.authentication ?? "tracera";
  const accessKey = options.accessKey
    ? strictText(options.accessKey, "accessKey", 256)
    : undefined;
  if (authentication === "tracera" && !accessKey) {
    throw new TypeError("accessKey is required for Tracera authentication");
  }
  const environment = options.environment
    ? strictText(options.environment, "environment", 80)
    : undefined;
  const appVersion = options.appVersion
    ? strictText(options.appVersion, "appVersion", 128)
    : undefined;
  const userId = options.user?.id
    ? strictText(options.user.id, "user.id")
    : undefined;
  const userName = options.user?.name
    ? strictText(options.user.name, "user.name")
    : undefined;
  if (userName && !userId) {
    throw new TypeError("user.id is required when user.name is set");
  }
  const idleTimeoutMs = boundedInteger(
    options.session?.idleTimeoutMs,
    SESSION_DEFAULT_IDLE_TIMEOUT_MS,
    SESSION_MIN_IDLE_TIMEOUT_MS,
    SESSION_MAX_IDLE_TIMEOUT_MS,
    "session.idleTimeoutMs",
  );
  const sessionScope = options.session?.scope
    ? strictText(options.session.scope, "session.scope", 200)
    : defaultSessionScope(routes.serverUrl);
  const sessionStorage: SessionStorageAdapter | undefined =
    options.adapter.getStorage || options.adapter.setStorage
      ? {
          getItem: (key) => options.adapter.getStorage?.(key),
          setItem: (key, value) => {
            options.adapter.setStorage?.(key, value);
          },
        }
      : undefined;
  const framework = options.adapter.framework;
  const sdkName =
    framework === "wechat-miniapp" || framework === "wechat-minigame"
      ? "@tracera/wechat-miniapp"
      : "@tracera/uniapp";
  const capabilityProfile =
    framework === "wechat-miniapp"
      ? TRACERA_EVENT_CAPABILITY_PROFILE.WECHAT_MINIAPP
      : framework === "wechat-minigame"
        ? TRACERA_EVENT_CAPABILITY_PROFILE.WECHAT_MINIGAME
        : TRACERA_EVENT_CAPABILITY_PROFILE.UNIAPP;

  const parsedTags = options.tags ? parseJsonObject(options.tags, "tags") : {};
  if (utf8ByteLength(JSON.stringify(parsedTags)) > MAX_TAG_BYTES) {
    throw new TypeError("tags exceed byte limit");
  }

  return {
    routes,
    authentication,
    ...(accessKey ? { accessKey } : {}),
    ...(environment ? { environment } : {}),
    ...(appVersion ? { appVersion } : {}),
    sdkName,
    capabilityProfile,
    localCollection: normalizeLocalCollectionPolicy({
      collection: options.collection,
    }),
    optedOut: options.optOut === true,
    idleTimeoutMs,
    sessionScope,
    ...(sessionStorage ? { sessionStorage } : {}),
    ...(userId ? { userId } : {}),
    ...(userName ? { userName } : {}),
    tags: parsedTags,
    maxEvents: boundedInteger(
      options.batch?.maxEvents,
      20,
      1,
      200,
      "batch.maxEvents",
    ),
    flushIntervalMs: boundedInteger(
      options.batch?.flushIntervalMs,
      5_000,
      250,
      60_000,
      "batch.flushIntervalMs",
    ),
  };
}
