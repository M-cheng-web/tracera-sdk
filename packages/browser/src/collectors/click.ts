import {
  deepFreeze,
  type CommandResult,
  type EventCandidate,
} from "@tracera/internal-core";
import { parseJsonObject, type JsonObject } from "@tracera/protocol";
import type {
  ClickRegistrationOptions,
  ResolvedTraceraOptions,
} from "../types";

const MAX_REGISTERED_TARGETS = 1_000;

/** `form.id` is a child element when the form has a field named "id". */
function elementId(element: Element): string {
  return element.getAttribute("id") ?? "";
}

function targetPath(element: Element): string {
  const segments: string[] = [];
  let current: Element | null = element;
  while (current && current !== document.documentElement && segments.length < 8) {
    const tag = current.tagName.toLowerCase();
    const id = elementId(current);
    if (id) {
      segments.unshift(`${tag}#${id.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 220)}`);
      break;
    }
    const parent: Element | null = current.parentElement;
    if (!parent) {
      segments.unshift(tag);
      break;
    }
    const siblings = [...parent.children].filter(
      (candidate) => candidate.tagName === current!.tagName,
    );
    const index = siblings.indexOf(current) + 1;
    segments.unshift(`${tag}:nth-of-type(${Math.max(1, index)})`);
    current = parent;
  }
  return segments.join(" > ").slice(0, 1_000);
}

export class ClickCollector {
  readonly #config: Exclude<
    ResolvedTraceraOptions["integrations"]["click"],
    false
  >;
  readonly #emit: (candidate: EventCandidate) => void;
  readonly #pageUrl: () => string | undefined;
  readonly #registered = new Map<Element, ClickRegistrationOptions>();
  #active = false;

  constructor(options: Readonly<{
    config: Exclude<ResolvedTraceraOptions["integrations"]["click"], false>;
    emit: (candidate: EventCandidate) => void;
    pageUrl: () => string | undefined;
  }>) {
    this.#config = options.config;
    this.#emit = options.emit;
    this.#pageUrl = options.pageUrl;
  }

  start(): () => void {
    if (this.#active) return () => undefined;
    this.#active = true;
    document.addEventListener("click", this.#listener, true);
    return () => {
      if (!this.#active) return;
      this.#active = false;
      document.removeEventListener("click", this.#listener, true);
      this.#registered.clear();
    };
  }

  register(element: Element, options: ClickRegistrationOptions): CommandResult {
    if (
      !this.#active ||
      !(element instanceof Element) ||
      !options ||
      typeof options !== "object" ||
      this.#registered.has(element)
    ) {
      return { status: "rejected", reason: "invalid_input" };
    }
    if (this.#registered.size >= MAX_REGISTERED_TARGETS) {
      return { status: "dropped", reason: "queue_overflow" };
    }
    if (
      typeof options.id !== "string" ||
      !options.id.trim() ||
      options.id !== options.id.trim() ||
      Array.from(options.id).length > 220 ||
      (options.name !== undefined &&
        (typeof options.name !== "string" ||
          !options.name.trim() ||
          options.name !== options.name.trim() ||
          Array.from(options.name).length > 255))
    ) {
      return { status: "rejected", reason: "invalid_input" };
    }
    try {
      const attributes =
        options.attributes === undefined
          ? undefined
          : (deepFreeze(parseJsonObject(options.attributes)) as JsonObject);
      this.#registered.set(
        element,
        Object.freeze({
          id: options.id,
          ...(options.name ? { name: options.name } : {}),
          ...(attributes ? { attributes } : {}),
        }),
      );
      return { status: "accepted" };
    } catch {
      return { status: "rejected", reason: "invalid_input" };
    }
  }

  unregister(element: Element): CommandResult {
    return this.#registered.delete(element)
      ? { status: "accepted" }
      : { status: "rejected", reason: "invalid_input" };
  }

  clear(): CommandResult {
    this.#registered.clear();
    return { status: "accepted" };
  }

  readonly #listener = (event: MouseEvent) => {
    try {
      this.#capture(event);
    } catch {
      // Click observation never surfaces as a host error.
    }
  };

  #capture(event: MouseEvent): void {
    if (!this.#active) return;
    const path = event
      .composedPath()
      .filter((entry): entry is Element => entry instanceof Element);
    const explicit = path.find((element) =>
      element.hasAttribute(this.#config.attribute),
    );
    const registered = explicit
      ? undefined
      : path.find((element) => this.#registered.has(element));
    const target = explicit ?? registered;
    if (!target) return;
    const clickTarget = path[0] ?? target;
    const registration = registered
      ? this.#registered.get(registered)
      : undefined;
    const id =
      explicit?.getAttribute(this.#config.attribute)?.trim() ?? registration?.id;
    if (!id) return;
    const name =
      explicit?.getAttribute("data-tracera-track-name")?.trim() ||
      registration?.name ||
      id;
    const pageUrl = this.#pageUrl();
    this.#emit({
      type: "interaction",
      name: "click",
      ...(pageUrl ? { pageUrl } : {}),
      data: {
        trackingId: id.slice(0, 220),
        trackingName: name.slice(0, 255),
        trackingIdSource: explicit ? "explicit" : "registered",
        targetTag: clickTarget.tagName.slice(0, 40),
        ...(elementId(clickTarget)
          ? { targetId: elementId(clickTarget).slice(0, 220) }
          : {}),
        targetPath: targetPath(clickTarget),
      },
      ...(registration?.attributes
        ? { attributes: registration.attributes }
        : {}),
    });
  }
}
