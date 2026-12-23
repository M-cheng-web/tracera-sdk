import {
  parseTrafficAttribution,
  type TrafficAttributionV2,
} from "@tracera/protocol";
import { selectDetailSession } from "./collection-policy";
import { localDigest, randomId } from "./utils";

export const SESSION_DEFAULT_IDLE_TIMEOUT_MS = 30 * 60_000;
export const SESSION_MIN_IDLE_TIMEOUT_MS = 60_000;
export const SESSION_MAX_IDLE_TIMEOUT_MS = 24 * 60 * 60_000;
export const SESSION_ABSOLUTE_TIMEOUT_MS = 12 * 60 * 60_000;
export const SESSION_PERSIST_INTERVAL_MS = 1_000;

const DEFAULT_SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,120}$/u;

export type SessionStorageAdapter = Readonly<{
  getItem: (key: string) => unknown;
  setItem: (key: string, value: string) => void;
  removeItem?: (key: string) => void;
}>;

export type StoredSessionRecord = Readonly<{
  version: number;
  id: string;
  startedAt: number;
  lastActivityAt: number;
  detailSessionSelected: boolean;
  detailSessionSampleRate: number;
  attribution?: TrafficAttributionV2;
  /** Local digest of the last known user; never leaves the device. */
  userDigest?: string;
}>;

export type SessionSnapshot = Readonly<{
  id: string;
  startedAt: number;
  lastActivityAt: number;
  detailSessionSelected: boolean;
  detailSessionSampleRate: number;
  attribution?: TrafficAttributionV2;
}>;

export type UserTransitionKind =
  | "unchanged"
  | "login"
  | "logout"
  | "user_switch";

export type UserTransition = Readonly<{
  kind: UserTransitionKind;
  shouldRotateSession: boolean;
}>;

export type SessionRotateHooks<T = void> = Readonly<{
  beforeRotate?: (
    info: Readonly<{
      previousId: string;
      logicalEndAt: number;
      now: number;
    }>,
  ) => void;
  afterRotate?: (state: SessionSnapshot, now: number) => T;
}>;

export type SessionManagerOptions = Readonly<{
  storageKeyPrefix: string;
  storageVersion: number;
  scope: string;
  idleTimeoutMs: number;
  absoluteTimeoutMs?: number;
  persistIntervalMs?: number;
  idPattern?: RegExp;
  storage?: SessionStorageAdapter;
  optedOut?: boolean;
  getDetailSessionSampleRate: () => number;
  includeAttribution?: boolean;
  resolveInitialAttribution?: () => TrafficAttributionV2 | undefined;
  initialUserId?: string;
  now?: () => number;
  createSessionId?: () => string;
}>;

export function defaultSessionScope(serverUrl: string): string {
  return `${serverUrl}\u0000default`;
}

export function sessionStorageKey(prefix: string, scope: string): string {
  return `${prefix}${encodeURIComponent(scope)}`;
}

/**
 * Classifies identity transitions for Session ownership:
 * - anonymous -> authenticated (`login`): preserves the current Session so pre-login context stays connected.
 * - authenticated -> anonymous (`logout`): rotates Session to prevent leaking prior user activity.
 * - user A -> user B (`user_switch`): rotates Session to isolate distinct users.
 * - same identity or anonymous -> anonymous (`unchanged`): preserves the current Session.
 */
export function classifyUserTransition(
  previousUserId: string | undefined,
  nextUserId: string | undefined,
): UserTransition {
  if (previousUserId === undefined && nextUserId !== undefined) {
    return Object.freeze({ kind: "login", shouldRotateSession: false });
  }
  if (previousUserId !== undefined && nextUserId === undefined) {
    return Object.freeze({ kind: "logout", shouldRotateSession: true });
  }
  if (
    previousUserId !== undefined &&
    nextUserId !== undefined &&
    previousUserId !== nextUserId
  ) {
    return Object.freeze({ kind: "user_switch", shouldRotateSession: true });
  }
  return Object.freeze({ kind: "unchanged", shouldRotateSession: false });
}

function readStoredSession(
  storage: SessionStorageAdapter | undefined,
  key: string,
  expectedVersion: number,
  idPattern: RegExp,
  idleTimeoutMs: number,
  absoluteTimeoutMs: number,
  includeAttribution: boolean,
  now: number,
): StoredSessionRecord | null {
  if (!storage) return null;
  try {
    const serialized = storage.getItem(key);
    if (typeof serialized !== "string" || !serialized) return null;
    const value = JSON.parse(serialized) as Partial<StoredSessionRecord>;
    if (
      value.version !== expectedVersion ||
      typeof value.id !== "string" ||
      !idPattern.test(value.id) ||
      !Number.isSafeInteger(value.startedAt) ||
      !Number.isSafeInteger(value.lastActivityAt) ||
      Number(value.startedAt) <= 0 ||
      Number(value.lastActivityAt) < Number(value.startedAt) ||
      typeof value.detailSessionSelected !== "boolean" ||
      typeof value.detailSessionSampleRate !== "number" ||
      !Number.isFinite(value.detailSessionSampleRate) ||
      value.detailSessionSampleRate < 0 ||
      value.detailSessionSampleRate > 1 ||
      now < Number(value.lastActivityAt) ||
      now - Number(value.lastActivityAt) >= idleTimeoutMs ||
      now - Number(value.startedAt) >= absoluteTimeoutMs
    ) {
      try {
        storage.removeItem?.(key);
      } catch {
        // Storage removal failure cannot block fallback to a fresh session.
      }
      return null;
    }
    const attribution =
      includeAttribution && value.attribution !== undefined
        ? parseTrafficAttribution(value.attribution)
        : undefined;
    return Object.freeze({
      version: expectedVersion,
      id: value.id,
      startedAt: Number(value.startedAt),
      lastActivityAt: Number(value.lastActivityAt),
      detailSessionSelected: value.detailSessionSelected,
      detailSessionSampleRate: value.detailSessionSampleRate,
      ...(attribution === undefined ? {} : { attribution }),
      ...(typeof value.userDigest === "string"
        ? { userDigest: value.userDigest.slice(0, 40) }
        : {}),
    });
  } catch {
    return null;
  }
}

export class SessionManager {
  readonly #storageKey: string;
  readonly #storageVersion: number;
  readonly #idleTimeoutMs: number;
  readonly #absoluteTimeoutMs: number;
  readonly #persistIntervalMs: number;
  readonly #storage: SessionStorageAdapter | undefined;
  readonly #getDetailSessionSampleRate: () => number;
  readonly #includeAttribution: boolean;
  readonly #resolveInitialAttribution:
    | (() => TrafficAttributionV2 | undefined)
    | undefined;
  readonly #now: () => number;
  readonly #createSessionId: () => string;
  readonly #restoredFromStorage: boolean;

  #optedOut: boolean;
  #id: string;
  #startedAt: number;
  #lastActivityAt: number;
  #lastPersistedAt = 0;
  #detailSessionSelected: boolean;
  #detailSessionSampleRate: number;
  #attribution: TrafficAttributionV2 | undefined;
  #rotating = false;
  #userDigest: string | undefined;
  #currentUserDigest: string | undefined;

  constructor(options: SessionManagerOptions) {
    this.#storageKey = sessionStorageKey(
      options.storageKeyPrefix,
      options.scope,
    );
    this.#storageVersion = options.storageVersion;
    this.#idleTimeoutMs = options.idleTimeoutMs;
    this.#absoluteTimeoutMs =
      options.absoluteTimeoutMs ?? SESSION_ABSOLUTE_TIMEOUT_MS;
    this.#persistIntervalMs =
      options.persistIntervalMs ?? SESSION_PERSIST_INTERVAL_MS;
    this.#storage = options.storage;
    this.#optedOut = options.optedOut === true;
    this.#getDetailSessionSampleRate = options.getDetailSessionSampleRate;
    this.#includeAttribution = options.includeAttribution === true;
    this.#resolveInitialAttribution = options.resolveInitialAttribution;
    this.#now = options.now ?? Date.now;
    this.#createSessionId =
      options.createSessionId ?? (() => randomId("session"));

    const idPattern = options.idPattern ?? DEFAULT_SESSION_ID_PATTERN;
    const initialNow = this.#now();
    this.#currentUserDigest = this.#digestUser(options.initialUserId);
    const stored = this.#optedOut
      ? null
      : readStoredSession(
          this.#storage,
          this.#storageKey,
          this.#storageVersion,
          idPattern,
          this.#idleTimeoutMs,
          this.#absoluteTimeoutMs,
          this.#includeAttribution,
          initialNow,
        );

    const restored =
      stored?.userDigest !== undefined &&
      this.#currentUserDigest !== undefined &&
      stored.userDigest !== this.#currentUserDigest
        ? null
        : stored;
    this.#userDigest = this.#currentUserDigest ?? restored?.userDigest;
    this.#restoredFromStorage = restored !== null;
    this.#id = restored?.id ?? this.#createSessionId();
    this.#startedAt = restored?.startedAt ?? initialNow;
    this.#lastActivityAt = restored?.lastActivityAt ?? initialNow;
    this.#attribution = restored
      ? restored.attribution
      : this.#includeAttribution
        ? this.#resolveInitialAttribution?.()
        : undefined;
    if (restored) {
      this.#detailSessionSelected = restored.detailSessionSelected;
      this.#detailSessionSampleRate = restored.detailSessionSampleRate;
    } else {
      this.#detailSessionSampleRate = this.#getDetailSessionSampleRate();
      this.#detailSessionSelected = selectDetailSession(
        this.#id,
        this.#detailSessionSampleRate,
      );
    }
    if (!this.#optedOut) {
      this.persist(initialNow, true);
    }
  }

  #digestUser(userId: string | undefined): string | undefined {
    return userId === undefined ? undefined : localDigest(userId);
  }

  /** True when a restored Session already belongs to somebody else. */
  belongsToOtherUser(userId: string): boolean {
    return (
      this.#userDigest !== undefined &&
      this.#userDigest !== this.#digestUser(userId)
    );
  }

  /** Records who owns the Session so a full page reload cannot merge users. */
  setUser(userId: string | undefined): void {
    this.#currentUserDigest = this.#digestUser(userId);
    this.#userDigest = this.#currentUserDigest;
    if (!this.#rotating) this.persist(this.#now(), true);
  }

  get id(): string {
    return this.#id;
  }

  get startedAt(): number {
    return this.#startedAt;
  }

  get lastActivityAt(): number {
    return this.#lastActivityAt;
  }

  get detailSessionSelected(): boolean {
    return this.#detailSessionSelected;
  }

  get detailSessionSampleRate(): number {
    return this.#detailSessionSampleRate;
  }

  get attribution(): TrafficAttributionV2 | undefined {
    return this.#attribution;
  }

  get storageKey(): string {
    return this.#storageKey;
  }

  get restoredFromStorage(): boolean {
    return this.#restoredFromStorage;
  }

  get isRotating(): boolean {
    return this.#rotating;
  }

  get optedOut(): boolean {
    return this.#optedOut;
  }

  get idleTimeoutMs(): number {
    return this.#idleTimeoutMs;
  }

  get absoluteTimeoutMs(): number {
    return this.#absoluteTimeoutMs;
  }

  snapshot(): SessionSnapshot {
    return Object.freeze({
      id: this.#id,
      startedAt: this.#startedAt,
      lastActivityAt: this.#lastActivityAt,
      detailSessionSelected: this.#detailSessionSelected,
      detailSessionSampleRate: this.#detailSessionSampleRate,
      ...(this.#attribution === undefined
        ? {}
        : { attribution: this.#attribution }),
    });
  }

  isExpired(now = this.#now()): boolean {
    return (
      now < this.#lastActivityAt ||
      now - this.#lastActivityAt >= this.#idleTimeoutMs ||
      now - this.#startedAt >= this.#absoluteTimeoutMs
    );
  }

  logicalEndAt(now = this.#now()): number {
    return Math.min(
      now,
      this.#lastActivityAt + this.#idleTimeoutMs,
      this.#startedAt + this.#absoluteTimeoutMs,
    );
  }

  persist(now = this.#now(), force = false): boolean {
    if (this.#optedOut || !this.#storage) return false;
    if (!force && now - this.#lastPersistedAt < this.#persistIntervalMs) {
      return false;
    }
    try {
      const record: StoredSessionRecord = {
        version: this.#storageVersion,
        id: this.#id,
        startedAt: this.#startedAt,
        lastActivityAt: this.#lastActivityAt,
        detailSessionSelected: this.#detailSessionSelected,
        detailSessionSampleRate: this.#detailSessionSampleRate,
        ...(this.#includeAttribution && this.#attribution !== undefined
          ? { attribution: this.#attribution }
          : {}),
        ...(this.#userDigest === undefined
          ? {}
          : { userDigest: this.#userDigest }),
      };
      this.#storage.setItem(this.#storageKey, JSON.stringify(record));
      this.#lastPersistedAt = now;
      return true;
    } catch {
      // A process-lifetime session remains valid when storage is unavailable.
      return false;
    }
  }

  setOptedOut(optedOut: boolean, now = this.#now()): void {
    this.#optedOut = optedOut;
    if (!optedOut) {
      this.persist(now, true);
    }
  }

  recordActivity(now = this.#now()): void {
    this.#lastActivityAt = now;
    this.persist(now, false);
  }

  touch(
    now = this.#now(),
    onExpiredRotate?: (now: number) => void,
  ): boolean {
    if (this.#rotating) return false;
    if (this.isExpired(now)) {
      if (onExpiredRotate) {
        onExpiredRotate(now);
      } else {
        this.rotate(now);
      }
      return true;
    }
    this.recordActivity(now);
    return false;
  }

  rotate<T = void>(
    now = this.#now(),
    hooks?: SessionRotateHooks<T>,
  ): T | undefined {
    if (this.#rotating) return undefined;
    this.#rotating = true;
    try {
      const previousId = this.#id;
      const logicalEndAt = this.logicalEndAt(now);
      hooks?.beforeRotate?.({ previousId, logicalEndAt, now });
      this.#id = this.#createSessionId();
      this.#userDigest = this.#currentUserDigest;
      this.#attribution = this.#includeAttribution
        ? this.#resolveInitialAttribution?.()
        : undefined;
      this.#detailSessionSampleRate = this.#getDetailSessionSampleRate();
      this.#detailSessionSelected = selectDetailSession(
        this.#id,
        this.#detailSessionSampleRate,
      );
      this.#startedAt = now;
      this.#lastActivityAt = now;
      this.#lastPersistedAt = 0;
      this.persist(now, true);
      return hooks?.afterRotate?.(this.snapshot(), now);
    } finally {
      this.#rotating = false;
    }
  }

  markDestroyed(): void {
    this.#id = "destroyed";
  }
}
