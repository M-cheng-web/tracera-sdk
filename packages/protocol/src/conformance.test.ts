import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  TRACERA_BUILT_IN_EVENT_IDENTITIES,
  TRACERA_EVENT_CAPABILITY_PROFILES,
  TRACERA_PROTOCOL_LIMITS,
  TRACERA_PROTOCOL_SCHEMA_VERSION,
  parseCollectRequest,
  parseDurableCollectSuccessEnvelope,
} from "./index";

const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

function json(path: string): unknown {
  return JSON.parse(readFileSync(join(repositoryRoot, path), "utf8"));
}

describe("language-neutral protocol authority", () => {
  it("accepts every valid Collect fixture", () => {
    const directory = join(repositoryRoot, "protocol/fixtures/valid");
    for (const name of readdirSync(directory).sort()) {
      expect(() => parseCollectRequest(json(`protocol/fixtures/valid/${name}`))).not.toThrow();
    }
  });

  it("rejects every invalid Collect fixture", () => {
    const directory = join(repositoryRoot, "protocol/fixtures/invalid");
    for (const name of readdirSync(directory).sort()) {
      expect(() => parseCollectRequest(json(`protocol/fixtures/invalid/${name}`))).toThrow();
    }
  });

  it("keeps limits and event catalog synchronized with the executable parser", () => {
    const limits = json("protocol/limits.json") as Record<string, unknown>;
    expect(limits.schemaVersion).toBe(TRACERA_PROTOCOL_SCHEMA_VERSION);
    for (const [name, value] of Object.entries(TRACERA_PROTOCOL_LIMITS)) {
      expect(limits[name]).toBe(value);
    }

    const catalog = json("protocol/event-catalog.json") as {
      schemaVersion: number;
      eventTypes: Record<string, string[]>;
      capabilityProfiles: Record<string, string[]>;
    };
    expect(catalog.schemaVersion).toBe(TRACERA_PROTOCOL_SCHEMA_VERSION);
    const identities = Object.entries(catalog.eventTypes)
      .flatMap(([type, names]) => names.map((name) => `${type}/${name}`))
      .filter((identity) => identity !== "custom/*")
      .sort();
    expect([...TRACERA_BUILT_IN_EVENT_IDENTITIES].sort()).toEqual(identities);
    expect(catalog.capabilityProfiles).toEqual(TRACERA_EVENT_CAPABILITY_PROFILES);
  });

  it("uses the shared durable receipt fixtures", () => {
    const validDirectory = join(
      repositoryRoot,
      "protocol/fixtures/receipt/valid",
    );
    for (const name of readdirSync(validDirectory).sort()) {
      expect(() =>
        parseDurableCollectSuccessEnvelope(
          json(`protocol/fixtures/receipt/valid/${name}`),
          "batch-native-1",
          ["event-app-start", "event-screen-view", "event-native-crash"],
        ),
      ).not.toThrow();
    }
    const invalidDirectory = join(
      repositoryRoot,
      "protocol/fixtures/receipt/invalid",
    );
    for (const name of readdirSync(invalidDirectory).sort()) {
      expect(() =>
        parseDurableCollectSuccessEnvelope(
          json(`protocol/fixtures/receipt/invalid/${name}`),
          "batch-native-1",
          ["event-app-start"],
        ),
      ).toThrow();
    }
  });
});
