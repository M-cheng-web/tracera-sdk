import {
  safeAsync,
  safeMessage,
  type CommandResult,
  type EventCandidate,
} from "@tracera/internal-core";
import type { JsonObject } from "@tracera/protocol";
import type {
  ClientContextSnapshot,
  ErrorAttachmentProvider,
  PluginCollectionState,
  PluginContext,
  PluginUseResult,
  TraceraPlugin,
} from "./types";

type Cleanup = () => void;

const MAX_PLUGINS = 8;
const MAX_PLUGIN_LISTENERS = 64;

export type PluginHostCallbacks = Readonly<{
  isActive: () => boolean;
  report: (event: EventCandidate) => CommandResult;
  flush: () => Promise<void>;
  setSignal: (
    pluginName: string,
    payload: JsonObject,
    options?: Readonly<{ repeat?: boolean }>,
  ) => CommandResult;
  removeSignal: (pluginName: string) => void;
  getContext: () => ClientContextSnapshot;
  getCollectionState: () => PluginCollectionState;
  registerErrorAttachmentProvider: (
    provider: ErrorAttachmentProvider,
  ) => () => void;
  warn: (code: string, message?: string) => void;
}>;

export class BrowserPluginHost {
  readonly #plugins = new Map<
    string,
    { cleanup: Cleanup; controls: Set<(value: JsonObject) => void> }
  >();
  readonly #viewListeners = new Set<(context: ClientContextSnapshot) => void>();
  readonly #collectionStateListeners = new Set<
    (state: PluginCollectionState) => void
  >();
  readonly #sessionListeners = new Set<
    (context: ClientContextSnapshot) => void
  >();
  readonly #destroyListeners = new Set<Cleanup>();

  subscribedControlNames(): string[] {
    return [...this.#plugins.entries()]
      .filter(([, plugin]) => plugin.controls.size > 0)
      .map(([name]) => name);
  }

  notifyControl(name: string, control: JsonObject): void {
    const plugin = this.#plugins.get(name);
    if (!plugin) return;
    for (const listener of plugin.controls) safeAsync(() => listener(control));
  }

  failClosedControl(
    name: string,
    warn: (code: string, message?: string) => void,
  ): void {
    const targets =
      name === "*"
        ? [...this.#plugins.entries()]
        : [...this.#plugins.entries()].filter(
            ([pluginName]) => pluginName === name,
          );
    for (const [pluginName, plugin] of targets) {
      if (plugin.controls.size === 0) continue;
      plugin.cleanup();
      warn("PLUGIN_CONTROL_INVALID", pluginName);
    }
  }

  notifyViewChange(snapshot: ClientContextSnapshot): void {
    for (const listener of this.#viewListeners) {
      safeAsync(() => listener(snapshot));
    }
  }

  notifySessionChange(snapshot: ClientContextSnapshot): void {
    for (const listener of this.#sessionListeners) {
      safeAsync(() => listener(snapshot));
    }
  }

  notifyCollectionStateChange(state: PluginCollectionState): void {
    for (const listener of this.#collectionStateListeners) {
      safeAsync(() => listener(state));
    }
  }

  use(
    plugin: TraceraPlugin,
    callbacks: PluginHostCallbacks,
  ): PluginUseResult {
    if (!callbacks.isActive()) {
      return { ok: false, reason: "client_destroyed" };
    }
    if (
      !plugin ||
      typeof plugin !== "object" ||
      typeof plugin.name !== "string" ||
      !/^[a-z][a-z0-9-]{0,79}$/.test(plugin.name) ||
      typeof plugin.setup !== "function"
    ) {
      return { ok: false, reason: "invalid_plugin" };
    }
    if (plugin.apiVersion !== 1) {
      return { ok: false, reason: "api_version_unsupported" };
    }
    if (this.#plugins.has(plugin.name)) {
      return { ok: false, reason: "already_installed" };
    }
    if (this.#plugins.size >= MAX_PLUGINS) {
      return { ok: false, reason: "invalid_plugin" };
    }
    const controls = new Set<(value: JsonObject) => void>();
    const pluginCleanups = new Set<Cleanup>();
    let pluginActive = true;
    const registerPluginListener = <T>(
      target: Set<T>,
      listener: T,
    ): (() => void) => {
      if (!pluginActive || target.size >= MAX_PLUGIN_LISTENERS) {
        throw new Error("PLUGIN_LISTENER_LIMIT");
      }
      target.add(listener);
      let active = true;
      const cleanup = () => {
        if (!active) return;
        active = false;
        target.delete(listener);
        pluginCleanups.delete(cleanup);
      };
      pluginCleanups.add(cleanup);
      return cleanup;
    };
    const context: PluginContext = Object.freeze({
      report: (event) => {
        if (!pluginActive || !callbacks.isActive()) {
          return { status: "rejected", reason: "client_destroyed" };
        }
        if ("occurredAt" in (event as object)) {
          return { status: "rejected", reason: "invalid_input" };
        }
        return callbacks.report(event);
      },
      flush: () => (pluginActive ? callbacks.flush() : Promise.resolve()),
      signal: (payload, signalOptions = {}) => {
        if (!pluginActive || !callbacks.isActive()) {
          return { status: "rejected", reason: "client_destroyed" };
        }
        return callbacks.setSignal(plugin.name, payload, signalOptions);
      },
      getContext: () => callbacks.getContext(),
      getCollectionState: () => callbacks.getCollectionState(),
      onCollectionStateChange: (listener) =>
        registerPluginListener(this.#collectionStateListeners, listener),
      onViewChange: (listener) =>
        registerPluginListener(this.#viewListeners, listener),
      onSessionChange: (listener) =>
        registerPluginListener(this.#sessionListeners, listener),
      onControl: (listener) => registerPluginListener(controls, listener),
      onDestroy: (listener) =>
        registerPluginListener(this.#destroyListeners, listener),
      artifacts: Object.freeze({
        registerErrorAttachmentProvider: (
          provider: ErrorAttachmentProvider,
        ) => {
          if (!pluginActive || !callbacks.isActive()) {
            throw new Error("PLUGIN_INACTIVE");
          }
          const unregister = callbacks.registerErrorAttachmentProvider(provider);
          let active = true;
          const cleanup = () => {
            if (!active) return;
            active = false;
            unregister();
            pluginCleanups.delete(cleanup);
          };
          pluginCleanups.add(cleanup);
          return cleanup;
        },
      }),
      warn: (code, message) => callbacks.warn(code.slice(0, 120), message),
    });
    this.#plugins.set(plugin.name, { cleanup: () => undefined, controls });
    let setupCleanup: void | Cleanup;
    try {
      setupCleanup = plugin.setup(context);
      if (
        typeof (setupCleanup as unknown as { then?: unknown })?.then ===
        "function"
      ) {
        void Promise.resolve(setupCleanup as unknown).catch(() => undefined);
        throw new Error("ASYNC_PLUGIN_SETUP_UNSUPPORTED");
      }
      if (setupCleanup !== undefined && typeof setupCleanup !== "function") {
        throw new Error("PLUGIN_CLEANUP_INVALID");
      }
    } catch (error) {
      pluginActive = false;
      for (const cleanup of [...pluginCleanups].reverse()) {
        try {
          cleanup();
        } catch {
          /* isolated */
        }
      }
      this.#plugins.delete(plugin.name);
      callbacks.warn("PLUGIN_SETUP_FAILED", safeMessage(error));
      return { ok: false, reason: "setup_failed" };
    }
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      pluginActive = false;
      callbacks.removeSignal(plugin.name);
      try {
        const result = (setupCleanup as (() => unknown) | undefined)?.();
        if (
          result &&
          typeof (result as { then?: unknown }).then === "function"
        ) {
          void Promise.resolve(result).catch((error) => {
            callbacks.warn("PLUGIN_DISPOSE_FAILED", safeMessage(error));
          });
          callbacks.warn("ASYNC_PLUGIN_CLEANUP_UNSUPPORTED", plugin.name);
        }
      } catch (error) {
        callbacks.warn("PLUGIN_DISPOSE_FAILED", safeMessage(error));
      }
      for (const cleanup of [...pluginCleanups].reverse()) {
        try {
          cleanup();
        } catch {
          /* isolated */
        }
      }
      this.#plugins.delete(plugin.name);
    };
    this.#plugins.set(plugin.name, { cleanup: dispose, controls });
    return { ok: true, dispose };
  }

  runDestroyListeners(warn: (code: string, message?: string) => void): void {
    for (const listener of this.#destroyListeners) {
      try {
        const result = (listener as () => unknown)();
        if (
          result &&
          typeof (result as { then?: unknown }).then === "function"
        ) {
          void Promise.resolve(result).catch((error) => {
            warn("PLUGIN_DESTROY_LISTENER_FAILED", safeMessage(error));
          });
          warn("ASYNC_PLUGIN_DESTROY_LISTENER_UNSUPPORTED");
        }
      } catch {
        /* isolated */
      }
    }
    this.#destroyListeners.clear();
  }

  disposeAll(): void {
    for (const plugin of [...this.#plugins.values()].reverse()) {
      plugin.cleanup();
    }
  }
}
