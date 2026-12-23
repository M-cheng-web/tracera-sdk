export function randomId(prefix: string): string {
  const cryptoObject = globalThis.crypto;
  const value =
    cryptoObject && typeof cryptoObject.randomUUID === "function"
      ? cryptoObject.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${value}`;
}

export function deepFreeze<T>(value: T): Readonly<T> {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) {
    return value as Readonly<T>;
  }
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child);
  }
  return value as Readonly<T>;
}

/** Bounds text by code point; removes NUL and unpaired surrogates that JSON stores reject. */
export function boundedText(value: string, maximum: number): string {
  // A code point is at most two UTF-16 units, so this pre-cut is lossless.
  const cleaned = value
    .slice(0, maximum * 2 + 64)
    .replace(/\u0000|[\uD800-\uDFFF]/gu, "");
  if (cleaned.length <= maximum) return cleaned;
  const characters = Array.from(cleaned);
  return characters.length <= maximum
    ? cleaned
    : characters.slice(0, maximum).join("");
}

/** Dependency-free 32-bit digest for local equality checks; never sent on the wire. */
export function localDigest(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function safeMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 300);
}

function abortController(): Pick<AbortController, "signal" | "abort"> {
  const NativeAbortController = globalThis.AbortController;
  if (typeof NativeAbortController === "function") {
    return new NativeAbortController();
  }

  let aborted = false;
  const listeners = new Set<EventListenerOrEventListenerObject>();
  const signal = {
    get aborted() {
      return aborted;
    },
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (type === "abort") listeners.add(listener);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (type === "abort") listeners.delete(listener);
    },
  } as AbortSignal;
  return {
    signal,
    abort() {
      if (aborted) return;
      aborted = true;
      for (const listener of listeners) {
        if (typeof listener === "function") listener.call(signal, undefined as never);
        else listener.handleEvent(undefined as never);
      }
      listeners.clear();
    },
  };
}

export async function withTimeout<T>(
  factory: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = abortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      factory(controller.signal),
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(new Error("SDK_OPERATION_TIMEOUT"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

export function safeAsync(callback: () => void | PromiseLike<void>): void {
  const schedule =
    typeof globalThis.queueMicrotask === "function"
      ? globalThis.queueMicrotask.bind(globalThis)
      : (task: () => void) => void Promise.resolve().then(task);
  schedule(() => {
    try {
      const result = callback();
      if (result && typeof result.then === "function") {
        void Promise.resolve(result).catch(() => undefined);
      }
    } catch {
      // Observation callbacks never enter the host path.
    }
  });
}

export function saturatingIncrement(value: number): number {
  return value >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : value + 1;
}

export function saturatingAdd(value: number, increment: number): number {
  if (value >= Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER;
  return Math.min(Number.MAX_SAFE_INTEGER, value + Math.max(0, increment));
}

export function safeClone<T>(value: T): T {
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(value);
    } catch {
      // Fall back to JSON cloning when a host runtime rejects structuredClone on proxied objects.
    }
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

export function stripControlChars(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/gu, "");
}
