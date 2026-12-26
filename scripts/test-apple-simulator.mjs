import { execFileSync } from "node:child_process";
import path from "node:path";
import process from "node:process";

const root = path.resolve(import.meta.dirname, "..");
const applePackageDir = path.join(root, "native", "apple");

if (process.platform !== "darwin") {
  throw new Error(
    "iOS Simulator verification requires macOS with Xcode installed.",
  );
}

function resolveSimulatorDestination() {
  const explicitId = String(process.env.TRACERA_IOS_SIMULATOR_UDID || "").trim();
  if (explicitId) {
    return { udid: explicitId, label: explicitId };
  }
  const raw = execFileSync(
    "xcrun",
    ["simctl", "list", "devices", "available", "--json"],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(raw);
  const devicesByRuntime = parsed?.devices || {};
  const candidates = [];
  for (const [runtime, list] of Object.entries(devicesByRuntime)) {
    if (!runtime.includes("SimRuntime.iOS-")) continue;
    if (!Array.isArray(list)) continue;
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
    throw new Error(
      "No available iPhone iOS Simulator found. Install an iOS Simulator runtime in Xcode.",
    );
  }
  // Prefer an already-booted iPhone simulator, then the newest runtime.
  candidates.sort((left, right) => {
    const leftBooted = left.state === "Booted" ? 1 : 0;
    const rightBooted = right.state === "Booted" ? 1 : 0;
    if (leftBooted !== rightBooted) return rightBooted - leftBooted;
    return right.runtime.localeCompare(left.runtime);
  });
  const selected = candidates[0];
  return {
    udid: selected.udid,
    label: `${selected.name} (${selected.state || "Shutdown"}, ${selected.udid})`,
  };
}

const destination = resolveSimulatorDestination();
const liveServerUrl = String(process.env.TRACERA_LIVE_SERVER_URL || "").trim();
const liveAccessKey = String(process.env.TRACERA_LIVE_ACCESS_KEY || "").trim();
const liveMode = Boolean(liveServerUrl && liveAccessKey);

process.stdout.write(
  `[apple:sim:test] running TraceraTests on iOS Simulator: ${destination.label}${
    liveMode ? ` (live collector: ${liveServerUrl})` : " (offline simulator suite)"
  }\n`,
);

const args = [
  "test",
  "-scheme",
  "Tracera-Package",
  "-destination",
  `platform=iOS Simulator,id=${destination.udid}`,
];

if (process.env.TRACERA_IOS_SIMULATOR_ONLY_LIVE === "1") {
  if (!liveMode) {
    throw new Error(
      "TRACERA_IOS_SIMULATOR_ONLY_LIVE=1 requires TRACERA_LIVE_SERVER_URL and TRACERA_LIVE_ACCESS_KEY.",
    );
  }
  args.push(
    "-only-testing:TraceraTests/TraceraTests/testLiveCollectorEndToEndWhenConfigured",
  );
}

// Forward TRACERA_LIVE_* env vars to the iOS Simulator test process via TEST_RUNNER_ prefix.
const env = { ...process.env };
if (liveMode) {
  env.TEST_RUNNER_TRACERA_LIVE_SERVER_URL = liveServerUrl;
  env.TEST_RUNNER_TRACERA_LIVE_ACCESS_KEY = liveAccessKey;
  if (process.env.TRACERA_LIVE_MARKER) {
    env.TEST_RUNNER_TRACERA_LIVE_MARKER = process.env.TRACERA_LIVE_MARKER;
  }
}

execFileSync("xcodebuild", args, {
  cwd: applePackageDir,
  env,
  stdio: "inherit",
});
