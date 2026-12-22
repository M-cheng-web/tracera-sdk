import {
  TRACERA_PROTOCOL_LIMITS,
  canonicalJsonBytes,
  parseCollectEvent,
  parseJsonObject,
  traceraEventCapabilityProfileSupports,
  type ArtifactReferenceV2,
  type CollectionPolicyV2,
  type CollectEventV2,
  type CollectRequestV2,
  type DeliveryReceiptV2,
  type JsonObject,
  type TraceraEventCapabilityProfile,
} from "@tracera/protocol";
import { SegmentedEventQueue, applyBeforeEvent } from "./queue";
import { sendCollect } from "./sender";
import type {
  BeforeEvent,
  CommandResult,
  DeliveryReceiptDisposition,
  EventCandidate,
  PreparedEvent,
  RuntimeContextSnapshot,
  Transport,
} from "./types";
import { deepFreeze, randomId, safeClone } from "./utils";

type SignalEntry = Readonly<{
  payload: JsonObject;
  repeat: boolean;
  context?: RuntimeContextSnapshot;
}>;

type SignalSnapshot = Readonly<{
  name: string;
  entry: SignalEntry;
  context: RuntimeContextSnapshot;
}>;

const EVENT_CANDIDATE_KEYS = new Set([
  "type",
  "name",
  "data",
  "occurredAt",
  "attributes",
  "pageUrl",
  "route",
]);

function assertExactEventCandidate(value: EventCandidate): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("EVENT_CANDIDATE_INVALID");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("EVENT_CANDIDATE_INVALID");
  }
  if (Object.keys(value).some((key) => !EVENT_CANDIDATE_KEYS.has(key))) {
    throw new TypeError("EVENT_CANDIDATE_UNKNOWN_FIELD");
  }
}

export type TelemetryPipelineOptions = Readonly<{
  capabilityProfile: TraceraEventCapabilityProfile;
  context: () => RuntimeContextSnapshot;
  transport: Transport;
  maxEvents: number;
  beforeEvent?: BeforeEvent;
  requestExtensions?: JsonObject;
  onReport?: (request: Readonly<CollectRequestV2>) => void;
  onPluginControl?: (name: string, control: JsonObject) => void;
  onInvalidPluginControl?: (name: string) => void;
  pluginControlNames?: () => readonly string[];
  onCollectionPolicy?: (policy: CollectionPolicyV2) => void;
  onInvalidCollectionPolicy?: () => void;
  onDeliveryReceipt?: (
    receipt: DeliveryReceiptV2,
    disposition: DeliveryReceiptDisposition,
  ) => void;
  shouldReadControl?: () => boolean;
}>;

export type PipelineFlushOptions = Readonly<{
  budgetMs?: number;
  keepalive?: boolean;
  maxBatchBytes?: number;
  maxTotalBytes?: number;
}>;

const MAX_RECEIPT_REQUEUES_PER_EVENT = 3;

export class TelemetryPipeline {
  readonly #queue = new SegmentedEventQueue();
  readonly #signals = new Map<string, SignalEntry>();
  readonly #unreceiptedAttempts = new Map<string, number>();
  readonly #options: TelemetryPipelineOptions;
  readonly #requestExtensions: JsonObject | undefined;
  #flushPromise: Promise<void> | null = null;
  #flushDeadline = Number.POSITIVE_INFINITY;
  #flushRequested = false;
  #pendingFlushOptions: PipelineFlushOptions = {};
  #closed = false;

  constructor(options: TelemetryPipelineOptions) {
    this.#options = options;
    this.#requestExtensions =
      options.requestExtensions === undefined
        ? undefined
        : (deepFreeze(
            parseJsonObject(safeClone(options.requestExtensions)),
          ) as JsonObject);
    if (
      this.#requestExtensions !== undefined &&
      canonicalJsonBytes(this.#requestExtensions) >
        TRACERA_PROTOCOL_LIMITS.requestExtensionsBytes
    ) {
      throw new TypeError("REQUEST_EXTENSIONS_TOO_LARGE");
    }
  }

  get size(): number {
    return this.#queue.size;
  }

  get bytes(): number {
    return this.#queue.bytes;
  }

  get dropped(): number {
    return this.#queue.dropped;
  }

  captureContext(): RuntimeContextSnapshot {
    return deepFreeze(
      safeClone(this.#options.context()),
    ) as RuntimeContextSnapshot;
  }

  prepare(
    candidate: EventCandidate,
    context = this.captureContext(),
  ): PreparedEvent {
    assertExactEventCandidate(candidate);
    const timestamp = candidate.occurredAt ?? Date.now();
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
      throw new TypeError("EVENT_CANDIDATE_TIMESTAMP_INVALID");
    }
    const event = parseCollectEvent({
      eventId: randomId("event"),
      timestamp,
      type: candidate.type,
      name: candidate.name,
      ...(candidate.pageUrl ?? context.pageUrl
        ? { pageUrl: candidate.pageUrl ?? context.pageUrl }
        : {}),
      ...(context.pageIdentity ? { pageIdentity: context.pageIdentity } : {}),
      ...(context.viewId ? { viewId: context.viewId } : {}),
      ...(candidate.route ?? context.route
        ? { route: candidate.route ?? context.route }
        : {}),
      data: candidate.data,
      ...(candidate.attributes === undefined
        ? {}
        : { attributes: candidate.attributes }),
    });
    if (
      !traceraEventCapabilityProfileSupports(
        this.#options.capabilityProfile,
        event.type,
        event.name,
      )
    ) {
      throw new TypeError("EVENT_CAPABILITY_UNSUPPORTED");
    }
    return deepFreeze({ event, context }) as PreparedEvent;
  }

  transformPrepared(
    prepared: PreparedEvent,
  ): Readonly<{ event?: CollectEventV2; result?: CommandResult }> {
    return applyBeforeEvent(prepared.event, this.#options.beforeEvent);
  }

  enqueueTransformed(
    prepared: PreparedEvent,
    event: CollectEventV2,
    attachments?: readonly ArtifactReferenceV2[],
  ): CommandResult {
    if (this.#closed) {
      return { status: "rejected", reason: "client_destroyed" };
    }
    try {
      const validated = parseCollectEvent({
        ...event,
        ...(attachments?.length ? { attachments } : {}),
      });
      if (
        !traceraEventCapabilityProfileSupports(
          this.#options.capabilityProfile,
          validated.type,
          validated.name,
        )
      ) {
        return { status: "rejected", reason: "invalid_input" };
      }
      const result = this.#queue.enqueue(validated, prepared.context);
      if (this.#queue.size >= this.#options.maxEvents) void this.flush();
      return result;
    } catch {
      return { status: "rejected", reason: "invalid_input" };
    }
  }

  enqueuePrepared(
    prepared: PreparedEvent,
  ): CommandResult {
    if (this.#closed) {
      return { status: "rejected", reason: "client_destroyed" };
    }
    const transformed = this.transformPrepared(prepared);
    if (!transformed.event) return transformed.result!;
    return this.enqueueTransformed(
      prepared,
      transformed.event,
    );
  }

  emit(
    candidate: EventCandidate,
    context?: RuntimeContextSnapshot,
  ): CommandResult {
    if (this.#closed) {
      return { status: "rejected", reason: "client_destroyed" };
    }
    try {
      return this.enqueuePrepared(
        this.prepare(candidate, context ?? this.captureContext()),
      );
    } catch {
      return { status: "rejected", reason: "invalid_input" };
    }
  }

  setSignal(
    name: string,
    payload: JsonObject,
    options: Readonly<{ repeat?: boolean }> = {},
  ): CommandResult {
    if (this.#closed) {
      return { status: "rejected", reason: "client_destroyed" };
    }
    try {
      if (!/^[a-z][a-z0-9-]*$/.test(name)) {
        return { status: "rejected", reason: "invalid_input" };
      }
      if (
        !this.#signals.has(name) &&
        this.#signals.size >= TRACERA_PROTOCOL_LIMITS.pluginCount
      ) {
        return { status: "rejected", reason: "invalid_input" };
      }
      if (
        options.repeat !== undefined &&
        typeof options.repeat !== "boolean"
      ) {
        return { status: "rejected", reason: "invalid_input" };
      }
      const parsed = deepFreeze(parseJsonObject(payload)) as JsonObject;
      const bytes = canonicalJsonBytes(parsed);
      if (bytes > TRACERA_PROTOCOL_LIMITS.pluginBytes) {
        return { status: "rejected", reason: "event_too_large" };
      }
      const otherBytes = [...this.#signals.entries()].reduce(
        (total, [currentName, current]) =>
          currentName === name
            ? total
            : total + canonicalJsonBytes(current.payload),
        0,
      );
      if (otherBytes + bytes > TRACERA_PROTOCOL_LIMITS.allPluginsBytes) {
        return { status: "rejected", reason: "event_too_large" };
      }
      const repeat = options.repeat ?? false;
      this.#signals.set(name, {
        payload: parsed,
        repeat,
        ...(repeat ? {} : { context: this.captureContext() }),
      });
      return { status: "accepted" };
    } catch {
      return { status: "rejected", reason: "invalid_input" };
    }
  }

  removeSignal(name: string): void {
    this.#signals.delete(name);
  }

  close(): void {
    this.#closed = true;
  }

  async flush(
    options: PipelineFlushOptions = {},
  ): Promise<void> {
    const budgetMs = Math.max(
      1,
      Math.min(15_000, options.budgetMs ?? 15_000),
    );
    this.#flushDeadline = Math.min(
      this.#flushDeadline,
      Date.now() + budgetMs,
    );
    this.#pendingFlushOptions = {
      ...(options.keepalive ? { keepalive: true } : {}),
      ...(options.maxBatchBytes !== undefined
        ? { maxBatchBytes: options.maxBatchBytes }
        : {}),
      ...(options.maxTotalBytes !== undefined
        ? { maxTotalBytes: options.maxTotalBytes }
        : {}),
    };
    this.#flushRequested = true;
    if (this.#flushPromise) return this.#flushPromise;
    this.#flushPromise = this.#drain().finally(() => {
      this.#flushPromise = null;
      this.#flushDeadline = Number.POSITIVE_INFINITY;
      this.#pendingFlushOptions = {};
    });
    return this.#flushPromise;
  }

  async #drain(): Promise<void> {
    while (this.#flushRequested && Date.now() < this.#flushDeadline) {
      this.#flushRequested = false;
      const cycleOptions = this.#pendingFlushOptions;
      this.#pendingFlushOptions = {};
      await this.#flushCycle(
        Math.max(1, this.#flushDeadline - Date.now()),
        cycleOptions,
      );
    }
    this.#flushRequested = false;
  }

  #snapshotSignals(): SignalSnapshot[] {
    const currentContext = this.captureContext();
    return [...this.#signals.entries()].map(([name, entry]) => ({
      name,
      entry,
      context: entry.repeat ? currentContext : entry.context!,
    }));
  }

  async #flushCycle(
    budgetMs: number,
    options: PipelineFlushOptions = {},
  ): Promise<void> {
    const keepalive = options.keepalive === true;
    const batchByteLimit = Math.max(
      1,
      Math.min(
        TRACERA_PROTOCOL_LIMITS.collectBytes,
        options.maxBatchBytes ?? TRACERA_PROTOCOL_LIMITS.collectBytes,
      ),
    );
    const totalByteLimit =
      options.maxTotalBytes !== undefined
        ? Math.max(1, options.maxTotalBytes)
        : Number.POSITIVE_INFINITY;
    let totalBytesSent = 0;
    let remainingEvents = this.#queue.size;
    const signals = keepalive ? [] : this.#snapshotSignals();
    const pendingSignals = new Set(signals);

    while (
      (remainingEvents > 0 || pendingSignals.size > 0) &&
      Date.now() < this.#flushDeadline &&
      totalBytesSent < totalByteLimit
    ) {
      const oldest = remainingEvents > 0 ? this.#queue.peek() : null;
      const signalContext = pendingSignals.values().next().value as
        | SignalSnapshot
        | undefined;
      const context = oldest?.context ?? signalContext?.context;
      if (!context) break;
      const matchingSignals = [...pendingSignals].filter(
        (signal) => signal.context.revision === context.revision,
      );
      const pluginSignals = matchingSignals.length
        ? Object.fromEntries(
            matchingSignals.map((signal) => [signal.name, signal.entry.payload]),
          )
        : undefined;
      const remainingTotalBudget = Number.isFinite(totalByteLimit)
        ? Math.max(0, totalByteLimit - totalBytesSent)
        : Number.POSITIVE_INFINITY;
      const effectiveBatchLimit = Math.min(
        batchByteLimit,
        remainingTotalBudget,
      );
      const events: CollectEventV2[] = [];
      const shiftedEntries: Array<
        Readonly<{ event: CollectEventV2; context: RuntimeContextSnapshot }>
      > = [];
      while (
        events.length < this.#options.maxEvents &&
        events.length < remainingEvents
      ) {
        const next = this.#queue.peek();
        if (!next || next.context.revision !== context.revision) break;
        const candidate: CollectRequestV2 = {
          schemaVersion: 2,
          meta: { ...context.meta, sentAt: Date.now() },
          events: [...events, next.event],
          ...(pluginSignals ? { pluginSignals } : {}),
          ...(this.#requestExtensions === undefined
            ? {}
            : { extensions: this.#requestExtensions }),
        };
        const candidateBytes = canonicalJsonBytes(candidate);
        if (candidateBytes > effectiveBatchLimit) {
          if (events.length > 0 || keepalive) break;
        }
        const shifted = this.#queue.shift();
        if (!shifted) break;
        events.push(shifted.event);
        shiftedEntries.push(shifted);
      }
      if (events.length === 0 && !pluginSignals) break;
      const request: CollectRequestV2 = {
        schemaVersion: 2,
        meta: { ...context.meta, sentAt: Date.now() },
        events,
        ...(pluginSignals ? { pluginSignals } : {}),
        ...(this.#requestExtensions === undefined
          ? {}
          : { extensions: this.#requestExtensions }),
      };
      const requestBytes = canonicalJsonBytes(request);
      if (keepalive && requestBytes > effectiveBatchLimit) {
        this.#queue.prepend(shiftedEntries);
        break;
      }
      const disposition = await sendCollect({
        request,
        transport: this.#options.transport,
        budgetMs: Math.max(
          1,
          Math.min(budgetMs, this.#flushDeadline - Date.now()),
        ),
        ...(this.#options.onReport ? { onReport: this.#options.onReport } : {}),
        ...(this.#options.onPluginControl
          ? { onPluginControl: this.#options.onPluginControl }
          : {}),
        ...(this.#options.onInvalidPluginControl
          ? { onInvalidPluginControl: this.#options.onInvalidPluginControl }
          : {}),
        ...(this.#options.pluginControlNames
          ? { pluginControlNames: this.#options.pluginControlNames() }
          : {}),
        ...(this.#options.onCollectionPolicy
          ? { onCollectionPolicy: this.#options.onCollectionPolicy }
          : {}),
        ...(this.#options.onInvalidCollectionPolicy
          ? {
              onInvalidCollectionPolicy:
                this.#options.onInvalidCollectionPolicy,
            }
          : {}),
        ...(this.#options.onDeliveryReceipt
          ? { onDeliveryReceipt: this.#options.onDeliveryReceipt }
          : {}),
        readControl: !keepalive && this.#options.shouldReadControl?.() === true,
        ...(keepalive ? { keepalive: true } : {}),
      });
      totalBytesSent += requestBytes;
      remainingEvents -= events.length;
      if (disposition) {
        for (const terminalId of disposition.terminalEventIds) {
          this.#unreceiptedAttempts.delete(terminalId);
        }
        if (disposition.unreceiptedEventIds.length > 0 && !this.#closed) {
          const unreceiptedSet = new Set(disposition.unreceiptedEventIds);
          const toPreserve = shiftedEntries.filter(({ event }) => {
            if (!unreceiptedSet.has(event.eventId)) return false;
            const attempts =
              (this.#unreceiptedAttempts.get(event.eventId) ?? 0) + 1;
            if (attempts > MAX_RECEIPT_REQUEUES_PER_EVENT) {
              this.#unreceiptedAttempts.delete(event.eventId);
              return false;
            }
            this.#unreceiptedAttempts.set(event.eventId, attempts);
            return true;
          });
          if (toPreserve.length > 0) {
            this.#queue.prepend(toPreserve);
          }
        }
      }
      for (const signal of matchingSignals) {
        pendingSignals.delete(signal);
        if (
          !signal.entry.repeat &&
          this.#signals.get(signal.name) === signal.entry
        ) {
          this.#signals.delete(signal.name);
        }
      }
    }
  }
}
