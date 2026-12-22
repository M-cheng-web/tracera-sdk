import { describe, expect, it, vi } from "vitest";
import {
  SESSION_ABSOLUTE_TIMEOUT_MS,
  SESSION_DEFAULT_IDLE_TIMEOUT_MS,
  SESSION_PERSIST_INTERVAL_MS,
  SessionManager,
  classifyUserTransition,
  defaultSessionScope,
  sessionStorageKey,
  type SessionStorageAdapter,
} from "./session";

function memoryStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const getItem = vi.fn((key: string) => store.get(key) ?? null);
  const setItem = vi.fn((key: string, value: string) => {
    store.set(key, value);
  });
  const removeItem = vi.fn((key: string) => {
    store.delete(key);
  });
  const adapter: SessionStorageAdapter = { getItem, setItem, removeItem };
  return { store, adapter, getItem, setItem, removeItem };
}

describe("session core", () => {
  it("computes deterministic storage keys and default scopes", () => {
    expect(defaultSessionScope("https://tracera.test/api")).toBe(
      "https://tracera.test/api\u0000default",
    );
    expect(
      sessionStorageKey(
        "tracera:session:v3:",
        defaultSessionScope("https://tracera.test/api"),
      ),
    ).toBe(
      `tracera:session:v3:${encodeURIComponent("https://tracera.test/api\u0000default")}`,
    );
  });

  it("classifies login, logout, user switch, and unchanged transitions", () => {
    expect(classifyUserTransition(undefined, "user-a")).toEqual({
      kind: "login",
      shouldRotateSession: false,
    });
    expect(classifyUserTransition("user-a", undefined)).toEqual({
      kind: "logout",
      shouldRotateSession: true,
    });
    expect(classifyUserTransition("user-a", "user-b")).toEqual({
      kind: "user_switch",
      shouldRotateSession: true,
    });
    expect(classifyUserTransition("user-a", "user-a")).toEqual({
      kind: "unchanged",
      shouldRotateSession: false,
    });
    expect(classifyUserTransition(undefined, undefined)).toEqual({
      kind: "unchanged",
      shouldRotateSession: false,
    });
  });

  it("creates, persists, and restores a bounded session with sampling and attribution", () => {
    let clock = 1_800_000_000_000;
    const { store, adapter } = memoryStorage();
    let seq = 0;

    const first = new SessionManager({
      storageKeyPrefix: "tracera:session:v3:",
      storageVersion: 3,
      scope: defaultSessionScope("https://tracera.test/api"),
      idleTimeoutMs: SESSION_DEFAULT_IDLE_TIMEOUT_MS,
      storage: adapter,
      getDetailSessionSampleRate: () => 0,
      includeAttribution: true,
      resolveInitialAttribution: () => ({ source: "google", medium: "cpc" }),
      now: () => clock,
      createSessionId: () => `session-fixed-${++seq}`,
    });

    expect(first.restoredFromStorage).toBe(false);
    expect(first.id).toBe("session-fixed-1");
    expect(first.detailSessionSelected).toBe(false);
    expect(first.detailSessionSampleRate).toBe(0);
    expect(first.attribution).toEqual({ source: "google", medium: "cpc" });
    expect(store.size).toBe(1);

    // Advance 5 minutes (under 30-minute idle limit) and reinitialize with sampleRate=1.
    clock += 5 * 60_000;
    const restored = new SessionManager({
      storageKeyPrefix: "tracera:session:v3:",
      storageVersion: 3,
      scope: defaultSessionScope("https://tracera.test/api"),
      idleTimeoutMs: SESSION_DEFAULT_IDLE_TIMEOUT_MS,
      storage: adapter,
      getDetailSessionSampleRate: () => 1,
      includeAttribution: true,
      resolveInitialAttribution: () => ({ source: "newsletter" }),
      now: () => clock,
      createSessionId: () => `session-fixed-${++seq}`,
    });

    expect(restored.restoredFromStorage).toBe(true);
    expect(restored.id).toBe("session-fixed-1");
    expect(restored.startedAt).toBe(1_800_000_000_000);
    // Detail sampling decision and attribution stay latched to the restored session.
    expect(restored.detailSessionSelected).toBe(false);
    expect(restored.detailSessionSampleRate).toBe(0);
    expect(restored.attribution).toEqual({ source: "google", medium: "cpc" });
  });

  it("rotates at the 30-minute idle timeout and caps logicalEndAt", () => {
    let clock = 1_800_000_000_000;
    const { adapter } = memoryStorage();
    let seq = 0;

    const manager = new SessionManager({
      storageKeyPrefix: "tracera:session:v1:",
      storageVersion: 1,
      scope: "scope-idle",
      idleTimeoutMs: SESSION_DEFAULT_IDLE_TIMEOUT_MS,
      storage: adapter,
      getDetailSessionSampleRate: () => 1,
      now: () => clock,
      createSessionId: () => `session-idle-${++seq}`,
    });

    // Activity at 29m59s999ms keeps the session alive.
    clock += SESSION_DEFAULT_IDLE_TIMEOUT_MS - 1;
    expect(manager.isExpired(clock)).toBe(false);
    expect(manager.touch(clock)).toBe(false);
    expect(manager.id).toBe("session-idle-1");
    const lastActive = clock;

    // 45 minutes later (>= 30m idle) triggers rotation and caps logicalEndAt.
    clock += 45 * 60_000;
    expect(manager.isExpired(clock)).toBe(true);
    let capturedLogicalEndAt: number | undefined;
    let capturedPreviousId: string | undefined;
    const rotated = manager.touch(clock, (at) => {
      manager.rotate(at, {
        beforeRotate: ({ previousId, logicalEndAt }) => {
          capturedPreviousId = previousId;
          capturedLogicalEndAt = logicalEndAt;
        },
      });
    });

    expect(rotated).toBe(true);
    expect(capturedPreviousId).toBe("session-idle-1");
    expect(capturedLogicalEndAt).toBe(lastActive + SESSION_DEFAULT_IDLE_TIMEOUT_MS);
    expect(manager.id).toBe("session-idle-2");
    expect(manager.startedAt).toBe(clock);
    expect(manager.lastActivityAt).toBe(clock);
  });

  it("rotates at the fixed 12-hour hard cap even when continuously active", () => {
    let clock = 1_800_000_000_000;
    const start = clock;
    const { adapter } = memoryStorage();
    let seq = 0;

    const manager = new SessionManager({
      storageKeyPrefix: "tracera:session:v3:",
      storageVersion: 3,
      scope: "scope-hardcap",
      idleTimeoutMs: 24 * 60 * 60_000,
      storage: adapter,
      getDetailSessionSampleRate: () => 1,
      includeAttribution: true,
      resolveInitialAttribution: () =>
        seq === 1 ? { source: "first" } : { source: "second" },
      now: () => clock,
      createSessionId: () => `session-cap-${++seq}`,
    });

    // Stay active every hour for 11 hours.
    for (let hour = 1; hour <= 11; hour += 1) {
      clock = start + hour * 60 * 60_000;
      expect(manager.touch(clock)).toBe(false);
      expect(manager.id).toBe("session-cap-1");
    }

    // At 12h + 5m, hard cap triggers rotation and logicalEndAt is capped at start + 12h.
    clock = start + SESSION_ABSOLUTE_TIMEOUT_MS + 5 * 60_000;
    expect(manager.isExpired(clock)).toBe(true);
    let logicalEnd: number | undefined;
    manager.rotate(clock, {
      beforeRotate: ({ logicalEndAt }) => {
        logicalEnd = logicalEndAt;
      },
    });
    expect(logicalEnd).toBe(start + SESSION_ABSOLUTE_TIMEOUT_MS);
    expect(manager.id).toBe("session-cap-2");
    expect(manager.attribution).toEqual({ source: "second" });
  });

  it("treats backwards clock jump as expired", () => {
    const start = 1_800_000_100_000;
    let clock = start;
    let seq = 0;
    const manager = new SessionManager({
      storageKeyPrefix: "tracera:session:v1:",
      storageVersion: 1,
      scope: "scope-clock",
      idleTimeoutMs: SESSION_DEFAULT_IDLE_TIMEOUT_MS,
      getDetailSessionSampleRate: () => 1,
      now: () => clock,
      createSessionId: () => `session-clock-${++seq}`,
    });

    clock = start - 5_000;
    expect(manager.isExpired(clock)).toBe(true);
    expect(manager.touch(clock)).toBe(true);
    expect(manager.id).toBe("session-clock-2");
  });

  it("throttles storage persistence writes and supports forced persistence", () => {
    let clock = 1_800_000_000_000;
    const { adapter, setItem } = memoryStorage();
    const manager = new SessionManager({
      storageKeyPrefix: "tracera:session:v1:",
      storageVersion: 1,
      scope: "scope-throttle",
      idleTimeoutMs: SESSION_DEFAULT_IDLE_TIMEOUT_MS,
      storage: adapter,
      getDetailSessionSampleRate: () => 1,
      now: () => clock,
    });

    expect(setItem).toHaveBeenCalledTimes(1);

    // Within 1 second -> throttled.
    clock += SESSION_PERSIST_INTERVAL_MS - 1;
    manager.recordActivity(clock);
    expect(setItem).toHaveBeenCalledTimes(1);

    // At >= 1 second -> persists again.
    clock += 1;
    manager.recordActivity(clock);
    expect(setItem).toHaveBeenCalledTimes(2);

    // Force persist bypasses throttle.
    expect(manager.persist(clock, true)).toBe(true);
    expect(setItem).toHaveBeenCalledTimes(3);
  });

  it("rejects malformed, version-mismatched, or expired stored sessions and clears storage", () => {
    const now = 1_800_000_000_000;
    const key = sessionStorageKey("tracera:session:v3:", "scope-bad");
    const cases: string[] = [
      "not-json",
      JSON.stringify({ version: 2, id: "session-old", startedAt: now - 10, lastActivityAt: now - 5, detailSessionSelected: true, detailSessionSampleRate: 1 }),
      JSON.stringify({ version: 3, id: "bad id with spaces", startedAt: now - 10, lastActivityAt: now - 5, detailSessionSelected: true, detailSessionSampleRate: 1 }),
      JSON.stringify({ version: 3, id: "session-expired", startedAt: now - 40 * 60_000, lastActivityAt: now - 31 * 60_000, detailSessionSelected: true, detailSessionSampleRate: 1 }),
      JSON.stringify({ version: 3, id: "session-overcap", startedAt: now - SESSION_ABSOLUTE_TIMEOUT_MS - 1, lastActivityAt: now - 10, detailSessionSelected: true, detailSessionSampleRate: 1 }),
      JSON.stringify({ version: 3, id: "session-bad-rate", startedAt: now - 10, lastActivityAt: now - 5, detailSessionSelected: true, detailSessionSampleRate: 1.5 }),
      JSON.stringify({ version: 3, id: "session-bad-attr", startedAt: now - 10, lastActivityAt: now - 5, detailSessionSelected: true, detailSessionSampleRate: 1, attribution: { source: "" } }),
    ];

    for (const raw of cases) {
      const { adapter, removeItem } = memoryStorage({ [key]: raw });
      const manager = new SessionManager({
        storageKeyPrefix: "tracera:session:v3:",
        storageVersion: 3,
        scope: "scope-bad",
        idleTimeoutMs: SESSION_DEFAULT_IDLE_TIMEOUT_MS,
        storage: adapter,
        getDetailSessionSampleRate: () => 1,
        includeAttribution: true,
        now: () => now,
        createSessionId: () => "session-fresh-id",
      });
      expect(manager.restoredFromStorage).toBe(false);
      expect(manager.id).toBe("session-fresh-id");
      if (raw !== "not-json" && !raw.includes("session-bad-attr")) {
        expect(removeItem).toHaveBeenCalledWith(key);
      }
    }
  });

  it("guards against re-entrant touch/rotate and restores flag when a hook throws", () => {
    let clock = 1_800_000_000_000;
    let seq = 0;
    const manager = new SessionManager({
      storageKeyPrefix: "tracera:session:v1:",
      storageVersion: 1,
      scope: "scope-reentrant",
      idleTimeoutMs: 60_000,
      getDetailSessionSampleRate: () => 1,
      now: () => clock,
      createSessionId: () => `session-re-${++seq}`,
    });

    clock += 120_000;
    let nestedTouchResult: boolean | undefined;
    let nestedRotateResult: unknown;
    let rotatingDuringAfter = false;

    const returned = manager.rotate(clock, {
      beforeRotate: () => {
        expect(manager.isRotating).toBe(true);
        nestedTouchResult = manager.touch(clock + 120_000);
        nestedRotateResult = manager.rotate(clock + 120_000);
      },
      afterRotate: (state) => {
        rotatingDuringAfter = manager.isRotating;
        return state.id;
      },
    });

    expect(nestedTouchResult).toBe(false);
    expect(nestedRotateResult).toBeUndefined();
    expect(rotatingDuringAfter).toBe(true);
    expect(returned).toBe("session-re-2");
    expect(manager.isRotating).toBe(false);

    // Even if a hook throws, isRotating resets cleanly.
    expect(() =>
      manager.rotate(clock + 1_000, {
        beforeRotate: () => {
          throw new Error("boom");
        },
      }),
    ).toThrow("boom");
    expect(manager.isRotating).toBe(false);
  });

  it("defers all storage I/O while opted out and persists on optIn", () => {
    const now = 1_800_000_000_000;
    const key = sessionStorageKey("tracera:session:v3:", "scope-optout");
    const { store, adapter, getItem, setItem } = memoryStorage({
      [key]: JSON.stringify({
        version: 3,
        id: "session-existing",
        startedAt: now - 10,
        lastActivityAt: now - 5,
        detailSessionSelected: true,
        detailSessionSampleRate: 1,
      }),
    });

    const manager = new SessionManager({
      storageKeyPrefix: "tracera:session:v3:",
      storageVersion: 3,
      scope: "scope-optout",
      idleTimeoutMs: SESSION_DEFAULT_IDLE_TIMEOUT_MS,
      storage: adapter,
      optedOut: true,
      getDetailSessionSampleRate: () => 1,
      now: () => now,
      createSessionId: () => "session-mem-only",
    });

    expect(manager.optedOut).toBe(true);
    expect(manager.restoredFromStorage).toBe(false);
    expect(manager.id).toBe("session-mem-only");
    expect(getItem).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();

    manager.recordActivity(now + 5_000);
    expect(setItem).not.toHaveBeenCalled();

    manager.setOptedOut(false, now + 6_000);
    expect(manager.optedOut).toBe(false);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(JSON.parse(store.get(key)!).id).toBe("session-mem-only");
  });

  it("tolerates throwing storage adapters and supports markDestroyed", () => {
    const brokenStorage: SessionStorageAdapter = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    const manager = new SessionManager({
      storageKeyPrefix: "tracera:session:v1:",
      storageVersion: 1,
      scope: "scope-broken",
      idleTimeoutMs: SESSION_DEFAULT_IDLE_TIMEOUT_MS,
      storage: brokenStorage,
      getDetailSessionSampleRate: () => 1,
      createSessionId: () => "session-in-mem",
    });

    expect(manager.id).toBe("session-in-mem");
    expect(manager.persist(Date.now(), true)).toBe(false);
    manager.markDestroyed();
    expect(manager.id).toBe("destroyed");
  });
});
