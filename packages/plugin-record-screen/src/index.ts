import type { PluginContext, TraceraPlugin } from "@tracera/browser/plugin";
import { sanitizeUrl } from "@tracera/protocol";

export type RecordScreenPluginOptions = Readonly<{
  recordCanvas?: boolean;
  sampleRate?: number;
  memoryLimitBytes?: number;
  artifactLimitBytes?: number;
  maskTextSelector?: string;
  blockSelector?: string;
}>;

type RrwebStop = () => void | PromiseLike<void>;
type RrwebRecord = (options: Record<string, unknown>) => RrwebStop;
type RecordedEvent = Readonly<{
  sequence: number;
  type: number | null;
  timestamp: unknown;
  serialized: string;
  bytes: number;
}>;
type ReplayScope = {
  events: RecordedEvent[];
  eventBytes: number;
  bytes: number;
  baselineReady: boolean;
  blocked: boolean;
};

const MIN_LIMIT = 128 * 1024;
const MAX_LIMIT = 4 * 1024 * 1024;
const DEFAULT_MEMORY_LIMIT = 1_536 * 1024;
const DEFAULT_ARTIFACT_LIMIT = 512 * 1024;
const DEFAULT_CHECKOUT_EVERY_NMS = 25_000;
// A full snapshot is a synchronous DOM walk; busy pages must not trigger one every few seconds.
const CHECKOUT_EVERY_NTH = 1_000;
const DEFAULT_MASK_TEXT_SELECTOR = "[data-tracera-mask]";
const DEFAULT_BLOCK_SELECTOR = "[data-tracera-block]";
const MAX_PENDING_UPLOADS = 4;
const META_EVENT_TYPE = 4;
const FULL_SNAPSHOT_EVENT_TYPE = 2;
const TEXT_ENCODER = new TextEncoder();
const REPLAY_DATA_PREFIX_BYTES = TEXT_ENCODER.encode('{"scopes":[').byteLength;
const REPLAY_DATA_SUFFIX_BYTES = TEXT_ENCODER.encode("]}").byteLength;
const SCOPE_PREFIX_BYTES = TEXT_ENCODER.encode('{"scope":').byteLength;
const SCOPE_EVENTS_PREFIX_BYTES = TEXT_ENCODER.encode(',"eventList":[').byteLength;
const SCOPE_SUFFIX_BYTES = TEXT_ENCODER.encode("]}").byteLength;

function utf8Bytes(value: string): number {
  return TEXT_ENCODER.encode(value).byteLength;
}

function boundedLimit(
  value: number | undefined,
  name: string,
  defaultLimit: number,
): number {
  const resolved = value ?? defaultLimit;
  if (!Number.isSafeInteger(resolved) || resolved < MIN_LIMIT || resolved > MAX_LIMIT) {
    throw new TypeError(`${name} must be an integer between ${MIN_LIMIT} and ${MAX_LIMIT}`);
  }
  return resolved;
}

function selector(resolved: string, name: string): string {
  if (!resolved || resolved !== resolved.trim() || resolved.length > 500) {
    throw new TypeError(`${name} is invalid`);
  }
  try {
    document.createDocumentFragment().querySelector(resolved);
  } catch {
    throw new TypeError(`${name} is invalid`);
  }
  return resolved;
}

/** Privacy markers only ever add up: no source may switch another one off. */
function selectorUnion(...selectors: Array<string | undefined>): string {
  return [...new Set(selectors.filter((value) => value !== undefined))].join(", ");
}

function withoutUrlSecrets(value: unknown, type: number | null): unknown {
  if (type !== META_EVENT_TYPE) return value;
  const event = value as { data?: { href?: unknown } };
  if (typeof event.data?.href !== "string") return value;
  return {
    ...event,
    data: { ...event.data, href: sanitizeUrl(event.data.href) ?? "about:blank" },
  };
}

function eventType(value: unknown): number | null {
  if (!value || typeof value !== "object" || !Number.isSafeInteger((value as { type?: unknown }).type)) return null;
  return Number((value as { type: number }).type);
}

function makeScope(): ReplayScope {
  return {
    events: [],
    eventBytes: 0,
    bytes: 0,
    baselineReady: false,
    blocked: false,
  };
}

function scopeName(scope: ReplayScope): string {
  const first = scope.events[0];
  const last = scope.events.at(-1);
  return `${String(first?.timestamp ?? "unknown")}-${String(last?.timestamp ?? "unknown")}-${first?.sequence ?? 0}`;
}

function scopeByteLength(scope: ReplayScope): number {
  if (scope.events.length === 0) return 0;
  return (
    SCOPE_PREFIX_BYTES +
    utf8Bytes(JSON.stringify(scopeName(scope))) +
    SCOPE_EVENTS_PREFIX_BYTES +
    scope.eventBytes +
    Math.max(0, scope.events.length - 1) +
    SCOPE_SUFFIX_BYTES
  );
}

function replayDataByteLength(scopes: readonly ReplayScope[]): number {
  const populated = scopes.filter((scope) => scope.events.length > 0);
  if (populated.length === 0) return 0;
  return (
    REPLAY_DATA_PREFIX_BYTES +
    populated.reduce((total, scope) => total + scope.bytes, 0) +
    Math.max(0, populated.length - 1) +
    REPLAY_DATA_SUFFIX_BYTES
  );
}

function scopeBody(scope: ReplayScope): string {
  return `{"scope":${JSON.stringify(scopeName(scope))},"eventList":[${scope.events.map((entry) => entry.serialized).join(",")}]}`;
}

function replayDataBody(scopes: readonly ReplayScope[]): string {
  return `{"scopes":[${scopes.filter((scope) => scope.events.length > 0).map(scopeBody).join(",")}]}`;
}

function artifactBody(scopes: readonly ReplayScope[], capturedAt: number, totalEventCount: number): string {
  const retainedEventCount = scopes.reduce((total, scope) => total + scope.events.length, 0);
  const metadata = JSON.stringify({
    schemaVersion: 2,
    artifactType: "record_screen",
    capturedAt,
    scopeCount: scopes.length,
    retainedEventCount,
    totalEventCount,
    truncated: retainedEventCount < totalEventCount,
    source: "plugin-record-screen",
  });
  return `${metadata.slice(0, -1)},"data":${replayDataBody(scopes)}}`;
}

function boundedSampleRate(value: number | undefined): number {
  const resolved = value ?? 1;
  if (typeof resolved !== "number" || !Number.isFinite(resolved) || resolved < 0 || resolved > 1) {
    throw new TypeError("sampleRate must be a finite number between 0 and 1");
  }
  return resolved;
}

function isSessionSampled(sessionId: string, sampleRate: number): boolean {
  if (sampleRate <= 0) return false;
  if (sampleRate >= 1) return true;
  // Deterministic 32-bit FNV-1a bucket per session.
  let hash = 0x811c9dc5;
  for (let index = 0; index < sessionId.length; index += 1) {
    hash ^= sessionId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash / 0x100000000 < sampleRate;
}

async function compressPayloadGzip(
  rawBytes: Uint8Array,
): Promise<Readonly<{ content: Uint8Array; contentType: "application/gzip" | "application/json" }>> {
  const GzipStream = (globalThis as { CompressionStream?: typeof CompressionStream }).CompressionStream;
  if (typeof GzipStream !== "function") {
    return { content: rawBytes, contentType: "application/json" };
  }
  try {
    const stream = new GzipStream("gzip");
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const chunks: Uint8Array[] = [];
    const readPromise = (async () => {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        if (part.value) chunks.push(part.value);
      }
    })();
    await writer.write(new Uint8Array(rawBytes));
    await writer.close();
    await readPromise;
    const totalLength = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const compressed = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      compressed.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (compressed.byteLength > 0 && compressed.byteLength < rawBytes.byteLength) {
      return { content: compressed, contentType: "application/gzip" };
    }
  } catch {
    // Fall back cleanly to uncompressed JSON when gzip compression is unavailable or fails.
  }
  return { content: rawBytes, contentType: "application/json" };
}

export function recordScreenPlugin(options: RecordScreenPluginOptions = {}): TraceraPlugin {
  const allowed = new Set([
    "recordCanvas",
    "sampleRate",
    "memoryLimitBytes",
    "artifactLimitBytes",
    "maskTextSelector",
    "blockSelector",
  ]);
  if (!options || typeof options !== "object" || Object.keys(options).some((key) => !allowed.has(key))) {
    throw new TypeError("recordScreenPlugin options are invalid");
  }
  if (options.recordCanvas !== undefined && typeof options.recordCanvas !== "boolean") {
    throw new TypeError("recordCanvas must be a boolean");
  }
  const localSampleRateLocked = options.sampleRate !== undefined;
  const baseSampleRate = boundedSampleRate(options.sampleRate);
  const memoryLimitBytes = boundedLimit(
    options.memoryLimitBytes,
    "memoryLimitBytes",
    DEFAULT_MEMORY_LIMIT,
  );
  const artifactLimitBytes = boundedLimit(
    options.artifactLimitBytes,
    "artifactLimitBytes",
    DEFAULT_ARTIFACT_LIMIT,
  );

  return Object.freeze({
    name: "record-screen",
    apiVersion: 1 as const,
    setup(context: PluginContext) {
      if (typeof window === "undefined" || typeof document === "undefined") return;
      let activeSampleRate = baseSampleRate;
      const localMaskSelector = selectorUnion(
        DEFAULT_MASK_TEXT_SELECTOR,
        options.maskTextSelector === undefined
          ? undefined
          : selector(options.maskTextSelector, "maskTextSelector"),
      );
      const localBlockSelector = selectorUnion(
        DEFAULT_BLOCK_SELECTOR,
        options.blockSelector === undefined
          ? undefined
          : selector(options.blockSelector, "blockSelector"),
      );
      let maskTextSelector = localMaskSelector;
      let blockSelector = localBlockSelector;
      const rejectedRemoteSelectors = new Set<string>();
      const remoteUnion = (
        local: string,
        remote: string | undefined,
        current: string,
        name: string,
      ): string => {
        if (!remote) return local;
        try {
          return selectorUnion(local, selector(remote, name));
        } catch {
          const key = `${name}:${remote}`;
          if (!rejectedRemoteSelectors.has(key) && rejectedRemoteSelectors.size < 16) {
            rejectedRemoteSelectors.add(key);
            context.warn("RECORD_SCREEN_REMOTE_SELECTOR_INVALID", name);
          }
          return current;
        }
      };
      let disposed = false;
      let stop: RrwebStop | null = null;
      let sequence = 0;
      let totalBytes = 0;
      let baselineWarningSent = false;
      let scopes: ReplayScope[] = [makeScope()];
      const pendingUploads = new Set<Promise<unknown>>();
      let collectionAllowed = false;
      let currentSessionId = context.getContext().sessionId;
      let sessionSampled = isSessionSampled(currentSessionId, activeSampleRate);
      let recorderRevision = 0;
      let starting: Promise<void> | null = null;
      const recordingEligible = () => !disposed && collectionAllowed && sessionSampled;

      const blockScope = (scope: ReplayScope) => {
        scope.events = [];
        scope.eventBytes = 0;
        scope.bytes = 0;
        scope.baselineReady = false;
        scope.blocked = true;
        totalBytes = replayDataByteLength(scopes);
        if (!baselineWarningSent) {
          baselineWarningSent = true;
          context.warn("RECORD_SCREEN_SCOPE_EXCEEDS_MEMORY_LIMIT");
        }
      };

      const evictWholeScopes = () => {
        while (totalBytes > memoryLimitBytes && scopes.length > 1) {
          scopes.shift();
          totalBytes = replayDataByteLength(scopes);
        }
        const current = scopes[0];
        if (totalBytes <= memoryLimitBytes || !current) return;
        blockScope(current);
      };

      // Session notifications are asynchronous, so an error raised right after a
      // user switch can arrive while the previous user's frames are still buffered.
      const bufferMatchesSession = () =>
        context.getContext().sessionId === currentSessionId;

      const capturePrepared = async (): Promise<
        Readonly<{ content: Uint8Array; contentType: "application/gzip" | "application/json" }> | null
      > => {
        const valid = scopes.filter((scope) => scope.baselineReady && !scope.blocked && scope.events.length >= 2);
        if (!valid.length) return null;
        const capturedAt = Date.now();
        for (let start = 0; start < valid.length; start += 1) {
          const body = artifactBody(valid.slice(start), capturedAt, sequence);
          const rawBytes = TEXT_ENCODER.encode(body);
          const prepared = await compressPayloadGzip(rawBytes);
          if (prepared.content.byteLength <= artifactLimitBytes) {
            return prepared;
          }
        }
        context.warn("RECORD_SCREEN_ARTIFACT_EXCEEDS_LIMIT");
        return null;
      };

      const unregisterProvider = context.artifacts.registerErrorAttachmentProvider(
        async ({ event, uploadRecordScreen }) => {
          if (
            !recordingEligible() ||
            !bufferMatchesSession() ||
            event.type !== "error" ||
            pendingUploads.size >= MAX_PENDING_UPLOADS
          ) return null;
          const prepared = await capturePrepared();
          if (!prepared) return null;
          const operation: Promise<unknown> = uploadRecordScreen(
            prepared.content,
            prepared.contentType,
          ).finally(() => {
            pendingUploads.delete(operation);
          });
          pendingUploads.add(operation);
          try {
            return await operation as { type: "record_screen"; artifactId: string } | null;
          } catch (error) {
            context.warn("RECORD_SCREEN_ARTIFACT_UPLOAD_FAILED", error instanceof Error ? error.message : String(error));
            return null;
          }
        },
      );

      const clearReplay = () => {
        scopes = [makeScope()];
        sequence = 0;
        totalBytes = replayDataByteLength(scopes);
        baselineWarningSent = false;
      };

      const stopRecording = () => {
        recorderRevision += 1;
        const currentStop = stop;
        stop = null;
        clearReplay();
        if (currentStop) {
          try {
            void Promise.resolve(currentStop()).catch(() => undefined);
          } catch {
            // rrweb cleanup is isolated from the host.
          }
        }
      };

      const startRecording = () => {
        if (!recordingEligible() || stop || starting) return;
        const revision = ++recorderRevision;
        starting = import("rrweb")
          .then((module) => {
            if (!recordingEligible() || revision !== recorderRevision) return;
            const record = (module as unknown as { record?: RrwebRecord }).record;
            if (typeof record !== "function") throw new Error("RRWEB_RECORD_UNAVAILABLE");
            const result = record({
              emit(value: unknown, isCheckout: boolean) {
                if (!recordingEligible()) return;
                try {
                  const type = eventType(value);
                  const previous = scopes.at(-1);
                  if (
                    isCheckout &&
                    type === META_EVENT_TYPE &&
                    (previous?.events.length || previous?.blocked)
                  ) {
                    scopes.push(makeScope());
                    baselineWarningSent = false;
                  }
                  const current = scopes.at(-1);
                  if (!current || current.blocked) return;
                  const serialized = JSON.stringify(withoutUrlSecrets(value, type));
                  if (serialized === undefined) {
                    throw new Error("RRWEB_EVENT_NOT_JSON");
                  }
                  const bytes = utf8Bytes(serialized);
                  if (bytes > memoryLimitBytes) {
                    blockScope(current);
                    return;
                  }
                  const source = value as { timestamp?: unknown };
                  const entry = Object.freeze({
                    sequence: ++sequence,
                    type,
                    timestamp: source?.timestamp,
                    serialized,
                    bytes,
                  });
                  current.events.push(entry);
                  current.eventBytes += bytes;
                  current.bytes = scopeByteLength(current);
                  totalBytes = replayDataByteLength(scopes);
                  current.baselineReady =
                    current.events[0]?.type === META_EVENT_TYPE &&
                    current.events[1]?.type === FULL_SNAPSHOT_EVENT_TYPE;
                  evictWholeScopes();
                } catch (error) {
                  context.warn("RECORD_SCREEN_CAPTURE_FAILED", error instanceof Error ? error.message : String(error));
                }
              },
              recordCanvas: options.recordCanvas ?? false,
              maskAllInputs: true,
              maskTextSelector,
              blockSelector,
              slimDOMOptions: true,
              checkoutEveryNth: CHECKOUT_EVERY_NTH,
              checkoutEveryNms: DEFAULT_CHECKOUT_EVERY_NMS,
            });
            if (typeof result !== "function") throw new Error("RRWEB_STOP_UNAVAILABLE");
            if (!recordingEligible() || revision !== recorderRevision) {
              void Promise.resolve(result()).catch(() => undefined);
              return;
            }
            stop = result;
          })
          .catch((error) => {
            if (recordingEligible()) {
              context.warn("RECORD_SCREEN_START_FAILED", error instanceof Error ? error.message : String(error));
            }
          })
          .finally(() => {
            starting = null;
            if (
              recordingEligible() &&
              !stop &&
              revision !== recorderRevision
            ) {
              startRecording();
            }
          });
      };

      const syncRecorderState = () => {
        if (recordingEligible()) startRecording();
        else stopRecording();
      };

      const restartRecording = () => {
        stopRecording();
        if (recordingEligible()) startRecording();
      };

      const applyCollectionState = (
        state: ReturnType<PluginContext["getCollectionState"]>,
      ) => {
        const allowed = state.pageAllowed && state.errorEnabled;
        let needsRestart = false;
        if (!localSampleRateLocked && state.recordScreenSampleRate !== undefined) {
          const nextRate = boundedSampleRate(state.recordScreenSampleRate);
          if (nextRate !== activeSampleRate) {
            activeSampleRate = nextRate;
            sessionSampled = isSessionSampled(currentSessionId, activeSampleRate);
          }
        }
        const nextMask = remoteUnion(
          localMaskSelector,
          state.recordScreenMaskTextSelector,
          maskTextSelector,
          "maskTextSelector",
        );
        const nextBlock = remoteUnion(
          localBlockSelector,
          state.recordScreenBlockSelector,
          blockSelector,
          "blockSelector",
        );
        if (nextMask !== maskTextSelector || nextBlock !== blockSelector) {
          maskTextSelector = nextMask;
          blockSelector = nextBlock;
          needsRestart = true;
        }
        const allowedChanged = allowed !== collectionAllowed;
        collectionAllowed = allowed;
        if (needsRestart && recordingEligible()) {
          restartRecording();
        } else if (allowedChanged || (recordingEligible() && !stop && !starting) || (!recordingEligible() && (stop || starting))) {
          syncRecorderState();
        }
      };
      const unregisterCollectionState = context.onCollectionStateChange(
        applyCollectionState,
      );
      const unregisterSessionChange = context.onSessionChange((nextContext) => {
        const sessionChanged = nextContext.sessionId !== currentSessionId;
        currentSessionId = nextContext.sessionId;
        const nextSampled = isSessionSampled(currentSessionId, activeSampleRate);
        sessionSampled = nextSampled;
        if (sessionChanged) {
          // Always drop previous session's DOM buffer and restart rrweb immediately
          // so cross-user replay contamination and 25s blind gaps cannot occur.
          restartRecording();
          return;
        }
        syncRecorderState();
      });
      applyCollectionState(context.getCollectionState());

      return () => {
        if (disposed) return;
        disposed = true;
        unregisterSessionChange();
        unregisterCollectionState();
        unregisterProvider();
        collectionAllowed = false;
        sessionSampled = false;
        stopRecording();
        scopes = [];
        totalBytes = 0;
      };
    },
  });
}
