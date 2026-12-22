import {
  SessionManager,
  randomId,
  type SessionRotateHooks,
  type SessionStorageAdapter,
} from "@tracera/internal-core";
import {
  parseTrafficAttribution,
  sanitizeUrl,
  type TrafficAttributionV2,
} from "@tracera/protocol";

const CLIENT_ID_KEY = "tracera:client-id:v1";
const SESSION_KEY_PREFIX = "tracera:session:v3:";
const SESSION_STORAGE_VERSION = 3;

const UTM_FIELDS = Object.freeze([
  ["utm_source", "source"],
  ["utm_medium", "medium"],
  ["utm_campaign", "campaign"],
  ["utm_content", "content"],
  ["utm_term", "term"],
] as const);

export function currentPageUrl(): string | undefined {
  return sanitizeUrl(globalThis.location?.href ?? "") ?? undefined;
}

export function createClientId(): string {
  try {
    const current = globalThis.localStorage?.getItem(CLIENT_ID_KEY);
    if (current && /^[A-Za-z0-9._:-]{1,120}$/.test(current)) return current;
    const created = randomId("client");
    globalThis.localStorage?.setItem(CLIENT_ID_KEY, created);
    return created;
  } catch {
    return randomId("client");
  }
}

export function readInitialTrafficAttribution(): TrafficAttributionV2 | undefined {
  try {
    const href = globalThis.location?.href;
    if (!href) return undefined;
    const parameters = new URL(href).searchParams;
    const source = parameters.get("utm_source");
    if (source === null) return undefined;
    let attribution = parseTrafficAttribution({ source });
    for (const [queryName, fieldName] of UTM_FIELDS.slice(1)) {
      const value = parameters.get(queryName);
      if (value === null) continue;
      try {
        attribution = parseTrafficAttribution({
          ...attribution,
          [fieldName]: value,
        });
      } catch {
        // Invalid optional attribution dimensions are omitted independently.
      }
    }
    return attribution;
  } catch {
    return undefined;
  }
}

function browserSessionStorage(): SessionStorageAdapter {
  return {
    getItem: (key) => globalThis.sessionStorage?.getItem(key) ?? null,
    setItem: (key, value) => {
      globalThis.sessionStorage?.setItem(key, value);
    },
    removeItem: (key) => {
      globalThis.sessionStorage?.removeItem(key);
    },
  };
}

export type BrowserSessionBroadcastCallbacks = Readonly<{
  isActive: () => boolean;
  onConflict: () => void;
  onAuthRotate: () => void;
}>;

export class BrowserSessionController {
  readonly #manager: SessionManager;
  readonly #tabInstanceId = randomId("tab");
  #channel: BroadcastChannel | null = null;

  constructor(
    options: Readonly<{
      scope: string;
      idleTimeoutMs: number;
      optedOut: boolean;
      getDetailSessionSampleRate: () => number;
    }>,
  ) {
    this.#manager = new SessionManager({
      storageKeyPrefix: SESSION_KEY_PREFIX,
      storageVersion: SESSION_STORAGE_VERSION,
      scope: options.scope,
      idleTimeoutMs: options.idleTimeoutMs,
      storage: browserSessionStorage(),
      optedOut: options.optedOut,
      getDetailSessionSampleRate: options.getDetailSessionSampleRate,
      includeAttribution: true,
      resolveInitialAttribution: readInitialTrafficAttribution,
    });
  }

  get id(): string {
    return this.#manager.id;
  }

  get detailSessionSelected(): boolean {
    return this.#manager.detailSessionSelected;
  }

  get detailSessionSampleRate(): number {
    return this.#manager.detailSessionSampleRate;
  }

  get attribution(): TrafficAttributionV2 | undefined {
    return this.#manager.attribution;
  }

  get isRotating(): boolean {
    return this.#manager.isRotating;
  }

  isExpired(now = Date.now()): boolean {
    return this.#manager.isExpired(now);
  }

  recordActivity(now = Date.now()): void {
    this.#manager.recordActivity(now);
  }

  touch(now = Date.now(), onExpiredRotate?: (now: number) => void): boolean {
    return this.#manager.touch(now, onExpiredRotate);
  }

  rotate<T = void>(
    now = Date.now(),
    hooks?: SessionRotateHooks<T>,
  ): T | undefined {
    return this.#manager.rotate(now, hooks);
  }

  setOptedOut(optedOut: boolean, now = Date.now()): void {
    this.#manager.setOptedOut(optedOut, now);
  }

  setupBroadcastChannel(
    cacheKey: string,
    callbacks: BrowserSessionBroadcastCallbacks,
  ): () => void {
    if (typeof BroadcastChannel !== "function") return () => undefined;
    try {
      const channel = new BroadcastChannel(`tracera:session:${cacheKey}`);
      channel.onmessage = (event: MessageEvent) => {
        if (!callbacks.isActive()) return;
        const msg = event.data as
          | { type?: string; sessionId?: string; tabId?: string }
          | undefined;
        if (!msg || msg.tabId === this.#tabInstanceId) return;
        if (msg.type === "claim" && msg.sessionId === this.#manager.id) {
          try {
            channel.postMessage({
              type: "conflict",
              sessionId: this.#manager.id,
              tabId: this.#tabInstanceId,
            });
          } catch {
            // Ignore channel post errors.
          }
          return;
        }
        if (msg.type === "conflict" && msg.sessionId === this.#manager.id) {
          callbacks.onConflict();
          return;
        }
        if (msg.type === "auth-rotate") {
          callbacks.onAuthRotate();
        }
      };
      this.#channel = channel;
      if (this.#manager.restoredFromStorage && !this.#manager.optedOut) {
        channel.postMessage({
          type: "claim",
          sessionId: this.#manager.id,
          tabId: this.#tabInstanceId,
        });
      }
      return () => {
        try {
          channel.close();
        } catch {
          // Ignore close errors.
        }
        if (this.#channel === channel) {
          this.#channel = null;
        }
      };
    } catch {
      // BroadcastChannel unavailable in restricted contexts; single-tab behavior still holds.
      return () => undefined;
    }
  }

  broadcastAuthRotate(): void {
    try {
      this.#channel?.postMessage({
        type: "auth-rotate",
        tabId: this.#tabInstanceId,
      });
    } catch {
      // Ignore broadcast errors.
    }
  }
}
