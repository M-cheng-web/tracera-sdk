import {
  normalizeErrorValue,
  randomId,
  resolveJsErrorDebugMetadata,
} from "@tracera/internal-core";
import type { JsonObject } from "@tracera/protocol";
import type { MiniAppAdapter } from "./types";

const CLIENT_ID_STORAGE_KEY = "tracera:client-id:v2";

export function strictText(value: unknown, field: string, maximum = 200): string {
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    !value ||
    Array.from(value).length > maximum ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new TypeError(`${field} is invalid`);
  }
  return value;
}

export function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  field: string,
): number {
  const resolved = value ?? fallback;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < minimum ||
    resolved > maximum
  ) {
    throw new TypeError(`${field} is invalid`);
  }
  return resolved;
}

export function storedClientId(adapter: MiniAppAdapter): string {
  try {
    const existing = adapter.getStorage?.(CLIENT_ID_STORAGE_KEY);
    if (
      typeof existing === "string" &&
      /^client-[A-Za-z0-9_-]{8,120}$/u.test(existing)
    ) {
      return existing;
    }
  } catch {
    // A storage failure cannot block initialization.
  }
  const clientId = randomId("client");
  try {
    adapter.setStorage?.(CLIENT_ID_STORAGE_KEY, clientId);
  } catch {
    // The generated in-memory identity remains valid for this process.
  }
  return clientId;
}

export function parseWeChatErrorString(raw: string): Error {
  const normalized = raw.replace(/\r\n/gu, "\n");
  const lines = normalized.split("\n");
  const firstLine = lines[0]?.trim() || "MiniAppError";
  const match = /^([A-Za-z_$][A-Za-z0-9_$]*Error)\s*:\s*(.*)$/u.exec(firstLine);
  const error = new Error(match ? match[2] || firstLine : firstLine);
  error.name = match?.[1] || "Error";
  if (lines.length > 1) {
    error.stack = normalized;
  } else {
    delete error.stack;
  }
  return error;
}

export function buildMiniAppErrorData(
  error: unknown,
  severity: "warning" | "error" | "fatal",
  options?: Readonly<{
    parseStringAsWeChat?: boolean;
    fingerprint?: readonly string[];
  }>,
): JsonObject {
  const normalized =
    options?.parseStringAsWeChat && typeof error === "string"
      ? normalizeErrorValue(parseWeChatErrorString(error))
      : normalizeErrorValue(error);
  const debugMetadata = resolveJsErrorDebugMetadata(normalized.stack);
  return {
    severity,
    errorName: normalized.errorName,
    message: normalized.message,
    ...(normalized.stack ? { stack: normalized.stack } : {}),
    ...(debugMetadata.bundlePath ? { bundlePath: debugMetadata.bundlePath } : {}),
    ...(debugMetadata.debugId ? { debugId: debugMetadata.debugId } : {}),
    ...(debugMetadata.frames?.length
      ? { frames: debugMetadata.frames as unknown as JsonObject[] }
      : {}),
    ...(normalized.causes?.length ? { causes: normalized.causes } : {}),
    ...(options?.fingerprint?.length
      ? { fingerprint: [...options.fingerprint] }
      : {}),
  };
}

export function tryPatchHostMethod<
  TTarget extends object,
  TKey extends keyof TTarget,
>(
  target: TTarget,
  key: TKey,
  replacement: TTarget[TKey],
): Readonly<{ ok: true; restore: () => void } | { ok: false }> {
  const original = target[key];
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (
    Object.isFrozen(target) ||
    (descriptor &&
      descriptor.writable === false &&
      descriptor.configurable === false)
  ) {
    return { ok: false };
  }
  let patchedByDefineProperty = false;
  try {
    target[key] = replacement;
    if (target[key] !== replacement) {
      Object.defineProperty(target, key, {
        configurable: true,
        writable: true,
        enumerable: descriptor?.enumerable ?? true,
        value: replacement,
      });
      patchedByDefineProperty = true;
    }
  } catch {
    try {
      Object.defineProperty(target, key, {
        configurable: true,
        writable: true,
        enumerable: descriptor?.enumerable ?? true,
        value: replacement,
      });
      patchedByDefineProperty = true;
    } catch {
      return { ok: false };
    }
  }
  if (target[key] !== replacement) {
    return { ok: false };
  }
  return {
    ok: true,
    restore() {
      if (target[key] !== replacement) return;
      try {
        if (patchedByDefineProperty && descriptor) {
          Object.defineProperty(target, key, descriptor);
        } else {
          target[key] = original;
        }
      } catch {
        // Restore failure on teardown is isolated.
      }
    },
  };
}
