import {
  boundErrorCandidate,
  deepFreeze,
  matchesIgnoredErrorPattern,
  safeClone,
  safeMessage,
  withTimeout,
  type BreadcrumbBuffer,
  type CommandResult,
  type ErrorRateLimiter,
  type EventCandidate,
  type PreparedEvent,
  type RuntimeContextSnapshot,
  type TelemetryPipeline,
} from "@tracera/internal-core";
import type { ArtifactReferenceV2, JsonObject } from "@tracera/protocol";
import type { ErrorAttachmentProvider } from "./types";

const MAX_ATTACHMENT_PROVIDERS = 4;
/** One budget covers capture, compression and every upload step. */
const ATTACHMENT_BUDGET_MS = 5_000;
const MAX_PENDING_ATTACHMENT_TASKS = 8;

export type EnqueueErrorDeps = Readonly<{
  isActive: () => boolean;
  isOptedOut: () => boolean;
  isUnloading: () => boolean;
  shouldCollect: (candidate: EventCandidate) => boolean;
  ignoredErrorPatterns: () => readonly string[];
  errorRateLimiter: ErrorRateLimiter;
  breadcrumbs: BreadcrumbBuffer;
  pipeline: TelemetryPipeline;
  touch: () => void;
  warn: (code: string, message?: string) => void;
  notifyCapture: (
    event: Readonly<{ type: EventCandidate["type"]; name: string }>,
    result: CommandResult,
  ) => CommandResult;
  uploadRecordScreen: (
    content: Uint8Array,
    context: RuntimeContextSnapshot,
    contentType: "application/json" | "application/gzip" | "application/x-ndjson" | undefined,
    signal: AbortSignal,
  ) => Promise<ArtifactReferenceV2 | null>;
}>;

export class BrowserErrorAttachmentCoordinator {
  readonly #providers = new Set<ErrorAttachmentProvider>();
  readonly #tasks = new Set<Promise<void>>();
  readonly #aborters = new Set<() => void>();

  registerProvider(provider: ErrorAttachmentProvider): () => void {
    if (this.#providers.size >= MAX_ATTACHMENT_PROVIDERS) {
      throw new Error("ATTACHMENT_PROVIDER_LIMIT");
    }
    this.#providers.add(provider);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.#providers.delete(provider);
    };
  }

  releaseOnPageHide(): void {
    for (const abort of [...this.#aborters]) {
      try {
        abort();
      } catch {
        // Isolated.
      }
    }
  }

  async drain(budgetMs: number): Promise<void> {
    if (this.#tasks.size === 0) return;
    await withTimeout(async () => {
      await Promise.allSettled([...this.#tasks]);
    }, budgetMs).catch(() => undefined);
  }

  enqueueError(
    candidate: EventCandidate,
    deps: EnqueueErrorDeps,
  ): CommandResult {
    if (!deps.isActive()) {
      return deps.notifyCapture(candidate, {
        status: "rejected",
        reason: "client_destroyed",
      });
    }
    if (deps.isOptedOut()) {
      return deps.notifyCapture(candidate, {
        status: "dropped",
        reason: "opted_out",
      });
    }
    if (!deps.shouldCollect(candidate)) {
      return deps.notifyCapture(candidate, {
        status: "dropped",
        reason: "collection_policy",
      });
    }
    const errMessage =
      typeof candidate.data.message === "string" ? candidate.data.message : "";
    const errName =
      typeof candidate.data.errorName === "string"
        ? candidate.data.errorName
        : candidate.name;
    const ignoredPatterns = deps.ignoredErrorPatterns();
    if (
      ignoredPatterns.length > 0 &&
      (matchesIgnoredErrorPattern(errMessage, ignoredPatterns) ||
        matchesIgnoredErrorPattern(`${errName}: ${errMessage}`, ignoredPatterns))
    ) {
      return deps.notifyCapture(candidate, {
        status: "dropped",
        reason: "collection_policy",
      });
    }
    const rateKey = `${candidate.name}|${errName}|${errMessage.slice(0, 120)}`;
    if (!deps.errorRateLimiter.allow(rateKey)) {
      deps.warn("ERROR_RATE_LIMITED", rateKey);
      return deps.notifyCapture(candidate, {
        status: "dropped",
        reason: "rate_limited",
      });
    }
    const crumbs = deps.breadcrumbs.snapshot();
    const enrichedCandidate: EventCandidate = boundErrorCandidate(
      crumbs.length > 0 && candidate.data.breadcrumbs === undefined
        ? {
            ...candidate,
            data: {
              ...candidate.data,
              breadcrumbs: crumbs as unknown as JsonObject[],
            },
          }
        : candidate,
    );
    let prepared: PreparedEvent;
    try {
      deps.touch();
      prepared = deps.pipeline.prepare(enrichedCandidate);
    } catch (error) {
      deps.warn("ERROR_EVENT_REJECTED", safeMessage(error));
      return deps.notifyCapture(candidate, {
        status: "rejected",
        reason: "invalid_input",
      });
    }
    const transformed = deps.pipeline.transformPrepared(prepared);
    if (!transformed.event) {
      return deps.notifyCapture(prepared.event, transformed.result!);
    }
    if (
      transformed.event.type !== "error" ||
      this.#providers.size === 0 ||
      deps.isUnloading()
    ) {
      return deps.notifyCapture(
        transformed.event,
        deps.pipeline.enqueueTransformed(prepared, transformed.event),
      );
    }
    if (this.#tasks.size >= MAX_PENDING_ATTACHMENT_TASKS) {
      deps.warn("ATTACHMENT_TASK_LIMIT");
      return deps.notifyCapture(
        transformed.event,
        deps.pipeline.enqueueTransformed(prepared, transformed.event),
      );
    }
    const providers = [...this.#providers].slice(0, MAX_ATTACHMENT_PROVIDERS);
    let enqueued = false;
    const enqueueOnce = (attachments?: readonly ArtifactReferenceV2[]) => {
      if (enqueued) return;
      enqueued = true;
      // Consent may have been withdrawn while the attachment was uploading.
      if (deps.isOptedOut()) return;
      const result = deps.pipeline.enqueueTransformed(
        prepared,
        transformed.event!,
        attachments && attachments.length > 0 ? attachments : undefined,
      );
      if (
        result.status === "rejected" &&
        attachments &&
        attachments.length > 0
      ) {
        deps.warn("ATTACHMENT_REFERENCE_INVALID");
        deps.pipeline.enqueueTransformed(prepared, transformed.event!);
      }
    };
    const uploads = new AbortController();
    const abortWait = () => {
      enqueueOnce();
      uploads.abort();
    };
    this.#aborters.add(abortWait);
    const task: Promise<void> = Promise.all(
      providers.map((provider) =>
        withTimeout(
          () =>
            provider(
              Object.freeze({
                event: deepFreeze(safeClone(transformed.event!)),
                uploadRecordScreen: (content, contentType) =>
                  deps.uploadRecordScreen(
                    content,
                    prepared.context,
                    contentType,
                    uploads.signal,
                  ),
              }),
            ),
          ATTACHMENT_BUDGET_MS,
        ).catch(() => null),
      ),
    )
      .then((references) => {
        const attachments = references.filter(
          (entry): entry is ArtifactReferenceV2 => entry !== null,
        );
        enqueueOnce(attachments);
      })
      .catch((error) => {
        deps.warn("ATTACHMENT_TASK_FAILED", safeMessage(error));
        enqueueOnce();
      })
      .finally(() => {
        // The event is queued; an unfinished upload could only become orphaned.
        uploads.abort();
        this.#aborters.delete(abortWait);
        this.#tasks.delete(task);
      });
    this.#tasks.add(task);
    return deps.notifyCapture(transformed.event, {
      status: "accepted",
      eventId: prepared.event.eventId,
    });
  }
}
