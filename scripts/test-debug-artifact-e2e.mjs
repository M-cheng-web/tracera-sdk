import { execFile as execFileCallback } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseCollectRequest } from "../packages/protocol/dist/index.js";

const execFile = promisify(execFileCallback);
const root = path.resolve(import.meta.dirname, "..");
const directory = fs.mkdtempSync(
  path.join(os.tmpdir(), "tracera-debug-artifact-e2e-"),
);
const crashRoot = path.join(
  root,
  "native/apple/Sources/CTraceraCrash",
);
const includeDirectory = path.join(crashRoot, "include");
const kscrashIncludeDirectory = path.join(crashRoot, "KSCrash/include");
const mainSource = path.join(directory, "main.c");
const binary = path.join(directory, "AppleCrashFixture");
const dsym = `${binary}.dSYM`;
const manifestPath = path.join(directory, "manifest.json");
const archivePath = path.join(directory, "artifact.zip");
const marker = "tracera_known_apple_crash_fixture";
const applicationId = "io.tracera.artifact-e2e";
const applicationVersion = "1.0.0";
const buildNumber = "42";
const version = fs.readFileSync(path.join(root, "VERSION"), "utf8").trim();
const cli = path.join(
  root,
  ".artifacts/artifact-cli",
  version,
  `tracera-artifacts-darwin-${process.arch === "arm64" ? "arm64" : "amd64"}`,
);

function collectCrashSources(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectCrashSources(full));
    } else if (entry.name.endsWith(".c") || entry.name.endsWith(".m")) {
      results.push(full);
    }
  }
  return results.sort();
}

function response(writer, result) {
  writer.statusCode = 200;
  writer.setHeader("content-type", "application/json");
  writer.setHeader("x-request-id", "request-artifact-e2e");
  writer.end(
    JSON.stringify({
      success: true,
      message: "",
      code: "SUCCESS",
      result,
      timestamp: Date.now(),
      requestId: "request-artifact-e2e",
    }),
  );
}

const received = { ticket: undefined, uploadBytes: 0, completed: false };
let origin = "";
const server = http.createServer((request, writer) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const body = Buffer.concat(chunks);
    if (
      request.method === "POST" &&
      request.url === "/api/symbols/upload-tickets"
    ) {
      if (request.headers["x-tracera-symbol-key"] !== "sym_artifact_e2e_key") {
        writer.statusCode = 401;
        writer.end();
        return;
      }
      received.ticket = JSON.parse(body.toString("utf8"));
      response(writer, {
        status: "upload_required",
        artifactId: "artifact-e2e",
        ticketId: "ticket-e2e",
        uploadUrl: `${origin}/api/symbols/uploads/ticket-e2e`,
        completeUrl: `${origin}/api/symbols/uploads/ticket-e2e/complete`,
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
      return;
    }
    if (request.method === "PUT" && request.url === "/api/symbols/uploads/ticket-e2e") {
      if (request.headers["x-tracera-symbol-key"] !== "sym_artifact_e2e_key") {
        writer.statusCode = 401;
        writer.end();
        return;
      }
      received.uploadBytes = body.length;
      response(writer, { status: "uploaded" });
      return;
    }
    if (request.method === "POST" && request.url === "/api/symbols/uploads/ticket-e2e/complete") {
      if (request.headers["x-tracera-symbol-key"] !== "sym_artifact_e2e_key") {
        writer.statusCode = 401;
        writer.end();
        return;
      }
      received.completed = true;
      response(writer, {
        status: "committed",
        artifactId: "artifact-e2e",
        symbolStatus: "ready",
      });
      return;
    }
    writer.statusCode = 404;
    writer.end();
  });
});

try {
  fs.writeFileSync(
    mainSource,
    `extern int ${marker}(int);\nint main(void) { return ${marker}(0); }\n`,
    { mode: 0o600 },
  );
  const objects = [];
  const commonFlags = [
    "-g",
    "-O0",
    "-D_DARWIN_C_SOURCE",
    "-DKSCRASH_NAMESPACE=_Tracera",
    "-I",
    includeDirectory,
    "-I",
    kscrashIncludeDirectory,
  ];
  let index = 0;
  for (const file of collectCrashSources(crashRoot)) {
    const object = path.join(directory, `obj_${index++}_${path.basename(file)}.o`);
    const flags = file.endsWith(".m") ? [...commonFlags, "-fobjc-arc"] : commonFlags;
    await execFile("clang", [...flags, "-c", file, "-o", object]);
    objects.push(object);
  }
  const mainObject = path.join(directory, "main.o");
  await execFile("clang", ["-g", "-O0", "-c", mainSource, "-o", mainObject]);
  await execFile("clang", [...objects, mainObject, "-framework", "Foundation", "-lz", "-o", binary]);
  await execFile("dsymutil", [binary, "-o", dsym]);

  await execFile(cli, [
    "manifest",
    "--input", dsym,
    "--type", "apple_dsym",
    "--application-id", applicationId,
    "--application-version", applicationVersion,
    "--build-number", buildNumber,
    "--output", manifestPath,
    "--archive", archivePath,
  ]);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const symbols = (await execFile("nm", ["-n", binary])).stdout;
  const symbol = new RegExp(`^([a-fA-F0-9]+) .* _${marker}$`, "mu").exec(symbols);
  if (!symbol) throw new Error("known Apple crash symbol is missing");
  const uuidOutput = (await execFile("dwarfdump", ["--uuid", binary])).stdout;
  const imageId = /UUID: ([A-Fa-f0-9-]+)/u.exec(uuidOutput)?.[1];
  if (!imageId) throw new Error("Apple build UUID is missing");

  const event = parseCollectRequest({
    schemaVersion: 2,
    meta: {
      sentAt: Date.now(),
      sdkName: "tracera-apple",
      sdkVersion: version,
      runtimePlatform: "ios",
      framework: "swift",
      sessionId: "session-artifact-e2e",
      clientId: "client-artifact-e2e",
      build: {
        applicationId,
        applicationVersion,
        buildNumber,
        debugArtifactId: manifest.debugArtifactId,
        nativeArchitecture: process.arch,
        imageIds: [imageId],
      },
    },
    events: [{
      eventId: "event-artifact-e2e",
      timestamp: Date.now(),
      type: "error",
      name: "native_crash",
      data: {
        severity: "fatal",
        errorName: "SIGABRT",
        message: "artifact e2e fixture",
        mechanism: "signal",
        crashedThreadId: "main",
        threads: [{
          id: "main",
          name: "main",
          crashed: true,
          frames: [{
            instructionAddress: `0x${symbol[1]}`,
            imageId,
          }],
        }],
      },
    }],
    delivery: {
      schemaVersion: 1,
      batchId: "batch-artifact-e2e",
      eventIds: ["event-artifact-e2e"],
    },
  });
  if (event.meta.build?.debugArtifactId !== manifest.debugArtifactId) {
    throw new Error("crash event and artifact manifest identity differ");
  }

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock receiver failed");
  origin = `http://127.0.0.1:${address.port}`;
  await execFile(cli, [
    "upload",
    "--manifest", manifestPath,
    "--archive", archivePath,
    "--server-url", `${origin}/api`,
    "--symbol-key", "sym_artifact_e2e_key",
  ]);
  if (
    received.ticket?.debugId !== (manifest.debugId || manifest.debugArtifactId) ||
    received.uploadBytes <= 0 ||
    !received.completed
  ) {
    throw new Error("artifact ticket/upload/complete chain is incomplete");
  }

  const restored = (await execFile(
    "dwarfdump",
    ["--lookup", `0x${symbol[1]}`, dsym],
  )).stdout;
  if (!restored.includes(marker) || !restored.includes("TraceraCrash.c")) {
    throw new Error("uploaded dSYM fixture did not restore the crash frame");
  }
  process.stdout.write(
    `verified build → manifest ${manifest.debugArtifactId} → upload → crash identity → symbolication\n`,
  );
} finally {
  await new Promise((resolve) => server.close(() => resolve()));
  fs.rmSync(directory, { recursive: true, force: true });
}
