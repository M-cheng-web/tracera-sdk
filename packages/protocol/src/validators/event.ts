import {
  TRACERA_BUILT_IN_EVENT_IDENTITIES,
  TRACERA_EVENT_TYPE,
  type EventType,
} from "../event-catalog";
import { TRACERA_PROTOCOL_LIMITS } from "../limits";
import type {
  ApplicationPageIdentity,
  ArtifactReferenceV2,
} from "../types/common";
import type { CollectEventV2 } from "../types/events";
import {
  IDENTIFIER,
  appStartKind,
  boundedString,
  canonicalJsonBytes,
  exact,
  fail,
  finite,
  object,
  optionalText,
  parseJsonObject,
  parseNativeBinaryImages,
  parseStructuredJsonObject,
  parseUrl,
  positiveFinite,
  ratio,
  safeInteger,
  severity,
  text,
} from "./primitives";

export type BuiltInEventType = Exclude<EventType, "custom">;

const eventNamesByType = Object.fromEntries(
  Object.values(TRACERA_EVENT_TYPE)
    .filter((type): type is BuiltInEventType => type !== "custom")
    .map((type) => [type, new Set<string>()]),
) as Record<BuiltInEventType, Set<string>>;
for (const identity of TRACERA_BUILT_IN_EVENT_IDENTITIES) {
  const [type, name] = identity.split("/") as [BuiltInEventType, string];
  eventNamesByType[type].add(name);
}

export const EVENT_NAMES: Readonly<
  Record<BuiltInEventType, ReadonlySet<string>>
> = Object.freeze(eventNamesByType);

export function parseApplicationPageIdentity(
  value: unknown,
  field = "pageIdentity",
): ApplicationPageIdentity {
  const identity = object(value, field);
  exact(identity, ["key", "name"], field);
  return {
    key: text(identity.key, field + ".key", 240),
    ...(identity.name === undefined
      ? {}
      : { name: text(identity.name, field + ".name", 120) }),
  };
}

function parseAttachment(value: unknown, field: string): ArtifactReferenceV2 {
  const input = object(value, field);
  exact(input, ["type", "artifactId"], field);
  if (input.type !== "record_screen") fail(`${field}.type`, "is invalid");
  return Object.freeze({
    type: "record_screen",
    artifactId: text(input.artifactId, `${field}.artifactId`, 120, IDENTIFIER),
  });
}

const ERROR_BREADCRUMB_CATEGORIES = new Set<string>([
  "navigation",
  "click",
  "http",
  "console",
  "lifecycle",
  "custom",
]);
const ERROR_BREADCRUMB_LEVELS = new Set<string>(["info", "warning", "error"]);

function validateErrorFingerprint(value: unknown, field: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
    fail(field, "must be a non-empty array of at most 8 strings");
  }
  value.forEach((entry, index) => {
    text(entry, `${field}[${index}]`, 160);
  });
}

function validateErrorBreadcrumbs(
  value: unknown,
  field: string,
  tolerant = false,
): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 30) {
    fail(field, "must contain at most 30 breadcrumbs");
  }
  value.forEach((entry, index) => {
    const itemField = `${field}[${index}]`;
    const item = object(entry, itemField);
    exact(
      item,
      ["timestamp", "category", "message", "level", "data"],
      itemField,
      tolerant,
    );
    safeInteger(item.timestamp, `${itemField}.timestamp`, 1);
    if (!ERROR_BREADCRUMB_CATEGORIES.has(String(item.category))) {
      fail(`${itemField}.category`, "is invalid");
    }
    boundedString(item.message, `${itemField}.message`, 300);
    if (
      item.level !== undefined &&
      !ERROR_BREADCRUMB_LEVELS.has(String(item.level))
    ) {
      fail(`${itemField}.level`, "is invalid");
    }
    if (item.data !== undefined) {
      const parsed = parseJsonObject(item.data, `${itemField}.data`);
      if (canonicalJsonBytes(parsed) > 1024) {
        fail(`${itemField}.data`, "exceeds 1024 UTF-8 bytes");
      }
    }
  });
}

function validateErrorBase(
  data: Record<string, unknown>,
  field: string,
  tolerant = false,
): void {
  severity(data.severity, `${field}.severity`);
  text(data.errorName, `${field}.errorName`, 160);
  boundedString(
    data.message,
    `${field}.message`,
    TRACERA_PROTOCOL_LIMITS.messageCharacters,
  );
  if (data.stack !== undefined) boundedString(data.stack, `${field}.stack`, 16_000);
  optionalText(data.bundlePath, `${field}.bundlePath`, 1_000);
  optionalText(data.debugId, `${field}.debugId`, 120);
  validateErrorFingerprint(data.fingerprint, `${field}.fingerprint`);
  validateErrorBreadcrumbs(data.breadcrumbs, `${field}.breadcrumbs`, tolerant);
  if (data.frames !== undefined) {
    if (!Array.isArray(data.frames) || data.frames.length > 64) {
      fail(`${field}.frames`, "must contain at most 64 frames");
    }
    data.frames.forEach((entry, index) => {
      const frameField = `${field}.frames[${index}]`;
      const frame = object(entry, frameField);
      exact(
        frame,
        ["file", "bundlePath", "functionName", "line", "column", "debugId"],
        frameField,
        tolerant,
      );
      optionalText(frame.file, `${frameField}.file`, 1_000);
      optionalText(frame.bundlePath, `${frameField}.bundlePath`, 1_000);
      optionalText(frame.functionName, `${frameField}.functionName`, 300);
      if (frame.line !== undefined) safeInteger(frame.line, `${frameField}.line`, 1);
      if (frame.column !== undefined) safeInteger(frame.column, `${frameField}.column`, 0);
      optionalText(frame.debugId, `${frameField}.debugId`, 120);
    });
  }
  if (data.causes !== undefined) {
    if (!Array.isArray(data.causes)) fail(`${field}.causes`, "must be an array");
    if (data.causes.length > 3) fail(`${field}.causes`, "contains too many causes");
    data.causes.forEach((entry, index) => {
      const causeField = `${field}.causes[${index}]`;
      const cause = object(entry, causeField);
      exact(cause, ["errorName", "message", "stack"], causeField, tolerant);
      text(cause.errorName, `${causeField}.errorName`, 160);
      boundedString(
        cause.message,
        `${causeField}.message`,
        TRACERA_PROTOCOL_LIMITS.messageCharacters,
      );
      if (cause.stack !== undefined) {
        boundedString(cause.stack, `${causeField}.stack`, 16_000);
      }
    });
  }
}

function validateErrorSourceLocation(
  data: Record<string, unknown>,
  field: string,
): void {
  const present = ["sourceUrl", "line", "column"].filter(
    (key) => data[key] !== undefined,
  );
  if (present.length === 0) return;
  if (present.length !== 3) {
    fail(field, "sourceUrl, line and column must be provided together");
  }
  parseUrl(data.sourceUrl, `${field}.sourceUrl`);
  safeInteger(data.line, `${field}.line`, 1);
  safeInteger(data.column, `${field}.column`);
}

function validateNativeFailureData(
  data: Record<string, unknown>,
  field: string,
  tolerant = false,
): void {
  exact(
    data,
    [
      "severity",
      "errorName",
      "message",
      "mechanism",
      "durationMs",
      "crashedThreadId",
      "crashReportId",
      "mappingId",
      "binaryImages",
      "threads",
      "fingerprint",
      "breadcrumbs",
      "exitReason",
      "exitStatus",
      "importance",
      "pssKb",
      "rssKb",
    ],
    field,
    tolerant,
  );
  validateErrorFingerprint(data.fingerprint, `${field}.fingerprint`);
  validateErrorBreadcrumbs(data.breadcrumbs, `${field}.breadcrumbs`, tolerant);
  optionalText(data.exitReason, `${field}.exitReason`, 80);
  if (data.exitStatus !== undefined) {
    const exitStatus = safeInteger(data.exitStatus, `${field}.exitStatus`, -1_000_000);
    if (exitStatus > 1_000_000) {
      fail(`${field}.exitStatus`, "must be a safe integer <= 1000000");
    }
  }
  if (data.importance !== undefined) {
    safeInteger(data.importance, `${field}.importance`);
  }
  if (data.pssKb !== undefined) {
    safeInteger(data.pssKb, `${field}.pssKb`, 0);
  }
  if (data.rssKb !== undefined) {
    safeInteger(data.rssKb, `${field}.rssKb`, 0);
  }
  if (!new Set(["error", "fatal"]).has(String(data.severity))) {
    fail(`${field}.severity`, "must equal error or fatal");
  }
  text(data.errorName, `${field}.errorName`, 160);
  boundedString(
    data.message,
    `${field}.message`,
    TRACERA_PROTOCOL_LIMITS.messageCharacters,
  );
  text(data.mechanism, `${field}.mechanism`, 80, IDENTIFIER);
  if (data.durationMs !== undefined) {
    finite(data.durationMs, `${field}.durationMs`, 0);
  }
  optionalText(data.crashedThreadId, `${field}.crashedThreadId`, 120);
  if (data.crashReportId !== undefined) {
    text(data.crashReportId, `${field}.crashReportId`, 120, IDENTIFIER);
  }
  if (data.mappingId !== undefined) {
    text(data.mappingId, `${field}.mappingId`, 120, IDENTIFIER);
  }
  if (data.binaryImages !== undefined) {
    parseNativeBinaryImages(data.binaryImages, `${field}.binaryImages`, tolerant);
  }
  if (
    !Array.isArray(data.threads) ||
    data.threads.length === 0 ||
    data.threads.length > TRACERA_PROTOCOL_LIMITS.nativeThreadCount
  ) {
    fail(
      `${field}.threads`,
      `must contain 1 to ${TRACERA_PROTOCOL_LIMITS.nativeThreadCount} threads`,
    );
  }
  const threadIds = new Set<string>();
  for (const [threadIndex, candidate] of data.threads.entries()) {
    const threadField = `${field}.threads[${threadIndex}]`;
    const thread = object(candidate, threadField);
    exact(thread, ["id", "name", "crashed", "stack", "frames"], threadField, tolerant);
    const id = text(thread.id, `${threadField}.id`, 120, IDENTIFIER);
    if (threadIds.has(id)) fail(`${threadField}.id`, "must be unique");
    threadIds.add(id);
    optionalText(thread.name, `${threadField}.name`, 160);
    if (thread.crashed !== undefined && typeof thread.crashed !== "boolean") {
      fail(`${threadField}.crashed`, "must be a boolean");
    }
    if (thread.stack !== undefined) {
      boundedString(
        thread.stack,
        `${threadField}.stack`,
        TRACERA_PROTOCOL_LIMITS.nativeStackCharacters,
      );
    }
    if (thread.frames !== undefined) {
      if (
        !Array.isArray(thread.frames) ||
        thread.frames.length > TRACERA_PROTOCOL_LIMITS.nativeFrameCount
      ) {
        fail(
          `${threadField}.frames`,
          `must contain at most ${TRACERA_PROTOCOL_LIMITS.nativeFrameCount} frames`,
        );
      }
      for (const [frameIndex, candidateFrame] of thread.frames.entries()) {
        const frameField = `${threadField}.frames[${frameIndex}]`;
        const frame = object(candidateFrame, frameField);
        exact(
          frame,
          [
            "instructionAddress",
            "imageId",
            "symbol",
            "file",
            "line",
            "column",
            "inApp",
            "imageAddress",
            "symbolAddress",
          ],
          frameField,
          tolerant,
        );
        text(
          frame.instructionAddress,
          `${frameField}.instructionAddress`,
          40,
          /^(?:0x)?[a-fA-F0-9]+$/,
        );
        optionalText(frame.imageId, `${frameField}.imageId`, 160);
        optionalText(frame.symbol, `${frameField}.symbol`, 500);
        optionalText(frame.file, `${frameField}.file`, 1_000);
        if (frame.line !== undefined) {
          safeInteger(frame.line, `${frameField}.line`, 1);
        }
        if (frame.column !== undefined) {
          safeInteger(frame.column, `${frameField}.column`, 0);
        }
        if (frame.inApp !== undefined && typeof frame.inApp !== "boolean") {
          fail(`${frameField}.inApp`, "must be a boolean");
        }
        if (frame.imageAddress !== undefined) {
          text(frame.imageAddress, `${frameField}.imageAddress`, 40, /^(?:0x)?[a-fA-F0-9]+$/);
        }
        if (frame.symbolAddress !== undefined) {
          text(frame.symbolAddress, `${frameField}.symbolAddress`, 40, /^(?:0x)?[a-fA-F0-9]+$/);
        }
      }
    }
    if (thread.stack === undefined && thread.frames === undefined) {
      fail(threadField, "must contain stack or frames");
    }
  }
  if (
    data.crashedThreadId !== undefined &&
    !threadIds.has(String(data.crashedThreadId))
  ) {
    fail(`${field}.crashedThreadId`, "must reference a reported thread");
  }
}

function validateEventData(
  event: {
    type: EventType;
    name: string;
    data: unknown;
  },
  field: string,
  tolerant = false,
): void {
  const dataField = `${field}.data`;
  const data = object(event.data, dataField);
  if (event.type === "lifecycle") {
    exact(data, ["startKind", "reason"], dataField, tolerant);
    if (event.name === "app_start") {
      appStartKind(data.startKind, `${dataField}.startKind`);
    } else if (data.startKind !== undefined) {
      fail(`${dataField}.startKind`, "is only valid for app_start");
    }
    optionalText(data.reason, `${dataField}.reason`, 120);
    return;
  }
  if (event.type === "view" && event.name === "page_view") {
    exact(data, ["navigationType", "referrer"], dataField, tolerant);
    text(data.navigationType, `${dataField}.navigationType`, 80);
    if (data.referrer !== undefined) parseUrl(data.referrer, `${dataField}.referrer`);
    return;
  }
  if (event.type === "view" && event.name === "page_end") {
    exact(data, ["durationMs", "reason"], dataField, tolerant);
    finite(data.durationMs, `${dataField}.durationMs`, 0);
    if (
      !new Set([
        "navigation",
        "pagehide",
        "bfcache",
        "session_reset",
        "destroy",
      ]).has(String(data.reason))
    ) {
      fail(`${dataField}.reason`, "is invalid");
    }
    return;
  }
  if (event.type === "view" && event.name === "screen_view") {
    exact(data, ["screenName"], dataField, tolerant);
    text(data.screenName, `${dataField}.screenName`, 200);
    return;
  }
  if (event.type === "view" && event.name === "screen_end") {
    exact(data, ["screenName", "durationMs", "reason"], dataField, tolerant);
    text(data.screenName, `${dataField}.screenName`, 200);
    finite(data.durationMs, `${dataField}.durationMs`, 0);
    if (
      !new Set([
        "navigation",
        "background",
        "unload",
        "session_reset",
        "destroy",
      ]).has(String(data.reason))
    ) {
      fail(`${dataField}.reason`, "is invalid");
    }
    return;
  }
  if (event.type === "interaction" && event.name === "click") {
    exact(
      data,
      [
        "trackingId",
        "trackingName",
        "trackingIdSource",
        "targetTag",
        "targetId",
        "targetPath",
      ],
      dataField,
      tolerant,
    );
    text(data.trackingId, `${dataField}.trackingId`, 220);
    text(data.trackingName, `${dataField}.trackingName`, 255);
    if (!new Set(["explicit", "registered"]).has(String(data.trackingIdSource))) {
      fail(`${dataField}.trackingIdSource`, "is invalid");
    }
    optionalText(data.targetTag, `${dataField}.targetTag`, 40);
    optionalText(data.targetId, `${dataField}.targetId`, 220);
    optionalText(data.targetPath, `${dataField}.targetPath`, 1_000);
    return;
  }
  if (event.type === "interaction" && event.name === "exposure") {
    exact(
      data,
      ["trackingId", "trackingName", "threshold", "durationMs"],
      dataField,
      tolerant,
    );
    text(data.trackingId, `${dataField}.trackingId`, 220);
    text(data.trackingName, `${dataField}.trackingName`, 255);
    ratio(data.threshold, `${dataField}.threshold`);
    finite(data.durationMs, `${dataField}.durationMs`, 0);
    return;
  }
  if (event.type === "network" && event.name === "http") {
    exact(
      data,
      [
        "url",
        "method",
        "status",
        "durationMs",
        "transportState",
        "outcome",
        "outcomeSource",
        "outcomeMessage",
        "requestId",
        "traceId",
        "responseSize",
      ],
      dataField,
      tolerant,
    );
    parseUrl(data.url, `${dataField}.url`);
    text(data.method, `${dataField}.method`, 16, /^[A-Z]+$/);
    if (data.status !== null) {
      const status = safeInteger(data.status, `${dataField}.status`);
      if (status > 599) fail(`${dataField}.status`, "must be <= 599");
    }
    finite(data.durationMs, `${dataField}.durationMs`, 0);
    if (
      !new Set(["completed", "network_error", "timeout", "aborted"]).has(
        String(data.transportState),
      )
    ) {
      fail(`${dataField}.transportState`, "is invalid");
    }
    if (!new Set(["success", "failure"]).has(String(data.outcome))) {
      fail(`${dataField}.outcome`, "is invalid");
    }
    if (
      !new Set([
        "sdk_default",
        "sdk_default_after_hook_failure",
        "check_request",
      ]).has(String(data.outcomeSource))
    ) {
      fail(`${dataField}.outcomeSource`, "is invalid");
    }
    optionalText(data.outcomeMessage, `${dataField}.outcomeMessage`, 300);
    optionalText(data.requestId, `${dataField}.requestId`, 300);
    optionalText(data.traceId, `${dataField}.traceId`, 300);
    if (data.responseSize !== undefined) {
      safeInteger(data.responseSize, `${dataField}.responseSize`);
    }
    return;
  }
  if (event.type === "performance" && event.name === "navigation") {
    exact(data, ["durationMs", "domParseMs"], dataField, tolerant);
    positiveFinite(data.durationMs, `${dataField}.durationMs`);
    finite(data.domParseMs, `${dataField}.domParseMs`, 0);
    return;
  }
  if (event.type === "performance" && event.name === "resource") {
    exact(data, ["url", "durationMs", "initiatorType", "transferSize"], dataField, tolerant);
    parseUrl(data.url, `${dataField}.url`);
    finite(data.durationMs, `${dataField}.durationMs`, 0);
    text(data.initiatorType, `${dataField}.initiatorType`, 80);
    safeInteger(data.transferSize, `${dataField}.transferSize`);
    return;
  }
  if (event.type === "performance" && event.name === "web_vital") {
    exact(data, ["metricId", "metricName", "value", "unit"], dataField, tolerant);
    text(data.metricId, `${dataField}.metricId`, 120, IDENTIFIER);
    if (!new Set(["FCP", "LCP", "CLS", "INP", "TTFB"]).has(String(data.metricName))) {
      fail(`${dataField}.metricName`, "is invalid");
    }
    finite(data.value, `${dataField}.value`, 0);
    if (!new Set(["ms", "score"]).has(String(data.unit))) fail(`${dataField}.unit`, "is invalid");
    return;
  }
  if (event.type === "performance" && event.name === "custom_metric") {
    exact(data, ["metricName", "value", "unit"], dataField, tolerant);
    text(data.metricName, `${dataField}.metricName`, 120, IDENTIFIER);
    finite(data.value, `${dataField}.value`);
    optionalText(data.unit, `${dataField}.unit`, 40);
    return;
  }
  if (event.type === "performance" && event.name === "app_start") {
    exact(data, ["startKind", "durationMs"], dataField, tolerant);
    appStartKind(data.startKind, `${dataField}.startKind`);
    positiveFinite(data.durationMs, `${dataField}.durationMs`);
    return;
  }
  if (event.type === "performance" && event.name === "screen_render") {
    exact(data, ["screenName", "durationMs", "milestone"], dataField, tolerant);
    text(data.screenName, `${dataField}.screenName`, 200);
    finite(data.durationMs, `${dataField}.durationMs`, 0);
    if (!new Set(["first_frame", "interactive"]).has(String(data.milestone))) {
      fail(`${dataField}.milestone`, "is invalid");
    }
    return;
  }
  if (
    event.type === "error" &&
    (event.name === "handled" ||
      event.name === "javascript" ||
      event.name === "unhandled_rejection")
  ) {
    exact(
      data,
      [
        "severity",
        "errorName",
        "message",
        "stack",
        "sourceUrl",
        "line",
        "column",
        "bundlePath",
        "debugId",
        "frames",
        "causes",
        "fingerprint",
        "breadcrumbs",
      ],
      dataField,
      tolerant,
    );
    validateErrorBase(data, dataField, tolerant);
    validateErrorSourceLocation(data, dataField);
    return;
  }
  if (event.type === "error" && event.name === "console") {
    exact(
      data,
      [
        "severity",
        "message",
        "errorName",
        "stack",
        "sourceUrl",
        "line",
        "column",
        "bundlePath",
        "debugId",
        "frames",
        "causes",
        "fingerprint",
        "breadcrumbs",
      ],
      dataField,
      tolerant,
    );
    if (data.errorName !== undefined) {
      validateErrorBase(data, dataField, tolerant);
      validateErrorSourceLocation(data, dataField);
    } else {
      severity(data.severity, `${dataField}.severity`);
      boundedString(
        data.message,
        `${dataField}.message`,
        TRACERA_PROTOCOL_LIMITS.messageCharacters,
      );
      if (data.stack !== undefined) boundedString(data.stack, `${dataField}.stack`, 16_000);
      optionalText(data.bundlePath, `${dataField}.bundlePath`, 1_000);
      optionalText(data.debugId, `${dataField}.debugId`, 120);
      validateErrorFingerprint(data.fingerprint, `${dataField}.fingerprint`);
      validateErrorBreadcrumbs(data.breadcrumbs, `${dataField}.breadcrumbs`, tolerant);
      validateErrorSourceLocation(data, dataField);
    }
    return;
  }
  if (event.type === "error" && event.name === "resource") {
    exact(
      data,
      ["severity", "tagName", "sourceUrl", "fingerprint", "breadcrumbs"],
      dataField,
      tolerant,
    );
    severity(data.severity, `${dataField}.severity`);
    text(data.tagName, `${dataField}.tagName`, 40);
    if (data.sourceUrl !== undefined) parseUrl(data.sourceUrl, `${dataField}.sourceUrl`);
    validateErrorFingerprint(data.fingerprint, `${dataField}.fingerprint`);
    validateErrorBreadcrumbs(data.breadcrumbs, `${dataField}.breadcrumbs`, tolerant);
    return;
  }
  if (event.type === "error" && event.name === "blank_screen") {
    exact(
      data,
      ["severity", "emptyRatio", "hits", "skeleton", "fingerprint", "breadcrumbs"],
      dataField,
      tolerant,
    );
    severity(data.severity, `${dataField}.severity`);
    ratio(data.emptyRatio, `${dataField}.emptyRatio`);
    if (data.hits !== undefined) {
      safeInteger(data.hits, `${dataField}.hits`, 0);
    }
    if (data.skeleton !== undefined && typeof data.skeleton !== "boolean") {
      fail(`${dataField}.skeleton`, "must be a boolean");
    }
    validateErrorFingerprint(data.fingerprint, `${dataField}.fingerprint`);
    validateErrorBreadcrumbs(data.breadcrumbs, `${dataField}.breadcrumbs`, tolerant);
    return;
  }
  if (
    event.type === "error" &&
    new Set(["native_crash", "anr", "app_hang"]).has(event.name)
  ) {
    validateNativeFailureData(data, dataField, tolerant);
    return;
  }
}

export function parseCollectEvent(
  value: unknown,
  field = "$event",
  options?: Readonly<{ tolerant?: boolean }>,
): CollectEventV2 {
  const tolerant = options?.tolerant === true;
  const input = object(value, field);
  exact(
    input,
    [
      "eventId",
      "timestamp",
      "type",
      "name",
      "pageUrl",
      "pageIdentity",
      "viewId",
      "route",
      "data",
      "attributes",
      "attachments",
    ],
    field,
    tolerant,
  );
  const typeValue = text(input.type, `${field}.type`, 32) as EventType;
  if (
    !new Set([
      "lifecycle",
      "view",
      "interaction",
      "network",
      "performance",
      "error",
      "custom",
    ]).has(typeValue)
  ) {
    fail(`${field}.type`, "is invalid");
  }
  const name = text(input.name, `${field}.name`, 120, IDENTIFIER);
  if (typeValue !== "custom" && !EVENT_NAMES[typeValue].has(name)) {
    fail(`${field}.name`, "is invalid for event type");
  }
  if (
    input.pageIdentity !== undefined &&
    (input.viewId === undefined ||
      (input.route === undefined && input.pageUrl === undefined))
  ) {
    fail(
      field + ".pageIdentity",
      "requires a viewId and a captured pageUrl or route",
    );
  }
  const data =
    typeValue === "custom"
      ? parseJsonObject(input.data, `${field}.data`)
      : parseStructuredJsonObject(input.data, `${field}.data`);
  const attributes =
    input.attributes === undefined
      ? undefined
      : parseJsonObject(input.attributes, `${field}.attributes`);
  if (
    attributes !== undefined &&
    canonicalJsonBytes(attributes) > TRACERA_PROTOCOL_LIMITS.eventAttributesBytes
  ) {
    fail(`${field}.attributes`, "exceeds event attributes byte limit");
  }
  if (
    typeValue === "view" &&
    (name === "screen_view" || name === "screen_end") &&
    input.viewId === undefined
  ) {
    fail(field, "must contain viewId for screen lifecycle events");
  }
  const attachments =
    input.attachments === undefined
      ? undefined
      : (() => {
          if (!Array.isArray(input.attachments)) {
            fail(`${field}.attachments`, "must be an array");
          }
          if (input.attachments.length > TRACERA_PROTOCOL_LIMITS.attachmentCount) {
            fail(`${field}.attachments`, "contains too many attachments");
          }
          if (typeValue !== "error") {
            fail(`${field}.attachments`, "are only allowed on error events");
          }
          return input.attachments.map((entry, index) =>
            parseAttachment(entry, `${field}.attachments[${index}]`),
          );
        })();
  const event: CollectEventV2 = Object.freeze({
    eventId: text(input.eventId, `${field}.eventId`, 120, IDENTIFIER),
    timestamp: safeInteger(input.timestamp, `${field}.timestamp`, 1),
    type: typeValue,
    name,
    ...(input.pageIdentity === undefined
      ? {}
      : {
          pageIdentity: parseApplicationPageIdentity(
            input.pageIdentity,
            field + ".pageIdentity",
          ),
        }),
    ...(input.pageUrl === undefined
      ? {}
      : { pageUrl: parseUrl(input.pageUrl, `${field}.pageUrl`) }),
    ...(input.viewId === undefined
      ? {}
      : { viewId: text(input.viewId, `${field}.viewId`, 120, IDENTIFIER) }),
    ...(input.route === undefined
      ? {}
      : { route: text(input.route, `${field}.route`, 2_000) }),
    data,
    ...(attributes === undefined ? {} : { attributes }),
    ...(attachments === undefined ? {} : { attachments }),
  }) as CollectEventV2;
  if (
    typeValue === "view" &&
    (name === "page_view" || name === "page_end") &&
    (input.viewId === undefined ||
      (input.pageUrl === undefined && input.route === undefined))
  ) {
    fail(
      field,
      "must contain viewId and pageUrl or route for page view lifecycle events",
    );
  }
  validateEventData(event, field, tolerant);
  if (canonicalJsonBytes(event) > TRACERA_PROTOCOL_LIMITS.eventBytes) {
    fail(field, "exceeds event byte limit");
  }
  return event;
}
