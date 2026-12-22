#!/usr/bin/env node
/**
 * Tracera 1.0 Unified Node CLI (`tracera-cli`)
 *
 * Commands:
 *   tracera symbols upload  --server-url <url> --dir <dist> [--release <ver>] [--strip] [--strip-comment]
 *   tracera release-check   --server-url <url> --project-id <id> --baseline <v1> --target <v2>
 *                           [--window-hours 24] [--max-error-rate-delta 0.01] [--max-new-issues 0] [--json]
 *   tracera verify          --server-url <url> --access-key <key> [--json]
 *   tracera mcp init        --client <claude|cursor|codex|print> --server-url <url>
 *                           [--write-config <path>] [--install-skills <dir>]
 *
 * Note: For native iOS dSYM / Android ELF / ProGuard symbol uploads (up to 200 MiB streaming),
 * continue using the dedicated Go binary `tracera-artifacts`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { uploadSourceMaps } from "./tracera-sourcemaps.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

export function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i += 1;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function normalizeServerApiUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("Missing required --server-url (e.g. https://tracera.example.com/api)");
  }
  const trimmed = raw.trim().replace(/\/+$/u, "");
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("server-url must use http or https");
  }
  return trimmed.endsWith("/api") ? trimmed : `${trimmed}/api`;
}

export function buildMcpConfig(serverUrl, client = "claude") {
  const apiUrl = normalizeServerApiUrl(serverUrl);
  const mcpUrl = `${apiUrl}/mcp`;
  const entry = {
    type: "http",
    url: mcpUrl,
    headers: {
      Authorization: "Bearer ${TRACERA_PAT}",
    },
  };
  if (client === "codex") {
    return {
      mcp_servers: {
        tracera: {
          url: mcpUrl,
          bearer_token_env_var: "TRACERA_PAT",
        },
      },
    };
  }
  return {
    mcpServers: {
      tracera: entry,
    },
  };
}

export async function runReleaseCheck(options, fetchImpl = globalThis.fetch) {
  const apiUrl = normalizeServerApiUrl(options.serverUrl);
  const token = options.pat || process.env.TRACERA_PAT || "";
  if (!token || !token.startsWith("trp_")) {
    throw new Error("TRACERA_PAT environment variable (trp_... personal access token) is required");
  }
  if (!options.projectId || !options.baseline || !options.target) {
    throw new Error("release-check requires --project-id, --baseline, and --target");
  }
  const windowHours = Number(options.windowHours ?? 24);
  if (!Number.isFinite(windowHours) || windowHours <= 0 || windowHours > 720) {
    throw new Error("--window-hours must be between 1 and 720");
  }
  const to = Date.now();
  const from = to - Math.round(windowHours * 3_600_000);
  const params = new URLSearchParams({
    projectId: String(options.projectId),
    baselineVersion: String(options.baseline),
    targetVersion: String(options.target),
    from: String(from),
    to: String(to),
  });
  const response = await fetchImpl(`${apiUrl}/ci/versions/compare?${params.toString()}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload || payload.success !== true) {
    const code = payload?.code ?? `HTTP_${response.status}`;
    const msg = payload?.message ?? "Release check request failed";
    throw new Error(`release-check failed (${code}): ${msg}`);
  }
  const result = payload.result ?? {};
  const maxErrorRateDelta =
    options.maxErrorRateDelta !== undefined ? Number(options.maxErrorRateDelta) : 0.01;
  const maxNewIssues =
    options.maxNewIssues !== undefined ? Number(options.maxNewIssues) : 0;
  const minTargetEvents =
    options.minTargetEvents !== undefined ? Number(options.minTargetEvents) : 1;
  if (!Number.isInteger(minTargetEvents) || minTargetEvents < 0) {
    throw new Error("--min-target-events must be a non-negative integer");
  }

  const targetEventCountRaw = result.target?.eventCount;
  const targetEventCount =
    typeof targetEventCountRaw === "number" && Number.isFinite(targetEventCountRaw)
      ? targetEventCountRaw
      : null;
  const baselineErrorRate = Number(result.baseline?.errorRate ?? 0);
  const targetErrorRate =
    result.target?.errorRate === null || result.target?.errorRate === undefined
      ? null
      : Number(result.target.errorRate);
  const errorRateDelta =
    targetErrorRate === null ? null : targetErrorRate - baselineErrorRate;
  const newIssues = Array.isArray(result.newIssuesInTarget)
    ? result.newIssuesInTarget
    : [];
  const regressedIssues = Array.isArray(result.regressedIssuesInTarget)
    ? result.regressedIssuesInTarget
    : [];

  const reasons = [];
  const hasInsufficientSample =
    minTargetEvents > 0 &&
    (targetEventCount !== null
      ? targetEventCount < minTargetEvents
      : targetErrorRate === null);
  if (hasInsufficientSample) {
    reasons.push(
      `insufficient_sample: target version "${options.target}" has ${targetEventCount ?? 0} events (required >= ${minTargetEvents})`,
    );
  }
  if (
    errorRateDelta !== null &&
    Number.isFinite(maxErrorRateDelta) &&
    errorRateDelta > maxErrorRateDelta
  ) {
    reasons.push(
      `errorRate delta ${(errorRateDelta * 100).toFixed(2)}% exceeds threshold ${(maxErrorRateDelta * 100).toFixed(2)}%`,
    );
  }
  if (Number.isFinite(maxNewIssues) && newIssues.length > maxNewIssues) {
    reasons.push(`targetOnlyIssues count ${newIssues.length} exceeds threshold ${maxNewIssues}`);
  }
  if (regressedIssues.length > 0) {
    reasons.push(`regressedIssues count ${regressedIssues.length} detected`);
  }

  return {
    passed: reasons.length === 0,
    reasons,
    baselineVersion: String(options.baseline),
    targetVersion: String(options.target),
    targetEventCount,
    baselineErrorRate,
    targetErrorRate,
    errorRateDelta,
    targetOnlyIssueCount: newIssues.length,
    regressedIssueCount: regressedIssues.length,
    raw: result,
  };
}

export async function runVerify(options, fetchImpl = globalThis.fetch) {
  const apiUrl = normalizeServerApiUrl(options.serverUrl);
  const accessKey = options.accessKey || process.env.TRACERA_ACCESS_KEY || "";
  if (!accessKey) {
    throw new Error("verify requires --access-key or TRACERA_ACCESS_KEY");
  }
  const runtimePlatform = String(options.runtimePlatform || "web").trim();
  const sdkNameByPlatform = {
    web: "@tracera/browser",
    wechat_miniapp: "@tracera/wechat-miniapp",
    wechat_minigame: "@tracera/wechat-miniapp",
    ios: "tracera-apple",
    android: "tracera-android",
  };
  const sdkName = sdkNameByPlatform[runtimePlatform];
  if (!sdkName) {
    throw new Error(
      `Unsupported --runtime-platform "${runtimePlatform}". Expected one of: ${Object.keys(sdkNameByPlatform).join(", ")}`,
    );
  }
  const now = Date.now();
  const eventId = `event-cli-verify-${now}`;
  const isNative = runtimePlatform === "ios" || runtimePlatform === "android";
  const body = JSON.stringify({
    schemaVersion: 2,
    meta: {
      sentAt: now,
      sdkName,
      sdkVersion: "1.0.0",
      runtimePlatform,
      sessionId: `session-cli-verify-${now}`,
      clientId: `client-cli-verify-${now}`,
    },
    events: [
      {
        eventId,
        timestamp: now,
        type: "custom",
        name: "cli_verify_probe",
        ...(runtimePlatform === "web"
          ? { pageUrl: "https://tracera-cli.verify.local/", viewId: `view-cli-verify-${now}` }
          : {}),
        data: { source: "tracera-cli" },
      },
    ],
    ...(isNative
      ? {
          delivery: {
            schemaVersion: 1,
            batchId: `batch-cli-verify-${now}`,
            eventIds: [eventId],
          },
        }
      : {}),
  });
  const response = await fetchImpl(`${apiUrl}/collect-verify`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-tracera-access-key": accessKey,
    },
    body,
  });
  const json = await response.json().catch(() => null);
  const result = json?.result && typeof json.result === "object" ? json.result : null;
  const ok =
    response.status >= 200 &&
    response.status < 300 &&
    json?.success === true &&
    result?.ok === true;
  return {
    ok,
    status: response.status,
    requestId: response.headers?.get?.("x-request-id") ?? json?.requestId ?? null,
    authOk: result?.authOk === true,
    licenseState: typeof result?.licenseState === "string" ? result.licenseState : null,
    protocolErrors: Array.isArray(result?.protocolErrors) ? result.protocolErrors : [],
    capabilityIssues: Array.isArray(result?.capabilityIssues) ? result.capabilityIssues : [],
    code: json?.code ?? null,
    message: json?.message ?? null,
  };
}

export function runMcpInit(options) {
  const client = String(options.client || "claude").toLowerCase();
  if (!["claude", "cursor", "codex", "print"].includes(client)) {
    throw new Error("--client must be one of claude, cursor, codex, print");
  }
  const config = buildMcpConfig(options.serverUrl, client);
  const writtenFiles = [];
  if (typeof options.writeConfig === "string" && options.writeConfig.trim()) {
    const targetPath = path.resolve(options.writeConfig);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    let merged = config;
    if (fs.existsSync(targetPath)) {
      const existing = JSON.parse(fs.readFileSync(targetPath, "utf8"));
      if (existing && typeof existing === "object") {
        if (config.mcpServers) {
          merged = {
            ...existing,
            mcpServers: { ...(existing.mcpServers ?? {}), ...config.mcpServers },
          };
        } else if (config.mcp_servers) {
          merged = {
            ...existing,
            mcp_servers: { ...(existing.mcp_servers ?? {}), ...config.mcp_servers },
          };
        }
      }
    }
    fs.writeFileSync(targetPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
    writtenFiles.push(targetPath);
  }
  const installedSkills = [];
  if (typeof options.installSkills === "string" && options.installSkills.trim()) {
    const targetDir = path.resolve(options.installSkills);
    fs.mkdirSync(targetDir, { recursive: true });
    for (const skillName of ["tracera-fix", "tracera-release-check", "tracera-user-trace"]) {
      const src = path.join(REPO_ROOT, "skills", skillName, "SKILL.md");
      if (!fs.existsSync(src)) continue;
      const dstDir = path.join(targetDir, skillName);
      fs.mkdirSync(dstDir, { recursive: true });
      const dst = path.join(dstDir, "SKILL.md");
      fs.copyFileSync(src, dst);
      installedSkills.push(dst);
    }
  }
  return { client, config, writtenFiles, installedSkills };
}

export async function runCli(
  argv,
  io = { stdout: process.stdout, stderr: process.stderr },
  deps = {},
) {
  const uploadSourceMapsImpl = deps.uploadSourceMaps ?? uploadSourceMaps;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const { positionals, flags } = parseArgs(argv);
  const [cmd, sub] = positionals;

  if (!cmd || flags.help || flags.h) {
    io.stdout.write(
      [
        "Tracera CLI v1.0.0",
        "",
        "Commands:",
        "  symbols upload  Upload Web/MiniApp JS SourceMaps (uses TRACERA_SYMBOL_KEY)",
        "  release-check   Compare target appVersion vs baseline via /api/ci/versions/compare (uses TRACERA_PAT)",
        "  verify          Run a read-only protocol-v2 dry-run probe against /api/collect-verify",
        "  mcp init        Generate/write MCP config and optionally install Tracera Skills",
        "",
        "Note: Native iOS dSYM / Android ELF / ProGuard symbol uploads use the `tracera-artifacts` Go binary.",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (cmd === "symbols" && sub === "upload") {
    if (flags.native) {
      io.stderr.write(
        "Native iOS dSYM / Android ELF / ProGuard uploads are handled by the Go `tracera-artifacts` binary.\n",
      );
      return 2;
    }
    const apiUrl = normalizeServerApiUrl(flags["server-url"]);
    const symbolKey = flags["symbol-key"] || process.env.TRACERA_SYMBOL_KEY || "";
    if (!symbolKey) {
      throw new Error("Missing TRACERA_SYMBOL_KEY (or --symbol-key)");
    }
    const dir = flags.dir;
    if (typeof dir !== "string" || !dir.trim()) {
      throw new Error("Missing required --dir <dist-directory>");
    }
    const result = await uploadSourceMapsImpl({
      serverUrl: apiUrl,
      symbolKey,
      dir: path.resolve(dir),
      releaseVersion: typeof flags.release === "string" ? flags.release : undefined,
      strip: Boolean(flags.strip),
      stripComment: Boolean(flags["strip-comment"]),
      fetch: fetchImpl,
    });
    io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }

  if (cmd === "release-check") {
    const report = await runReleaseCheck(
      {
        serverUrl: flags["server-url"],
        projectId: flags["project-id"],
        baseline: flags.baseline,
        target: flags.target,
        windowHours: flags["window-hours"],
        maxErrorRateDelta: flags["max-error-rate-delta"],
        maxNewIssues: flags["max-new-issues"],
        minTargetEvents: flags["min-target-events"],
        pat: typeof flags.pat === "string" ? flags.pat : undefined,
      },
      fetchImpl,
    );
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      const targetRateDisplay =
        report.targetErrorRate === null
          ? "--"
          : `${(report.targetErrorRate * 100).toFixed(2)}%`;
      io.stdout.write(
        `[${report.passed ? "PASS" : "FAIL"}] ${report.baselineVersion} -> ${report.targetVersion}: errorRate ${(report.baselineErrorRate * 100).toFixed(2)}% -> ${targetRateDisplay}, newIssues=${report.targetOnlyIssueCount}, regressed=${report.regressedIssueCount}\n`,
      );
      for (const reason of report.reasons) {
        io.stdout.write(`  - ${reason}\n`);
      }
    }
    return report.passed ? 0 : 1;
  }

  if (cmd === "verify") {
    const res = await runVerify(
      {
        serverUrl: flags["server-url"],
        accessKey: typeof flags["access-key"] === "string" ? flags["access-key"] : undefined,
        runtimePlatform:
          typeof flags["runtime-platform"] === "string" ? flags["runtime-platform"] : undefined,
      },
      fetchImpl,
    );
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      io.stdout.write(
        `[${res.ok ? "OK" : "FAIL"}] POST /api/collect-verify status=${res.status} authOk=${res.authOk} licenseState=${res.licenseState ?? "--"} protocolErrors=${res.protocolErrors.length} capabilityIssues=${res.capabilityIssues.length} requestId=${res.requestId ?? "--"}\n`,
      );
    }
    return res.ok ? 0 : 1;
  }

  if (cmd === "mcp" && sub === "init") {
    const out = runMcpInit({
      client: flags.client,
      serverUrl: flags["server-url"],
      writeConfig: flags["write-config"],
      installSkills: flags["install-skills"],
    });
    io.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  }

  io.stderr.write(`Unknown command: ${positionals.join(" ")}\n`);
  return 2;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 2;
    });
}
