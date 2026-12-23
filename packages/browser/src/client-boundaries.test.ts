// @vitest-environment jsdom

import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTracera,
  type PluginContext,
  type TraceraClient,
  type TraceraPlugin,
} from "./index";

type SentEvent = {
  type: string;
  name: string;
  route?: string;
  data: Record<string, unknown>;
  attachments?: unknown[];
};
type SentRequest = { meta: { sessionId: string }; events: SentEvent[] };
type CreateOptions = Parameters<typeof createTracera>[0];

const clients: TraceraClient[] = [];
const quiet = {
  pageView: false,
  http: false,
  errors: false,
  performance: false,
  click: false,
  exposure: false,
  blankScreen: false,
} as const;

function policy(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 2,
    revision: 1,
    expiresAt: Date.now() + 60 * 60_000,
    basePerformanceEnabled: true,
    networkEnabled: true,
    errorEnabled: true,
    behaviorCustomEnabled: true,
    detailSessionSampleRate: 1,
    ignoredPageUrlPrefixes: [],
    ignoredHttpUrlPrefixes: [],
    ...overrides,
  };
}

function accepted(result: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      success: true,
      message: "",
      code: "SUCCESS",
      result: { schemaVersion: 2, pluginControls: {}, ...result },
      timestamp: Date.now(),
      requestId: "request-1",
    }),
    { status: 202, headers: { "content-type": "application/json" } },
  );
}

function decode(init?: RequestInit): SentRequest {
  const body = init?.body;
  return JSON.parse(
    body instanceof Uint8Array ? gunzipSync(body).toString("utf8") : String(body),
  ) as SentRequest;
}

function installFetch(respond: (index: number, init?: RequestInit) => Response | Promise<Response> = () => accepted()) {
  const requests: SentRequest[] = [];
  const inits: RequestInit[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith("/api/collect")) return new Response("{}");
    requests.push(decode(init));
    inits.push(init ?? {});
    return respond(requests.length, init);
  });
  for (const target of [window, globalThis]) {
    Object.defineProperty(target, "fetch", {
      configurable: true,
      writable: true,
      value: fetchMock,
    });
  }
  Object.defineProperty(performance, "getEntriesByType", {
    configurable: true,
    value: () => [],
  });
  const events = () => requests.flatMap((request) => request.events);
  return { requests, inits, events };
}

function create(overrides: Partial<CreateOptions> = {}): TraceraClient {
  const client = createTracera({
    serverUrl: "https://collector.test/api",
    accessKey: "public-access-key",
    integrations: quiet,
    batch: { flushIntervalMs: 60_000 },
    ...overrides,
  });
  clients.push(client);
  return client;
}

function pluginProbe(): { plugin: TraceraPlugin; context: () => PluginContext } {
  let context: PluginContext | undefined;
  return {
    plugin: {
      name: "probe",
      apiVersion: 1,
      setup(value: PluginContext) {
        context = value;
      },
    } as TraceraPlugin,
    context: () => context!,
  };
}

function pageTransition(type: string, persisted: boolean): Event {
  const event = new Event(type);
  Object.defineProperty(event, "persisted", { value: persisted });
  return event;
}

beforeEach(() => {
  document.body.innerHTML = "";
  history.replaceState({}, "", "/start");
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.destroy();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("browser host boundaries", () => {
  it("never throws into a host whose browser blocks site data", async () => {
    const { events } = installFetch(() => accepted({ collectionPolicy: policy() }));
    const descriptors = new Map(
      (["localStorage", "sessionStorage"] as const).map((key) => [
        key,
        Object.getOwnPropertyDescriptor(window, key),
      ]),
    );
    const blocked = {
      configurable: true,
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
    };
    for (const key of descriptors.keys()) {
      Object.defineProperty(window, key, blocked);
      Object.defineProperty(globalThis, key, blocked);
    }
    try {
      const client = create();
      client.track("first");
      await client.flush();
      client.optOut();
      client.optIn();
      client.track("second");
      await client.flush();
      expect(events().map((event) => event.name)).toEqual(
        expect.arrayContaining(["first", "second"]),
      );
    } finally {
      for (const [key, descriptor] of descriptors) {
        if (descriptor) {
          Object.defineProperty(window, key, descriptor);
          Object.defineProperty(globalThis, key, descriptor);
        }
      }
    }
  });

  it("does not throw for any malformed public call", () => {
    installFetch();
    const client = create();
    for (const value of [undefined, null, 42, {}, []] as never[]) {
      expect(() => {
        client.track(value);
        client.track("name", value);
        client.track("name", {}, value);
        client.reportPageView(value);
        client.reportPageView({ url: value, route: value });
        client.reportError(value);
        client.reportError(new Error("x"), value);
        client.setUser(value);
        client.setTags(value);
      }).not.toThrow();
    }
  });

  it("sends nothing that was queued before optOut", async () => {
    const { requests } = installFetch();
    const client = create({ batch: { flushIntervalMs: 1_000 } });
    vi.useFakeTimers();
    client.track("before-opt-out");
    client.optOut();
    await vi.advanceTimersByTimeAsync(5_000);
    await client.flush();
    await client.destroy();
    expect(requests).toHaveLength(0);
  });

  it("keeps plugins alive through gateway errors and silent empty receipts", async () => {
    installFetch((index) =>
      index === 1
        ? new Response("<html>bad gateway</html>", { status: 502 })
        : index < 5
          ? new Response(null, { status: 202 })
          : accepted({ collectionPolicy: policy(), pluginControls: { probe: { hello: "world" } } }),
    );
    const client = create();
    const probe = pluginProbe();
    const diagnostics: string[] = [];
    client.on("diagnostic", ({ code }) => diagnostics.push(code));
    client.use(probe.plugin);
    const control = vi.fn();
    probe.context().onControl(control);
    for (let index = 0; index < 5; index += 1) {
      client.track(`event-${index}`);
      await client.flush();
    }
    expect(control).toHaveBeenCalledWith({ hello: "world" });
    expect(diagnostics).toEqual([]);
  });

  it("does not split batches when the server repeats the same policy", async () => {
    const { requests } = installFetch(() => accepted({ collectionPolicy: policy() }));
    const client = create();
    client.track("warm-up");
    await client.flush();
    client.track("a");
    const pending = client.flush();
    client.track("b");
    await pending;
    client.track("c");
    await client.flush();
    const before = requests.length;
    client.track("d");
    client.track("e");
    await client.flush();
    expect(requests.length - before).toBe(1);
    expect(requests.at(-1)?.events.map((event) => event.name)).toEqual(["d", "e"]);
  });

  it("restores the gzip marker semantics when a header hook returns a fresh object", async () => {
    const { inits } = installFetch();
    const client = create({
      hooks: { resolveRequestHeaders: () => ({ authorization: "Bearer app" }) },
    });
    for (let index = 0; index < 30; index += 1) {
      client.track("large", { text: "x".repeat(200) });
    }
    await client.flush();
    expect(inits.length).toBeGreaterThan(0);
    for (const init of inits) {
      const encoding = new Headers(init.headers).get("content-encoding");
      expect(init.body instanceof Uint8Array).toBe(encoding === "gzip");
    }
  });

  it("honors a long Retry-After with a single request", async () => {
    const { requests } = installFetch(
      () => new Response(null, { status: 429, headers: { "retry-after": "60" } }),
    );
    const client = create();
    client.track("first");
    await client.flush();
    client.track("second");
    await client.flush();
    expect(requests).toHaveLength(1);
  });

  it("bounds a console-calling diagnostic listener during an error storm", () => {
    installFetch();
    const client = create({ integrations: { ...quiet, errors: true } });
    const nativeError = vi.fn();
    client.on("diagnostic", () => {
      nativeError();
      console.error("diagnostic seen");
    });
    const silenced = vi.spyOn(console, "error");
    for (let index = 0; index < 200; index += 1) console.error(`storm ${index}`);
    expect(silenced.mock.calls.length + nativeError.mock.calls.length).toBeLessThan(1_000);
  });

  it("does not format console arguments after optOut", () => {
    installFetch();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = create({ integrations: { ...quiet, errors: true } });
    client.optOut();
    const read = vi.fn(() => "value");
    console.error(Object.defineProperty({}, "probe", { enumerable: true, get: read }));
    expect(read).not.toHaveBeenCalled();
    client.optIn();
    console.error(Object.defineProperty({}, "probe", { enumerable: true, get: read }));
    expect(read).toHaveBeenCalled();
  });
});

describe("browser page and session boundaries", () => {
  it("reports the open page exactly once after consent", async () => {
    const { events } = installFetch();
    const client = create({
      optOut: true,
      integrations: { ...quiet, pageView: true },
    });
    client.optIn();
    await client.flush();
    client.optOut();
    client.optIn();
    await client.flush();
    expect(events().filter((event) => event.name === "page_view")).toHaveLength(1);
  });

  it("ignores replaceState calls that keep the URL", async () => {
    const { events } = installFetch();
    vi.useFakeTimers({ toFake: ["Date"] });
    const client = create({ integrations: { ...quiet, pageView: true } });
    for (let index = 0; index < 3; index += 1) {
      vi.advanceTimersByTime(5_000);
      history.replaceState({ scroll: index }, "", location.href);
    }
    history.replaceState({}, "", "/next");
    await client.flush();
    expect(
      events()
        .filter((event) => event.name === "page_view")
        .map((event) => event.route),
    ).toEqual(["/start", "/next"]);
  });

  it("separates users across a full reload but keeps anonymous-to-login", async () => {
    const { requests } = installFetch();
    const visit = async (...users: Array<string | undefined>) => {
      const client = create();
      for (const id of users) {
        if (id) client.setUser({ id });
        client.track("visit");
        await client.flush();
      }
      await client.destroy();
      return requests.at(-1)!.meta.sessionId;
    };
    const anonymous = await visit(undefined);
    const alice = await visit("alice");
    const aliceAgain = await visit("alice");
    const bob = await visit("bob");
    expect(alice).toBe(anonymous);
    expect(aliceAgain).toBe(alice);
    expect(bob).not.toBe(alice);
    expect(JSON.stringify(Object.entries({ ...sessionStorage, ...localStorage }))).not.toContain("bob");
  });

  it("captures clicks inside a form whose field is named id", async () => {
    const { events } = installFetch();
    const client = create({ integrations: { ...quiet, click: true } });
    const failures = vi.fn();
    window.addEventListener("error", failures);
    document.body.innerHTML =
      '<form><input name="id"><button type="button" data-tracera-track-id="save">Save</button></form>';
    document.querySelector("button")!.click();
    window.removeEventListener("error", failures);
    await client.flush();
    expect(failures).not.toHaveBeenCalled();
    expect(events().filter((event) => event.name === "click")).toHaveLength(1);
  });

  it("reuses an XHR, tolerates unusual methods, and never reads unexposed headers", async () => {
    installFetch();
    const native = window.XMLHttpRequest;
    const getResponseHeader = vi.fn((_name: string) => null);
    class FakeXhr extends EventTarget {
      status = 200;
      open(_method: string, _url: string) {}
      send() {}
      setRequestHeader() {}
      getAllResponseHeaders() {
        return "content-type: application/json\r\n";
      }
      getResponseHeader = getResponseHeader;
    }
    Object.defineProperty(window, "XMLHttpRequest", {
      configurable: true,
      writable: true,
      value: FakeXhr,
    });
    try {
      const client = create({ integrations: { ...quiet, http: true } });
      const seen: string[] = [];
      client.on("capture", (notice) => seen.push(notice.name));
      const xhr = new window.XMLHttpRequest();
      xhr.open("GET", "https://api.test/first");
      xhr.send();
      xhr.open({ toString: () => "GET" } as unknown as string, "https://api.test/second");
      xhr.send();
      xhr.dispatchEvent(new Event("loadend"));
      await client.flush();
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      const read = getResponseHeader.mock.calls.map(([name]) => name.toLowerCase());
      expect(read.filter((name) => name !== "content-type")).toEqual([]);
      expect(() =>
        new window.XMLHttpRequest().open(undefined as unknown as string, Symbol("x") as never),
      ).not.toThrow(/tracera/iu);
      await client.destroy();
    } finally {
      Object.defineProperty(window, "XMLHttpRequest", {
        configurable: true,
        writable: true,
        value: native,
      });
    }
  });

  it("rotates once when a logout arrives both locally and from another tab", async () => {
    const channels: Array<{ name: string; onmessage: ((event: MessageEvent) => void) | null }> = [];
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        onmessage: ((event: MessageEvent) => void) | null = null;
        constructor(readonly name: string) {
          channels.push(this);
        }
        postMessage() {}
        close() {}
      },
    );
    installFetch();
    vi.useFakeTimers();
    const client = create({ user: { id: "alice" } });
    const rotations = vi.fn();
    client.on("session-change", rotations);
    channels[0]!.onmessage?.({
      data: { type: "auth-rotate", tabInstanceId: "tab-other" },
    } as MessageEvent);
    client.setUser(null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rotations).toHaveBeenCalledTimes(1);
  });
});

describe("browser error attachments", () => {
  function attach(client: TraceraClient) {
    const probe = pluginProbe();
    client.use(probe.plugin);
    return probe.context();
  }

  it("still asks for attachments after a back-forward cache restore", async () => {
    installFetch();
    const client = create({ integrations: { ...quiet, pageView: true } });
    const provider = vi.fn(async () => null);
    attach(client).artifacts.registerErrorAttachmentProvider(provider);
    window.dispatchEvent(pageTransition("pagehide", true));
    window.dispatchEvent(pageTransition("pageshow", true));
    client.reportError(new Error("after restore"));
    await client.flush();
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it("either attaches a slow recording or aborts its upload", async () => {
    const { events } = installFetch();
    const client = create();
    vi.useFakeTimers();
    attach(client).artifacts.registerErrorAttachmentProvider(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ type: "record_screen", artifactId: "artifact-1" }), 3_000),
        ),
    );
    client.reportError(new Error("slow"));
    const flushed = client.flush();
    await vi.advanceTimersByTimeAsync(3_100);
    await flushed;
    expect(events()[0]?.attachments).toEqual([
      { type: "record_screen", artifactId: "artifact-1" },
    ]);
  });
});
