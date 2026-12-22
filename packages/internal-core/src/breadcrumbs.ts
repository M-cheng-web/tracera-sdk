import {
  canonicalJsonBytes,
  parseJsonObject,
  sanitizeUrl,
  type ErrorBreadcrumbCategory,
  type ErrorBreadcrumbLevel,
  type ErrorBreadcrumbV2,
  type JsonObject,
} from "@tracera/protocol";

const DEFAULT_MAX_BREADCRUMBS = 30;
const MAX_BREADCRUMB_MESSAGE_CHARS = 300;
const MAX_BREADCRUMB_DATA_BYTES = 1024;

const SENSITIVE_TEXT_PATTERNS: readonly RegExp[] = [
  /(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu,
  /((?:token|access_key|apikey|api_key|secret|password|passwd|authorization|cookie)\s*[:=]\s*)[^\s&,;'"`]+/giu,
  /\b(?:sk|trp|pk|sym)_[A-Za-z0-9_-]{8,}\b/gu,
];

const SENSITIVE_KEY_PATTERN =
  /cookie|token|secret|password|passwd|auth|apikey|api_key|credential|bearer|authorization/iu;

export function sanitizeBreadcrumbText(value: string, maxChars = MAX_BREADCRUMB_MESSAGE_CHARS): string {
  let clean = value.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
  for (const pattern of SENSITIVE_TEXT_PATTERNS) {
    clean = clean.replace(pattern, (_match, prefix?: string) =>
      typeof prefix === "string" ? `${prefix}[REDACTED]` : "[REDACTED]",
    );
  }
  const chars = Array.from(clean);
  return chars.length <= maxChars ? clean : chars.slice(0, maxChars).join("");
}

function sanitizeBreadcrumbData(input: JsonObject | undefined): JsonObject | undefined {
  if (!input) return undefined;
  const output: JsonObject = {};
  for (const [key, raw] of Object.entries(input)) {
    if (!key || SENSITIVE_KEY_PATTERN.test(key)) continue;
    if (typeof raw === "string") {
      const maybeUrl = /^https?:\/\//iu.test(raw) ? sanitizeUrl(raw) : null;
      output[key] = sanitizeBreadcrumbText(maybeUrl ?? raw, 240);
    } else if (
      typeof raw === "number" ||
      typeof raw === "boolean" ||
      raw === null
    ) {
      output[key] = raw;
    }
  }
  if (Object.keys(output).length === 0) return undefined;
  try {
    const parsed = parseJsonObject(output);
    if (canonicalJsonBytes(parsed) <= MAX_BREADCRUMB_DATA_BYTES) {
      return parsed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export type BreadcrumbInput = Readonly<{
  timestamp?: number;
  category: ErrorBreadcrumbCategory;
  message: string;
  level?: ErrorBreadcrumbLevel;
  data?: JsonObject;
}>;

export class BreadcrumbBuffer {
  readonly #limit: number;
  readonly #items: ErrorBreadcrumbV2[] = [];

  constructor(limit = DEFAULT_MAX_BREADCRUMBS) {
    this.#limit = Math.max(1, Math.min(DEFAULT_MAX_BREADCRUMBS, Math.trunc(limit)));
  }

  push(input: BreadcrumbInput): void {
    const timestamp =
      typeof input.timestamp === "number" &&
      Number.isSafeInteger(input.timestamp) &&
      input.timestamp > 0
        ? input.timestamp
        : Date.now();
    const message = sanitizeBreadcrumbText(input.message);
    if (!message) return;
    const data = sanitizeBreadcrumbData(input.data);
    const entry: ErrorBreadcrumbV2 = Object.freeze({
      timestamp,
      category: input.category,
      message,
      ...(input.level ? { level: input.level } : {}),
      ...(data ? { data } : {}),
    });
    this.#items.push(entry);
    if (this.#items.length > this.#limit) {
      this.#items.shift();
    }
  }

  snapshot(): readonly ErrorBreadcrumbV2[] {
    return Object.freeze([...this.#items]);
  }

  get size(): number {
    return this.#items.length;
  }

  clear(): void {
    this.#items.length = 0;
  }
}
