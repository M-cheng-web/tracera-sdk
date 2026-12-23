import {
  collectionPolicyCacheKey,
  isSameCollectionPolicy,
  matchesPolicyUrlPrefix,
  mergeCollectionPolicy,
  readCachedCollectionPolicy,
  writeCachedCollectionPolicy,
  type EffectiveCollectionPolicy,
  type EventCandidate,
  type LocalCollectionPolicy,
} from "@tracera/internal-core";
import type {
  CollectionPolicyStateV2,
  CollectionPolicyV2,
} from "@tracera/protocol";
import { safeLocalStorage } from "./platform/storage";
import type { PluginCollectionState } from "./types";

export class BrowserPolicyController {
  readonly #localPolicy: LocalCollectionPolicy;
  readonly #cacheKey: string;
  readonly #onPolicyChange: () => void;
  readonly #warn: (code: string, message?: string) => void;
  #remotePolicy: CollectionPolicyV2 | null;
  #effectivePolicy: EffectiveCollectionPolicy;

  constructor(
    options: Readonly<{
      serverUrl: string;
      accessKey?: string;
      localPolicy: LocalCollectionPolicy;
      optedOut: boolean;
      onPolicyChange: () => void;
      warn: (code: string, message?: string) => void;
    }>,
  ) {
    this.#localPolicy = options.localPolicy;
    this.#onPolicyChange = options.onPolicyChange;
    this.#warn = options.warn;
    this.#cacheKey = collectionPolicyCacheKey({
      serverUrl: options.serverUrl,
      ...(options.accessKey ? { accessKey: options.accessKey } : {}),
    });
    this.#remotePolicy = options.optedOut
      ? null
      : readCachedCollectionPolicy(safeLocalStorage(), this.#cacheKey);
    this.#effectivePolicy = mergeCollectionPolicy(
      this.#localPolicy,
      this.#remotePolicy,
    );
  }

  get cacheKey(): string {
    return this.#cacheKey;
  }

  get effective(): EffectiveCollectionPolicy {
    return this.#effectivePolicy;
  }

  applyRemote(policy: CollectionPolicyV2, optedOut: boolean): void {
    const now = Date.now();
    if (
      policy.expiresAt <= now ||
      (this.#remotePolicy !== null &&
        policy.revision < this.#remotePolicy.revision)
    ) {
      this.#warn("COLLECTION_POLICY_INVALID");
      return;
    }
    const unchanged = isSameCollectionPolicy(this.#remotePolicy, policy);
    this.#remotePolicy = policy;
    if (!optedOut) {
      writeCachedCollectionPolicy(
        safeLocalStorage(),
        this.#cacheKey,
        policy,
      );
    }
    this.#effectivePolicy = mergeCollectionPolicy(
      this.#localPolicy,
      policy,
      now,
    );
    // Servers repeat the current policy on every response. Bumping the context
    // for it would keep adjacent events from ever sharing a batch.
    if (unchanged) return;
    // The current Session keeps its original probability decision. Bumping
    // the context isolates subsequent events under the new category/URL policy.
    this.#onPolicyChange();
  }

  refreshExpired(): void {
    const expiresAt = this.#effectivePolicy.expiresAt;
    if (expiresAt === null || expiresAt > Date.now()) return;
    this.#remotePolicy = null;
    this.#effectivePolicy = mergeCollectionPolicy(this.#localPolicy, null);
    this.#warn("COLLECTION_POLICY_EXPIRED");
    this.#onPolicyChange();
  }

  reloadFromCache(): void {
    const cachedPolicy = readCachedCollectionPolicy(
      safeLocalStorage(),
      this.#cacheKey,
    );
    if (cachedPolicy) {
      this.#remotePolicy = cachedPolicy;
      this.#effectivePolicy = mergeCollectionPolicy(
        this.#localPolicy,
        cachedPolicy,
      );
    }
  }

  collectionState(
    optedOut: boolean,
    pageUrl: string | undefined,
  ): PluginCollectionState {
    const policy = this.#effectivePolicy;
    return Object.freeze({
      pageAllowed:
        !optedOut &&
        !matchesPolicyUrlPrefix(pageUrl, policy.ignoredPageUrlPrefixes),
      errorEnabled: !optedOut && policy.errorEnabled,
      policyRevision: policy.revision,
      ...(policy.recordScreenSampleRate === undefined
        ? {}
        : { recordScreenSampleRate: policy.recordScreenSampleRate }),
      ...(policy.recordScreenMaskTextSelector === undefined
        ? {}
        : { recordScreenMaskTextSelector: policy.recordScreenMaskTextSelector }),
      ...(policy.recordScreenBlockSelector === undefined
        ? {}
        : { recordScreenBlockSelector: policy.recordScreenBlockSelector }),
    });
  }

  metaState(
    detailSessionSelected: boolean,
    detailSessionSampleRate: number,
  ): CollectionPolicyStateV2 {
    return Object.freeze({
      appliedRevision: this.#effectivePolicy.revision,
      detailSessionSelected,
      detailSessionSampleRate,
      localLocks: this.#effectivePolicy.localLocks,
    });
  }

  shouldCollectCandidate(
    candidate: EventCandidate,
    detailSessionSelected: boolean,
    fallbackPageUrl: string | undefined,
  ): boolean {
    this.refreshExpired();
    const policy = this.#effectivePolicy;
    const pageUrl = candidate.pageUrl ?? fallbackPageUrl;
    if (matchesPolicyUrlPrefix(pageUrl, policy.ignoredPageUrlPrefixes)) {
      return false;
    }
    if (candidate.type === "view") {
      return policy.basePerformanceEnabled;
    }
    if (candidate.type === "network") {
      if (!policy.networkEnabled || !detailSessionSelected) return false;
      const requestUrl =
        typeof candidate.data.url === "string" ? candidate.data.url : undefined;
      return !matchesPolicyUrlPrefix(requestUrl, policy.ignoredHttpUrlPrefixes);
    }
    if (candidate.type === "error") return policy.errorEnabled;
    if (candidate.type === "interaction") {
      return policy.behaviorCustomEnabled && detailSessionSelected;
    }
    if (candidate.type === "custom") {
      return policy.behaviorCustomEnabled;
    }
    if (candidate.type === "performance") {
      if (!policy.basePerformanceEnabled) return false;
      return candidate.name === "resource" ? detailSessionSelected : true;
    }
    return true;
  }
}
