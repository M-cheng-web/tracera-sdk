import type {
  ApplicationPageIdentity,
  CollectEventV2,
  CollectMetaV2,
  CollectRequestV2,
  HttpOutcome,
  HttpTransportState,
  JsonObject,
} from "@tracera/protocol";

export type CheckRequestContext = Readonly<{
  url: string;
  method: string;
  status: number | null;
  transportState: HttpTransportState;
  getResponseHeader: (name: string) => string | null;
  readBody: () => Promise<string | null>;
}>;

export type CheckRequestResult = Readonly<{
  outcome: HttpOutcome;
  message?: string;
  requestId?: string | null;
  traceId?: string | null;
}>;

export type CheckRequest = (
  context: CheckRequestContext,
) => CheckRequestResult | Promise<CheckRequestResult>;

export type CommandResult =
  | Readonly<{ status: "accepted"; eventId?: string }>
  | Readonly<{
      status: "dropped" | "rejected";
      reason:
        | "invalid_input"
        | "event_too_large"
        | "queue_overflow"
        | "hook_dropped"
        | "hook_failed"
        | "collection_policy"
        | "opted_out"
        | "rate_limited"
        | "client_destroyed";
    }>;

export const TRACERA_CLIENT_EVENT = Object.freeze({
  STATUS: "status",
  DIAGNOSTIC: "diagnostic",
  CAPTURE: "capture",
  REPORT: "report",
  VIEW_CHANGE: "view-change",
  SESSION_CHANGE: "session-change",
} as const);

export type CaptureNotice = Readonly<{
  outcome: CommandResult["status"];
  type: CollectEventV2["type"];
  name: string;
  eventId?: string;
  reason?: Extract<
    CommandResult,
    { status: "dropped" | "rejected" }
  >["reason"];
}>;

/** The final ordinary Collect request at its transport-attempt boundary. */
export type ReportNotice = Readonly<{
  request: Readonly<CollectRequestV2>;
}>;

export type DeliveryReceiptDisposition = Readonly<{
  batchId: string;
  acceptedEventIds: readonly string[];
  duplicateEventIds: readonly string[];
  skippedUnsupportedEventIds: readonly string[];
  rejectedInvalidEventIds: readonly string[];
  terminalEventIds: ReadonlySet<string>;
  unreceiptedEventIds: readonly string[];
}>;

export type TransportResponse = Readonly<{
  body?: unknown;
  requestId?: string;
  /** The server asked for a longer pause than one delivery attempt may wait. */
  retryAfterMs?: number;
}>;

export type Transport = (
  body: string,
  signal: AbortSignal,
  options: Readonly<{ readControl: boolean; keepalive?: boolean }>,
) => Promise<TransportResponse>;

export type BeforeEvent = (
  event: Readonly<CollectEventV2>,
) => CollectEventV2 | null;

export type EventCandidate = Readonly<{
  type: CollectEventV2["type"];
  name: string;
  data: JsonObject;
  occurredAt?: number;
  attributes?: JsonObject;
  pageUrl?: string;
  route?: string;
}>;

/** Candidate shape exposed to callers and plugins. Runtime-owned time is excluded. */
export type PublicEventCandidate = Omit<EventCandidate, "occurredAt">;

export type ResolvePageIdentity = (
  location: Readonly<{ pageUrl?: string; route?: string }>,
) => ApplicationPageIdentity | undefined | null;

export type RuntimeContextSnapshot = Readonly<{
  pageIdentity?: ApplicationPageIdentity;
  revision: number;
  meta: Readonly<Omit<CollectMetaV2, "sentAt">>;
  viewId?: string;
  pageUrl?: string;
  route?: string;
}>;

export type PreparedEvent = Readonly<{
  event: CollectEventV2;
  context: RuntimeContextSnapshot;
}>;
