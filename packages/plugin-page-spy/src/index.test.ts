// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@tracera/browser/plugin";
import type { JsonObject, PageSpyControlV2 } from "@tracera/protocol";

const constructors = vi.hoisted(() => vi.fn());
const mockHooks = vi.hoisted(() => ({
  beforeRoomSocket: null as (() => void) | null,
}));

vi.mock("@huolala-tech/page-spy-browser", () => ({
  default: class MockPageSpy {
    abort = vi.fn();
    socketStore: {
      connectable: boolean;
      retryTimer: ReturnType<typeof setTimeout> | null;
      getSocket: () => MockSocketWrapper;
    };

    constructor(options: unknown) {
      constructors(options);
      mockHooks.beforeRoomSocket?.();
      const socketUrl = new URL("wss://tracera.test/base/api/pagespy/api/v1/ws/room/join");
      socketUrl.searchParams.set("address", "room-1");
      socketUrl.searchParams.set("name", "Support");
      socketUrl.searchParams.set("useSecret", "true");
      socketUrl.searchParams.set("secret", "ticket-1");
      const socket = new window.WebSocket(socketUrl) as unknown as MockWebSocket;
      const wrapper = new MockSocketWrapper(socket);
      this.socketStore = {
        connectable: true,
        retryTimer: null,
        getSocket: () => wrapper,
      };
    }
  },
}));

import { createDefaultPageSpyDataProcessor, pageSpyPlugin } from "./index";

const summary: PageSpyControlV2 = {
  schemaVersion: 2,
  state: "ready",
  roomAddress: "room-1",
  roomName: "Support",
  expiresAt: "2099-01-01T00:00:00.000Z",
  clientUrl: "https://tracera.test/base/tracera/pagespy-client/",
};

type ActivatedControl = Extract<PageSpyControlV2, { activationSignalId: string }>;

function activated(signalId: string, overrides: Partial<ActivatedControl> = {}): ActivatedControl {
  return {
    schemaVersion: 2,
    state: "ready",
    roomAddress: "room-1",
    roomName: "Support",
    expiresAt: "2099-01-01T00:00:00.000Z",
    clientUrl: "https://tracera.test/base/tracera/pagespy-client/",
    activationSignalId: signalId,
    ticket: "ticket-1",
    ticketExpiresAt: "2099-01-01T00:00:00.000Z",
    roomJoinUrl: "wss://tracera.test/base/api/pagespy/api/v1/ws/room/join",
    apiBase: "https://tracera.test/base/api/pagespy",
    roomProject: "project-1",
    ...overrides,
  };
}

function harness(controlFactory: (signalId: string) => PageSpyControlV2 = activated) {
  let controlListener: ((value: JsonObject) => void) | null = null;
  let latestSignal: JsonObject | null = null;
  const signals: JsonObject[] = [];
  const warn = vi.fn();
  const flush = vi.fn(async () => {
    if (latestSignal?.action === "activate") {
      const signal = latestSignal;
      latestSignal = null;
      controlListener?.(controlFactory(String(signal.signalId)) as unknown as JsonObject);
    }
  });
  const context: PluginContext = {
    report: () => ({ status: "accepted" }),
    flush,
    signal(value) {
      latestSignal = value;
      signals.push(value);
      return { status: "accepted" };
    },
    getContext: () => ({
      clientId: "client-1",
      sessionId: "session-1",
      viewId: "view-1",
      pageUrl: "https://app.test/",
    }),
    getCollectionState: () => ({
      pageAllowed: true,
      errorEnabled: true,
      policyRevision: 0,
    }),
    onCollectionStateChange: () => () => undefined,
    onViewChange: () => () => undefined,
    onSessionChange: () => () => undefined,
    onControl(listener) {
      controlListener = listener;
      return () => { controlListener = null; };
    },
    onDestroy: () => () => undefined,
    artifacts: {
      registerErrorAttachmentProvider: () => () => undefined,
    },
    warn,
  };
  return {
    context,
    flush,
    warn,
    signals,
    control(value: PageSpyControlV2) {
      controlListener?.(value as unknown as JsonObject);
    },
  };
}

class MockWebSocket extends EventTarget {
  static OPEN = 1;
  static calls: Array<{ url: string; protocols?: string | string[] }> = [];
  readyState = MockWebSocket.OPEN;
  constructor(input: string | URL, protocols?: string | string[]) {
    super();
    MockWebSocket.calls.push({ url: String(input), ...(protocols ? { protocols } : {}) });
  }
}

class MockSocketWrapper {
  readonly #socket: MockWebSocket;
  readonly #open: Array<() => void> = [];
  readonly #close: Array<(event?: unknown) => void> = [];
  readonly #error: Array<(event?: unknown) => void> = [];

  constructor(socket: MockWebSocket) {
    this.#socket = socket;
  }

  getState = () => this.#socket.readyState;
  onOpen = (listener: () => void) => this.#open.push(listener);
  onClose = (listener: (event?: unknown) => void) => this.#close.push(listener);
  onError = (listener: (event?: unknown) => void) => this.#error.push(listener);
  emitOpen = () => this.#open.forEach((listener) => listener());
  emitClose = (event?: unknown) => this.#close.forEach((listener) => listener(event));
  emitError = (event?: unknown) => this.#error.forEach((listener) => listener(event));
}

let restoreAttachShadow: (() => void) | null = null;

beforeEach(() => {
  constructors.mockReset();
  MockWebSocket.calls = [];
  Object.defineProperty(window, "WebSocket", { configurable: true, writable: true, value: MockWebSocket });
  const original = Element.prototype.attachShadow;
  vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (this: Element) {
    return original.call(this, { mode: "open" });
  });
  restoreAttachShadow = () => vi.mocked(Element.prototype.attachShadow).mockRestore();
});

afterEach(() => {
  restoreAttachShadow?.();
  restoreAttachShadow = null;
  document.body.innerHTML = "";
  document.documentElement.querySelectorAll("[data-tracera-pagespy]").forEach((node) => node.remove());
  vi.restoreAllMocks();
});

describe("PageSpy plugin", () => {
  it("stays lazy until consent and performs a one-shot ticket handoff", async () => {
    const current = harness();
    const cleanup = pageSpyPlugin().setup(current.context);
    expect(constructors).not.toHaveBeenCalled();
    current.control(summary);
    const button = document.querySelector<HTMLButtonElement>("[data-tracera-pagespy]");
    expect(button?.textContent).toContain("直连");
    button?.click();
    expect(document.querySelector(".tracera-direct-connect-modal")?.getAttribute("data-open")).toBe("true");
    expect(document.body.textContent).toContain("只有你同意后才会建立实时调试连接");
    expect(constructors).not.toHaveBeenCalled();
    document.querySelector<HTMLButtonElement>('button[data-action="approve"]')?.click();
    await vi.waitFor(() => expect(constructors).toHaveBeenCalledTimes(1));
    expect(constructors).toHaveBeenCalledWith(
      expect.objectContaining({ api: "tracera.test/base/api/pagespy" }),
    );
    expect(MockWebSocket.calls).toHaveLength(1);
    expect(MockWebSocket.calls[0]).toEqual({
      url: "wss://tracera.test/base/api/pagespy/api/v1/ws/room/join?address=room-1&name=Support",
      protocols: ["tracera.pagespy.v1", "tracera.pagespy.ticket.ticket-1"],
    });
    expect((window as typeof window & { $pageSpy?: unknown }).$pageSpy).toBeDefined();
    expect(window.WebSocket).toBe(MockWebSocket);
    button?.click();
    expect(document.body.textContent).toContain("直连中");
    document.querySelector<HTMLButtonElement>('button[data-action="leave"]')?.click();
    expect((window as typeof window & { $pageSpy?: unknown }).$pageSpy).toBeUndefined();
    button?.click();
    expect(document.body.textContent).toContain("已退出");
    document.querySelector<HTMLButtonElement>('button[data-action="join"]')?.click();
    await vi.waitFor(() => expect(constructors).toHaveBeenCalledTimes(2));
    cleanup?.();
    expect((window as typeof window & { $pageSpy?: unknown }).$pageSpy).toBeUndefined();
    expect(document.querySelector("[data-tracera-pagespy]")).toBeNull();
  });

  it("moves to an explicit reconnect state after the upstream socket closes", async () => {
    const current = harness();
    const cleanup = pageSpyPlugin().setup(current.context);
    current.control(summary);
    const button = document.querySelector<HTMLButtonElement>("[data-tracera-pagespy]");
    button?.click();
    document.querySelector<HTMLButtonElement>('button[data-action="approve"]')?.click();
    await vi.waitFor(() => expect(constructors).toHaveBeenCalledTimes(1));
    const socket = (window as typeof window & {
      $pageSpy?: { socketStore: { getSocket: () => MockSocketWrapper } };
    }).$pageSpy?.socketStore.getSocket();
    socket?.emitClose({ code: 1006 });
    button?.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("重新连接"));
    expect(current.warn).toHaveBeenCalledWith("PAGESPY_CONNECTION_CLOSED");
    document.querySelector<HTMLButtonElement>('button[data-action="join"]')?.click();
    await vi.waitFor(() => expect(constructors).toHaveBeenCalledTimes(2));
    cleanup?.();
  });

  it("rejects a ticket that is not bound to the current activation", async () => {
    const current = harness((signalId) => activated(`${signalId}-wrong`));
    const cleanup = pageSpyPlugin().setup(current.context);
    current.control(summary);
    document.querySelector<HTMLButtonElement>("[data-tracera-pagespy]")?.click();
    document.querySelector<HTMLButtonElement>('button[data-action="approve"]')?.click();
    await vi.waitFor(() => expect(current.warn).toHaveBeenCalledWith("PAGESPY_ACTIVATION_MISMATCH"));
    expect(constructors).not.toHaveBeenCalled();
    expect(current.signals.at(-1)).toEqual({
      schemaVersion: 2,
      action: "presence",
    });
    cleanup?.();
  });

  it("rejects cross-origin and noncanonical control routes", async () => {
    const current = harness((signalId) => activated(signalId, {
      clientUrl: "https://attacker.test/tracera/pagespy-client/",
    }));
    const cleanup = pageSpyPlugin().setup(current.context);
    current.control(summary);
    document.querySelector<HTMLButtonElement>("[data-tracera-pagespy]")?.click();
    document.querySelector<HTMLButtonElement>('button[data-action="approve"]')?.click();
    await vi.waitFor(() => expect(current.warn).toHaveBeenCalledWith(
      "PAGESPY_START_FAILED",
      "PAGESPY_CONTROL_ROUTE_MISMATCH",
    ));
    expect(constructors).not.toHaveBeenCalled();
    cleanup?.();
  });

  it("enables default sensitive field redaction across network, storage, and console", async () => {
    const current = harness();
    const cleanup = pageSpyPlugin().setup(current.context);
    current.control(summary);
    document.querySelector<HTMLButtonElement>("[data-tracera-pagespy]")?.click();
    document.querySelector<HTMLButtonElement>('button[data-action="approve"]')?.click();
    await vi.waitFor(() => expect(constructors).toHaveBeenCalledTimes(1));

    const options = constructors.mock.calls[0]?.[0] as {
      dataProcessor?: ReturnType<typeof createDefaultPageSpyDataProcessor>;
    };
    expect(typeof options.dataProcessor?.network).toBe("function");
    expect(typeof options.dataProcessor?.storage).toBe("function");
    expect(typeof options.dataProcessor?.console).toBe("function");

    const networkEntry: Record<string, unknown> = {
      url: "https://api.app.test/login?token=secret-jwt&page=1",
      requestHeader: [
        ["Authorization", "Bearer super-secret-token"],
        ["Cookie", "session=abc123"],
        ["X-Tracera-Symbol-Key", "sym_secret_value"],
        ["Accept", "application/json"],
      ],
      responseHeader: [["Set-Cookie", "sid=xyz; HttpOnly"]],
      requestPayload: JSON.stringify({
        username: "alice",
        password: "my-password-123",
        nested: { accessToken: "tok-999" },
      }),
    };
    options.dataProcessor?.network(networkEntry);
    expect(networkEntry.url).toBe(
      "https://api.app.test/login?token=%5BREDACTED%5D&page=1",
    );
    expect(networkEntry.requestHeader).toEqual([
      ["Authorization", "[REDACTED]"],
      ["Cookie", "[REDACTED]"],
      ["X-Tracera-Symbol-Key", "[REDACTED]"],
      ["Accept", "application/json"],
    ]);
    expect(networkEntry.responseHeader).toEqual([
      ["Set-Cookie", "[REDACTED]"],
    ]);
    expect(JSON.parse(String(networkEntry.requestPayload))).toEqual({
      username: "alice",
      password: "[REDACTED]",
      nested: { accessToken: "[REDACTED]" },
    });

    const storageEntry: Record<string, unknown> = {
      type: "localStorage",
      action: "get",
      data: [
        { name: "auth_token", value: "tok-123" },
        { name: "theme", value: "dark" },
      ],
    };
    options.dataProcessor?.storage(storageEntry);
    expect(storageEntry.data).toEqual([
      { name: "auth_token", value: "[REDACTED]" },
      { name: "theme", value: "dark" },
    ]);

    const cookieEntry: Record<string, unknown> = {
      type: "cookie",
      action: "set",
      name: "any_cookie",
      value: "cookie-val",
    };
    options.dataProcessor?.storage(cookieEntry);
    expect(cookieEntry.value).toBe("[REDACTED]");

    const consoleEntry: Record<string, unknown> = {
      logs: ["Authorization header Bearer abcdef1234567890", { password: "p1" }],
    };
    options.dataProcessor?.console(consoleEntry);
    expect(consoleEntry.logs).toEqual([
      "Authorization header Bearer [REDACTED]",
      { password: "[REDACTED]" },
    ]);
    cleanup?.();
  });

  it("redacts boundary inputs instead of forwarding the original text", () => {
    const processor = createDefaultPageSpyDataProcessor();
    const redact = (value: unknown): string => {
      const entry: Record<string, unknown> = { logs: [value] };
      processor.console(entry);
      return JSON.stringify(entry.logs);
    };
    let nested: unknown = { password: "leaked-value" };
    for (let depth = 0; depth < 10; depth += 1) nested = { child: nested };
    for (const sample of [
      nested,
      '  {"password":"leaked-value"}',
      '{"user":"alice","password":"leaked-value","rest":[1,',
      '{"password":"leaked-value',
      'body {"accessToken": "leaked-value with spaces"} sent',
      '{"body":"{\\"password\\":\\"leaked-value\\"}", oops',
      "authorization: Basic leaked-value",
    ]) {
      expect(redact(sample)).not.toContain("leaked-value");
      expect(redact(sample)).toContain("[REDACTED]");
    }
    expect(redact('{"user":"alice","password":"x","rest":[1,')).toContain("alice");
    expect(redact("token refresh finished in 20 ms")).toContain("token refresh finished in 20 ms");

    const entry: Record<string, unknown> = {
      url: "https://user:leaked-value@app.test/cb?page=1#access_token=leaked-value&state=ok",
    };
    processor.network(entry);
    expect(entry.url).toBe("https://app.test/cb?page=1#access_token=%5BREDACTED%5D&state=ok");
    const rows: Record<string, unknown> = {
      action: "get",
      data: [{ id: 1, token: "leaked-value" }],
    };
    processor.database(rows);
    expect(rows.data).toEqual([{ id: 1, token: "[REDACTED]" }]);
  });

  it("handles 403 viewer-forbidden and SUSPENDED kicks cleanly without reconnect loops", async () => {
    const current = harness();
    const cleanup = pageSpyPlugin().setup(current.context);
    current.control(summary);
    const button = document.querySelector<HTMLButtonElement>("[data-tracera-pagespy]");
    button?.click();
    document.querySelector<HTMLButtonElement>('button[data-action="approve"]')?.click();
    await vi.waitFor(() => expect(constructors).toHaveBeenCalledTimes(1));
    const socket = (window as typeof window & {
      $pageSpy?: { socketStore: { getSocket: () => MockSocketWrapper } };
    }).$pageSpy?.socketStore.getSocket();

    socket?.emitClose({ code: 4403, reason: "VIEWER_FORBIDDEN" });
    expect(current.warn).toHaveBeenCalledWith("PAGESPY_ACCESS_REVOKED");
    expect((window as typeof window & { $pageSpy?: unknown }).$pageSpy).toBeUndefined();
    expect(button?.style.display).toBe("none");

    // Re-open with a fresh room and test SUSPENDED kick
    current.control(summary);
    button?.click();
    document.querySelector<HTMLButtonElement>('button[data-action="approve"]')?.click();
    await vi.waitFor(() => expect(constructors).toHaveBeenCalledTimes(2));
    const socket2 = (window as typeof window & {
      $pageSpy?: { socketStore: { getSocket: () => MockSocketWrapper } };
    }).$pageSpy?.socketStore.getSocket();
    socket2?.emitClose({ code: 4423, reason: "LICENSE_SUSPENDED" });
    expect(current.warn).toHaveBeenCalledWith("PAGESPY_SUSPENDED");
    expect((window as typeof window & { $pageSpy?: unknown }).$pageSpy).toBeUndefined();
    expect(button?.style.display).toBe("none");
    expect(constructors).toHaveBeenCalledTimes(2);
    cleanup?.();
  });

  it("installs WebSocket ticket boundary after async setup so slow imports do not race a 2s timer", async () => {
    vi.useFakeTimers();
    try {
      const current = harness();
      const cleanup = pageSpyPlugin().setup(current.context);
      current.control(summary);
      document.querySelector<HTMLButtonElement>("[data-tracera-pagespy]")?.click();
      document.querySelector<HTMLButtonElement>('button[data-action="approve"]')?.click();
      await vi.advanceTimersByTimeAsync(2_500);
      await vi.waitFor(() => expect(constructors).toHaveBeenCalledTimes(1));
      expect(MockWebSocket.calls[0]?.protocols).toEqual([
        "tracera.pagespy.v1",
        "tracera.pagespy.ticket.ticket-1",
      ]);
      expect(window.WebSocket).toBe(MockWebSocket);
      cleanup?.();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves WebSocket ticket handoff even when upstream WebSocketPlugin reassigns window.WebSocket during PageSpy init", async () => {
    class UpstreamWebSocketProxy extends MockWebSocket {}
    mockHooks.beforeRoomSocket = () => {
      window.WebSocket = UpstreamWebSocketProxy as unknown as typeof WebSocket;
    };
    try {
      const current = harness();
      const cleanup = pageSpyPlugin().setup(current.context);
      current.control(summary);
      document
        .querySelector<HTMLButtonElement>("[data-tracera-pagespy]")
        ?.click();
      document
        .querySelector<HTMLButtonElement>('button[data-action="approve"]')
        ?.click();
      await vi.waitFor(() => expect(constructors).toHaveBeenCalledTimes(1));
      expect(MockWebSocket.calls).toHaveLength(1);
      expect(MockWebSocket.calls[0]).toEqual({
        url: "wss://tracera.test/base/api/pagespy/api/v1/ws/room/join?address=room-1&name=Support",
        protocols: ["tracera.pagespy.v1", "tracera.pagespy.ticket.ticket-1"],
      });
      // After handoff, window.WebSocket restores to the upstream plugin proxy as a normal writable property.
      expect(window.WebSocket).toBe(UpstreamWebSocketProxy);
      cleanup?.();
    } finally {
      mockHooks.beforeRoomSocket = null;
    }
  });

  it("supports relative WebSocket URLs and host subclasses of window.WebSocket during ticket handoff without infinite recursion", async () => {
    const subclassConstructed: string[] = [];
    mockHooks.beforeRoomSocket = () => {
      class SubclassedWebSocket extends window.WebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          subclassConstructed.push(String(url));
        }
      }
      window.WebSocket = SubclassedWebSocket as unknown as typeof WebSocket;
      // Trigger a host WebSocket with a relative URL BEFORE the room socket opens
      new window.WebSocket("/ws/host-chat");
    };
    try {
      const current = harness();
      const cleanup = pageSpyPlugin().setup(current.context);
      current.control(summary);
      document
        .querySelector<HTMLButtonElement>("[data-tracera-pagespy]")
        ?.click();
      document
        .querySelector<HTMLButtonElement>('button[data-action="approve"]')
        ?.click();
      await vi.waitFor(() => expect(constructors).toHaveBeenCalledTimes(1));
      expect(subclassConstructed).toEqual(["/ws/host-chat"]);
      expect(MockWebSocket.calls).toEqual([
        { url: "/ws/host-chat", protocols: undefined },
        {
          url: "wss://tracera.test/base/api/pagespy/api/v1/ws/room/join?address=room-1&name=Support",
          protocols: ["tracera.pagespy.v1", "tracera.pagespy.ticket.ticket-1"],
        },
      ]);
      cleanup?.();
    } finally {
      mockHooks.beforeRoomSocket = null;
    }
  });
});
