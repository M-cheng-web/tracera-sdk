import { describe, expect, it } from "vitest";
import type { CollectionPolicyV2 } from "@tracera/protocol";
import {
  matchesPolicyUrlPrefix,
  mergeCollectionPolicy,
  normalizeLocalCollectionPolicy,
  selectDetailSession,
} from "./collection-policy";

function remote(overrides: Partial<CollectionPolicyV2> = {}): CollectionPolicyV2 {
  return {
    schemaVersion: 2,
    revision: 2,
    expiresAt: Date.now() + 60_000,
    basePerformanceEnabled: false,
    networkEnabled: false,
    errorEnabled: false,
    behaviorCustomEnabled: false,
    detailSessionSampleRate: 0.2,
    ignoredPageUrlPrefixes: ["https://example.com/private/"],
    ignoredHttpUrlPrefixes: ["https://api.example.com/internal/"],
    ...overrides,
  };
}

describe("collection policy", () => {
  it("applies remote values only where the host did not explicitly configure a field", () => {
    const local = normalizeLocalCollectionPolicy({
      collection: {
        networkEnabled: true,
        ignoredPageUrlPrefixes: [],
      },
    });
    const effective = mergeCollectionPolicy(local, remote());

    expect(effective.networkEnabled).toBe(true);
    expect(effective.errorEnabled).toBe(false);
    expect(effective.ignoredPageUrlPrefixes).toEqual([]);
    expect(effective.ignoredHttpUrlPrefixes).toEqual([
      "https://api.example.com/internal/",
    ]);
  });

  it("keeps an explicit local URL exclusion list instead of merging remote values", () => {
    const local = normalizeLocalCollectionPolicy({
      collection: {
        ignoredPageUrlPrefixes: ["https://local.example.com/private/"],
        ignoredHttpUrlPrefixes: ["https://local.example.com/internal/"],
      },
    });
    const effective = mergeCollectionPolicy(local, remote());

    expect(effective.ignoredPageUrlPrefixes).toEqual([
      "https://local.example.com/private/",
    ]);
    expect(effective.ignoredHttpUrlPrefixes).toEqual([
      "https://local.example.com/internal/",
    ]);
  });

  it("returns to SDK defaults after an unpinned remote policy expires", () => {
    const local = normalizeLocalCollectionPolicy({
      collection: undefined,
    });
    const effective = mergeCollectionPolicy(
      local,
      remote({ expiresAt: 10 }),
      11,
    );

    expect(effective.revision).toBe(0);
    expect(effective.networkEnabled).toBe(true);
    expect(effective.detailSessionSampleRate).toBe(1);
  });

  it("makes a deterministic session-level sampling decision", () => {
    const first = selectDetailSession("session-42", 0.2);
    expect(selectDetailSession("session-42", 0.2)).toBe(first);
    expect(selectDetailSession("session-42", 0)).toBe(false);
    expect(selectDetailSession("session-42", 1)).toBe(true);
  });

  it("matches only sanitized origin and pathname prefixes", () => {
    expect(
      matchesPolicyUrlPrefix("https://example.com/private/a?token=1#x", [
        "https://example.com/private/",
      ]),
    ).toBe(true);
    expect(
      matchesPolicyUrlPrefix("https://other.example.com/private/a", [
        "https://example.com/private/",
      ]),
    ).toBe(false);
  });
});
