import {
  TRACERA_PROTOCOL_LIMITS,
  canonicalJsonBytes,
  parseCollectEvent,
  type CollectEventV2,
  type DeliveryReceiptV2,
} from "@tracera/protocol";
import type {
  BeforeEvent,
  CommandResult,
  DeliveryReceiptDisposition,
  RuntimeContextSnapshot,
} from "./types";
import { deepFreeze, safeClone, saturatingIncrement } from "./utils";

export const MAX_QUEUE_BYTES = 2 * 1024 * 1024;
export const MAX_QUEUE_EVENTS = TRACERA_PROTOCOL_LIMITS.eventCount;

export function reconcileDeliveryReceipt(
  sentEventIds: readonly string[],
  receipt: DeliveryReceiptV2,
): DeliveryReceiptDisposition {
  const acceptedEventIds = Object.freeze([...receipt.acceptedEventIds]);
  const duplicateEventIds = Object.freeze([...(receipt.duplicateEventIds ?? [])]);
  const skippedUnsupportedEventIds = Object.freeze([
    ...(receipt.skippedUnsupportedEventIds ?? []),
  ]);
  const rejectedInvalidEventIds = Object.freeze([
    ...(receipt.rejectedInvalidEventIds ?? []),
  ]);
  const terminalEventIds = new Set<string>([
    ...acceptedEventIds,
    ...duplicateEventIds,
    ...skippedUnsupportedEventIds,
    ...rejectedInvalidEventIds,
  ]);
  const unreceiptedEventIds = Object.freeze(
    sentEventIds.filter((id) => !terminalEventIds.has(id)),
  );
  return Object.freeze({
    batchId: receipt.batchId,
    acceptedEventIds,
    duplicateEventIds,
    skippedUnsupportedEventIds,
    rejectedInvalidEventIds,
    terminalEventIds,
    unreceiptedEventIds,
  });
}

function eventTooLarge(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message === "TRACERA_PROTOCOL_VALIDATION_FAILED" &&
    "issues" in error &&
    Array.isArray(error.issues) &&
    error.issues.some(
      (issue) =>
        issue &&
        typeof issue === "object" &&
        "message" in issue &&
        issue.message === "exceeds event byte limit",
    )
  );
}

export function applyBeforeEvent(
  candidate: unknown,
  beforeEvent?: BeforeEvent,
): Readonly<{ event?: CollectEventV2; result?: CommandResult }> {
  let event: CollectEventV2;
  try {
    event = parseCollectEvent(candidate);
  } catch (error) {
    return {
      result: {
        status: "rejected",
        reason: eventTooLarge(error) ? "event_too_large" : "invalid_input",
      },
    };
  }
  if (beforeEvent) {
    try {
      const cloned = safeClone(event);
      const transformed = beforeEvent(deepFreeze(cloned));
      if (transformed === null) {
        return { result: { status: "dropped", reason: "hook_dropped" } };
      }
      const originalEventId = event.eventId;
      const originalTimestamp = event.timestamp;
      const originalViewId = event.viewId;
      const originalType = event.type;
      const originalName = event.name;
      const originalPageUrl = event.pageUrl;
      const originalRoute = event.route;
      const originalPageIdentity = event.pageIdentity;
      const originalAttachments = JSON.stringify(
        "attachments" in event ? event.attachments ?? [] : [],
      );
      event = parseCollectEvent(transformed);
      if (
        event.eventId !== originalEventId ||
        event.timestamp !== originalTimestamp ||
        event.viewId !== originalViewId ||
        event.type !== originalType ||
        event.name !== originalName ||
        event.pageUrl !== originalPageUrl ||
        event.route !== originalRoute ||
        event.pageIdentity?.key !== originalPageIdentity?.key ||
        event.pageIdentity?.name !== originalPageIdentity?.name ||
        JSON.stringify("attachments" in event ? event.attachments ?? [] : []) !==
          originalAttachments
      ) {
        return { result: { status: "dropped", reason: "hook_failed" } };
      }
    } catch {
      return { result: { status: "dropped", reason: "hook_failed" } };
    }
  }
  return { event: deepFreeze(event) as CollectEventV2 };
}

type Segment = {
  context: RuntimeContextSnapshot;
  events: CollectEventV2[];
  bytes: number;
};

export class SegmentedEventQueue {
  readonly #segments: Segment[] = [];
  #size = 0;
  #bytes = 0;
  #dropped = 0;

  get size(): number {
    return this.#size;
  }

  get bytes(): number {
    return this.#bytes;
  }

  get dropped(): number {
    return this.#dropped;
  }

  enqueue(event: CollectEventV2, context: RuntimeContextSnapshot): CommandResult {
    const bytes = canonicalJsonBytes(event);
    if (bytes > TRACERA_PROTOCOL_LIMITS.eventBytes) {
      return { status: "rejected", reason: "event_too_large" };
    }
    while (
      this.#size > 0 &&
      (this.#size >= MAX_QUEUE_EVENTS || this.#bytes + bytes > MAX_QUEUE_BYTES)
    ) {
      this.shift();
      this.#dropped = saturatingIncrement(this.#dropped);
    }
    if (
      this.#size >= MAX_QUEUE_EVENTS ||
      this.#bytes + bytes > MAX_QUEUE_BYTES
    ) {
      this.#dropped = saturatingIncrement(this.#dropped);
      return { status: "dropped", reason: "queue_overflow" };
    }
    let segment = this.#segments[this.#segments.length - 1];
    if (!segment || segment.context.revision !== context.revision) {
      segment = { context, events: [], bytes: 0 };
      this.#segments.push(segment);
    }
    segment.events.push(event);
    segment.bytes += bytes;
    this.#size += 1;
    this.#bytes += bytes;
    return { status: "accepted", eventId: event.eventId };
  }

  peek(): Readonly<{
    event: CollectEventV2;
    context: RuntimeContextSnapshot;
  }> | null {
    const segment = this.#segments[0];
    const event = segment?.events[0];
    return segment && event ? { event, context: segment.context } : null;
  }

  shift(): Readonly<{
    event: CollectEventV2;
    context: RuntimeContextSnapshot;
  }> | null {
    const segment = this.#segments[0];
    const event = segment?.events.shift();
    if (!segment || !event) return null;
    const bytes = canonicalJsonBytes(event);
    segment.bytes -= bytes;
    this.#size -= 1;
    this.#bytes -= bytes;
    if (segment.events.length === 0) this.#segments.shift();
    return { event, context: segment.context };
  }

  prepend(
    entries: readonly Readonly<{
      event: CollectEventV2;
      context: RuntimeContextSnapshot;
    }>[],
  ): void {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!;
      const bytes = canonicalJsonBytes(entry.event);
      if (
        bytes > TRACERA_PROTOCOL_LIMITS.eventBytes ||
        this.#size >= MAX_QUEUE_EVENTS ||
        this.#bytes + bytes > MAX_QUEUE_BYTES
      ) {
        this.#dropped = saturatingIncrement(this.#dropped);
        continue;
      }
      const first = this.#segments[0];
      if (first && first.context.revision === entry.context.revision) {
        first.events.unshift(entry.event);
        first.bytes += bytes;
      } else {
        this.#segments.unshift({
          context: entry.context,
          events: [entry.event],
          bytes,
        });
      }
      this.#size += 1;
      this.#bytes += bytes;
    }
  }

  clear(): void {
    this.#segments.splice(0);
    this.#size = 0;
    this.#bytes = 0;
  }
}
