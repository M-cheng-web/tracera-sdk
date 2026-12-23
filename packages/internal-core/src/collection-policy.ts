import {
  parseCollectionPolicy,
  parsePortableHttpUrl,
  type CollectionPolicyV2,
} from "@tracera/protocol";

export const COLLECTION_POLICY_LOCK = Object.freeze({
  basePerformance: 1 << 0,
  network: 1 << 1,
  error: 1 << 2,
  behaviorCustom: 1 << 3,
  detailSessionSampleRate: 1 << 4,
  pageUrlPrefixes: 1 << 5,
  httpUrlPrefixes: 1 << 6,
  recordScreenSampleRate: 1 << 7,
  recordScreenMaskTextSelector: 1 << 8,
  recordScreenBlockSelector: 1 << 9,
  ignoredErrorPatterns: 1 << 10,
} as const);

export type CollectionOptions = Readonly<{
  basePerformanceEnabled?: boolean;
  networkEnabled?: boolean;
  errorEnabled?: boolean;
  behaviorCustomEnabled?: boolean;
  detailSessionSampleRate?: number;
  ignoredPageUrlPrefixes?: readonly string[];
  ignoredHttpUrlPrefixes?: readonly string[];
  recordScreenSampleRate?: number;
  recordScreenMaskTextSelector?: string;
  recordScreenBlockSelector?: string;
  ignoredErrorPatterns?: readonly string[];
}>;

export type LocalCollectionPolicy = Readonly<{
  basePerformanceEnabled: boolean;
  networkEnabled: boolean;
  errorEnabled: boolean;
  behaviorCustomEnabled: boolean;
  detailSessionSampleRate: number;
  ignoredPageUrlPrefixes: readonly string[];
  ignoredHttpUrlPrefixes: readonly string[];
  recordScreenSampleRate?: number;
  recordScreenMaskTextSelector?: string;
  recordScreenBlockSelector?: string;
  ignoredErrorPatterns: readonly string[];
  localLocks: number;
}>;

export type EffectiveCollectionPolicy = Readonly<{
  revision: number;
  expiresAt: number | null;
  basePerformanceEnabled: boolean;
  networkEnabled: boolean;
  errorEnabled: boolean;
  behaviorCustomEnabled: boolean;
  detailSessionSampleRate: number;
  ignoredPageUrlPrefixes: readonly string[];
  ignoredHttpUrlPrefixes: readonly string[];
  recordScreenSampleRate?: number;
  recordScreenMaskTextSelector?: string;
  recordScreenBlockSelector?: string;
  ignoredErrorPatterns: readonly string[];
  localLocks: number;
}>;

const CACHE_PREFIX = "tracera:collection-policy:v1:";

function exactKeys(value: unknown, allowed: readonly string[], field: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(value).find((key) => !allowedSet.has(key));
  if (unknown) throw new TypeError(`${field}.${unknown} is not supported`);
}

function optionalBoolean(value: unknown, field: string): void {
  if (value !== undefined && typeof value !== "boolean") {
    throw new TypeError(`${field} must be a boolean`);
  }
}

export function normalizePolicyUrlPrefix(value: unknown, field: string): string {
  if (typeof value !== "string" || value !== value.trim() || !value) {
    throw new TypeError(`${field} must be a canonical URL prefix`);
  }
  const url = parsePortableHttpUrl(value);
  if (!url) {
    throw new TypeError(`${field} must be an absolute HTTP(S) URL prefix`);
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new TypeError(`${field} must be a sanitized HTTP(S) URL prefix`);
  }
  const canonical = url.href;
  if (canonical.length > 2_000) {
    throw new TypeError(`${field} exceeds 2000 characters`);
  }
  return canonical;
}

export function normalizePolicyPagePrefix(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    !value ||
    Array.from(value).length > 2_000 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new TypeError(`${field} must be a canonical page or route prefix`);
  }
  if (/^https?:\/\//iu.test(value)) {
    return normalizePolicyUrlPrefix(value, field);
  }
  if (value.includes("?") || value.includes("#")) {
    throw new TypeError(`${field} must not contain query or hash fragments`);
  }
  return value;
}

function normalizePrefixList(
  value: unknown,
  field: string,
  normalizer: (entry: unknown, itemField: string) => string = normalizePolicyUrlPrefix,
): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > 64) {
    throw new TypeError(`${field} must contain at most 64 prefixes`);
  }
  const normalized = value.map((entry, index) =>
    normalizer(entry, `${field}[${index}]`),
  );
  return Object.freeze([...new Set(normalized)].sort());
}

function normalizePatternList(
  value: unknown,
  field: string,
): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > 64) {
    throw new TypeError(`${field} must contain at most 64 error patterns`);
  }
  const normalized = value.map((entry, index) => {
    if (
      typeof entry !== "string" ||
      !entry.trim() ||
      entry !== entry.trim() ||
      Array.from(entry).length > 200
    ) {
      throw new TypeError(`${field}[${index}] must be a non-empty pattern <= 200 chars`);
    }
    return entry;
  });
  return Object.freeze([...new Set(normalized)].sort());
}

function normalizeOptionalSelector(
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value !== value.trim() ||
    Array.from(value).length > 300
  ) {
    throw new TypeError(`${field} must be a non-empty selector <= 300 chars`);
  }
  return value;
}

export function normalizeLocalCollectionPolicy(input: Readonly<{
  collection: CollectionOptions | undefined;
}>): LocalCollectionPolicy {
  const source = input.collection ?? {};
  exactKeys(
    source,
    [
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
    "collection",
  );
  for (const key of [
    "basePerformanceEnabled",
    "networkEnabled",
    "errorEnabled",
    "behaviorCustomEnabled",
  ] as const) {
    optionalBoolean(source[key], `collection.${key}`);
  }
  const rate = source.detailSessionSampleRate ?? 1;
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 1) {
    throw new TypeError(
      "collection.detailSessionSampleRate must be between 0 and 1",
    );
  }
  const recordScreenSampleRate = source.recordScreenSampleRate;
  if (
    recordScreenSampleRate !== undefined &&
    (typeof recordScreenSampleRate !== "number" ||
      !Number.isFinite(recordScreenSampleRate) ||
      recordScreenSampleRate < 0 ||
      recordScreenSampleRate > 1)
  ) {
    throw new TypeError(
      "collection.recordScreenSampleRate must be between 0 and 1",
    );
  }
  const recordScreenMaskTextSelector = normalizeOptionalSelector(
    source.recordScreenMaskTextSelector,
    "collection.recordScreenMaskTextSelector",
  );
  const recordScreenBlockSelector = normalizeOptionalSelector(
    source.recordScreenBlockSelector,
    "collection.recordScreenBlockSelector",
  );
  let localLocks = 0;
  if (source.basePerformanceEnabled !== undefined) {
    localLocks |= COLLECTION_POLICY_LOCK.basePerformance;
  }
  if (source.networkEnabled !== undefined) {
    localLocks |= COLLECTION_POLICY_LOCK.network;
  }
  if (source.errorEnabled !== undefined) {
    localLocks |= COLLECTION_POLICY_LOCK.error;
  }
  if (source.behaviorCustomEnabled !== undefined) {
    localLocks |= COLLECTION_POLICY_LOCK.behaviorCustom;
  }
  if (source.detailSessionSampleRate !== undefined) {
    localLocks |= COLLECTION_POLICY_LOCK.detailSessionSampleRate;
  }
  if (source.ignoredPageUrlPrefixes !== undefined) {
    localLocks |= COLLECTION_POLICY_LOCK.pageUrlPrefixes;
  }
  if (source.ignoredHttpUrlPrefixes !== undefined) {
    localLocks |= COLLECTION_POLICY_LOCK.httpUrlPrefixes;
  }
  if (recordScreenSampleRate !== undefined) {
    localLocks |= COLLECTION_POLICY_LOCK.recordScreenSampleRate;
  }
  if (recordScreenMaskTextSelector !== undefined) {
    localLocks |= COLLECTION_POLICY_LOCK.recordScreenMaskTextSelector;
  }
  if (recordScreenBlockSelector !== undefined) {
    localLocks |= COLLECTION_POLICY_LOCK.recordScreenBlockSelector;
  }
  if (source.ignoredErrorPatterns !== undefined) {
    localLocks |= COLLECTION_POLICY_LOCK.ignoredErrorPatterns;
  }
  return Object.freeze({
    basePerformanceEnabled: source.basePerformanceEnabled ?? true,
    networkEnabled: source.networkEnabled ?? true,
    errorEnabled: source.errorEnabled ?? true,
    behaviorCustomEnabled: source.behaviorCustomEnabled ?? true,
    detailSessionSampleRate: rate,
    ignoredPageUrlPrefixes: normalizePrefixList(
      source.ignoredPageUrlPrefixes,
      "collection.ignoredPageUrlPrefixes",
      normalizePolicyPagePrefix,
    ),
    ignoredHttpUrlPrefixes: normalizePrefixList(
      source.ignoredHttpUrlPrefixes,
      "collection.ignoredHttpUrlPrefixes",
      normalizePolicyUrlPrefix,
    ),
    ...(recordScreenSampleRate === undefined ? {} : { recordScreenSampleRate }),
    ...(recordScreenMaskTextSelector === undefined
      ? {}
      : { recordScreenMaskTextSelector }),
    ...(recordScreenBlockSelector === undefined
      ? {}
      : { recordScreenBlockSelector }),
    ignoredErrorPatterns: normalizePatternList(
      source.ignoredErrorPatterns,
      "collection.ignoredErrorPatterns",
    ),
    localLocks,
  });
}

function locked(mask: number, bit: number): boolean {
  return (mask & bit) === bit;
}

export function mergeCollectionPolicy(
  local: LocalCollectionPolicy,
  remote: CollectionPolicyV2 | null,
  now = Date.now(),
): EffectiveCollectionPolicy {
  const validRemote = remote && remote.expiresAt > now ? remote : null;
  const value = <K extends keyof Pick<
    LocalCollectionPolicy,
    | "basePerformanceEnabled"
    | "networkEnabled"
    | "errorEnabled"
    | "behaviorCustomEnabled"
    | "detailSessionSampleRate"
  >>(key: K, bit: number): LocalCollectionPolicy[K] =>
    (locked(local.localLocks, bit) || !validRemote
      ? local[key]
      : validRemote[key]) as LocalCollectionPolicy[K];
  const recordScreenSampleRate =
    locked(local.localLocks, COLLECTION_POLICY_LOCK.recordScreenSampleRate) ||
    !validRemote ||
    validRemote.recordScreenSampleRate === undefined
      ? local.recordScreenSampleRate
      : validRemote.recordScreenSampleRate;
  const recordScreenMaskTextSelector =
    locked(
      local.localLocks,
      COLLECTION_POLICY_LOCK.recordScreenMaskTextSelector,
    ) ||
    !validRemote ||
    validRemote.recordScreenMaskTextSelector === undefined
      ? local.recordScreenMaskTextSelector
      : validRemote.recordScreenMaskTextSelector;
  const recordScreenBlockSelector =
    locked(local.localLocks, COLLECTION_POLICY_LOCK.recordScreenBlockSelector) ||
    !validRemote ||
    validRemote.recordScreenBlockSelector === undefined
      ? local.recordScreenBlockSelector
      : validRemote.recordScreenBlockSelector;
  const ignoredErrorPatterns =
    locked(local.localLocks, COLLECTION_POLICY_LOCK.ignoredErrorPatterns) ||
    !validRemote ||
    validRemote.ignoredErrorPatterns === undefined
      ? local.ignoredErrorPatterns
      : validRemote.ignoredErrorPatterns;
  return Object.freeze({
    revision: validRemote?.revision ?? 0,
    expiresAt: validRemote?.expiresAt ?? null,
    basePerformanceEnabled: value(
      "basePerformanceEnabled",
      COLLECTION_POLICY_LOCK.basePerformance,
    ),
    networkEnabled: value("networkEnabled", COLLECTION_POLICY_LOCK.network),
    errorEnabled: value("errorEnabled", COLLECTION_POLICY_LOCK.error),
    behaviorCustomEnabled: value(
      "behaviorCustomEnabled",
      COLLECTION_POLICY_LOCK.behaviorCustom,
    ),
    detailSessionSampleRate: value(
      "detailSessionSampleRate",
      COLLECTION_POLICY_LOCK.detailSessionSampleRate,
    ),
    ignoredPageUrlPrefixes:
      locked(local.localLocks, COLLECTION_POLICY_LOCK.pageUrlPrefixes) ||
      !validRemote
        ? local.ignoredPageUrlPrefixes
        : validRemote.ignoredPageUrlPrefixes,
    ignoredHttpUrlPrefixes:
      locked(local.localLocks, COLLECTION_POLICY_LOCK.httpUrlPrefixes) ||
      !validRemote
        ? local.ignoredHttpUrlPrefixes
        : validRemote.ignoredHttpUrlPrefixes,
    ...(recordScreenSampleRate === undefined ? {} : { recordScreenSampleRate }),
    ...(recordScreenMaskTextSelector === undefined
      ? {}
      : { recordScreenMaskTextSelector }),
    ...(recordScreenBlockSelector === undefined
      ? {}
      : { recordScreenBlockSelector }),
    ignoredErrorPatterns,
    localLocks: local.localLocks,
  });
}

function fnv1a32(value: string): string {
  let hash = 0x811c9dc5;
  for (const character of value) {
    let codePoint = character.codePointAt(0)!;
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) codePoint = 0xfffd;
    const bytes =
      codePoint <= 0x7f
        ? [codePoint]
        : codePoint <= 0x7ff
          ? [0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f)]
          : codePoint <= 0xffff
            ? [
                0xe0 | (codePoint >> 12),
                0x80 | ((codePoint >> 6) & 0x3f),
                0x80 | (codePoint & 0x3f),
              ]
            : [
                0xf0 | (codePoint >> 18),
                0x80 | ((codePoint >> 12) & 0x3f),
                0x80 | ((codePoint >> 6) & 0x3f),
                0x80 | (codePoint & 0x3f),
              ];
    for (const byte of bytes) {
      hash ^= byte;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
  }
  return hash.toString(16).padStart(8, "0");
}

export function collectionPolicyCacheKey(input: {
  serverUrl: string;
  accessKey?: string;
}): string {
  const server = parsePortableHttpUrl(input.serverUrl);
  if (!server) throw new TypeError("serverUrl must be an absolute HTTP(S) URL");
  return `${CACHE_PREFIX}${fnv1a32(
    `${server.origin}${server.pathname}\u0000${input.accessKey ?? "custom-auth"}`,
  )}`;
}

export function readCachedCollectionPolicy(
  storage: Pick<Storage, "getItem"> | undefined,
  key: string,
  now = Date.now(),
): CollectionPolicyV2 | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw || raw.length > 32 * 1024) return null;
    const parsed = parseCollectionPolicy(JSON.parse(raw));
    return parsed.expiresAt > now ? parsed : null;
  } catch {
    return null;
  }
}

export function writeCachedCollectionPolicy(
  storage: Pick<Storage, "setItem"> | undefined,
  key: string,
  policy: CollectionPolicyV2,
): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(policy));
  } catch {
    // Storage is an optimization. The in-memory validated policy remains valid.
  }
}

/** Same rules for the same revision; only the expiry may differ. */
export function isSameCollectionPolicy(
  left: CollectionPolicyV2 | null,
  right: CollectionPolicyV2,
): boolean {
  if (left === null || left.revision !== right.revision) return false;
  const rules = (policy: CollectionPolicyV2) =>
    JSON.stringify(
      Object.entries(policy)
        .filter(([key]) => key !== "expiresAt")
        .sort(([a], [b]) => (a < b ? -1 : 1)),
    );
  return rules(left) === rules(right);
}

export function selectDetailSession(
  sessionId: string,
  sampleRate: number,
): boolean {
  if (sampleRate <= 0) return false;
  if (sampleRate >= 1) return true;
  const bucket = Number.parseInt(fnv1a32(sessionId), 16);
  return bucket / 0x1_0000_0000 < sampleRate;
}

export function matchesPolicyUrlPrefix(
  input: string | undefined,
  prefixes: readonly string[],
): boolean {
  if (!input || prefixes.length === 0) return false;
  const url = parsePortableHttpUrl(input, globalThis.location?.href);
  if (url) {
    const canonical = `${url.origin}${url.pathname}`;
    return prefixes.some(
      (prefix) =>
        canonical.startsWith(prefix) ||
        (!/^https?:\/\//iu.test(prefix) && url.pathname.startsWith(prefix)),
    );
  }
  return prefixes.some((prefix) => input.startsWith(prefix));
}

/**
 * ReDoS-safe error message matcher: supports case-insensitive substring match
 * and simple `*` wildcard globs without ever constructing a RegExp.
 */
export function matchesIgnoredErrorPattern(
  input: string | undefined,
  patterns: readonly string[],
): boolean {
  if (!input || patterns.length === 0) return false;
  const haystack = input.toLowerCase();
  for (const raw of patterns) {
    const pattern = raw.trim().toLowerCase();
    if (!pattern) continue;
    if (!pattern.includes("*")) {
      if (haystack.includes(pattern)) return true;
      continue;
    }
    const parts = pattern.split("*").filter(Boolean);
    if (parts.length === 0) return true;
    let cursor = 0;
    let matched = true;
    for (const part of parts) {
      const idx = haystack.indexOf(part, cursor);
      if (idx === -1) {
        matched = false;
        break;
      }
      cursor = idx + part.length;
    }
    if (matched) return true;
  }
  return false;
}
