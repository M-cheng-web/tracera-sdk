import {
  randomId,
  resolveFinalRequestHeaders,
  withTimeout,
  type ResolveRequestHeaders,
} from "@tracera/internal-core";
import {
  parseArtifactCompleteSuccessEnvelope,
  parseArtifactUploadSuccessEnvelope,
  parseArtifactUploadTicketSuccessEnvelope,
  sanitizeUrl,
  type ArtifactReferenceV2,
  type resolveSdkRoutes,
} from "@tracera/protocol";
import { safeJsonResponse, sha256Hex } from "../platform/response";

type SdkRoutes = ReturnType<typeof resolveSdkRoutes>;

export async function uploadRecordScreenArtifact(options: Readonly<{
  content: Uint8Array;
  contentType:
    | "application/json"
    | "application/gzip"
    | "application/x-ndjson";
  sessionId: string;
  fetch: typeof fetch;
  routes: SdkRoutes;
  accessKey?: string | undefined;
  resolveRequestHeaders?: ResolveRequestHeaders | undefined;
  diagnostic?: ((code: string, message?: string) => void) | undefined;
  signal?: AbortSignal | undefined;
}>): Promise<ArtifactReferenceV2 | null> {
  if (
    options.content.byteLength < 1 ||
    options.content.byteLength > 4 * 1024 * 1024
  ) {
    return null;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  const { signal } = controller;
  if (options.signal?.aborted) return null;
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    return await withTimeout(async (timeoutSignal) => {
      timeoutSignal.addEventListener("abort", abort, { once: true });
      const artifactId = randomId("artifact");
      const sha256 = await sha256Hex(options.content);
      const ticketHeaders = resolveFinalRequestHeaders({
        kind: "artifact_ticket",
        url: options.routes.artifactTicketUrl,
        method: "POST",
        defaultHeaders: {
          "content-type": "application/json",
          ...(options.accessKey
            ? { "x-tracera-access-key": options.accessKey }
            : {}),
        },
        hook: options.resolveRequestHeaders,
        diagnostic: options.diagnostic,
      });
      if (!ticketHeaders) return null;
      const ticketResponse = await options.fetch(
        options.routes.artifactTicketUrl,
        {
          method: "POST",
          headers: ticketHeaders,
          body: JSON.stringify({
            schemaVersion: 2,
            artifactId,
            artifactType: "record_screen",
            sessionId: options.sessionId,
            contentType: options.contentType,
            sizeBytes: options.content.byteLength,
            sha256,
          }),
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          signal,
        },
      );
      if (!ticketResponse.ok) return null;
      const ticket = parseArtifactUploadTicketSuccessEnvelope(
        await safeJsonResponse(ticketResponse),
        artifactId,
        ticketResponse.headers.get("x-request-id") ?? undefined,
      ).result;
      if (ticket.status === "committed") {
        return { type: "record_screen" as const, artifactId };
      }
      const uploadUrl = options.routes.artifactUploadUrl(
        artifactId,
        ticket.ticketId,
      );
      if (sanitizeUrl(ticket.uploadUrl) !== sanitizeUrl(uploadUrl)) return null;
      const uploadHeaders = resolveFinalRequestHeaders({
        kind: "artifact_upload",
        url: uploadUrl,
        method: "PUT",
        defaultHeaders: {
          "content-type": options.contentType,
          "x-tracera-artifact-ticket": ticket.ticketToken,
        },
        hook: options.resolveRequestHeaders,
        diagnostic: options.diagnostic,
      });
      if (!uploadHeaders) return null;
      const uploadResponse = await options.fetch(uploadUrl, {
        method: "PUT",
        headers: uploadHeaders,
        body: new Uint8Array(options.content),
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal,
      });
      if (!uploadResponse.ok) return null;
      parseArtifactUploadSuccessEnvelope(
        await safeJsonResponse(uploadResponse),
        uploadResponse.headers.get("x-request-id") ?? undefined,
      );
      const completeUrl = options.routes.artifactCompleteUrl(
        artifactId,
        ticket.ticketId,
      );
      const completeHeaders = resolveFinalRequestHeaders({
        kind: "artifact_complete",
        url: completeUrl,
        method: "POST",
        defaultHeaders: {
          "x-tracera-artifact-ticket": ticket.ticketToken,
        },
        hook: options.resolveRequestHeaders,
        diagnostic: options.diagnostic,
      });
      if (!completeHeaders) return null;
      const completeResponse = await options.fetch(
        completeUrl,
        {
          method: "POST",
          headers: completeHeaders,
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          signal,
        },
      );
      if (!completeResponse.ok) return null;
      parseArtifactCompleteSuccessEnvelope(
        await safeJsonResponse(completeResponse),
        artifactId,
        completeResponse.headers.get("x-request-id") ?? undefined,
      );
      return { type: "record_screen" as const, artifactId };
    }, 5_000);
  } catch {
    return null;
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}
