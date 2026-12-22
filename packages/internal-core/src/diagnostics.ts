import { saturatingIncrement } from "./utils";

export type DiagnosticSummary = Readonly<{
  code: string;
  count: number;
  lastMessage?: string;
}>;

export type DiagnosticsSnapshot = Readonly<{
  entries: readonly DiagnosticSummary[];
  overflowCount: number;
}>;

const MAX_DIAGNOSTIC_CODES = 64;

function boundedMessage(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const characters = Array.from(value);
  return characters.length <= 300 ? value : characters.slice(0, 300).join("");
}

export class DiagnosticRegistry {
  readonly #entries = new Map<string, { count: number; lastMessage?: string }>();
  #overflowCount = 0;

  record(code: string, message?: string): Readonly<{ code: string; message?: string }> {
    const normalizedCode = /^[A-Z][A-Z0-9_]{0,79}$/u.test(code)
      ? code
      : "SDK_DIAGNOSTIC_INVALID";
    const normalizedMessage = boundedMessage(message);
    const current = this.#entries.get(normalizedCode);
    if (!current && this.#entries.size >= MAX_DIAGNOSTIC_CODES) {
      this.#overflowCount = saturatingIncrement(this.#overflowCount);
      return Object.freeze({
        code: normalizedCode,
        ...(normalizedMessage ? { message: normalizedMessage } : {}),
      });
    }
    this.#entries.set(normalizedCode, {
      count: saturatingIncrement(current?.count ?? 0),
      ...(normalizedMessage
        ? { lastMessage: normalizedMessage }
        : current?.lastMessage
          ? { lastMessage: current.lastMessage }
          : {}),
    });
    return Object.freeze({
      code: normalizedCode,
      ...(normalizedMessage ? { message: normalizedMessage } : {}),
    });
  }

  snapshot(): DiagnosticsSnapshot {
    return Object.freeze({
      entries: Object.freeze(
        [...this.#entries.entries()].map(([code, entry]) =>
          Object.freeze({
            code,
            count: entry.count,
            ...(entry.lastMessage ? { lastMessage: entry.lastMessage } : {}),
          }),
        ),
      ),
      overflowCount: this.#overflowCount,
    });
  }
}
