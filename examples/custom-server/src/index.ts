import {
  parseArtifactUploadTicketRequest,
  parseBeaconRequest,
  parseCollectRequestTolerant,
  resolveSdkRoutes,
  TRACERA_PROTOCOL_LIMITS,
  type JsonObject,
  type TolerantCollectRequestV2,
} from "@tracera/protocol";

function success<T>(status: number, result: T) {
  return {
    status,
    body: {
      success: true as const,
      message: "" as const,
      code: "SUCCESS" as const,
      result,
      timestamp: Date.now(),
      requestId: crypto.randomUUID(),
    },
  };
}

/** Maps to an HTTP status: 413 for oversized bodies, 415 for unknown encodings. */
export class CollectBodyError extends Error {
  constructor(readonly status: 400 | 413 | 415) {
    super(`COLLECT_BODY_${status}`);
  }
}

async function readBounded(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const reader = stream.getReader();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > TRACERA_PROTOCOL_LIMITS.collectBytes) {
      await reader.cancel().catch(() => undefined);
      throw new CollectBodyError(413);
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * Browser, Android and Apple SDKs gzip larger batches. The limit applies while
 * inflating, so a small compressed body cannot expand without bound.
 */
export async function readCollectBody(request: Request): Promise<unknown> {
  if (!request.body) throw new CollectBodyError(400);
  const encoding = request.headers.get("content-encoding")?.trim().toLowerCase() || "identity";
  if (encoding !== "gzip" && encoding !== "identity") throw new CollectBodyError(415);
  try {
    const body = request.body as ReadableStream<Uint8Array<ArrayBuffer>>;
    return JSON.parse(
      await readBounded(encoding === "gzip" ? body.pipeThrough(new DecompressionStream("gzip")) : body),
    ) as unknown;
  } catch (error) {
    throw error instanceof CollectBodyError ? error : new CollectBodyError(400);
  }
}

/**
 * Native SDKs delete an event only when the receipt names it. Create the receipt
 * after `report.events` are durably stored or recognized as duplicates.
 */
export function createDeliveryReceipt(
  report: TolerantCollectRequestV2,
  duplicateEventIds: ReadonlySet<string> = new Set(),
) {
  if (!report.delivery) return undefined;
  const eventIds = report.events.map((event) => event.eventId);
  const settled = new Set([
    ...eventIds,
    ...report.skippedUnsupportedEvents.map((event) => event.eventId),
  ]);
  const rejected = report.rejectedInvalidEvents
    .map((event) => event.eventId)
    // A repeated ID keeps the state of its first occurrence.
    .filter((eventId): eventId is string => eventId !== null && !settled.has(eventId));
  return {
    schemaVersion: 1 as const,
    batchId: report.delivery.batchId,
    acceptedEventIds: eventIds.filter((eventId) => !duplicateEventIds.has(eventId)),
    duplicateEventIds: eventIds.filter((eventId) => duplicateEventIds.has(eventId)),
    skippedUnsupportedEventIds: report.skippedUnsupportedEvents.map((event) => event.eventId),
    rejectedInvalidEventIds: [...new Set(rejected)],
  };
}

export function acceptCollect(
  input: unknown,
  pluginControls: Readonly<Record<string, JsonObject>> = {},
) {
  // One unknown or malformed event must not discard the rest of the batch.
  const report = parseCollectRequestTolerant(input);
  // Authentication is deliberately outside the public body parser. Tracera
  // uses x-tracera-access-key by default; a custom service may authenticate a
  // Bearer or company header supplied by resolveRequestHeaders instead.
  // A real implementation decides its own acceptance, ingest identity,
  // idempotency and storage policy. None of that state belongs in the SDK.
  const deliveryReceipt = createDeliveryReceipt(report);
  return success(202, {
    schemaVersion: 2 as const,
    collectionPolicy: {
      schemaVersion: 2 as const,
      revision: 1,
      expiresAt: Date.now() + 60_000,
      basePerformanceEnabled: true,
      networkEnabled: true,
      errorEnabled: true,
      behaviorCustomEnabled: true,
      detailSessionSampleRate: 1,
      ignoredPageUrlPrefixes: [],
      ignoredHttpUrlPrefixes: [],
    },
    pluginControls,
    ...(deliveryReceipt === undefined ? {} : { deliveryReceipt }),
  });
}

export function issueArtifactTicket(input: unknown, serverUrl: string) {
  const request = parseArtifactUploadTicketRequest(input);
  const ticketId = crypto.randomUUID();
  const ticketToken = crypto.randomUUID();
  const uploadUrl = resolveSdkRoutes(serverUrl).artifactUploadUrl(
    request.artifactId,
    ticketId,
  );
  // Persist a short-lived ticket bound to the authenticated project plus every
  // parsed request field before returning it. Never put the collection key in
  // the upload or complete request.
  return success(201, {
    status: "upload_required" as const,
    artifactId: request.artifactId,
    ticketId,
    ticketToken,
    uploadUrl,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
}

export function acceptArtifactUpload(
  input: Readonly<{
    ticketToken: string;
    actualSizeBytes: number;
    actualSha256: string;
    expectedSizeBytes: number;
    expectedSha256: string;
  }>,
) {
  if (!input.ticketToken) throw new Error("ARTIFACT_TICKET_REQUIRED");
  if (
    input.actualSizeBytes !== input.expectedSizeBytes ||
    input.actualSha256 !== input.expectedSha256
  ) {
    throw new Error("ARTIFACT_OBJECT_MISMATCH");
  }
  return success(200, { status: "uploaded" as const });
}

export function completeArtifact(
  input: Readonly<{
    artifactId: string;
    ticketToken: string;
    objectVerified: boolean;
  }>,
) {
  if (!input.ticketToken) throw new Error("ARTIFACT_TICKET_REQUIRED");
  if (!input.objectVerified) throw new Error("ARTIFACT_OBJECT_NOT_VERIFIED");
  // Commit project/session ownership atomically before allowing Collect to
  // reference this artifact from an error event attachment.
  return success(200, {
    status: "committed" as const,
    artifactId: input.artifactId,
  });
}

export function committedAttachment(artifactId: string) {
  return {
    type: "record_screen" as const,
    artifactId,
  };
}

export function acceptPageEnd(input: unknown): 204 {
  const request = parseBeaconRequest(input);
  // Authenticate request.accessKey or a bounded request.extensions value,
  // then remove authentication material before logging, queuing or persisting
  // the accepted page_end fact.
  void request.event;
  return 204;
}
