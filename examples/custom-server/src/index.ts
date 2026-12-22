import {
  parseArtifactUploadTicketRequest,
  parseBeaconRequest,
  parseCollectRequest,
  resolveSdkRoutes,
  type JsonObject,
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

export function acceptCollect(
  input: unknown,
  pluginControls: Readonly<Record<string, JsonObject>> = {},
) {
  const report = parseCollectRequest(input);
  // Authentication is deliberately outside the public body parser. Tracera
  // uses x-tracera-access-key by default; a custom service may authenticate a
  // Bearer or company header supplied by resolveRequestHeaders instead.
  // A real implementation decides its own acceptance, ingest identity,
  // idempotency and storage policy. None of that state belongs in the SDK.
  void report;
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
