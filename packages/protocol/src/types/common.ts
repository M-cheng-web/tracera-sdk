export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };

export type ErrorSeverity = "warning" | "error" | "fatal";
export type ErrorBreadcrumbCategory =
  | "navigation"
  | "click"
  | "http"
  | "console"
  | "lifecycle"
  | "custom";
export type ErrorBreadcrumbLevel = "info" | "warning" | "error";
export type ErrorBreadcrumbV2 = Readonly<{
  timestamp: number;
  category: ErrorBreadcrumbCategory;
  message: string;
  level?: ErrorBreadcrumbLevel;
  data?: JsonObject;
}>;
export type AppStartKind = "cold" | "warm" | "unknown";
export type ViewEndReason =
  | "navigation"
  | "background"
  | "unload"
  | "session_reset"
  | "destroy";
export type HttpTransportState =
  | "completed"
  | "network_error"
  | "timeout"
  | "aborted";
export type HttpOutcome = "success" | "failure";
export type HttpOutcomeSource =
  | "sdk_default"
  | "sdk_default_after_hook_failure"
  | "check_request";

export type ArtifactReferenceV2 = Readonly<{
  type: "record_screen";
  artifactId: string;
}>;

export type NativeBinaryImageV2 = Readonly<{
  imageId: string;
  arch?: string;
  abi?: string;
  name?: string;
  loadAddress?: string;
  sizeBytes?: number;
  uuid?: string;
  buildId?: string;
}>;

export type TechnicalBuildIdentityV2 = Readonly<{
  applicationId: string;
  applicationVersion: string;
  buildNumber: string;
  debugArtifactId?: string;
  mappingId?: string;
  nativeArchitecture?: string;
  imageIds?: readonly string[];
  binaryImages?: readonly NativeBinaryImageV2[];
}>;

export type DurableDeliveryV2 = Readonly<{
  schemaVersion: 1;
  batchId: string;
  eventIds: readonly string[];
}>;

export type DeliveryReceiptV2 = Readonly<{
  schemaVersion: 1;
  batchId: string;
  acceptedEventIds: readonly string[];
  duplicateEventIds?: readonly string[];
  skippedUnsupportedEventIds?: readonly string[];
  rejectedInvalidEventIds?: readonly string[];
}>;

export type CollectVerifyIssueV2 = Readonly<{
  eventId?: string;
  field: string;
  code: string;
  message: string;
}>;

export type CollectVerifyResponseV2 = Readonly<{
  ok: boolean;
  authOk: boolean;
  licenseState: string;
  protocolErrors: readonly CollectVerifyIssueV2[];
  capabilityIssues: readonly CollectVerifyIssueV2[];
}>;

export type CollectionPolicyV2 = Readonly<{
  schemaVersion: 2;
  revision: number;
  expiresAt: number;
  basePerformanceEnabled: boolean;
  networkEnabled: boolean;
  errorEnabled: boolean;
  behaviorCustomEnabled: boolean;
  detailSessionSampleRate: number;
  ignoredPageUrlPrefixes: readonly string[];
  ignoredHttpUrlPrefixes: readonly string[];
  recordScreenSampleRate?: number;
  recordScreenMaskTextSelector?: string;
  recordScreenBlockSelector?: string;
  ignoredErrorPatterns?: readonly string[];
}>;

export type CollectionPolicyStateV2 = Readonly<{
  appliedRevision: number;
  detailSessionSelected: boolean;
  detailSessionSampleRate: number;
  localLocks: number;
}>;

export type TrafficAttributionV2 = Readonly<{
  source: string;
  medium?: string;
  campaign?: string;
  content?: string;
  term?: string;
}>;

/** Stable application-declared identity of a page on the captured view. */
export type ApplicationPageIdentity = Readonly<{ key: string; name?: string }>;

export type JsonSuccessEnvelope<T> = Readonly<{
  success: true;
  message: "";
  code: "SUCCESS";
  result: T;
  timestamp: number;
  requestId: string;
}>;

export type ProtocolIssue = Readonly<{ field: string; message: string }>;

export type JsonErrorEnvelope = Readonly<{
  success: false;
  message: string;
  code: string;
  result: null;
  timestamp: number;
  requestId: string;
  issues?: readonly ProtocolIssue[];
}>;

export type PortableHttpUrl = Readonly<{
  protocol: "http:" | "https:";
  origin: string;
  pathname: string;
  username: string;
  password: string;
  search: string;
  hash: string;
  href: string;
}>;

export type SdkRoutes = Readonly<{
  serverUrl: string;
  collectUrl: string;
  collectVerifyUrl: string;
  beaconUrl: string;
  artifactTicketUrl: string;
  artifactUploadUrl: (artifactId: string, ticketId: string) => string;
  artifactCompleteUrl: (artifactId: string, ticketId: string) => string;
  symbolTicketUrl: string;
  symbolUploadUrl: (ticketId: string) => string;
  symbolCompleteUrl: (ticketId: string) => string;
  pageSpyApiUrl: string;
  pageSpyRoomJoinUrl: string;
  pageSpyClientUrl: string;
}>;
