import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const root = path.resolve(import.meta.dirname, "..");
const probeDir = path.join(root, "probes", "ios-simulator");
const bundleId = "io.tracera.ios.liveprobe";
const version = fs.readFileSync(path.join(root, "VERSION"), "utf8").trim();

function requireEnv(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function resolveSimulator() {
  const explicit = String(process.env.TRACERA_IOS_SIMULATOR_UDID || "").trim();
  if (explicit) {
    return { udid: explicit, name: explicit };
  }
  const raw = execFileSync("xcrun", ["simctl", "list", "devices", "available", "--json"], {
    encoding: "utf8",
  });
  const parsed = JSON.parse(raw);
  const candidates = [];
  for (const [runtime, list] of Object.entries(parsed?.devices || {})) {
    if (!runtime.includes("SimRuntime.iOS-") || !Array.isArray(list)) continue;
    for (const device of list) {
      if (!device?.isAvailable) continue;
      if (!String(device.name || "").includes("iPhone")) continue;
      candidates.push({
        udid: String(device.udid),
        name: String(device.name),
        state: String(device.state || ""),
        runtime,
      });
    }
  }
  if (candidates.length === 0) {
    throw new Error("No available iPhone iOS Simulator found.");
  }
  candidates.sort((a, b) => {
    const ab = a.state === "Booted" ? 1 : 0;
    const bb = b.state === "Booted" ? 1 : 0;
    if (ab !== bb) return bb - ab;
    return b.runtime.localeCompare(a.runtime);
  });
  const selected = candidates[0];
  if (selected.state !== "Booted") {
    execFileSync("xcrun", ["simctl", "boot", selected.udid], { stdio: "inherit" });
    execFileSync("xcrun", ["simctl", "bootstatus", selected.udid, "-b"], { stdio: "inherit" });
  }
  return selected;
}

function resolveArtifactsCli() {
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  const candidate = path.join(
    root,
    ".artifacts",
    "artifact-cli",
    version,
    `tracera-artifacts-darwin-${arch}`,
  );
  if (!fs.existsSync(candidate)) {
    execFileSync("node", [path.join(root, "scripts", "build-artifact-cli.mjs")], {
      cwd: root,
      stdio: "inherit",
    });
  }
  return candidate;
}

async function waitForFile(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, "utf8").trim();
      if (text.startsWith("{") && text.endsWith("}")) {
        return JSON.parse(text);
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for probe result file: ${filePath}`);
}

async function launchSimulatorApp(udid, envVars, expectCrash) {
  const childEnv = { ...process.env };
  for (const [k, v] of Object.entries(envVars)) {
    childEnv[`SIMCTL_CHILD_${k}`] = String(v);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      "xcrun",
      ["simctl", "launch", "--console-pty", "--terminate-running-process", udid, bundleId],
      { env: childEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Simulator launch timed out (expectCrash=${expectCrash})`));
    }, 45_000);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function main() {
  if (process.platform !== "darwin") {
    throw new Error("iOS Simulator live probe requires macOS.");
  }
  const serverUrl = requireEnv("TRACERA_LIVE_SERVER_URL");
  const accessKey = requireEnv("TRACERA_LIVE_ACCESS_KEY");
  const symbolKey = requireEnv("TRACERA_SYMBOL_KEY");
  const marker = String(process.env.TRACERA_LIVE_MARKER || `ios-${Date.now()}`).trim();
  const simulator = resolveSimulator();
  const cli = resolveArtifactsCli();

  // 1. Generate Xcode project and build Simulator .app + .app.dSYM
  const derivedData = path.join(probeDir, "build", "DerivedData");
  execFileSync("xcodegen", ["generate"], { cwd: probeDir, stdio: "inherit" });
  execFileSync(
    "xcodebuild",
    [
      "-project",
      path.join(probeDir, "TraceraIosLiveProbe.xcodeproj"),
      "-scheme",
      "TraceraIosLiveProbe",
      "-configuration",
      "Debug",
      "-sdk",
      "iphonesimulator",
      "-destination",
      `platform=iOS Simulator,id=${simulator.udid}`,
      "-derivedDataPath",
      derivedData,
      "DEBUG_INFORMATION_FORMAT=dwarf-with-dsym",
      "build",
    ],
    { cwd: probeDir, stdio: "inherit" },
  );

  const productsDir = path.join(derivedData, "Build", "Products", "Debug-iphonesimulator");
  const appPath = path.join(productsDir, "TraceraIosLiveProbe.app");
  const dsymPath = path.join(productsDir, "TraceraIosLiveProbe.app.dSYM");
  if (!fs.existsSync(appPath)) {
    throw new Error(`Built simulator app not found at ${appPath}`);
  }
  if (!fs.existsSync(dsymPath)) {
    execFileSync("dsymutil", [path.join(appPath, "TraceraIosLiveProbe"), "-o", dsymPath], {
      stdio: "inherit",
    });
  }

  // 2. Build & upload real dSYM via Go tracera-artifacts CLI
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tracera-ios-live-probe-"));
  const manifestPath = path.join(workDir, "dsym-manifest.json");
  const archivePath = path.join(workDir, "dsym-artifact.zip");
  const businessServer = http.createServer((req, res) => {
    const isErrorEndpoint = (req.url || "").startsWith("/business/error");
    res.writeHead(isErrorEndpoint ? 500 : 200, {
      "content-type": "application/json",
      "x-request-id": String(req.headers["x-request-id"] || `ios-biz-${marker}`),
      traceparent: String(
        req.headers.traceparent || "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      ),
    });
    res.end(JSON.stringify(isErrorEndpoint ? { ok: false, error: "probe_http_500", marker } : { ok: true, marker }));
  });
  await new Promise((resolve) => businessServer.listen(0, "127.0.0.1", resolve));
  const bizPort = businessServer.address().port;
  const businessUrl = `http://127.0.0.1:${bizPort}/business/checkout`;
  try {
    execFileSync(
      cli,
      [
        "manifest",
        "--input",
        dsymPath,
        "--type",
        "dsym",
        "--application-id",
        bundleId,
        "--application-version",
        "1.0.0",
        "--build-number",
        "100",
        "--output",
        manifestPath,
        "--archive",
        archivePath,
      ],
      { stdio: "inherit" },
    );
    const dsymManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const allowImmutableReuse = process.env.TRACERA_PROBE_REUSE_EXISTING === "1";
    try {
      execFileSync(
        cli,
        [
          "upload",
          "--server-url",
          serverUrl,
          "--manifest",
          manifestPath,
          "--archive",
          archivePath,
        ],
        {
          env: { ...process.env, TRACERA_SYMBOL_KEY: symbolKey },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (uploadErr) {
      const cliOutput = `${String(uploadErr?.stdout || "")}\n${String(uploadErr?.stderr || "")}`;
      if (allowImmutableReuse && /SYMBOL_ARTIFACT_IMMUTABLE|HTTP status 409\b/u.test(cliOutput)) {
        console.log("[ios-live-probe] dSYM artifact already uploaded on reused app (HTTP 409 immutable), reusing existing ready symbol.");
      } else {
        throw uploadErr;
      }
    }

    // 3. Install probe app on simulator & prepare app-container paths (sandbox-safe on all iOS versions)
    try {
      execFileSync("xcrun", ["simctl", "terminate", simulator.udid, bundleId], {
        stdio: "ignore",
      });
    } catch {
      // ignore if not running
    }
    try {
      execFileSync("xcrun", ["simctl", "uninstall", simulator.udid, bundleId], {
        stdio: "ignore",
      });
    } catch {
      // ignore if not installed yet
    }
    execFileSync("xcrun", ["simctl", "install", simulator.udid, appPath], {
      stdio: "inherit",
    });

    const appDataContainer = execFileSync(
      "xcrun",
      ["simctl", "get_app_container", simulator.udid, bundleId, "data"],
      { encoding: "utf8" },
    ).trim();
    const probeRunDir = path.join(appDataContainer, "Documents", `probe-${marker}`);
    const outboxDir = path.join(probeRunDir, "outbox");
    fs.mkdirSync(outboxDir, { recursive: true });
    const phase1ResultPath = path.join(probeRunDir, "phase1-result.json");
    const phase2ResultPath = path.join(probeRunDir, "phase2-result.json");

    // Phase 1: Normal telemetry + real SIGABRT crash
    await launchSimulatorApp(
      simulator.udid,
      {
        TRACERA_PROBE_MODE: "normal_then_crash",
        TRACERA_PROBE_SERVER_URL: serverUrl,
        TRACERA_PROBE_BUSINESS_URL: businessUrl,
        TRACERA_PROBE_ACCESS_KEY: accessKey,
        TRACERA_PROBE_MARKER: marker,
        TRACERA_PROBE_OUTBOX_DIR: outboxDir,
        TRACERA_PROBE_RESULT_PATH: phase1ResultPath,
      },
      true,
    );
    const phase1 = await waitForFile(phase1ResultPath, 15_000);
    // Allow KSCrash signal handler a brief beat to finish syncing pending-crash.bin
    let pendingCrashBytes = 0;
    for (let i = 0; i < 20; i += 1) {
      const pendingPath = path.join(outboxDir, "pending-crash.bin");
      if (fs.existsSync(pendingPath)) {
        pendingCrashBytes = fs.statSync(pendingPath).size;
        if (pendingCrashBytes > 0) break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (pendingCrashBytes <= 0) {
      throw new Error(`Phase 1 crashed without writing pending-crash.bin in ${outboxDir}`);
    }

    // Phase 2: Relaunch to recover pending-crash.bin and flush native_crash to live collector
    await launchSimulatorApp(
      simulator.udid,
      {
        TRACERA_PROBE_MODE: "recover",
        TRACERA_PROBE_SERVER_URL: serverUrl,
        TRACERA_PROBE_ACCESS_KEY: accessKey,
        TRACERA_PROBE_MARKER: marker,
        TRACERA_PROBE_OUTBOX_DIR: outboxDir,
        TRACERA_PROBE_RESULT_PATH: phase2ResultPath,
      },
      false,
    );
    const phase2 = await waitForFile(phase2ResultPath, 25_000);

    const summary = {
      target: "ios",
      ok: Boolean(phase1.ok && phase2.ok && phase2.pendingCrashBeforeRecovery && !phase2.pendingCrashAfterRecovery),
      marker,
      simulator: { udid: simulator.udid, name: simulator.name },
      dsym: {
        debugArtifactId: dsymManifest.debugArtifactId,
        debugId: dsymManifest.debugId || dsymManifest.binaryImages?.[0]?.uuid || "",
        arch: dsymManifest.arch || dsymManifest.binaryImages?.[0]?.arch || "arm64",
      },
      pendingCrashBytes,
      phase1,
      phase2,
      expectedSymbolFunction: "triggerFatalCrashSite",
    };

    const outputPath = String(process.env.TRACERA_PROBE_SUMMARY_OUT || "").trim();
    if (outputPath) {
      fs.writeFileSync(outputPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    }
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    if (!summary.ok) {
      process.exitCode = 1;
    }
  } finally {
    await new Promise((resolve) => businessServer.close(() => resolve()));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("[ios-live-probe] FAILED:", error);
  process.exit(1);
});
