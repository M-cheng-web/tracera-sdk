import {
  TRACERA_DEBUG_ARTIFACT_TYPE,
  TRACERA_PROTOCOL_LIMITS,
  type DebugArtifactType,
} from "../limits";
import type { JsonSuccessEnvelope } from "../types/common";
import type {
  ArtifactCompleteResponseV2,
  ArtifactUploadResponseV2,
  ArtifactUploadTicketRequestV2,
  ArtifactUploadTicketResponseV2,
  DebugArtifactManifestV2,
  PageSpyControlV2,
  PageSpySignalV2,
} from "../types/protocol";
import {
  IDENTIFIER,
  exact,
  fail,
  isoDate,
  object,
  parseSuccessResult,
  parseUrl,
  parseWebSocketUrl,
  safeInteger,
  text,
} from "./primitives";

export function parsePageSpySignal(value: unknown): PageSpySignalV2 {
  const input = object(value, "$signal");
  if (input.action === "presence") {
    exact(input, ["schemaVersion", "action"], "$signal");
    if (input.schemaVersion !== 2) fail("$signal.schemaVersion", "must equal 2");
    return Object.freeze({ schemaVersion: 2, action: "presence" });
  }
  exact(input, ["schemaVersion", "action", "signalId", "roomAddress"], "$signal");
  if (input.schemaVersion !== 2 || input.action !== "activate") {
    fail("$signal", "is invalid");
  }
  return Object.freeze({
    schemaVersion: 2,
    action: "activate",
    signalId: text(input.signalId, "$signal.signalId", 120, IDENTIFIER),
    roomAddress: text(input.roomAddress, "$signal.roomAddress", 120, IDENTIFIER),
  });
}

export function parsePageSpyControl(value: unknown): PageSpyControlV2 {
  const input = object(value, "$control");
  if (input.schemaVersion !== 2) fail("$control.schemaVersion", "must equal 2");
  if (
    input.state === "idle" ||
    input.state === "unavailable" ||
    input.state === "access_revoked"
  ) {
    exact(input, ["schemaVersion", "state"], "$control", true);
    return Object.freeze({ schemaVersion: 2, state: input.state });
  }
  if (input.state !== "ready") fail("$control.state", "is invalid");
  const activated = input.activationSignalId !== undefined;
  exact(
    input,
    activated
      ? [
          "schemaVersion",
          "state",
          "activationSignalId",
          "roomAddress",
          "roomName",
          "expiresAt",
          "clientUrl",
          "ticket",
          "ticketExpiresAt",
          "roomJoinUrl",
          "apiBase",
          "roomProject",
        ]
      : [
          "schemaVersion",
          "state",
          "roomAddress",
          "roomName",
          "expiresAt",
          "clientUrl",
        ],
    "$control",
    true,
  );
  const base = {
    schemaVersion: 2 as const,
    state: "ready" as const,
    roomAddress: text(input.roomAddress, "$control.roomAddress", 120, IDENTIFIER),
    roomName: text(input.roomName, "$control.roomName", 160),
    expiresAt: isoDate(input.expiresAt, "$control.expiresAt"),
    clientUrl: parseUrl(input.clientUrl, "$control.clientUrl"),
  };
  if (!activated) return Object.freeze(base);
  return Object.freeze({
    ...base,
    activationSignalId: text(
      input.activationSignalId,
      "$control.activationSignalId",
      120,
      IDENTIFIER,
    ),
    ticket: text(input.ticket, "$control.ticket", 512),
    ticketExpiresAt: isoDate(input.ticketExpiresAt, "$control.ticketExpiresAt"),
    roomJoinUrl: parseWebSocketUrl(input.roomJoinUrl, "$control.roomJoinUrl"),
    apiBase: parseUrl(input.apiBase, "$control.apiBase"),
    roomProject: text(input.roomProject, "$control.roomProject", 120, IDENTIFIER),
  });
}

export function parseArtifactUploadTicketRequest(
  value: unknown,
): ArtifactUploadTicketRequestV2 {
  const input = object(value, "$body");
  if (input.schemaVersion !== 2) fail("$body.schemaVersion", "must equal 2");
  const contentTypes = new Set([
    "application/gzip",
    "application/zip",
    "application/json",
    "application/octet-stream",
    "application/x-ndjson",
  ]);
  if (!contentTypes.has(String(input.contentType))) {
    fail("$body.contentType", "is invalid");
  }
  const sizeBytes = safeInteger(input.sizeBytes, "$body.sizeBytes", 1);
  const sha256 = text(input.sha256, "$body.sha256", 64, /^[a-f0-9]{64}$/);
  const base = {
    schemaVersion: 2 as const,
    artifactId: text(input.artifactId, "$body.artifactId", 120, IDENTIFIER),
    contentType: input.contentType as ArtifactUploadTicketRequestV2["contentType"],
    sizeBytes,
    sha256,
  };
  if (input.artifactType === "record_screen") {
    exact(
      input,
      [
        "schemaVersion",
        "artifactId",
        "artifactType",
        "sessionId",
        "contentType",
        "sizeBytes",
        "sha256",
      ],
      "$body",
    );
    if (sizeBytes > 4 * 1024 * 1024) {
      fail("$body.sizeBytes", "exceeds recording artifact limit");
    }
    return Object.freeze({
      ...base,
      artifactType: "record_screen",
      sessionId: text(input.sessionId, "$body.sessionId", 120, IDENTIFIER),
    });
  }
  const debugTypes = new Set<string>(Object.values(TRACERA_DEBUG_ARTIFACT_TYPE));
  if (!debugTypes.has(String(input.artifactType))) {
    fail("$body.artifactType", "is invalid");
  }
  exact(
    input,
    [
      "schemaVersion",
      "artifactId",
      "artifactType",
      "debugArtifactId",
      "applicationId",
      "applicationVersion",
      "buildNumber",
      "contentType",
      "sizeBytes",
      "sha256",
    ],
    "$body",
  );
  if (sizeBytes > TRACERA_PROTOCOL_LIMITS.debugArtifactBytes) {
    fail("$body.sizeBytes", "exceeds debug artifact limit");
  }
  return Object.freeze({
    ...base,
    artifactType: input.artifactType as DebugArtifactType,
    debugArtifactId: text(
      input.debugArtifactId,
      "$body.debugArtifactId",
      120,
      IDENTIFIER,
    ),
    applicationId: text(input.applicationId, "$body.applicationId", 200),
    applicationVersion: text(
      input.applicationVersion,
      "$body.applicationVersion",
      80,
    ),
    buildNumber: text(input.buildNumber, "$body.buildNumber", 80),
  });
}

export function parseDebugArtifactManifest(
  value: unknown,
): DebugArtifactManifestV2 {
  const input = object(value, "$manifest");
  exact(
    input,
    [
      "schemaVersion",
      "artifactType",
      "debugArtifactId",
      "applicationId",
      "applicationVersion",
      "buildNumber",
      "files",
    ],
    "$manifest",
  );
  if (input.schemaVersion !== 2) {
    fail("$manifest.schemaVersion", "must equal 2");
  }
  if (
    !new Set(Object.values(TRACERA_DEBUG_ARTIFACT_TYPE)).has(
      input.artifactType as DebugArtifactType,
    )
  ) {
    fail("$manifest.artifactType", "is invalid");
  }
  if (
    !Array.isArray(input.files) ||
    input.files.length === 0 ||
    input.files.length > TRACERA_PROTOCOL_LIMITS.debugArtifactFileCount
  ) {
    fail("$manifest.files", "contains an invalid number of files");
  }
  let totalBytes = 0;
  const paths = new Set<string>();
  const files = input.files.map((candidate, index) => {
    const field = `$manifest.files[${index}]`;
    const file = object(candidate, field);
    exact(file, ["path", "sizeBytes", "sha256"], field);
    const artifactPath = text(file.path, `${field}.path`, 1_000);
    if (
      artifactPath.startsWith("/") ||
      artifactPath.startsWith("~") ||
      artifactPath.includes("\\") ||
      artifactPath.split("/").some((segment) => !segment || segment === "..")
    ) {
      fail(`${field}.path`, "must be a safe relative POSIX path");
    }
    if (paths.has(artifactPath)) fail(`${field}.path`, "must be unique");
    paths.add(artifactPath);
    const fileBytes = safeInteger(file.sizeBytes, `${field}.sizeBytes`, 1);
    totalBytes += fileBytes;
    if (totalBytes > TRACERA_PROTOCOL_LIMITS.debugArtifactBytes) {
      fail("$manifest.files", "exceeds total debug artifact byte limit");
    }
    return Object.freeze({
      path: artifactPath,
      sizeBytes: fileBytes,
      sha256: text(file.sha256, `${field}.sha256`, 64, /^[a-f0-9]{64}$/),
    });
  });
  return Object.freeze({
    schemaVersion: 2,
    artifactType: input.artifactType as DebugArtifactType,
    debugArtifactId: text(
      input.debugArtifactId,
      "$manifest.debugArtifactId",
      120,
      IDENTIFIER,
    ),
    applicationId: text(input.applicationId, "$manifest.applicationId", 200),
    applicationVersion: text(
      input.applicationVersion,
      "$manifest.applicationVersion",
      80,
    ),
    buildNumber: text(input.buildNumber, "$manifest.buildNumber", 80),
    files: Object.freeze(files),
  });
}

export function parseArtifactUploadTicketSuccessEnvelope(
  value: unknown,
  expectedArtifactId: string,
  responseRequestId?: string,
): JsonSuccessEnvelope<ArtifactUploadTicketResponseV2> {
  return parseSuccessResult(
    value,
    (candidate) => {
      const input = object(candidate, "$response.result");
      if (input.status === "committed") {
        exact(input, ["status", "artifactId"], "$response.result");
        const artifactId = text(
          input.artifactId,
          "$response.result.artifactId",
          120,
          IDENTIFIER,
        );
        if (artifactId !== expectedArtifactId) {
          fail("$response.result.artifactId", "does not match request");
        }
        return Object.freeze({ status: "committed" as const, artifactId });
      }
      exact(
        input,
        [
          "status",
          "artifactId",
          "ticketId",
          "ticketToken",
          "uploadUrl",
          "expiresAt",
        ],
        "$response.result",
      );
      if (input.status !== "upload_required") {
        fail("$response.result.status", "is invalid");
      }
      const artifactId = text(
        input.artifactId,
        "$response.result.artifactId",
        120,
        IDENTIFIER,
      );
      if (artifactId !== expectedArtifactId) {
        fail("$response.result.artifactId", "does not match request");
      }
      return Object.freeze({
        status: "upload_required" as const,
        artifactId,
        ticketId: text(
          input.ticketId,
          "$response.result.ticketId",
          120,
          IDENTIFIER,
        ),
        ticketToken: text(input.ticketToken, "$response.result.ticketToken", 512),
        uploadUrl: parseUrl(input.uploadUrl, "$response.result.uploadUrl"),
        expiresAt: isoDate(input.expiresAt, "$response.result.expiresAt"),
      });
    },
    responseRequestId,
  );
}

export function parseArtifactUploadSuccessEnvelope(
  value: unknown,
  responseRequestId?: string,
): JsonSuccessEnvelope<ArtifactUploadResponseV2> {
  return parseSuccessResult(
    value,
    (candidate) => {
      const input = object(candidate, "$response.result");
      exact(input, ["status"], "$response.result");
      if (input.status !== "uploaded") {
        fail("$response.result.status", "is invalid");
      }
      return Object.freeze({ status: "uploaded" as const });
    },
    responseRequestId,
  );
}

export function parseArtifactCompleteSuccessEnvelope(
  value: unknown,
  expectedArtifactId: string,
  responseRequestId?: string,
): JsonSuccessEnvelope<ArtifactCompleteResponseV2> {
  return parseSuccessResult(
    value,
    (candidate) => {
      const input = object(candidate, "$response.result");
      exact(input, ["status", "artifactId"], "$response.result");
      if (input.status !== "committed") {
        fail("$response.result.status", "is invalid");
      }
      const artifactId = text(
        input.artifactId,
        "$response.result.artifactId",
        120,
        IDENTIFIER,
      );
      if (artifactId !== expectedArtifactId) {
        fail("$response.result.artifactId", "does not match request");
      }
      return Object.freeze({ status: "committed" as const, artifactId });
    },
    responseRequestId,
  );
}
