import {
  isSameCollectionPolicy,
  matchesIgnoredErrorPattern,
  matchesPolicyUrlPrefix,
  mergeCollectionPolicy,
  readCachedCollectionPolicy,
  writeCachedCollectionPolicy,
  type BreadcrumbBuffer,
  type DiagnosticRegistry,
  type EffectiveCollectionPolicy,
  type ErrorRateLimiter,
  type LocalCollectionPolicy,
} from "@tracera/internal-core";
import type { CollectionPolicyV2, JsonObject } from "@tracera/protocol";

export type MiniAppEventFilterResult =
  | Readonly<{ allowed: true; data: JsonObject }>
  | Readonly<{ allowed: false; reason: "collection_policy" | "rate_limited" }>;

const CACHE_REFRESH_MS = 10 * 60_000;

/** Lets a cold start honor the last remote sampling decision. */
export type MiniAppPolicyCache = Readonly<{
  key: string;
  getItem: (key: string) => unknown;
  setItem: (key: string, value: string) => void;
  isEnabled: () => boolean;
}>;

export class MiniAppPolicyController {
  readonly #local: LocalCollectionPolicy;
  readonly #diagnostics: DiagnosticRegistry;
  readonly #onRevisionBump: () => void;
  #remote: CollectionPolicyV2 | null = null;
  #effective: EffectiveCollectionPolicy;
  readonly #cache: MiniAppPolicyCache | undefined;
  #cachedExpiresAt = 0;

  constructor(
    local: LocalCollectionPolicy,
    diagnostics: DiagnosticRegistry,
    onRevisionBump: () => void,
    cache?: MiniAppPolicyCache,
  ) {
    this.#local = local;
    this.#diagnostics = diagnostics;
    this.#onRevisionBump = onRevisionBump;
    this.#cache = cache;
    this.#effective = mergeCollectionPolicy(local, null);
    this.reloadFromCache();
  }

  reloadFromCache(): void {
    const cache = this.#cache;
    if (!cache?.isEnabled()) return;
    const cached = readCachedCollectionPolicy(
      {
        getItem: (key) => {
          const value = cache.getItem(key);
          return typeof value === "string" ? value : null;
        },
      },
      cache.key,
    );
    if (!cached) return;
    this.#cachedExpiresAt = cached.expiresAt;
    this.#remote = cached;
    this.#effective = mergeCollectionPolicy(this.#local, cached);
  }

  #persist(policy: CollectionPolicyV2, unchanged: boolean): void {
    if (
      !this.#cache?.isEnabled() ||
      (unchanged && policy.expiresAt - this.#cachedExpiresAt < CACHE_REFRESH_MS)
    ) {
      return;
    }
    this.#cachedExpiresAt = policy.expiresAt;
    writeCachedCollectionPolicy(this.#cache, this.#cache.key, policy);
  }

  get effective(): EffectiveCollectionPolicy {
    return this.#effective;
  }

  refreshExpired(now = Date.now()): void {
    if (this.#effective.expiresAt === null || this.#effective.expiresAt > now) {
      return;
    }
    this.#remote = null;
    this.#effective = mergeCollectionPolicy(this.#local, null, now);
    this.#onRevisionBump();
    this.#diagnostics.record("COLLECTION_POLICY_EXPIRED");
  }

  applyRemote(policy: CollectionPolicyV2): void {
    const now = Date.now();
    if (
      policy.expiresAt <= now ||
      (this.#remote !== null &&
        this.#remote.expiresAt > now &&
        policy.revision < this.#remote.revision)
    ) {
      this.#diagnostics.record("COLLECTION_POLICY_INVALID");
      return;
    }
    const unchanged = isSameCollectionPolicy(this.#remote, policy);
    this.#remote = policy;
    this.#effective = mergeCollectionPolicy(this.#local, policy, now);
    this.#persist(policy, unchanged);
    if (!unchanged) this.#onRevisionBump();
  }

  allowsHttpUrl(
    url: string | null,
    collectUrl: string,
    detailSessionSelected: boolean,
  ): boolean {
    return Boolean(
      url &&
        url !== collectUrl &&
        detailSessionSelected &&
        this.#effective.networkEnabled &&
        !matchesPolicyUrlPrefix(url, this.#effective.ignoredHttpUrlPrefixes),
    );
  }

  filterAndEnrichEvent(
    type: "lifecycle" | "view" | "network" | "performance" | "error" | "custom",
    name: string,
    data: JsonObject,
    errorRateLimiter: ErrorRateLimiter,
    breadcrumbs: BreadcrumbBuffer,
    route?: string,
  ): MiniAppEventFilterResult {
    this.refreshExpired();
    if (
      route &&
      matchesPolicyUrlPrefix(route, this.#effective.ignoredPageUrlPrefixes)
    ) {
      return { allowed: false, reason: "collection_policy" };
    }
    if (
      (type === "view" || type === "performance") &&
      !this.#effective.basePerformanceEnabled
    ) {
      return { allowed: false, reason: "collection_policy" };
    }
    if (type === "network" && !this.#effective.networkEnabled) {
      return { allowed: false, reason: "collection_policy" };
    }
    if (type === "error") {
      if (!this.#effective.errorEnabled) {
        return { allowed: false, reason: "collection_policy" };
      }
      const errMessage = typeof data.message === "string" ? data.message : "";
      const errName = typeof data.errorName === "string" ? data.errorName : name;
      if (
        this.#effective.ignoredErrorPatterns.length > 0 &&
        (matchesIgnoredErrorPattern(
          errMessage,
          this.#effective.ignoredErrorPatterns,
        ) ||
          matchesIgnoredErrorPattern(
            `${errName}: ${errMessage}`,
            this.#effective.ignoredErrorPatterns,
          ))
      ) {
        return { allowed: false, reason: "collection_policy" };
      }
      const rateKey = `${name}|${errName}|${errMessage.slice(0, 120)}`;
      if (!errorRateLimiter.allow(rateKey)) {
        this.#diagnostics.record("ERROR_RATE_LIMITED", rateKey);
        return { allowed: false, reason: "rate_limited" };
      }
      const crumbs = breadcrumbs.snapshot();
      if (crumbs.length > 0 && data.breadcrumbs === undefined) {
        return {
          allowed: true,
          data: { ...data, breadcrumbs: crumbs as unknown as JsonObject[] },
        };
      }
    }
    if (type === "custom" && !this.#effective.behaviorCustomEnabled) {
      return { allowed: false, reason: "collection_policy" };
    }
    return { allowed: true, data };
  }
}
