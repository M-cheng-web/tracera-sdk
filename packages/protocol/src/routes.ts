import type { SdkRoutes } from "./types/common";
import { IDENTIFIER, parsePortableHttpUrl, text } from "./validators/primitives";

function encodeSegment(value: string, field: string): string {
  return encodeURIComponent(text(value, field, 120, IDENTIFIER));
}

export function resolveSdkRoutes(input: string): SdkRoutes {
  if (typeof input !== "string" || input !== input.trim()) {
    throw new TypeError("serverUrl must be an absolute HTTP(S) URL without credentials, query, or hash");
  }
  const parsed = parsePortableHttpUrl(input);
  if (!parsed) {
    throw new TypeError("serverUrl must be an absolute HTTP(S) URL without credentials, query, or hash");
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname.includes("//")
  ) {
    throw new TypeError("serverUrl must be an absolute HTTP(S) URL without credentials, query, or hash");
  }
  const path =
    trimmedPath === "/api" || trimmedPath.endsWith("/api")
      ? trimmedPath
      : trimmedPath
        ? `${trimmedPath}/api`
        : "/api";
  const serverUrl = `${parsed.origin}${path}`;
  const append = (...segments: string[]) => `${serverUrl}/${segments.join("/")}`;
  const deploymentBase = path.slice(0, -4);
  const pageSpyClientUrl = `${parsed.origin}${deploymentBase}/tracera/pagespy-client/`.replace(/([^:]\/)\/+/, "$1");
  const roomJoinHttp = append("pagespy", "api", "v1", "ws", "room", "join");
  return Object.freeze({
    serverUrl,
    collectUrl: append("collect"),
    collectVerifyUrl: append("collect-verify"),
    beaconUrl: append("collect", "beacon"),
    artifactTicketUrl: append("artifacts", "upload-tickets"),
    artifactUploadUrl: (artifactId, ticketId) =>
      append(
        "artifacts",
        encodeSegment(artifactId, "artifactId"),
        "uploads",
        encodeSegment(ticketId, "ticketId"),
      ),
    artifactCompleteUrl: (artifactId, ticketId) =>
      append(
        "artifacts",
        encodeSegment(artifactId, "artifactId"),
        "uploads",
        encodeSegment(ticketId, "ticketId"),
        "complete",
      ),
    symbolTicketUrl: append("symbols", "upload-tickets"),
    symbolUploadUrl: (ticketId) =>
      append("symbols", "uploads", encodeSegment(ticketId, "ticketId")),
    symbolCompleteUrl: (ticketId) =>
      append(
        "symbols",
        "uploads",
        encodeSegment(ticketId, "ticketId"),
        "complete",
      ),
    pageSpyApiUrl: append("pagespy"),
    pageSpyRoomJoinUrl: roomJoinHttp.replace(/^http/, "ws"),
    pageSpyClientUrl,
  });
}
