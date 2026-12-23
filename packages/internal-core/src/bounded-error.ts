import { TRACERA_PROTOCOL_LIMITS, canonicalJsonBytes, type JsonObject } from "@tracera/protocol";
import type { EventCandidate } from "./types";

// Leaves room for event identity, page, route and view fields.
const MAX_ERROR_CANDIDATE_BYTES = TRACERA_PROTOCOL_LIMITS.eventBytes - 8 * 1024;

const list = (value: unknown): JsonObject[] =>
  Array.isArray(value) ? (value as JsonObject[]) : [];

/** Each step removes the least valuable remaining evidence. */
const REDUCTIONS: readonly ((data: JsonObject) => JsonObject)[] = [
  (data) => ({ ...data, breadcrumbs: list(data.breadcrumbs).slice(-5) }),
  ({ breadcrumbs: _breadcrumbs, ...data }) => data,
  (data) => ({
    ...data,
    causes: list(data.causes).map(({ stack: _stack, ...cause }) => cause),
  }),
  (data) => ({ ...data, frames: list(data.frames).slice(0, 24) }),
  (data) => ({ ...data, frames: list(data.frames).slice(0, 8) }),
];

/** Trims oversized error evidence so a deep stack never loses the whole error. */
export function boundErrorCandidate(candidate: EventCandidate): EventCandidate {
  const { attributes: _attributes, ...core } = candidate;
  const limit =
    MAX_ERROR_CANDIDATE_BYTES -
    (candidate.attributes ? canonicalJsonBytes(candidate.attributes) : 0);
  let data = core.data;
  for (const reduce of REDUCTIONS) {
    try {
      if (canonicalJsonBytes({ ...core, data }) <= limit) break;
    } catch {
      return candidate;
    }
    data = reduce(data);
    for (const key of ["breadcrumbs", "causes", "frames"]) {
      if (Array.isArray(data[key]) && list(data[key]).length === 0) {
        const { [key]: _empty, ...rest } = data;
        data = rest;
      }
    }
  }
  return data === candidate.data ? candidate : { ...candidate, data };
}
