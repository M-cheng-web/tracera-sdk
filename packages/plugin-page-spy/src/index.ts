import type { PluginContext, TraceraPlugin } from "@tracera/browser/plugin";
import {
  parsePageSpyControl,
  type JsonObject,
  type PageSpyControlV2,
} from "@tracera/protocol";
import {
  DirectConnectUiController,
  type DirectConnectUiState,
} from "./direct-connect-ui";

export type PageSpyPluginOptions = Readonly<{
  enabled?: boolean;
}>;

type PageSpyInstance = {
  abort?: () => void;
  socketStore: {
    connectable?: boolean;
    retryTimer?: ReturnType<typeof setTimeout> | null;
    getSocket: () => Readonly<{
      getState?: () => number;
      onOpen?: (listener: () => void) => void;
      onClose?: (listener: (event?: unknown) => void) => void;
      onError?: (listener: (error?: unknown) => void) => void;
    }>;
  };
  updateRoomInfo?: (
    value: Readonly<{ project: string; title: string }>,
  ) => void;
};

type TicketBoundary = Readonly<{ release: () => void }>;

type IndexedDbProbeBoundary = Readonly<{
  release: () => void;
  cancel: () => void;
  waitForCleanup: () => Promise<void>;
}>;

function isModernizrProbe(name: string): boolean {
  if (!name.startsWith("modernizr-")) return false;
  const suffix = name.slice("modernizr-".length);
  const numeric = Number(suffix);
  return (
    suffix.length > 0 &&
    Number.isFinite(numeric) &&
    numeric >= 0 &&
    numeric < 1 &&
    String(numeric) === suffix
  );
}

const REDACTED = "[REDACTED]";
const SENSITIVE_KEY_RE =
  /(?:pass(?:word|wd|phrase)?|secret|token|authorization|proxy-authorization|cookie|set-cookie|api[_-]?key|access[_-]?key|symbol[_-]?key|credential|private[_-]?key|x-csrf|xsrf|session[_-]?id|jwt|bearer)/iu;
const SENSITIVE_INLINE_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu;
// Matches `key=value`, `key: value`, and quoted JSON pairs, including escaped or truncated JSON.
const SENSITIVE_KV_RE =
  /((?:password|passwd|passphrase|secret|token|authorization|cookie|api[_-]?key|access[_-]?key|symbol[_-]?key|private[_-]?key|credential|session[_-]?id|jwt)[\w-]{0,64}(?:\\{0,3}["'])?\s{0,8}[=:]\s{0,8})(\\{0,3}"(?:[^"\\]|\\[^"])*(?:\\{0,3}"|$)|'[^']*(?:'|$)|(?:(?:Basic|Bearer|Digest)\s+)?[^\s&;,"'{}[\]]+)/giu;
const MAX_REDACTION_DEPTH = 6;

const isSensitiveKey = (k: unknown): boolean =>
  typeof k === "string" && SENSITIVE_KEY_RE.test(k);

function redactText(input: string): string {
  if (/^\s*[{[]/u.test(input)) {
    try {
      return JSON.stringify(redactValue(JSON.parse(input), 0, new WeakSet()));
    } catch {
      // Truncated or JSON-like text still goes through pattern redaction below.
    }
  }
  return input
    .replace(SENSITIVE_INLINE_RE, `$1${REDACTED}`)
    .replace(SENSITIVE_KV_RE, (_match, prefix: string, value: string) => {
      const quote = /^\\{0,3}["']/u.exec(value)?.[0] ?? "";
      return `${prefix}${quote}${REDACTED}${quote}`;
    });
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value == null) return value;
  if (typeof value === "string") return redactText(value);
  if (typeof value !== "object") return value;
  if (depth > MAX_REDACTION_DEPTH || seen.has(value)) return REDACTED;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((e) =>
        Array.isArray(e) && e.length === 2 && typeof e[0] === "string"
          ? [e[0], isSensitiveKey(e[0]) ? REDACTED : redactValue(e[1], depth + 1, seen)]
          : redactValue(e, depth + 1, seen),
      );
    }
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      copy[k] = isSensitiveKey(k) ? REDACTED : redactValue(v, depth + 1, seen);
    }
    return copy;
  } finally {
    seen.delete(value);
  }
}

function redactHeaders(headers: unknown): unknown {
  return Array.isArray(headers)
    ? headers.map((e) =>
        Array.isArray(e) && e.length >= 2
          ? [String(e[0] ?? ""), isSensitiveKey(String(e[0] ?? "")) ? REDACTED : redactText(String(e[1] ?? ""))]
          : e,
      )
    : headers;
}

function redactFragment(hash: string): string {
  return hash.replace(/([#?&])([^=&#?]+)=([^&#]*)/gu, (pair, separator: string, key: string) =>
    isSensitiveKey(key) ? `${separator}${key}=${encodeURIComponent(REDACTED)}` : pair,
  );
}

function redactUrl(rawUrl: string): string {
  if (!/[?#@]/u.test(rawUrl)) return rawUrl;
  try {
    const u = new URL(rawUrl, globalThis.location?.href ?? "https://localhost/");
    let changed = false;
    for (const k of [...u.searchParams.keys()]) {
      if (isSensitiveKey(k)) {
        u.searchParams.set(k, REDACTED);
        changed = true;
      }
    }
    if (u.username || u.password) {
      u.username = "";
      u.password = "";
      changed = true;
    }
    const hash = redactFragment(u.hash);
    if (hash !== u.hash) {
      u.hash = hash;
      changed = true;
    }
    if (!changed) return rawUrl;
    return /^(?:https?|wss?):\/\//iu.test(rawUrl) ? u.toString() : `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return redactText(rawUrl);
  }
}

export function createDefaultPageSpyDataProcessor() {
  const scrubStorageItem = (item: Record<string, unknown>, isCookie: boolean) => {
    if (isCookie || isSensitiveKey(item.name)) item.value = REDACTED;
    else if (typeof item.value === "string") item.value = redactText(item.value);
  };
  return {
    network(data: Record<string, unknown>) {
      if (!data || typeof data !== "object") return true;
      try {
        if (typeof data.url === "string") data.url = redactUrl(data.url);
        for (const h of ["requestHeader", "responseHeader"] as const) {
          if (data[h] !== undefined) data[h] = redactHeaders(data[h]);
        }
        for (const p of ["requestPayload", "postData", "response"] as const) {
          if (data[p] != null) data[p] = redactValue(data[p], 0, new WeakSet());
        }
      } catch {
        // Ignore redaction errors to preserve host network capture.
      }
      return true;
    },
    storage(data: Record<string, unknown>) {
      if (!data || typeof data !== "object") return true;
      try {
        const isCookie = data.type === "cookie";
        if (data.action === "set") scrubStorageItem(data, isCookie);
        else if (data.action === "get" && Array.isArray(data.data)) {
          for (const e of data.data) {
            if (e && typeof e === "object") scrubStorageItem(e as Record<string, unknown>, isCookie);
          }
        }
      } catch {
        // Ignore redaction errors to preserve storage inspection.
      }
      return true;
    },
    database(data: Record<string, unknown>) {
      if (!data || typeof data !== "object") return true;
      try {
        if (data.action === "get" && data.data != null) {
          data.data = redactValue(data.data, 0, new WeakSet());
        }
      } catch {
        // Ignore redaction errors to preserve database inspection.
      }
      return true;
    },
    console(data: Record<string, unknown>) {
      if (!data || typeof data !== "object") return true;
      try {
        if (Array.isArray(data.logs)) {
          data.logs = data.logs.map((e) => redactValue(e, 0, new WeakSet()));
        }
      } catch {
        // Ignore redaction errors to preserve console forwarding.
      }
      return true;
    },
  };
}

function installIndexedDbProbeBoundary(): IndexedDbProbeBoundary | null {
  if (
    typeof window.IDBFactory !== "function" ||
    typeof window.indexedDB?.databases !== "function"
  ) {
    return null;
  }
  const prototype = window.IDBFactory.prototype;
  const originalOpen = prototype.open;
  const cleanups: Promise<void>[] = [];
  const activeTimers = new Set<number>();
  let released = false;
  let cancelled = false;
  const waitUntilDeleted = async (name: string): Promise<void> => {
    const deadline = Date.now() + 2_000;
    while (!cancelled && Date.now() < deadline) {
      const databases = await window.indexedDB.databases();
      if (cancelled || !databases.some((database) => database.name === name)) return;
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(() => {
          activeTimers.delete(timer);
          resolve();
        }, 10);
        activeTimers.add(timer);
      });
    }
    if (!cancelled) {
      throw new Error("PAGESPY_INDEXEDDB_PROBE_CLEANUP_TIMEOUT");
    }
  };
  const wrappedOpen: IDBFactory["open"] = function (
    this: IDBFactory,
    name: string,
    version?: number,
  ): IDBOpenDBRequest {
    const request =
      version === undefined
        ? originalOpen.call(this, name)
        : originalOpen.call(this, name, version);
    if (!isModernizrProbe(name)) return request;
    cleanups.push(
      new Promise<void>((resolve, reject) => {
        request.addEventListener("error", () => resolve(), { once: true });
        request.addEventListener(
          "success",
          () => {
            try {
              request.result.close();
            } catch {
              /* upstream may already have closed the probe */
            }
            const timer = window.setTimeout(() => {
              activeTimers.delete(timer);
              if (cancelled) {
                resolve();
                return;
              }
              void waitUntilDeleted(name).then(resolve, reject);
            }, 0);
            activeTimers.add(timer);
          },
          { once: true },
        );
      }),
    );
    return request;
  };
  try {
    prototype.open = wrappedOpen;
    if (prototype.open !== wrappedOpen) return null;
  } catch {
    return null;
  }
  return Object.freeze({
    release() {
      if (released) return;
      released = true;
      if (prototype.open === wrappedOpen) prototype.open = originalOpen;
    },
    cancel() {
      cancelled = true;
      for (const timer of activeTimers) window.clearTimeout(timer);
      activeTimers.clear();
      if (prototype.open === wrappedOpen) prototype.open = originalOpen;
      released = true;
    },
    async waitForCleanup() {
      await Promise.all(cleanups);
    },
  });
}

function assertControlRoutes(
  control: Extract<PageSpyControlV2, { ticket: string }>,
): void {
  const client = new URL(control.clientUrl);
  const api = new URL(control.apiBase);
  const roomJoin = new URL(control.roomJoinUrl);
  const roomOrigin = `${roomJoin.protocol === "wss:" ? "https:" : "http:"}//${roomJoin.host}`;
  if (
    client.origin !== api.origin ||
    roomOrigin !== api.origin ||
    !client.pathname.endsWith("/tracera/pagespy-client/") ||
    !api.pathname.endsWith("/api/pagespy") ||
    roomJoin.pathname !== `${api.pathname}/api/v1/ws/room/join`
  ) {
    throw new Error("PAGESPY_CONTROL_ROUTE_MISMATCH");
  }
  const productBase = api.pathname.slice(0, -"/api/pagespy".length);
  if (client.pathname !== `${productBase}/tracera/pagespy-client/`) {
    throw new Error("PAGESPY_CLIENT_ROUTE_MISMATCH");
  }
}

function roomSummary(
  control: Extract<PageSpyControlV2, { ticket: string }>,
): Extract<PageSpyControlV2, { roomAddress: string }> {
  return Object.freeze({
    schemaVersion: 2,
    state: "ready",
    roomAddress: control.roomAddress,
    roomName: control.roomName,
    expiresAt: control.expiresAt,
    clientUrl: control.clientUrl,
  });
}

function activationId(): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return `activate-${globalThis.crypto.randomUUID()}`;
    }
  } catch {
    // A bounded local identifier is sufficient; the server still consumes it once.
  }
  return `activate-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

function installTicketBoundary(
  control: Extract<PageSpyControlV2, { ticket: string }>,
): TicketBoundary {
  const NativeWebSocket = window.WebSocket;
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    window,
    "WebSocket",
  );
  let underlyingWebSocket = NativeWebSocket;
  let used = false;
  let restored = false;
  let usingAccessor = false;
  let reentering = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const expected = new URL(control.roomJoinUrl);
  const ManagedWebSocket = function (
    this: WebSocket,
    input: string | URL,
    protocols?: string | string[],
  ): WebSocket {
    let candidate: URL | null = null;
    try {
      const base =
        typeof window !== "undefined" &&
        typeof window.location?.href === "string" &&
        window.location.href
          ? window.location.href
          : undefined;
      candidate = base ? new URL(String(input), base) : new URL(String(input));
    } catch {
      candidate = null;
    }
    if (
      candidate !== null &&
      !used &&
      protocols === undefined &&
      candidate.origin === expected.origin &&
      candidate.pathname === expected.pathname
    ) {
      used = true;
      const address = candidate.searchParams.get("address")?.toLowerCase();
      const secret = candidate.searchParams.get("secret");
      const name = candidate.searchParams.get("name")?.trim();
      if (
        address !== control.roomAddress.toLowerCase() ||
        secret !== control.ticket ||
        !name ||
        candidate.searchParams.get("useSecret") !== "true"
      ) {
        restore();
        throw new TypeError("PAGESPY_WEBSOCKET_HANDOFF_INVALID");
      }
      const canonical = new URL(expected.toString());
      canonical.searchParams.set("address", control.roomAddress);
      canonical.searchParams.set("name", name);
      const socket = new NativeWebSocket(canonical, [
        "tracera.pagespy.v1",
        `tracera.pagespy.ticket.${control.ticket}`,
      ]);
      restore();
      return socket;
    }
    const newTarget = new.target as unknown as typeof WebSocket | undefined;
    if (newTarget && newTarget !== ManagedWebSocket) {
      return Reflect.construct(
        NativeWebSocket,
        protocols === undefined ? [input] : [input, protocols],
        newTarget,
      ) as WebSocket;
    }
    const TargetWebSocket =
      !reentering && underlyingWebSocket !== ManagedWebSocket
        ? underlyingWebSocket
        : NativeWebSocket;
    reentering = true;
    try {
      return protocols === undefined
        ? new TargetWebSocket(input)
        : new TargetWebSocket(input, protocols);
    } finally {
      reentering = false;
    }
  } as unknown as typeof WebSocket;
  ManagedWebSocket.prototype = NativeWebSocket.prototype;
  Object.setPrototypeOf(ManagedWebSocket, NativeWebSocket);

  const getWebSocket = () => ManagedWebSocket;
  const setWebSocket = (next: typeof WebSocket) => {
    if (next && next !== ManagedWebSocket) {
      underlyingWebSocket = next;
    }
  };

  const restore = () => {
    if (restored) return;
    restored = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (usingAccessor) {
      const current = Object.getOwnPropertyDescriptor(window, "WebSocket");
      if (current?.get === getWebSocket) {
        Object.defineProperty(window, "WebSocket", {
          value: underlyingWebSocket,
          writable: true,
          configurable: true,
          enumerable: originalDescriptor?.enumerable ?? false,
        });
      }
    } else if (window.WebSocket === ManagedWebSocket) {
      window.WebSocket = underlyingWebSocket;
    }
  };

  // Upstream `@huolala-tech/page-spy-browser` runs `WebSocketPlugin.onInit()` inside
  // `new PageSpy(...)`, which reassigns `window.WebSocket = class extends OriginWebSocket`
  // BEFORE `socketStore.init(roomUrl)` opens the room socket. Using an accessor during
  // the brief handoff window preserves `WebSocketPlugin` for host app traffic while
  // ensuring the single room join still strips `secret` and attaches the ticket protocol.
  if (originalDescriptor?.configurable !== false) {
    try {
      Object.defineProperty(window, "WebSocket", {
        get: getWebSocket,
        set: setWebSocket,
        configurable: true,
        enumerable: originalDescriptor?.enumerable ?? false,
      });
      usingAccessor = true;
    } catch {
      window.WebSocket = ManagedWebSocket;
    }
  } else {
    window.WebSocket = ManagedWebSocket;
  }

  const remainingTicketMs = Date.parse(control.ticketExpiresAt) - Date.now();
  const handoffTimeoutMs = Number.isFinite(remainingTicketMs)
    ? Math.max(5_000, Math.min(15_000, remainingTicketMs))
    : 10_000;
  timer = setTimeout(restore, handoffTimeoutMs);
  return Object.freeze({
    release: restore,
  });
}

function installEphemeralRoom(
  value: string,
): Readonly<{ release: () => void }> | null {
  let storage: Storage;
  try {
    storage = window.sessionStorage;
  } catch {
    return null;
  }
  const key = "page-spy-room";
  const prototype = Object.getPrototypeOf(storage) as Storage;
  const get = prototype.getItem;
  const set = prototype.setItem;
  const remove = prototype.removeItem;
  const wrappers = {
    getItem(this: Storage, candidate: string) {
      return this === storage && candidate === key
        ? value
        : Reflect.apply(get, this, [candidate]);
    },
    setItem(this: Storage, candidate: string, next: string) {
      if (this === storage && candidate === key) {
        value = String(next);
        return;
      }
      return Reflect.apply(set, this, [candidate, next]);
    },
    removeItem(this: Storage, candidate: string) {
      if (this === storage && candidate === key) {
        value = "";
        return;
      }
      return Reflect.apply(remove, this, [candidate]);
    },
  };
  let installed = false;
  const restore = () => {
    value = "";
    if (prototype.getItem === wrappers.getItem) {
      Object.defineProperty(prototype, "getItem", {
        configurable: true,
        writable: true,
        value: get,
      });
    }
    if (prototype.setItem === wrappers.setItem) {
      Object.defineProperty(prototype, "setItem", {
        configurable: true,
        writable: true,
        value: set,
      });
    }
    if (prototype.removeItem === wrappers.removeItem) {
      Object.defineProperty(prototype, "removeItem", {
        configurable: true,
        writable: true,
        value: remove,
      });
    }
    if (installed) {
      try {
        Reflect.apply(remove, storage, [key]);
      } catch {
        /* isolated */
      }
    }
    installed = false;
  };
  try {
    Reflect.apply(remove, storage, [key]);
    Object.defineProperty(prototype, "getItem", {
      configurable: true,
      writable: true,
      value: wrappers.getItem,
    });
    Object.defineProperty(prototype, "setItem", {
      configurable: true,
      writable: true,
      value: wrappers.setItem,
    });
    Object.defineProperty(prototype, "removeItem", {
      configurable: true,
      writable: true,
      value: wrappers.removeItem,
    });
    installed = true;
  } catch {
    restore();
    return null;
  }
  return Object.freeze({
    release: restore,
  });
}

export function pageSpyPlugin(
  options: PageSpyPluginOptions = {},
): TraceraPlugin {
  if (
    Object.keys(options).some((key) => key !== "enabled") ||
    (options.enabled !== undefined && typeof options.enabled !== "boolean")
  ) {
    throw new TypeError("pageSpyPlugin options are invalid");
  }
  return Object.freeze({
    name: "page-spy",
    apiVersion: 1 as const,
    setup(context: PluginContext) {
      if (
        options.enabled === false ||
        typeof window === "undefined" ||
        typeof document === "undefined"
      )
        return;
      let disposed = false;
      let latest: PageSpyControlV2 = { schemaVersion: 2, state: "idle" };
      let pageSpy: PageSpyInstance | null = null;
      let ticketBoundary: TicketBoundary | null = null;
      let storageBoundary: Readonly<{ release: () => void }> | null = null;
      let indexedDbBoundary: IndexedDbProbeBoundary | null = null;
      let restoreConstructor: (() => void) | null = null;
      let restoreInstance: (() => void) | null = null;
      let state: DirectConnectUiState = "idle";
      let startGeneration = 0;
      let activationGeneration = 0;
      let pendingActivationSignalId: string | null = null;
      let activationResultTimer: ReturnType<typeof setTimeout> | null = null;

      const restorePresence = () => {
        if (disposed) return;
        context.signal(
          { schemaVersion: 2, action: "presence" },
          { repeat: true },
        );
      };

      const stop = () => {
        startGeneration += 1;
        activationGeneration += 1;
        if (activationResultTimer !== null) clearTimeout(activationResultTimer);
        activationResultTimer = null;
        try {
          if (pageSpy) {
            const current = pageSpy;
            pageSpy = null;
            current.socketStore.connectable = false;
            if (current.socketStore.retryTimer) {
              clearTimeout(current.socketStore.retryTimer);
              current.socketStore.retryTimer = null;
            }
            current.abort?.();
          }
        } catch {
          /* isolated */
        }
        indexedDbBoundary?.cancel();
        indexedDbBoundary = null;
        ticketBoundary?.release();
        ticketBoundary = null;
        storageBoundary?.release();
        storageBoundary = null;
        restoreInstance?.();
        restoreInstance = null;
        restoreConstructor?.();
        restoreConstructor = null;
      };

      const leave = () => {
        if (disposed || !pageSpy) return;
        stop();
        state = "left";
        ui.update(latest, state);
        restorePresence();
      };

      const activate = async (roomAddress: string): Promise<void> => {
        if (
          disposed ||
          latest.state !== "ready" ||
          latest.roomAddress !== roomAddress
        )
          throw new Error("PAGESPY_ROOM_NOT_READY");
        state = "connecting";
        ui.update(latest, state);
        const generation = ++activationGeneration;
        // Drain any already-frozen report before installing the one-shot
        // activation. Otherwise an older control could overwrite the signal.
        await context.flush().catch(() => null);
        if (
          disposed ||
          generation !== activationGeneration ||
          latest.state !== "ready" ||
          latest.roomAddress !== roomAddress ||
          "ticket" in latest
        ) {
          throw new Error("PAGESPY_ROOM_NOT_READY");
        }
        const result = context.signal({
          schemaVersion: 2,
          action: "activate",
          signalId: (pendingActivationSignalId = activationId()),
          roomAddress,
        });
        if (result.status !== "accepted") {
          pendingActivationSignalId = null;
          state = "failed";
          ui.update(latest, state);
          throw new Error("PAGESPY_ACTIVATION_REJECTED");
        }
        await context.flush().catch(() => undefined);
        if (
          !disposed &&
          generation === activationGeneration &&
          pendingActivationSignalId
        ) {
          const expectedSignalId = pendingActivationSignalId;
          activationResultTimer = setTimeout(() => {
            activationResultTimer = null;
            if (!disposed && pendingActivationSignalId === expectedSignalId) {
              pendingActivationSignalId = null;
              state = "failed";
              ui.update(latest, state);
              context.warn("PAGESPY_ACTIVATION_CONTROL_MISSING");
              restorePresence();
            }
          }, 0);
        }
      };

      const ui = new DirectConnectUiController({
        onActivate: activate,
        onLeave: leave,
      });

      const start = async (
        control: Extract<PageSpyControlV2, { ticket: string }>,
      ) => {
        stop();
        const generation = startGeneration;
        assertControlRoutes(control);
        if (
          Date.parse(control.ticketExpiresAt) <= Date.now() ||
          Date.parse(control.expiresAt) <= Date.now()
        ) {
          throw new Error("PAGESPY_TICKET_EXPIRED");
        }
        storageBoundary = installEphemeralRoom(
          JSON.stringify({
            address: control.roomAddress,
            project: control.roomProject,
            title: control.roomName,
            useSecret: true,
            secret: control.ticket,
          }),
        );
        if (!storageBoundary)
          throw new Error("PAGESPY_STORAGE_BOUNDARY_UNAVAILABLE");
        const activeIndexedDbBoundary = installIndexedDbProbeBoundary();
        indexedDbBoundary = activeIndexedDbBoundary;
        const module = await import("@huolala-tech/page-spy-browser").finally(
          () => activeIndexedDbBoundary?.release(),
        );
        await activeIndexedDbBoundary?.waitForCleanup();
        if (indexedDbBoundary === activeIndexedDbBoundary) {
          indexedDbBoundary = null;
        }
        if (disposed || generation !== startGeneration) {
          stop();
          return;
        }
        if (
          Date.parse(control.ticketExpiresAt) <= Date.now() ||
          Date.parse(control.expiresAt) <= Date.now()
        ) {
          throw new Error("PAGESPY_TICKET_EXPIRED");
        }
        // Install WebSocket ticket handoff immediately before constructing PageSpy
        // so slow dynamic imports or IndexedDB cleanup can never race the handoff timer.
        ticketBoundary = installTicketBoundary(control);
        const PageSpy =
          (
            module as unknown as {
              default?: new (value: unknown) => PageSpyInstance;
              PageSpy?: new (value: unknown) => PageSpyInstance;
            }
          ).default ??
          (
            module as unknown as {
              PageSpy?: new (value: unknown) => PageSpyInstance;
            }
          ).PageSpy;
        if (!PageSpy) throw new Error("PAGESPY_CONSTRUCTOR_UNAVAILABLE");
        const api = new URL(control.apiBase);
        const globalRuntime = window as typeof window & {
          PageSpy?: typeof PageSpy;
          $pageSpy?: PageSpyInstance | null;
        };
        const hadConstructor = Object.prototype.hasOwnProperty.call(
          globalRuntime,
          "PageSpy",
        );
        const previousConstructor = globalRuntime.PageSpy;
        Reflect.set(globalRuntime, "PageSpy", PageSpy);
        restoreConstructor = () => {
          if (globalRuntime.PageSpy !== PageSpy) return;
          if (hadConstructor)
            Reflect.set(globalRuntime, "PageSpy", previousConstructor);
          else Reflect.deleteProperty(globalRuntime, "PageSpy");
        };
        const hadInstance = Object.prototype.hasOwnProperty.call(
          globalRuntime,
          "$pageSpy",
        );
        const previousInstance = globalRuntime.$pageSpy;
        try {
          pageSpy = new PageSpy({
            api: `${api.host}${api.pathname}`,
            clientOrigin: control.clientUrl,
            project: control.roomProject,
            title: control.roomName,
            enableSSL: control.clientUrl.startsWith("https://"),
            useSecret: true,
            autoRender: false,
            primaryColor: "#1677ff",
            disabledPlugins: [],
            messageCapacity: 1_000,
            offline: false,
            serializeData: true,
            dataProcessor: createDefaultPageSpyDataProcessor(),
          });
        } catch (error) {
          ticketBoundary?.release();
          ticketBoundary = null;
          if (hadInstance)
            Reflect.set(globalRuntime, "$pageSpy", previousInstance);
          else Reflect.deleteProperty(globalRuntime, "$pageSpy");
          throw error;
        }
        const installedInstance = pageSpy;
        Reflect.set(globalRuntime, "$pageSpy", installedInstance);
        restoreInstance = () => {
          if (globalRuntime.$pageSpy !== installedInstance) return;
          if (hadInstance)
            Reflect.set(globalRuntime, "$pageSpy", previousInstance);
          else Reflect.deleteProperty(globalRuntime, "$pageSpy");
        };
        const socket = installedInstance.socketStore.getSocket();
        if (
          typeof socket.onOpen !== "function" ||
          typeof socket.onClose !== "function" ||
          typeof socket.onError !== "function"
        ) {
          throw new Error("PAGESPY_SOCKET_OBSERVER_UNAVAILABLE");
        }
        const onOpen = () => {
          if (disposed || pageSpy !== installedInstance) return;
          ticketBoundary?.release();
          ticketBoundary = null;
          state = "connected";
          ui.update(control, state);
        };
        const onDisconnect = (payload?: unknown) => {
          if (disposed || pageSpy !== installedInstance) return;
          const record =
            payload && typeof payload === "object"
              ? (payload as { code?: unknown; reason?: unknown; status?: unknown })
              : null;
          const closeCode =
            typeof record?.code === "number"
              ? record.code
              : typeof record?.status === "number"
                ? record.status
                : null;
          const closeReason =
            typeof record?.reason === "string" ? record.reason : "";
          const isSuspended =
            closeCode === 4402 ||
            closeCode === 4423 ||
            closeCode === 4503 ||
            /SUSPENDED|LICENSE_SUSPENDED/iu.test(closeReason);
          const isForbidden =
            closeCode === 403 ||
            closeCode === 4403 ||
            closeCode === 4401 ||
            /FORBIDDEN|ACCESS_REVOKED|VIEWER_FORBIDDEN/iu.test(closeReason);
          stop();
          if (isSuspended || isForbidden) {
            latest = {
              schemaVersion: 2,
              state: isSuspended ? "unavailable" : "access_revoked",
            };
            state = "idle";
            ui.update(latest, state);
            context.warn(
              isSuspended ? "PAGESPY_SUSPENDED" : "PAGESPY_ACCESS_REVOKED",
            );
            return;
          }
          state = "failed";
          ui.update(latest, state);
          context.warn("PAGESPY_CONNECTION_CLOSED");
          restorePresence();
        };
        socket.onOpen(onOpen);
        socket.onClose(onDisconnect);
        socket.onError(onDisconnect);
        state = socket.getState?.() === WebSocket.OPEN ? "connected" : "connecting";
        ui.update(control, state);
      };

      const unsubscribeControl = context.onControl((value: JsonObject) => {
        if (activationResultTimer !== null) {
          clearTimeout(activationResultTimer);
          activationResultTimer = null;
        }
        try {
          const control = parsePageSpyControl(value);
          latest = control;
          if (control.state !== "ready") {
            pendingActivationSignalId = null;
            stop();
            state = "idle";
            ui.update(control, state);
            if (control.state === "access_revoked") {
              context.warn("PAGESPY_ACCESS_REVOKED");
            } else if (control.state === "unavailable") {
              context.warn("PAGESPY_SUSPENDED");
            }
          } else if ("ticket" in control) {
            if (
              !pendingActivationSignalId ||
              control.activationSignalId !== pendingActivationSignalId
            ) {
              pendingActivationSignalId = null;
              state = "failed";
              ui.update(control, state);
              context.warn("PAGESPY_ACTIVATION_MISMATCH");
              restorePresence();
              return;
            }
            pendingActivationSignalId = null;
            // The ticket is a one-shot handoff, never reusable plugin state.
            // Keep only the room summary so leave, close and error can perform
            // a fresh activation without waiting for unrelated telemetry.
            latest = roomSummary(control);
            void start(control)
              .catch((error) => {
                stop();
                state = "failed";
                ui.update(latest, state);
                context.warn(
                  "PAGESPY_START_FAILED",
                  error instanceof Error ? error.message : String(error),
                );
              })
              .finally(restorePresence);
          } else {
            const socketState = pageSpy?.socketStore.getSocket().getState?.();
            state =
              socketState === WebSocket.OPEN
                ? "connected"
                : pageSpy
                  ? "connecting"
                  : state === "failed" || state === "left"
                    ? state
                    : "idle";
            ui.update(control, state);
            restorePresence();
          }
        } catch (error) {
          stop();
          state = "failed";
          ui.update({ schemaVersion: 2, state: "idle" }, state);
          context.warn(
            "PAGESPY_CONTROL_INVALID",
            error instanceof Error ? error.message : String(error),
          );
          restorePresence();
        }
      });
      restorePresence();
      // One initial ordinary Collect discovers an already-authorized room.
      // Later presence signals only ride real telemetry unless the user
      // explicitly activates a room, so there is no control polling loop.
      void context.flush().catch(() => null);

      return () => {
        if (disposed) return;
        disposed = true;
        pendingActivationSignalId = null;
        unsubscribeControl();
        stop();
        ui.destroy();
      };
    },
  });
}
