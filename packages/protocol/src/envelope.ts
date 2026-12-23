import {
  TRACERA_EVENT_CAPABILITY_PROFILE,
  type TraceraEventCapabilityProfile,
  traceraEventCapabilityProfileSupports,
} from "./event-catalog";
import {
  TRACERA_PROTOCOL_LIMITS,
  TRACERA_PROTOCOL_SCHEMA_VERSION,
  TRACERA_RUNTIME_PLATFORM,
  type RuntimePlatform,
} from "./limits";
import type {
  CollectionPolicyV2,
  DeliveryReceiptV2,
  DurableDeliveryV2,
  JsonErrorEnvelope,
  JsonObject,
  JsonSuccessEnvelope,
} from "./types/common";
import type {
  CollectEventForCapabilityProfile,
  CollectEventV2,
} from "./types/events";
import type {
  BeaconRequestV2,
  CollectRequestV2,
  ParsedCollectResponseV2,
  TolerantCollectRequestV2,
  TolerantRejectedEventV2,
  TolerantSkippedEventV2,
} from "./types/protocol";
import {
  EVENT_NAMES,
  type BuiltInEventType,
  parseCollectEvent,
} from "./validators/event";
import {
  parseCollectionPolicy,
  parseDurableDelivery,
  parseMeta,
  parsePluginMap,
  parseSubscribedPluginControlMap,
} from "./validators/meta";
import {
  ERROR_CODE,
  IDENTIFIER,
  ProtocolValidationError,
  canonicalJsonBytes,
  exact,
  fail,
  isPlainObject,
  object,
  parseEnvelopeBase,
  parseJsonObject,
  parseStructuredEventEnvelopeObject,
  safeInteger,
  text,
} from "./validators/primitives";

const CAPABILITY_RUNTIME_PLATFORMS: Readonly<
  Record<TraceraEventCapabilityProfile, readonly RuntimePlatform[]>
> = Object.freeze({
  [TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER]: ["web"] as const,
  [TRACERA_EVENT_CAPABILITY_PROFILE.UNIAPP]: [
    "web",
    "ios",
    "android",
    "wechat_miniapp",
  ] as const,
  [TRACERA_EVENT_CAPABILITY_PROFILE.WECHAT_MINIAPP]: [
    "wechat_miniapp",
  ] as const,
  [TRACERA_EVENT_CAPABILITY_PROFILE.WECHAT_MINIGAME]: [
    "wechat_minigame",
  ] as const,
  [TRACERA_EVENT_CAPABILITY_PROFILE.APPLE]: ["ios"] as const,
  [TRACERA_EVENT_CAPABILITY_PROFILE.ANDROID]: ["android"] as const,
});

export function parseCollectRequest(value: unknown): CollectRequestV2 {
  if (canonicalJsonBytes(value) > TRACERA_PROTOCOL_LIMITS.collectBytes) {
    fail("$body", "exceeds collect byte limit");
  }
  const input = object(value, "$body");
  exact(
    input,
    [
      "schemaVersion",
      "meta",
      "events",
      "pluginSignals",
      "extensions",
      "delivery",
    ],
    "$body",
  );
  if (input.schemaVersion !== TRACERA_PROTOCOL_SCHEMA_VERSION) {
    fail(
      "$body.schemaVersion",
      `must equal ${TRACERA_PROTOCOL_SCHEMA_VERSION}`,
    );
  }
  if (!Array.isArray(input.events)) fail("$body.events", "must be an array");
  if (input.events.length > TRACERA_PROTOCOL_LIMITS.eventCount) {
    fail("$body.events", "contains too many events");
  }
  const events = input.events.map((event, index) =>
    parseCollectEvent(event, `$body.events[${index}]`),
  );
  const ids = new Set(events.map((event) => event.eventId));
  if (ids.size !== events.length) fail("$body.events", "contains duplicate eventId");
  const pluginSignals =
    input.pluginSignals === undefined
      ? undefined
      : parsePluginMap(input.pluginSignals, "$body.pluginSignals", "throw").values;
  const extensions =
    input.extensions === undefined
      ? undefined
      : parseJsonObject(input.extensions, "$body.extensions");
  if (
    extensions !== undefined &&
    canonicalJsonBytes(extensions) > TRACERA_PROTOCOL_LIMITS.requestExtensionsBytes
  ) {
    fail("$body.extensions", "exceeds request extensions byte limit");
  }
  if (events.length === 0 && (!pluginSignals || Object.keys(pluginSignals).length === 0)) {
    fail("$body", "must contain events or pluginSignals");
  }
  const meta = parseMeta(input.meta, "$body.meta");
  const delivery =
    input.delivery === undefined
      ? undefined
      : parseDurableDelivery(
          input.delivery,
          events.map((event) => event.eventId),
          "$body.delivery",
        );
  if (delivery && !new Set(["ios", "android"]).has(meta.runtimePlatform)) {
    fail("$body.delivery", "is only supported by native runtimes");
  }
  const containsNativeFailure = events.some(
    (event) =>
      event.type === "error" &&
      new Set(["native_crash", "anr", "app_hang"]).has(event.name),
  );
  if (containsNativeFailure && !meta.build) {
    fail("$body.meta.build", "is required for native failure events");
  }
  return Object.freeze({
    schemaVersion: TRACERA_PROTOCOL_SCHEMA_VERSION,
    meta,
    events: Object.freeze(events),
    ...(pluginSignals === undefined ? {} : { pluginSignals }),
    ...(extensions === undefined ? {} : { extensions }),
    ...(delivery === undefined ? {} : { delivery }),
  });
}

/**
 * Tolerant Reader parser for 1.x forward-compatible server ingestion (/api/collect
 * and /api/collect-verify). Enforces payload size, JSON depth/key/string bounds,
 * schemaVersion and required envelope fields, while ignoring additive optional
 * fields and classifying each event independently so unknown future events or
 * single malformed events never fail the whole batch with 422.
 */
export function parseCollectRequestTolerant(
  value: unknown,
): TolerantCollectRequestV2 {
  if (canonicalJsonBytes(value) > TRACERA_PROTOCOL_LIMITS.collectBytes) {
    fail("$body", "exceeds collect byte limit");
  }
  const input = object(value, "$body");
  if (input.schemaVersion !== TRACERA_PROTOCOL_SCHEMA_VERSION) {
    fail(
      "$body.schemaVersion",
      `must equal ${TRACERA_PROTOCOL_SCHEMA_VERSION}`,
    );
  }
  if (!Array.isArray(input.events)) fail("$body.events", "must be an array");
  if (input.events.length > TRACERA_PROTOCOL_LIMITS.eventCount) {
    fail("$body.events", "contains too many events");
  }
  const meta = parseMeta(input.meta, "$body.meta", true);
  const pluginSignals =
    input.pluginSignals === undefined
      ? undefined
      : parsePluginMap(input.pluginSignals, "$body.pluginSignals", "skip").values;
  const extensions =
    input.extensions === undefined
      ? undefined
      : parseJsonObject(input.extensions, "$body.extensions");
  if (
    extensions !== undefined &&
    canonicalJsonBytes(extensions) > TRACERA_PROTOCOL_LIMITS.requestExtensionsBytes
  ) {
    fail("$body.extensions", "exceeds request extensions byte limit");
  }
  if (
    input.events.length === 0 &&
    (!pluginSignals || Object.keys(pluginSignals).length === 0)
  ) {
    fail("$body", "must contain events or pluginSignals");
  }

  const events: CollectEventV2[] = [];
  const skippedUnsupportedEvents: TolerantSkippedEventV2[] = [];
  const rejectedInvalidEvents: TolerantRejectedEventV2[] = [];
  const seenEventIds = new Set<string>();
  const rawOrderIds: string[] = [];

  for (let index = 0; index < input.events.length; index += 1) {
    const rawEvent = input.events[index];
    const field = `$body.events[${index}]`;
    let candidateEventId: string | null = null;
    if (isPlainObject(rawEvent) && typeof rawEvent.eventId === "string") {
      try {
        candidateEventId = text(rawEvent.eventId, `${field}.eventId`, 120, IDENTIFIER);
      } catch {
        candidateEventId = null;
      }
    }
    if (candidateEventId !== null) {
      if (seenEventIds.has(candidateEventId)) {
        rejectedInvalidEvents.push(
          Object.freeze({
            index,
            eventId: candidateEventId,
            field: `${field}.eventId`,
            code: "DUPLICATE_EVENT_ID",
            message: "duplicate eventId within batch",
          }),
        );
        continue;
      }
      seenEventIds.add(candidateEventId);
      rawOrderIds.push(candidateEventId);
    }

    // Pre-projection resource/bounds check on the raw event object
    if (!isPlainObject(rawEvent)) {
      rejectedInvalidEvents.push(
        Object.freeze({
          index,
          eventId: candidateEventId,
          field,
          code: "INVALID_EVENT",
          message: "must be a plain object",
        }),
      );
      continue;
    }
    try {
      if (canonicalJsonBytes(rawEvent) > TRACERA_PROTOCOL_LIMITS.eventBytes) {
        fail(field, "exceeds event byte limit");
      }
      parseStructuredEventEnvelopeObject(rawEvent, field);
    } catch (error) {
      const issue =
        error instanceof ProtocolValidationError ? error.issues[0] : undefined;
      rejectedInvalidEvents.push(
        Object.freeze({
          index,
          eventId: candidateEventId,
          field: issue?.field ?? field,
          code: "EVENT_BOUNDS_EXCEEDED",
          message: issue?.message ?? "exceeds event bounds",
        }),
      );
      continue;
    }

    // Classify unknown 1.x built-in event type/name as skippedUnsupported (never custom/*)
    const rawType = typeof rawEvent.type === "string" ? rawEvent.type : "";
    const rawName = typeof rawEvent.name === "string" ? rawEvent.name : "";
    const isKnownType = new Set([
      "lifecycle",
      "view",
      "interaction",
      "network",
      "performance",
      "error",
      "custom",
    ]).has(rawType);
    if (
      candidateEventId !== null &&
      rawType.length > 0 &&
      rawName.length > 0 &&
      rawType !== "custom" &&
      (!isKnownType || !EVENT_NAMES[rawType as BuiltInEventType].has(rawName))
    ) {
      try {
        text(rawType, `${field}.type`, 32, IDENTIFIER);
        text(rawName, `${field}.name`, 120, IDENTIFIER);
        safeInteger(rawEvent.timestamp, `${field}.timestamp`, 1);
        skippedUnsupportedEvents.push(
          Object.freeze({
            index,
            eventId: candidateEventId,
            type: rawType,
            name: rawName,
          }),
        );
        continue;
      } catch {
        // Fall through to normal validation failure below.
      }
    }

    try {
      const parsedEvent = parseCollectEvent(rawEvent, field, { tolerant: true });
      if (
        parsedEvent.type === "error" &&
        new Set(["native_crash", "anr", "app_hang"]).has(parsedEvent.name) &&
        !meta.build
      ) {
        fail("$body.meta.build", "is required for native failure events");
      }
      events.push(parsedEvent);
    } catch (error) {
      const issue =
        error instanceof ProtocolValidationError ? error.issues[0] : undefined;
      rejectedInvalidEvents.push(
        Object.freeze({
          index,
          eventId: candidateEventId,
          field: issue?.field ?? field,
          code: "INVALID_EVENT",
          message: issue?.message ?? "invalid event payload",
        }),
      );
    }
  }

  let delivery: DurableDeliveryV2 | undefined;
  if (input.delivery !== undefined) {
    if (!new Set(["ios", "android"]).has(meta.runtimePlatform)) {
      fail("$body.delivery", "is only supported by native runtimes");
    }
    const delInput = object(input.delivery, "$body.delivery");
    if (delInput.schemaVersion !== 1) fail("$body.delivery.schemaVersion", "must equal 1");
    if (!Array.isArray(delInput.eventIds)) fail("$body.delivery.eventIds", "must be an array");
    if (
      delInput.eventIds.length === 0 ||
      delInput.eventIds.length > TRACERA_PROTOCOL_LIMITS.deliveryReceiptEventCount
    ) {
      fail("$body.delivery.eventIds", "contains an invalid number of event IDs");
    }
    const parsedIds = delInput.eventIds.map((entry, idx) =>
      text(entry, `$body.delivery.eventIds[${idx}]`, 120, IDENTIFIER),
    );
    if (
      parsedIds.length !== rawOrderIds.length ||
      parsedIds.some((id, idx) => id !== rawOrderIds[idx])
    ) {
      fail("$body.delivery.eventIds", "must exactly match events in request order");
    }
    delivery = Object.freeze({
      schemaVersion: 1,
      batchId: text(delInput.batchId, "$body.delivery.batchId", 120, IDENTIFIER),
      eventIds: Object.freeze(parsedIds),
    });
  }

  return Object.freeze({
    schemaVersion: TRACERA_PROTOCOL_SCHEMA_VERSION,
    meta,
    events: Object.freeze(events),
    skippedUnsupportedEvents: Object.freeze(skippedUnsupportedEvents),
    rejectedInvalidEvents: Object.freeze(rejectedInvalidEvents),
    ...(pluginSignals === undefined ? {} : { pluginSignals }),
    ...(extensions === undefined ? {} : { extensions }),
    ...(delivery === undefined ? {} : { delivery }),
  });
}

export function assertCollectRequestCapabilityProfile<
  TProfile extends TraceraEventCapabilityProfile,
>(
  request: CollectRequestV2,
  profile: TProfile,
): CollectRequestV2 &
  Readonly<{ events: readonly CollectEventForCapabilityProfile<TProfile>[] }> {
  if (!CAPABILITY_RUNTIME_PLATFORMS[profile].includes(request.meta.runtimePlatform)) {
    fail(
      "$body.meta.runtimePlatform",
      `is not supported by event capability profile ${profile}`,
    );
  }
  request.events.forEach((event, index) => {
    if (!traceraEventCapabilityProfileSupports(profile, event.type, event.name)) {
      fail(
        `$body.events[${index}]`,
        `${event.type}/${event.name} is not supported by event capability profile ${profile}`,
      );
    }
  });
  return request as CollectRequestV2 &
    Readonly<{
      events: readonly CollectEventForCapabilityProfile<TProfile>[];
    }>;
}

export function parseCollectRequestForCapabilityProfile<
  TProfile extends TraceraEventCapabilityProfile,
>(
  value: unknown,
  profile: TProfile,
): CollectRequestV2 &
  Readonly<{ events: readonly CollectEventForCapabilityProfile<TProfile>[] }> {
  return assertCollectRequestCapabilityProfile(parseCollectRequest(value), profile);
}

export function parseBeaconRequest(value: unknown): BeaconRequestV2 {
  if (canonicalJsonBytes(value) > TRACERA_PROTOCOL_LIMITS.beaconBytes) {
    fail("$body", "exceeds beacon byte limit");
  }
  const input = object(value, "$body");
  exact(
    input,
    ["schemaVersion", "accessKey", "extensions", "meta", "event"],
    "$body",
    true,
  );
  if (input.schemaVersion !== TRACERA_PROTOCOL_SCHEMA_VERSION) {
    fail(
      "$body.schemaVersion",
      `must equal ${TRACERA_PROTOCOL_SCHEMA_VERSION}`,
    );
  }
  const event = parseCollectEvent(input.event, "$body.event", { tolerant: true });
  if (
    event.type !== "view" ||
    event.name !== "page_end" ||
    ("attachments" in event && event.attachments !== undefined)
  ) {
    fail("$body.event", "must be one attachment-free view/page_end event");
  }
  const meta = parseMeta(input.meta, "$body.meta", true);
  if (meta.runtimePlatform !== TRACERA_RUNTIME_PLATFORM.WEB) {
    fail("$body.meta.runtimePlatform", "must equal web");
  }
  const extensions =
    input.extensions === undefined
      ? undefined
      : parseJsonObject(input.extensions, "$body.extensions");
  if (
    extensions !== undefined &&
    canonicalJsonBytes(extensions) > TRACERA_PROTOCOL_LIMITS.beaconExtensionsBytes
  ) {
    fail("$body.extensions", "exceeds beacon extensions byte limit");
  }
  return Object.freeze({
    schemaVersion: TRACERA_PROTOCOL_SCHEMA_VERSION,
    ...(input.accessKey === undefined
      ? {}
      : {
          accessKey: text(
            input.accessKey,
            "$body.accessKey",
            TRACERA_PROTOCOL_LIMITS.accessKeyCharacters,
          ),
        }),
    ...(extensions === undefined ? {} : { extensions }),
    meta,
    event: event as BeaconRequestV2["event"],
  });
}

function parseReceiptEventIdList(
  value: unknown,
  field: string,
  seenAcrossSets: Set<string>,
  expected?: Readonly<{ batchId: string; eventIds: readonly string[] }>,
): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length > TRACERA_PROTOCOL_LIMITS.deliveryReceiptEventCount
  ) {
    fail(field, "contains too many event IDs");
  }
  const ids = value.map((candidate, index) =>
    text(candidate, `${field}[${index}]`, 120, IDENTIFIER),
  );
  if (new Set(ids).size !== ids.length) {
    fail(field, "must not contain duplicates");
  }
  for (const eventId of ids) {
    if (seenAcrossSets.has(eventId)) {
      fail(field, "must be mutually exclusive across deliveryReceipt ID sets");
    }
    if (expected && !expected.eventIds.includes(eventId)) {
      fail(field, "contains an event not present in request");
    }
    seenAcrossSets.add(eventId);
  }
  return Object.freeze(ids);
}

function parseDeliveryReceipt(
  value: unknown,
  field: string,
  expected?: Readonly<{
    batchId: string;
    eventIds: readonly string[];
  }>,
): DeliveryReceiptV2 {
  const input = object(value, field);
  // Tolerant Reader: accept 4-way receipt arrays plus future additive fields.
  exact(
    input,
    [
      "schemaVersion",
      "batchId",
      "acceptedEventIds",
      "duplicateEventIds",
      "skippedUnsupportedEventIds",
      "rejectedInvalidEventIds",
    ],
    field,
    true,
  );
  if (input.schemaVersion !== 1) fail(`${field}.schemaVersion`, "must equal 1");
  const batchId = text(input.batchId, `${field}.batchId`, 120, IDENTIFIER);
  if (expected && batchId !== expected.batchId) {
    fail(`${field}.batchId`, "does not match request");
  }
  const seenAcrossSets = new Set<string>();
  const acceptedEventIds = parseReceiptEventIdList(
    input.acceptedEventIds,
    `${field}.acceptedEventIds`,
    seenAcrossSets,
    expected,
  );
  const duplicateEventIds =
    input.duplicateEventIds === undefined
      ? undefined
      : parseReceiptEventIdList(
          input.duplicateEventIds,
          `${field}.duplicateEventIds`,
          seenAcrossSets,
          expected,
        );
  const skippedUnsupportedEventIds =
    input.skippedUnsupportedEventIds === undefined
      ? undefined
      : parseReceiptEventIdList(
          input.skippedUnsupportedEventIds,
          `${field}.skippedUnsupportedEventIds`,
          seenAcrossSets,
          expected,
        );
  const rejectedInvalidEventIds =
    input.rejectedInvalidEventIds === undefined
      ? undefined
      : parseReceiptEventIdList(
          input.rejectedInvalidEventIds,
          `${field}.rejectedInvalidEventIds`,
          seenAcrossSets,
          expected,
        );
  if (seenAcrossSets.size > TRACERA_PROTOCOL_LIMITS.deliveryReceiptEventCount) {
    fail(field, "exceeds total delivery receipt event limit");
  }
  return Object.freeze({
    schemaVersion: 1,
    batchId,
    acceptedEventIds,
    ...(duplicateEventIds === undefined ? {} : { duplicateEventIds }),
    ...(skippedUnsupportedEventIds === undefined
      ? {}
      : { skippedUnsupportedEventIds }),
    ...(rejectedInvalidEventIds === undefined
      ? {}
      : { rejectedInvalidEventIds }),
  });
}

/**
 * Delivery, collection policy and plugin control are independent facts. An
 * invalid policy or control is reported to the caller but never voids the receipt.
 */
export function parseCollectControlEnvelope(
  value: unknown,
  responseRequestId?: string,
  subscribedPluginNames: readonly string[] = [],
): {
  envelope: JsonSuccessEnvelope<ParsedCollectResponseV2>;
  /** `null` when the response carried no valid policy; keep the previous one. */
  collectionPolicy: CollectionPolicyV2 | null;
  pluginControls: Readonly<Record<string, JsonObject>>;
  invalidPluginControls: readonly string[];
  deliveryReceipt?: DeliveryReceiptV2;
} {
  if (canonicalJsonBytes(value) > TRACERA_PROTOCOL_LIMITS.controlResponseBytes) {
    fail("$response", "exceeds control response byte limit");
  }
  const input = object(value, "$response");
  parseEnvelopeBase(input, true, true);
  if (input.message !== "" || input.code !== "SUCCESS") {
    fail("$response", "is not a success envelope");
  }
  // A gateway may rewrite x-request-id. Receipts identify their own events, but
  // policy and control must provably belong to this response.
  const correlated =
    responseRequestId === undefined || input.requestId === responseRequestId;
  const result = object(input.result, "$response.result");
  // Tolerant Reader: ignore additive optional fields from newer 1.x servers.
  exact(
    result,
    [
      "schemaVersion",
      "collectionPolicy",
      "pluginControls",
      "deliveryReceipt",
    ],
    "$response.result",
    true,
  );
  if (result.schemaVersion !== 2) fail("$response.result.schemaVersion", "must equal 2");
  let collectionPolicy: CollectionPolicyV2 | null = null;
  if (correlated) {
    try {
      collectionPolicy = parseCollectionPolicy(
        result.collectionPolicy,
        "$response.result.collectionPolicy",
      );
    } catch {
      // Reported as null; the previous valid policy stays in effect.
    }
  }
  let plugins: ReturnType<typeof parsePluginMap> = {
    values: Object.freeze({}),
    invalid: Object.freeze(["*"]),
  };
  try {
    if (correlated) {
      plugins = parseSubscribedPluginControlMap(
        result.pluginControls,
        "$response.result.pluginControls",
        subscribedPluginNames,
      );
    }
  } catch {
    // Plugin controls are optional and fail closed. They never determine
    // whether the telemetry send attempt happened or was accepted.
  }
  const parsedResult: ParsedCollectResponseV2 = Object.freeze({
    schemaVersion: 2,
    collectionPolicy,
    pluginControls: plugins.values,
    ...(result.deliveryReceipt === undefined
      ? {}
      : {
          deliveryReceipt: parseDeliveryReceipt(
            result.deliveryReceipt,
            "$response.result.deliveryReceipt",
          ),
        }),
  });
  const envelope = Object.freeze({
    success: true as const,
    message: "" as const,
    code: "SUCCESS" as const,
    result: parsedResult,
    timestamp: Number(input.timestamp),
    requestId: String(input.requestId),
  });
  return {
    envelope,
    collectionPolicy,
    pluginControls: plugins.values,
    invalidPluginControls: plugins.invalid,
    ...(parsedResult.deliveryReceipt === undefined
      ? {}
      : { deliveryReceipt: parsedResult.deliveryReceipt }),
  };
}

export function parseDurableCollectSuccessEnvelope(
  value: unknown,
  expectedBatchId: string,
  expectedEventIds: readonly string[],
  responseRequestId?: string,
): JsonSuccessEnvelope<
  ParsedCollectResponseV2 & Readonly<{ deliveryReceipt: DeliveryReceiptV2 }>
> {
  const parsed = parseCollectControlEnvelope(value, responseRequestId);
  const result = object(
    (value as { result?: unknown }).result,
    "$response.result",
  );
  if (result.deliveryReceipt === undefined) {
    fail("$response.result.deliveryReceipt", "is required for durable delivery");
  }
  const deliveryReceipt = parseDeliveryReceipt(
    result.deliveryReceipt,
    "$response.result.deliveryReceipt",
    { batchId: expectedBatchId, eventIds: expectedEventIds },
  );
  return Object.freeze({
    ...parsed.envelope,
    result: Object.freeze({
      ...parsed.envelope.result,
      deliveryReceipt,
    }),
  });
}

export function parseErrorEnvelope(value: unknown): JsonErrorEnvelope {
  const input = object(value, "$response");
  parseEnvelopeBase(input, false, false, ["issues"]);
  const code = text(input.code, "$response.code", 100, ERROR_CODE);
  if (code === "SUCCESS") fail("$response.code", "must be an error code");
  if (input.result !== null) fail("$response.result", "must be null");
  let issues: readonly { field: string; message: string }[] | undefined;
  if (input.issues !== undefined) {
    if (!Array.isArray(input.issues) || input.issues.length > 100) {
      fail("$response.issues", "must be a bounded array");
    }
    issues = Object.freeze(
      input.issues.map((entry, index) => {
        const issue = object(entry, `$response.issues[${index}]`);
        exact(issue, ["field", "message"], `$response.issues[${index}]`);
        return Object.freeze({
          field: text(issue.field, `$response.issues[${index}].field`, 200),
          message: text(
            issue.message,
            `$response.issues[${index}].message`,
            TRACERA_PROTOCOL_LIMITS.messageCharacters,
          ),
        });
      }),
    );
  }
  return Object.freeze({
    success: false,
    message: text(
      input.message,
      "$response.message",
      TRACERA_PROTOCOL_LIMITS.messageCharacters,
    ),
    code,
    result: null,
    timestamp: Number(input.timestamp),
    requestId: String(input.requestId),
    ...(issues !== undefined ? { issues } : {}),
  });
}
