import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { DOCKER_IMAGE, ANDROID_NDK_VERSION } from "./build-android-in-docker.mjs";

const root = path.resolve(import.meta.dirname, "..");
const probeDir = path.join(root, "probes", "android-emulator");
const packageName = "io.tracera.android.liveprobe";
const avdName = String(process.env.TRACERA_ANDROID_AVD || "tracera_api35_arm64").trim();
const version = fs.readFileSync(path.join(root, "VERSION"), "utf8").trim();

const ANDROID_HOME =
  String(process.env.ANDROID_HOME || "").trim() ||
  "/opt/homebrew/share/android-commandlinetools";
const JAVA_HOME =
  String(process.env.JAVA_HOME || "").trim() ||
  "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home";
const ADB = path.join(ANDROID_HOME, "platform-tools", "adb");
const EMULATOR = path.join(ANDROID_HOME, "emulator", "emulator");

function requireEnv(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function resolveArtifactsCli() {
  const hostOs = process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : process.platform;
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  const candidate = path.join(
    root,
    ".artifacts",
    "artifact-cli",
    version,
    `tracera-artifacts-${hostOs}-${arch}`,
  );
  if (!fs.existsSync(candidate)) {
    execFileSync("node", [path.join(root, "scripts", "build-artifact-cli.mjs")], {
      cwd: root,
      stdio: "inherit",
    });
  }
  return candidate;
}

function buildProbeJniWithDocker() {
  const unstrippedDir = path.join(probeDir, "build", "probe-unstripped", "arm64-v8a");
  const jniLibsDir = path.join(probeDir, "app", "src", "main", "jniLibs", "arm64-v8a");
  fs.mkdirSync(unstrippedDir, { recursive: true });
  fs.mkdirSync(jniLibsDir, { recursive: true });

  const cSource = path.join(probeDir, "app", "src", "main", "cpp", "probe_jni.c");
  const outSo = path.join(unstrippedDir, "libtracera_probe_jni.so");
  const clangPath = `/opt/android-sdk/ndk/${ANDROID_NDK_VERSION}/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android23-clang`;

  execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--platform",
      "linux/amd64",
      "-v",
      `${probeDir}:/probe`,
      DOCKER_IMAGE,
      clangPath,
      "-shared",
      "-fPIC",
      "-g",
      "-O0",
      "-fno-omit-frame-pointer",
      "-Wl,-z,max-page-size=16384",
      "-Wl,--build-id=sha1",
      "-o",
      "/probe/build/probe-unstripped/arm64-v8a/libtracera_probe_jni.so",
      "/probe/app/src/main/cpp/probe_jni.c",
    ],
    { stdio: "inherit" },
  );

  if (!fs.existsSync(outSo)) {
    throw new Error(`Failed to build ${outSo} from ${cSource}`);
  }
  fs.copyFileSync(outSo, path.join(jniLibsDir, "libtracera_probe_jni.so"));
  return outSo;
}

function buildProbeApk() {
  const mavenRepo = path.join(root, ".artifacts", "native", version, "android", "maven");
  const candidateRepo = path.join(
    root,
    "native",
    "android",
    "tracera-android",
    "build",
    "candidate-repository",
  );
  if (!fs.existsSync(mavenRepo) && !fs.existsSync(candidateRepo)) {
    throw new Error(
      "Missing Android SDK candidate Maven repository. Run `pnpm native:candidate` in tracera-sdk first.",
    );
  }
  fs.writeFileSync(
    path.join(probeDir, "local.properties"),
    `sdk.dir=${ANDROID_HOME}\n`,
    "utf8",
  );
  execFileSync(
    path.join(root, "native", "android", "gradlew"),
    ["-p", probeDir, ":app:assembleRelease", "--no-daemon"],
    {
      cwd: root,
      env: {
        ...process.env,
        ANDROID_HOME,
        ANDROID_SDK_ROOT: ANDROID_HOME,
        JAVA_HOME,
        PATH: `${path.join(JAVA_HOME, "bin")}:${path.join(ANDROID_HOME, "platform-tools")}:${process.env.PATH || ""}`,
      },
      stdio: "inherit",
    },
  );
  const apkPath = path.join(probeDir, "app", "build", "outputs", "apk", "release", "app-release.apk");
  const mappingPath = path.join(probeDir, "app", "build", "outputs", "mapping", "release", "mapping.txt");
  if (!fs.existsSync(apkPath)) {
    throw new Error(`Built Android probe APK missing at ${apkPath}`);
  }
  if (!fs.existsSync(mappingPath)) {
    throw new Error(`Built R8 mapping.txt missing at ${mappingPath}`);
  }
  return { apkPath, mappingPath };
}

function listOnlineEmulators() {
  const out = execFileSync(ADB, ["devices"], { encoding: "utf8" });
  return out
    .split(/\r?\n/u)
    .slice(1)
    .map((line) => line.trim().split(/\s+/u))
    .filter((parts) => parts.length >= 2 && parts[1] === "device" && parts[0].startsWith("emulator-"))
    .map((parts) => parts[0]);
}

async function ensureEmulatorBooted() {
  const existing = listOnlineEmulators();
  if (existing.length > 0) {
    return { serial: existing[0], spawned: null };
  }
  const child = spawn(
    EMULATOR,
    [
      "-avd",
      avdName,
      "-no-window",
      "-no-audio",
      "-no-boot-anim",
      "-no-snapshot-save",
      "-gpu",
      "swiftshader_indirect",
    ],
    {
      env: { ...process.env, ANDROID_HOME, ANDROID_SDK_ROOT: ANDROID_HOME },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const deadline = Date.now() + 180_000;
  let serial = "";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Android emulator exited early with code ${child.exitCode}`);
    }
    const online = listOnlineEmulators();
    if (online.length > 0) {
      serial = online[0];
      let bootCompleted = "";
      try {
        bootCompleted = execFileSync(
          ADB,
          ["-s", serial, "shell", "getprop", "sys.boot_completed"],
          { encoding: "utf8" },
        ).trim();
      } catch {
        bootCompleted = "";
      }
      if (bootCompleted === "1") {
        // Give PackageManager/ActivityManager a short settle window
        await new Promise((r) => setTimeout(r, 2_000));
        return { serial, spawned: child };
      }
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  child.kill("SIGKILL");
  throw new Error(`Timed out waiting for Android AVD '${avdName}' to finish booting`);
}

function adb(serial, args, options = {}) {
  return execFileSync(ADB, ["-s", serial, ...args], {
    encoding: "utf8",
    ...options,
  });
}

async function waitForAppResult(serial, resultName, expectedMarker, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const targetPath = `/sdcard/Android/data/${packageName}/files/${resultName}`;
  while (Date.now() < deadline) {
    try {
      const text = adb(serial, ["shell", "cat", targetPath]).trim();
      if (text.startsWith("{") && text.endsWith("}")) {
        const parsed = JSON.parse(text);
        if (!expectedMarker || !parsed.marker || parsed.marker === expectedMarker) {
          return parsed;
        }
      }
    } catch {
      // file not written yet
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(`Timed out waiting for Android probe result ${targetPath} (marker=${expectedMarker})`);
}

async function waitForProcessExit(serial, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const pid = adb(serial, ["shell", "pidof", packageName]).trim();
      if (!pid) return true;
    } catch {
      // `pidof` exits with status 1 when no process matches (i.e. process already exited/crashed)
      return true;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function launchPhase(serial, extras) {
  const args = [
    "shell",
    "am",
    "start",
    "-S",
    "-W",
    "-n",
    `${packageName}/io.tracera.probe.MainActivity`,
  ];
  for (const [k, v] of Object.entries(extras)) {
    if (v !== undefined && v !== null && String(v) !== "") {
      args.push("--es", k, String(v));
    }
  }
  try {
    adb(serial, args, { stdio: "inherit" });
  } catch (error) {
    const secret = String(extras.access_key || "");
    const rawMsg = error instanceof Error ? error.message : String(error);
    const sanitized = secret ? rawMsg.split(secret).join("[REDACTED]") : rawMsg;
    throw new Error(`Android adb launchPhase failed (mode=${extras.mode || "unknown"}): ${sanitized}`);
  }
}

async function main() {
  const hostServerUrl = requireEnv("TRACERA_LIVE_SERVER_URL");
  const accessKey = requireEnv("TRACERA_LIVE_ACCESS_KEY");
  const symbolKey = requireEnv("TRACERA_SYMBOL_KEY");
  const marker = String(process.env.TRACERA_LIVE_MARKER || `android-${Date.now()}`).trim();
  const emulatorServerUrl = hostServerUrl
    .replace("http://127.0.0.1", "http://10.0.2.2")
    .replace("http://localhost", "http://10.0.2.2");
  const cli = resolveArtifactsCli();

  // 1. Build 16KB unstripped JNI .so (Docker NDK r28) + R8 release APK (native macOS Gradle)
  const unstrippedSoPath = buildProbeJniWithDocker();
  const { apkPath, mappingPath } = buildProbeApk();

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tracera-android-live-probe-"));
  const businessServer = http.createServer((req, res) => {
    const isErrorEndpoint = (req.url || "").startsWith("/business/error");
    res.writeHead(isErrorEndpoint ? 500 : 200, {
      "content-type": "application/json",
      "x-request-id": String(req.headers["x-request-id"] || `android-biz-${marker}`),
      traceparent: String(
        req.headers.traceparent || "00-6ac92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      ),
    });
    res.end(JSON.stringify(isErrorEndpoint ? { ok: false, error: "probe_http_500", marker } : { ok: true, marker }));
  });
  await new Promise((resolve) => businessServer.listen(0, "0.0.0.0", resolve));
  const bizPort = businessServer.address().port;
  const businessUrl = `http://10.0.2.2:${bizPort}/business/checkout`;
  let emulatorHandle = null;
  try {
    // 2. Build & upload BOTH ProGuard mapping.txt AND unstripped ELF .so via Go tracera-artifacts CLI
    const pgManifestPath = path.join(workDir, "proguard-manifest.json");
    const pgArchivePath = path.join(workDir, "proguard-artifact.zip");
    execFileSync(
      cli,
      [
        "manifest",
        "--input",
        mappingPath,
        "--type",
        "proguard",
        "--application-id",
        packageName,
        "--application-version",
        "1.0.0",
        "--build-number",
        "100",
        "--output",
        pgManifestPath,
        "--archive",
        pgArchivePath,
      ],
      { stdio: "inherit" },
    );
    const allowImmutableReuse = process.env.TRACERA_PROBE_REUSE_EXISTING === "1";
    const uploadSymbol = (label, manifest, archive) => {
      try {
        execFileSync(
          cli,
          ["upload", "--server-url", hostServerUrl, "--manifest", manifest, "--archive", archive],
          {
            env: { ...process.env, TRACERA_SYMBOL_KEY: symbolKey },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
      } catch (uploadErr) {
        const cliOutput = `${String(uploadErr?.stdout || "")}\n${String(uploadErr?.stderr || "")}`;
        if (allowImmutableReuse && /SYMBOL_ARTIFACT_IMMUTABLE|HTTP status 409\b/u.test(cliOutput)) {
          console.log(`[android-live-probe] ${label} artifact already uploaded on reused app (HTTP 409 immutable), reusing existing ready symbol.`);
        } else {
          throw uploadErr;
        }
      }
    };

    const pgManifest = JSON.parse(fs.readFileSync(pgManifestPath, "utf8"));
    const mappingId = String(pgManifest.mappingId || pgManifest.debugArtifactId || "");
    uploadSymbol("ProGuard", pgManifestPath, pgArchivePath);

    const elfManifestPath = path.join(workDir, "elf-manifest.json");
    const elfArchivePath = path.join(workDir, "elf-artifact.zip");
    execFileSync(
      cli,
      [
        "manifest",
        "--input",
        unstrippedSoPath,
        "--type",
        "elf",
        "--application-id",
        packageName,
        "--application-version",
        "1.0.0",
        "--build-number",
        "100",
        "--output",
        elfManifestPath,
        "--archive",
        elfArchivePath,
      ],
      { stdio: "inherit" },
    );
    const elfManifest = JSON.parse(fs.readFileSync(elfManifestPath, "utf8"));
    uploadSymbol("ELF", elfManifestPath, elfArchivePath);

    // 3. Boot/attach headless Android Emulator and install fresh probe APK
    emulatorHandle = await ensureEmulatorBooted();
    const serial = emulatorHandle.serial;
    try {
      adb(serial, ["uninstall", packageName], { stdio: "ignore" });
    } catch {
      // ignore if not installed yet
    }
    adb(serial, ["install", "-r", apkPath], { stdio: "inherit" });
    try {
      adb(serial, ["shell", "rm", "-f", `/sdcard/Android/data/${packageName}/files/phase1.json`, `/sdcard/Android/data/${packageName}/files/phase2.json`, `/sdcard/Android/data/${packageName}/files/phase3.json`], { stdio: "ignore" });
    } catch {
      // ignore if directory does not exist yet
    }

    // Phase 1: Normal telemetry + real R8-obfuscated uncaught Java crash
    launchPhase(serial, {
      mode: "normal_then_java_crash",
      server_url: emulatorServerUrl,
      business_url: businessUrl,
      access_key: accessKey,
      marker,
      mapping_id: mappingId,
      result_name: "phase1.json",
    });
    const phase1 = await waitForAppResult(serial, "phase1.json", marker, 30_000);
    await waitForProcessExit(serial, 15_000);

    // Phase 2: Relaunch to recover pending Java crash, flush, then trigger real native SIGSEGV in libtracera_probe_jni.so
    adb(serial, ["logcat", "-c"], { stdio: "ignore" });
    launchPhase(serial, {
      mode: "recover_java_then_native_crash",
      server_url: emulatorServerUrl,
      business_url: businessUrl,
      access_key: accessKey,
      marker,
      mapping_id: mappingId,
      result_name: "phase2.json",
    });
    const phase2 = await waitForAppResult(serial, "phase2.json", marker, 30_000);
    await waitForProcessExit(serial, 15_000);
    const phase2CrashLog = adb(serial, ["logcat", "-d", "-s", "DEBUG:I", "TraceraAndroidProbe:V", "AndroidRuntime:E"], { stdio: "pipe" })
      .split(/\r?\n/u)
      .filter((l) => l.trim().length > 0)
      .slice(0, 45);

    // Phase 3: Relaunch to recover pending-native-crash.bin and flush native_crash to live collector
    launchPhase(serial, {
      mode: "recover",
      server_url: emulatorServerUrl,
      business_url: businessUrl,
      access_key: accessKey,
      marker,
      mapping_id: mappingId,
      result_name: "phase3.json",
    });
    const phase3 = await waitForAppResult(serial, "phase3.json", marker, 30_000);

    const summary = {
      target: "android",
      ok: Boolean(
        phase1.ok &&
          phase2.ok &&
          phase3.ok &&
          phase2.pendingJavaBefore &&
          !phase2.pendingJavaAfter &&
          phase3.pendingNativeBefore &&
          !phase3.pendingNativeAfter,
      ),
      marker,
      emulator: { serial, avdName },
      proguard: {
        debugArtifactId: pgManifest.debugArtifactId,
        mappingId,
      },
      elf: {
        debugArtifactId: elfManifest.debugArtifactId,
        debugId: elfManifest.debugId || elfManifest.binaryImages?.[0]?.buildId || "",
        abi: elfManifest.arch || elfManifest.binaryImages?.[0]?.abi || "arm64-v8a",
      },
      phase1,
      phase2,
      phase3,
      phase2CrashLog,
      expectedProguardMethod: "executeObfuscatedCheckout",
      expectedElfFunction: "tracera_android_probe_native_segv_site",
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
    if (emulatorHandle?.spawned && process.env.TRACERA_ANDROID_KEEP_EMULATOR !== "1") {
      try {
        adb(emulatorHandle.serial, ["emu", "kill"], { stdio: "ignore" });
      } catch {
        emulatorHandle.spawned.kill("SIGTERM");
      }
    }
    await new Promise((resolve) => businessServer.close(() => resolve()));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("[android-live-probe] FAILED:", error);
  process.exit(1);
});
