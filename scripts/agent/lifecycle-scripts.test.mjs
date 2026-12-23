import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { agentInstallCommands } from "./install-reference.mjs";

const BUILD = fileURLToPath(new URL("../../agent/system/build/", import.meta.url));
const windowsOnly = { skip: process.platform !== "win32" && "requires Windows PowerShell 5.1" };
const shellOnly = { skip: spawnSync("sh", ["-c", "exit 0"]).status !== 0 && "requires sh" };

function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tracera-lifecycle-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return directory;
}

function powershell(args) {
  return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args], {
    encoding: "utf8",
  });
}

test("windows-run.ps1 keeps an Agent alive that logs to stderr and reports its exit code", windowsOnly, async (t) => {
  const root = temporary(t);
  fs.mkdirSync(path.join(root, "bin"));
  fs.copyFileSync(path.join(BUILD, "windows-run.ps1"), path.join(root, "windows-run.ps1"));
  const source = path.join(root, "stub.cs");
  fs.writeFileSync(
    source,
    `class Stub { static int Main() {
       System.Console.Error.WriteLine("level=INFO first");
       System.Threading.Thread.Sleep(3000);
       System.Console.Error.WriteLine("level=INFO still running");
       return 7; } }`,
  );
  const binary = path.join(root, "bin", "tracera-agent.exe");
  const compiled = powershell([
    "-Command",
    `Add-Type -Path '${source}' -OutputAssembly '${binary}' -OutputType ConsoleApplication`,
  ]);
  assert.equal(compiled.status, 0, compiled.stderr);

  const child = spawn("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "windows-run.ps1"),
  ]);
  const status = await new Promise((resolve) => child.on("exit", resolve));
  const log = fs.readFileSync(path.join(root, "logs", "agent.log"), "utf8");
  assert.match(log, /first/u);
  assert.match(log, /still running/u);
  assert.equal(status, 7);
});

test("windows installer refuses a root prepared by an ordinary user", windowsOnly, (t) => {
  const root = path.join(temporary(t), "Agent");
  fs.mkdirSync(root);
  // Loads the functions only; the installation itself needs an elevated session.
  const result = powershell([
    "-Command",
    `$ErrorActionPreference = 'Stop'
     $ast = [Management.Automation.Language.Parser]::ParseFile('${path.join(BUILD, "windows-lifecycle.ps1")}', [ref]$null, [ref]$null)
     $ast.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] }, $false) | ForEach-Object { Invoke-Expression $_.Extent.Text }
     $installRoot = '${root}'
     & icacls.exe $installRoot /setowner ([Security.Principal.WindowsIdentity]::GetCurrent().Name) | Out-Null
     try { Initialize-InstallRoot; 'accepted' } catch { $_.Exception.Message }`,
  ]);
  assert.match(result.stdout, /instead of SYSTEM or Administrators/u, result.stderr);
});

test("windows-lifecycle.ps1 parses under the bundled PowerShell", windowsOnly, () => {
  const result = powershell([
    "-Command",
    `$errors = $null
     [void][Management.Automation.Language.Parser]::ParseFile('${path.join(BUILD, "windows-lifecycle.ps1")}', [ref]$null, [ref]$errors)
     $errors.Count`,
  ]);
  assert.equal(result.stdout.trim(), "0", result.stdout);
});

/** Runs the real scripts with their absolute paths moved into a sandbox and system commands replaced. */
function sandbox(t) {
  const root = temporary(t);
  for (const directory of ["bin", "scripts", "release", "etc/systemd/system", "etc/tracera-agent", "usr/local/bin", "var/lib/tracera-agent"]) {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  }
  const write = (file, text) => fs.writeFileSync(path.join(root, file), text, { mode: 0o755 });
  for (const name of ["install.sh", "uninstall.sh"]) {
    const text = fs.readFileSync(path.join(BUILD, name), "utf8");
    write(`scripts/${name}`, text.replace(/\/(?=(?:etc|usr\/local|var\/lib)\/)/gu, "$SANDBOX/"));
  }
  write(
    "scripts/package-common.sh",
    `fail() { echo "$*" >&2; exit 1; }
verify_release() { release=$SANDBOX/release; expected_version=2.0.0; task_tmp=$SANDBOX/tmp; mkdir -p "$task_tmp"; }
`,
  );
  write("release/tracera-agent", "#!/bin/sh\n# new\nexit 0\n");
  write("release/tracera-agent.service", "new unit\n");
  write("bin/id", '#!/bin/sh\n[ "$1" != -u ] || echo 0\n');
  for (const name of ["getent", "chown", "sleep"]) write(`bin/${name}`, "#!/bin/sh\nexit 0\n");
  write(
    "bin/install",
    `#!/bin/sh
directory=false
while :; do case "$1" in -d) directory=true; shift ;; -m|-o|-g) shift 2 ;; *) break ;; esac; done
if [ "$directory" = true ]; then mkdir -p "$@"; else cp "$1" "$2"; fi
`,
  );
  write(
    "bin/systemctl",
    `#!/bin/sh
echo "$*" >> "$SANDBOX/calls"
case "$1" in
  is-active) [ "$SERVICE" = healthy ] ;;
  disable) [ -f "$SANDBOX/etc/systemd/system/tracera-agent.service" ] ;;
esac
`,
  );
  const run = (script, args = [], service = "healthy") => {
    fs.rmSync(path.join(root, "calls"), { force: true });
    const result = spawnSync(
      "sh",
      ["-c", 'SANDBOX=$(pwd); export SANDBOX; PATH="$SANDBOX/bin:$PATH"; script=$1; shift; sh "scripts/$script" "$@"', "sh", script, ...args],
      { cwd: root, encoding: "utf8", env: { ...process.env, SERVICE: service } },
    );
    const calls = path.join(root, "calls");
    return { ...result, calls: fs.existsSync(calls) ? fs.readFileSync(calls, "utf8") : "" };
  };
  return { root, write, run, read: (file) => fs.readFileSync(path.join(root, file), "utf8") };
}

function installPrevious({ write }) {
  write("usr/local/bin/tracera-agent", "#!/bin/sh\n# old\nexit 0\n");
  write("etc/systemd/system/tracera-agent.service", "old unit\n");
  write("etc/tracera-agent/profile.json", "{}\n");
}

test("install.sh restores the previous release when the service dies after starting", shellOnly, (t) => {
  const box = sandbox(t);
  installPrevious(box);
  const crashed = box.run("install.sh", ["archive.tar.gz"], "crashing");
  assert.notEqual(crashed.status, 0);
  assert.match(crashed.stderr, /previous installation was restored/u);
  assert.match(box.read("usr/local/bin/tracera-agent"), /# old/u);
  assert.equal(box.read("etc/systemd/system/tracera-agent.service"), "old unit\n");
  assert.match(crashed.calls, /enable --now tracera-agent\s*$/u);

  const healthy = box.run("install.sh", ["archive.tar.gz"]);
  assert.equal(healthy.status, 0, healthy.stderr);
  assert.match(box.read("usr/local/bin/tracera-agent"), /# new/u);
});

test("install.sh rejects connection options that a reused profile would ignore", shellOnly, (t) => {
  const box = sandbox(t);
  installPrevious(box);
  for (const option of [["--ca-cert", "/ca.pem"], ["--proxy-url", "http://proxy"], ["--allow-insecure-http"]]) {
    const result = box.run("install.sh", ["archive.tar.gz", ...option]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /only apply to a new profile/u);
  }
  assert.match(box.read("usr/local/bin/tracera-agent"), /# old/u);
});

test("uninstall.sh --purge still works after a plain uninstall", shellOnly, (t) => {
  const box = sandbox(t);
  installPrevious(box);
  assert.equal(box.run("uninstall.sh").status, 0);
  assert.ok(fs.existsSync(path.join(box.root, "etc/tracera-agent/profile.json")));
  const purge = box.run("uninstall.sh", ["--purge"]);
  assert.equal(purge.status, 0, purge.stderr);
  assert.equal(fs.existsSync(path.join(box.root, "etc/tracera-agent")), false);
});

function commandLines(target, archive) {
  return agentInstallCommands(target, archive)
    .replaceAll(/[\\`]\n\s+/gu, "")
    .split("\n")
    .filter((line) => line !== "" && !/^(#|`{3})/u.test(line));
}

test("offline guide uses only the scripts and options that the archives ship", () => {
  const packager = fs.readFileSync(path.join(BUILD, "package", "main.go"), "utf8");
  const shipped = { windows: "windows-lifecycle.ps1", darwin: "darwin-lifecycle.sh" };
  for (const target of ["linux-amd64", "linux-arm64", "darwin-arm64", "windows-amd64"]) {
    const os = target.split("-")[0];
    const archive = `tracera-agent-1.0.0-${target}.tar.gz`;
    const reference = agentInstallCommands(target, archive);
    const lines = commandLines(target, archive);
    const invoked = lines.flatMap((line) => [...line.matchAll(/\.[\\/]([a-z-]+\.(?:sh|ps1))([^|]*)/gu)]);
    assert.ok(invoked.length >= (os === "darwin" ? 2 : 4), target);
    for (const [, script, rest] of invoked) {
      assert.ok(packager.includes(`"${script}"`), `${target} ships no ${script}`);
      const source = fs.readFileSync(path.join(BUILD, shipped[os] ?? script), "utf8");
      for (const [, option] of rest.matchAll(/\s(--?[A-Za-z][A-Za-z-]+)/gu)) {
        const declared = os === "windows" ? `$${option.slice(1)}` : `${option})`;
        assert.ok(source.includes(declared), `${script} has no ${option}`);
      }
    }
    if (os !== "windows") {
      const installs = invoked.filter(([, script]) => script === "install.sh");
      assert.equal(installs.length, 2);
      for (const [, , rest] of installs) assert.match(rest, new RegExp(`^ \\.\\./${archive}`, "u"));
      assert.equal(reference.includes("sudo ./"), os === "linux");
    }
    for (const line of lines) assert.doesNotMatch(line, /\| *\.\\|--upgrade|Expand-Archive/u);
  }
});

test("offline macOS guide uses the lifecycle entrypoint left by the installer", () => {
  const source = fs.readFileSync(path.join(BUILD, "darwin-lifecycle.sh"), "utf8");
  const lines = commandLines("darwin-arm64", "a.tar.gz").filter((line) => line.includes("lifecycle.sh"));
  assert.equal(lines.length, 3);
  assert.match(source, /Library\/Application Support\/tracera-agent/u);
  assert.match(source, /"\$install_root\/lifecycle\.sh"/u);
  for (const line of lines) assert.match(source, new RegExp(`^  ${line.split(" ").at(-1)}\\)`, "mu"));
});

test("windows installer binds every documented parameter", windowsOnly, () => {
  const [install] = commandLines("windows-amd64", "a.tar.gz").filter((line) => line.startsWith(".\\install.ps1 -"));
  const names = [...install.matchAll(/ -([A-Za-z]+)/gu)].map((match) => match[1]);
  const result = powershell([
    "-Command",
    `(Get-Command '${path.join(BUILD, "windows-lifecycle.ps1")}').Parameters.Keys -join ' '`,
  ]);
  assert.equal(result.status, 0, result.stderr);
  const declared = result.stdout.trim().split(" ");
  for (const name of [...names, "AllowInsecureHttp", "CaCert", "ProxyUrl", "Purge"]) {
    assert.ok(declared.includes(name), name);
  }
});
