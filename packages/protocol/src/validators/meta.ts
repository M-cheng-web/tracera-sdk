import {
  RUNTIME_PLATFORMS,
  TRACERA_PROTOCOL_LIMITS,
  type RuntimePlatform,
} from "../limits";
import type {
  CollectionPolicyStateV2,
  CollectionPolicyV2,
  DurableDeliveryV2,
  JsonObject,
  TechnicalBuildIdentityV2,
  TrafficAttributionV2,
} from "../types/common";
import type { CollectMetaV2 } from "../types/protocol";
import {
  IDENTIFIER,
  PLUGIN_NAME,
  SDK_NAME,
  canonicalJsonBytes,
  exact,
  fail,
  object,
  optionalDimension,
  optionalText,
  parseJsonObject,
  parseNativeBinaryImages,
  parseUrl,
  ratio,
  safeInteger,
  text,
} from "./primitives";

function parseCollectionPolicyState(
  value: unknown,
  field: string,
  tolerant = false,
): CollectionPolicyStateV2 {
  const input = object(value, field);
  exact(
    input,
    [
      "appliedRevision",
      "detailSessionSelected",
      "detailSessionSampleRate",
      "localLocks",
    ],
    field,
    tolerant,
  );
  if (typeof input.detailSessionSelected !== "boolean") {
    fail(`${field}.detailSessionSelected`, "must be a boolean");
  }
  return Object.freeze({
    appliedRevision: safeInteger(
      input.appliedRevision,
      `${field}.appliedRevision`,
    ),
    detailSessionSelected: input.detailSessionSelected,
    detailSessionSampleRate: ratio(
      input.detailSessionSampleRate,
      `${field}.detailSessionSampleRate`,
    ),
    localLocks: safeInteger(input.localLocks, `${field}.localLocks`),
  });
}

function parseTechnicalBuildIdentity(
  value: unknown,
  field: string,
  tolerant = false,
): TechnicalBuildIdentityV2 {
  const input = object(value, field);
  exact(
    input,
    [
      "applicationId",
      "applicationVersion",
      "buildNumber",
      "debugArtifactId",
      "mappingId",
      "nativeArchitecture",
      "imageIds",
      "binaryImages",
    ],
    field,
    tolerant,
  );
  let imageIds: readonly string[] | undefined;
  if (input.imageIds !== undefined) {
    if (!Array.isArray(input.imageIds) || input.imageIds.length > 64) {
      fail(`${field}.imageIds`, "must contain at most 64 image identifiers");
    }
    const parsed = input.imageIds.map((entry, index) =>
      text(entry, `${field}.imageIds[${index}]`, 160),
    );
    if (new Set(parsed).size !== parsed.length) {
      fail(`${field}.imageIds`, "must not contain duplicates");
    }
    imageIds = Object.freeze(parsed);
  }
  const binaryImages =
    input.binaryImages === undefined
      ? undefined
      : parseNativeBinaryImages(input.binaryImages, `${field}.binaryImages`, tolerant);
  return Object.freeze({
    applicationId: text(input.applicationId, `${field}.applicationId`, 200),
    applicationVersion: text(
      input.applicationVersion,
      `${field}.applicationVersion`,
      80,
    ),
    buildNumber: text(input.buildNumber, `${field}.buildNumber`, 80),
    ...(input.debugArtifactId === undefined
      ? {}
      : {
          debugArtifactId: text(
            input.debugArtifactId,
            `${field}.debugArtifactId`,
            120,
            IDENTIFIER,
          ),
        }),
    ...(input.mappingId === undefined
      ? {}
      : {
          mappingId: text(
            input.mappingId,
            `${field}.mappingId`,
            120,
            IDENTIFIER,
          ),
        }),
    ...(input.nativeArchitecture === undefined
      ? {}
      : {
          nativeArchitecture: text(
            input.nativeArchitecture,
            `${field}.nativeArchitecture`,
            80,
          ),
        }),
    ...(imageIds === undefined ? {} : { imageIds }),
    ...(binaryImages === undefined ? {} : { binaryImages }),
  });
}

function parsePolicyUrlPrefixes(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.length > 64) {
    fail(field, "must be an array with at most 64 entries");
  }
  const parsed = value.map((entry, index) =>
    parseUrl(entry, `${field}[${index}]`),
  );
  if (new Set(parsed).size !== parsed.length) {
    fail(field, "must not contain duplicate URL prefixes");
  }
  return Object.freeze(parsed);
}

function parsePolicyPagePrefixes(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.length > 64) {
    fail(field, "must be an array with at most 64 entries");
  }
  const parsed = value.map((entry, index) => {
    const itemField = `${field}[${index}]`;
    const candidate = text(entry, itemField, 2_000);
    if (/^https?:\/\//iu.test(candidate)) {
      return parseUrl(candidate, itemField);
    }
    if (candidate.includes("?") || candidate.includes("#")) {
      fail(itemField, "must not contain query or hash fragments");
    }
    return candidate;
  });
  if (new Set(parsed).size !== parsed.length) {
    fail(field, "must not contain duplicate page prefixes");
  }
  return Object.freeze(parsed);
}

function parsePolicyErrorPatterns(
  value: unknown,
  field: string,
): readonly string[] {
  if (!Array.isArray(value) || value.length > 64) {
    fail(field, "must be an array with at most 64 entries");
  }
  const parsed = value.map((entry, index) =>
    text(entry, `${field}[${index}]`, 200),
  );
  if (new Set(parsed).size !== parsed.length) {
    fail(field, "must not contain duplicate error patterns");
  }
  return Object.freeze(parsed);
}

export function parseCollectionPolicy(
  value: unknown,
  field = "$collectionPolicy",
): CollectionPolicyV2 {
  const input = object(value, field);
  // Tolerant Reader: ignore additive optional fields from newer 1.x servers.
  exact(
    input,
    [
      "schemaVersion",
      "revision",
      "expiresAt",
      "basePerformanceEnabled",
      "networkEnabled",
      "errorEnabled",
      "behaviorCustomEnabled",
      "detailSessionSampleRate",
      "ignoredPageUrlPrefixes",
      "ignoredHttpUrlPrefixes",
      "recordScreenSampleRate",
      "recordScreenMaskTextSelector",
      "recordScreenBlockSelector",
      "ignoredErrorPatterns",
    ],
    field,
    true,
  );
  if (input.schemaVersion !== 2) {
    fail(`${field}.schemaVersion`, "must equal 2");
  }
  for (const key of [
    "basePerformanceEnabled",
    "networkEnabled",
    "errorEnabled",
    "behaviorCustomEnabled",
  ] as const) {
    if (typeof input[key] !== "boolean") {
      fail(`${field}.${key}`, "must be a boolean");
    }
  }
  const recordScreenSampleRate =
    input.recordScreenSampleRate === undefined
      ? undefined
      : ratio(
          input.recordScreenSampleRate,
          `${field}.recordScreenSampleRate`,
        );
  const recordScreenMaskTextSelector = optionalText(
    input.recordScreenMaskTextSelector,
    `${field}.recordScreenMaskTextSelector`,
    300,
  );
  const recordScreenBlockSelector = optionalText(
    input.recordScreenBlockSelector,
    `${field}.recordScreenBlockSelector`,
    300,
  );
  const ignoredErrorPatterns =
    input.ignoredErrorPatterns === undefined
      ? undefined
      : parsePolicyErrorPatterns(
          input.ignoredErrorPatterns,
          `${field}.ignoredErrorPatterns`,
        );
  return Object.freeze({
    schemaVersion: 2,
    revision: safeInteger(input.revision, `${field}.revision`, 1),
    expiresAt: safeInteger(input.expiresAt, `${field}.expiresAt`, 1),
    basePerformanceEnabled: input.basePerformanceEnabled as boolean,
    networkEnabled: input.networkEnabled as boolean,
    errorEnabled: input.errorEnabled as boolean,
    behaviorCustomEnabled: input.behaviorCustomEnabled as boolean,
    detailSessionSampleRate: ratio(
      input.detailSessionSampleRate,
      `${field}.detailSessionSampleRate`,
    ),
    ignoredPageUrlPrefixes: parsePolicyPagePrefixes(
      input.ignoredPageUrlPrefixes,
      `${field}.ignoredPageUrlPrefixes`,
    ),
    ignoredHttpUrlPrefixes: parsePolicyUrlPrefixes(
      input.ignoredHttpUrlPrefixes,
      `${field}.ignoredHttpUrlPrefixes`,
    ),
    ...(recordScreenSampleRate === undefined ? {} : { recordScreenSampleRate }),
    ...(recordScreenMaskTextSelector === undefined
      ? {}
      : { recordScreenMaskTextSelector }),
    ...(recordScreenBlockSelector === undefined
      ? {}
      : { recordScreenBlockSelector }),
    ...(ignoredErrorPatterns === undefined ? {} : { ignoredErrorPatterns }),
  });
}

export function parseTrafficAttribution(
  value: unknown,
  field = "$attribution",
): TrafficAttributionV2 {
  const input = object(value, field);
  exact(input, ["source", "medium", "campaign", "content", "term"], field);
  const attributionText = (candidate: unknown, valueField: string): string => {
    if (typeof candidate !== "string") {
      fail(valueField, "must be non-empty text of at most 120 characters");
    }
    const normalized = candidate.trim();
    if (
      normalized.length === 0 ||
      Array.from(normalized).length > 120 ||
      /[\u0000-\u001f\u007f]/u.test(normalized)
    ) {
      fail(valueField, "must be non-empty text of at most 120 characters");
    }
    return normalized;
  };
  const optional = <K extends "medium" | "campaign" | "content" | "term">(
    key: K,
  ) => {
    const entry = input[key];
    return entry === undefined
      ? {}
      : ({ [key]: attributionText(entry, `${field}.${key}`) } as Record<K, string>);
  };
  const result: TrafficAttributionV2 = Object.freeze({
    source: attributionText(input.source, `${field}.source`),
    ...optional("medium"),
    ...optional("campaign"),
    ...optional("content"),
    ...optional("term"),
  });
  if (canonicalJsonBytes(result) > TRACERA_PROTOCOL_LIMITS.trafficAttributionBytes) {
    fail(field, "exceeds traffic attribution byte limit");
  }
  return result;
}

export function parseMeta(
  value: unknown,
  field: string,
  tolerant = false,
): CollectMetaV2 {
  const input = object(value, field);
  exact(
    input,
    [
      "sentAt",
      "sdkName",
      "sdkVersion",
      "runtimePlatform",
      "framework",
      "sessionId",
      "clientId",
      "userId",
      "userName",
      "environment",
      "appVersion",
      "deviceType",
      "deviceModel",
      "os",
      "browserType",
      "networkType",
      "screenWidth",
      "screenHeight",
      "tags",
      "attribution",
      "collectionPolicy",
      "build",
    ],
    field,
    tolerant,
  );
  if (!RUNTIME_PLATFORMS.has(input.runtimePlatform as RuntimePlatform)) {
    fail(`${field}.runtimePlatform`, "is invalid");
  }
  const optional = <K extends string>(key: K, maximum: number = 120) => {
    const entry = optionalText(input[key], `${field}.${key}`, maximum);
    return entry === undefined ? {} : ({ [key]: entry } as Record<K, string>);
  };
  return Object.freeze({
    sentAt: safeInteger(input.sentAt, `${field}.sentAt`, 1),
    sdkName: text(input.sdkName, `${field}.sdkName`, 120, SDK_NAME),
    sdkVersion: text(input.sdkVersion, `${field}.sdkVersion`, 80),
    runtimePlatform: input.runtimePlatform as RuntimePlatform,
    sessionId: text(input.sessionId, `${field}.sessionId`, 120, IDENTIFIER),
    clientId: text(input.clientId, `${field}.clientId`, 120, IDENTIFIER),
    ...optional("framework", 80),
    ...optional("userId", TRACERA_PROTOCOL_LIMITS.userIdCharacters),
    ...optional("userName", TRACERA_PROTOCOL_LIMITS.userNameCharacters),
    ...optional("environment", 80),
    ...optional("appVersion", 128),
    ...optional("deviceType"),
    ...optional("deviceModel"),
    ...optional("os"),
    ...optional("browserType"),
    ...optional("networkType", 80),
    ...(optionalDimension(input.screenWidth, `${field}.screenWidth`) === undefined
      ? {}
      : { screenWidth: Number(input.screenWidth) }),
    ...(optionalDimension(input.screenHeight, `${field}.screenHeight`) === undefined
      ? {}
      : { screenHeight: Number(input.screenHeight) }),
    ...(input.tags === undefined
      ? {}
      : { tags: parseJsonObject(input.tags, `${field}.tags`) }),
    ...(input.attribution === undefined
      ? {}
      : {
          attribution: parseTrafficAttribution(
            input.attribution,
            `${field}.attribution`,
          ),
        }),
    ...(input.collectionPolicy === undefined
      ? {}
      : {
          collectionPolicy: parseCollectionPolicyState(
            input.collectionPolicy,
            `${field}.collectionPolicy`,
            tolerant,
          ),
        }),
    ...(input.build === undefined
      ? {}
      : { build: parseTechnicalBuildIdentity(input.build, `${field}.build`, tolerant) }),
  });
}

export function parseDurableDelivery(
  value: unknown,
  eventIds: readonly string[],
  field: string,
): DurableDeliveryV2 {
  const input = object(value, field);
  exact(input, ["schemaVersion", "batchId", "eventIds"], field);
  if (input.schemaVersion !== 1) fail(`${field}.schemaVersion`, "must equal 1");
  if (!Array.isArray(input.eventIds)) fail(`${field}.eventIds`, "must be an array");
  if (
    input.eventIds.length === 0 ||
    input.eventIds.length > TRACERA_PROTOCOL_LIMITS.deliveryReceiptEventCount
  ) {
    fail(`${field}.eventIds`, "contains an invalid number of event IDs");
  }
  const parsedIds = input.eventIds.map((entry, index) =>
    text(entry, `${field}.eventIds[${index}]`, 120, IDENTIFIER),
  );
  if (
    parsedIds.length !== eventIds.length ||
    parsedIds.some((id, index) => id !== eventIds[index])
  ) {
    fail(`${field}.eventIds`, "must exactly match events in request order");
  }
  return Object.freeze({
    schemaVersion: 1,
    batchId: text(input.batchId, `${field}.batchId`, 120, IDENTIFIER),
    eventIds: Object.freeze(parsedIds),
  });
}

export function parsePluginMap(
  value: unknown,
  field: string,
  mode: "throw" | "skip",
): { values: Readonly<Record<string, JsonObject>>; invalid: readonly string[] } {
  const input = object(value, field);
  const entries = Object.entries(input);
  if (entries.length > TRACERA_PROTOCOL_LIMITS.pluginCount) {
    fail(field, "contains too many plugins");
  }
  let total = 0;
  const values: Record<string, JsonObject> = {};
  const invalid: string[] = [];
  for (const [name, payload] of entries) {
    try {
      text(name, `${field} key`, 80, PLUGIN_NAME);
      const parsed = parseJsonObject(payload, `${field}.${name}`);
      const bytes = canonicalJsonBytes(parsed);
      if (bytes > TRACERA_PROTOCOL_LIMITS.pluginBytes) {
        fail(`${field}.${name}`, "exceeds plugin byte limit");
      }
      total += bytes;
      if (total > TRACERA_PROTOCOL_LIMITS.allPluginsBytes) {
        fail(field, "exceeds total plugin byte limit");
      }
      values[name] = parsed;
    } catch (error) {
      if (mode === "throw") throw error;
      invalid.push(name);
    }
  }
  return { values: Object.freeze(values), invalid: Object.freeze(invalid) };
}

export function parseSubscribedPluginControlMap(
  value: unknown,
  field: string,
  subscribedPluginNames: readonly string[],
): { values: Readonly<Record<string, JsonObject>>; invalid: readonly string[] } {
  const input = object(value, field);
  const subscribed = new Set(subscribedPluginNames);
  const selected: Record<string, unknown> = {};
  for (const [name, payload] of Object.entries(input)) {
    if (subscribed.has(name)) selected[name] = payload;
  }
  return parsePluginMap(selected, field, "skip");
}
