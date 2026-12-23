[CmdletBinding()]
param(
    [ValidateSet("install", "uninstall", "verify", "start", "stop", "status", "logs")]
    [string]$Action = "",
    [string]$ServerUrl = "",
    [string]$AccessKeyFile = "",
    [switch]$AccessKeyStdin,
    [switch]$AllowInsecureHttp,
    [string]$CaCert = "",
    [string]$ProxyUrl = "",
    [switch]$NoStart,
    [switch]$Purge,
    [switch]$Offline,
    [int]$Tail = 200
)

$ErrorActionPreference = "Stop"
$taskName = "TraceraAgent"
$scriptName = $MyInvocation.MyCommand.Name.ToLowerInvariant()
if ([string]::IsNullOrWhiteSpace($Action)) {
    $Action = switch ($scriptName) {
        "install.ps1" { "install" }
        "uninstall.ps1" { "uninstall" }
        "verify.ps1" { "verify" }
        "start.ps1" { "start" }
        "stop.ps1" { "stop" }
        "status.ps1" { "status" }
        "logs.ps1" { "logs" }
        default { throw "Use -Action with lifecycle.ps1." }
    }
}

$packageRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$defaultRoot = Join-Path $env:ProgramData "Tracera\Agent"
$installRoot = if ([string]::IsNullOrWhiteSpace($env:TRACERA_AGENT_WINDOWS_INSTALL_ROOT)) {
    $defaultRoot
} else {
    $env:TRACERA_AGENT_WINDOWS_INSTALL_ROOT
}
$installRoot = [IO.Path]::GetFullPath($installRoot)
$binary = Join-Path $installRoot "bin\tracera-agent.exe"
$profileTarget = Join-Path $installRoot "config\profile.json"
$dataDir = Join-Path $installRoot "data"
$logsDir = Join-Path $installRoot "logs"
$runner = Join-Path $installRoot "windows-run.ps1"
$agentLog = Join-Path $logsDir "agent.log"
$lifecycleNames = @(
    "install.ps1", "uninstall.ps1",
    "verify.ps1", "start.ps1", "stop.ps1", "status.ps1", "logs.ps1",
    "lifecycle.ps1"
)

function Assert-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw "Run this command from an elevated PowerShell session."
    }
}

function Assert-SafeInstallRoot {
    if (-not [IO.Path]::IsPathRooted($installRoot)) {
        throw "TRACERA_AGENT_WINDOWS_INSTALL_ROOT must be absolute."
    }
    $driveRoot = [IO.Path]::GetPathRoot($installRoot).TrimEnd("\")
    $normalized = $installRoot.TrimEnd("\")
    if ($normalized -eq $driveRoot -or $normalized -eq $env:ProgramData.TrimEnd("\")) {
        throw "Refusing an unsafe Windows installation root."
    }
    $current = $installRoot
    while (-not [string]::IsNullOrWhiteSpace($current)) {
        if (Test-Path -LiteralPath $current) {
            $item = Get-Item -LiteralPath $current -Force
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "Reparse-point installation paths are not allowed: $current"
            }
        }
        $parent = Split-Path -Parent $current
        if ($parent -eq $current) { break }
        $current = $parent
    }
}

function Assert-RegularFile([string]$Path, [string]$Label) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "$Label is missing: $Path"
    }
    $item = Get-Item -LiteralPath $Path -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "$Label must not be a link or reparse point."
    }
}

function Protect-PrivateDirectory([string]$Path) {
    # Keep the profile and fingerprint authority limited to SYSTEM and Administrators.
    & icacls.exe $Path /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to secure ACLs for $Path" }
}

function Assert-TrustedOwner([string]$Path) {
    # Any local user may create folders in ProgramData; an owner can always restore their own access.
    $owner = (Get-Acl -LiteralPath $Path).GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($owner -notin @("S-1-5-18", "S-1-5-32-544")) {
        throw "Refusing $Path because it is owned by $owner instead of SYSTEM or Administrators. Inspect and remove it, then install again."
    }
}

function Initialize-InstallRoot {
    $created = @()
    $current = $installRoot.TrimEnd("\")
    $programData = $env:ProgramData.TrimEnd("\")
    $insideProgramData = $current.StartsWith("$programData\", [StringComparison]::OrdinalIgnoreCase)
    $paths = @($current)
    while ($insideProgramData) {
        $current = Split-Path -Parent $current
        if ($current -eq $programData) { break }
        $paths = @($current) + $paths
    }
    foreach ($path in $paths) {
        if (Test-Path -LiteralPath $path) {
            Assert-TrustedOwner $path
        } else {
            # Without -Force this fails when somebody else creates the folder first.
            New-Item -ItemType Directory -Path $path | Out-Null
            $created += $path
        }
    }
    foreach ($path in $created) {
        & icacls.exe $path /setowner '*S-1-5-32-544' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Failed to set the owner of $path" }
    }
    # SYSTEM executes what is stored here, so other users may read but never write.
    & icacls.exe $installRoot /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to secure ACLs for $installRoot" }
    foreach ($item in Get-ChildItem -LiteralPath $installRoot -Force | Where-Object { $_.Name -notin @("config", "data") }) {
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Links are not allowed in the installation root: $($item.FullName)"
        }
        & icacls.exe $item.FullName /reset /T /Q | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Failed to secure ACLs for $($item.FullName)" }
    }
}

function Assert-ReleasePayload {
    $candidate = Join-Path $packageRoot "tracera-agent.exe"
    $buildManifestPath = Join-Path $packageRoot "BUILD-MANIFEST.json"
    $checksumsPath = Join-Path $packageRoot "SHA256SUMS"
    Assert-RegularFile $candidate "Windows Agent binary"
    Assert-RegularFile $buildManifestPath "build manifest"
    Assert-RegularFile $checksumsPath "SHA-256 manifest"

    $manifest = Get-Content -LiteralPath $buildManifestPath -Raw | ConvertFrom-Json
    if ($manifest.os -ne "windows" -or $manifest.arch -ne "amd64") {
        throw "This release is not a Windows amd64 Agent package."
    }
    if ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne [Runtime.InteropServices.Architecture]::X64) {
        throw "This package requires Windows x64."
    }

    $declared = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    foreach ($line in Get-Content -LiteralPath $checksumsPath) {
        if ($line -notmatch '^([a-f0-9]{64})  ([A-Za-z0-9@+_.\/-]+)$') {
            throw "SHA256SUMS contains an invalid entry."
        }
        $expectedHash = $Matches[1]
        $relative = $Matches[2]
        if ($relative.StartsWith("/") -or $relative.Contains("..")) {
            throw "SHA256SUMS contains an unsafe path."
        }
        if (-not $declared.Add($relative)) {
            throw "SHA256SUMS contains a duplicate path: $relative"
        }
        $file = Join-Path $packageRoot ($relative -replace '/', '\')
        Assert-RegularFile $file "release payload"
        $actual = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $expectedHash) {
            throw "Release checksum mismatch: $relative"
        }
    }
    $actualFiles = Get-ChildItem -LiteralPath $packageRoot -File -Recurse | ForEach-Object {
        $_.FullName.Substring($packageRoot.Length + 1).Replace('\', '/')
    } | Where-Object { $_ -ne "SHA256SUMS" }
    if (@($actualFiles).Count -ne $declared.Count) {
        throw "SHA256SUMS must cover every release payload file exactly once."
    }
    foreach ($relative in $actualFiles) {
        if (-not $declared.Contains($relative)) {
            throw "Release payload is not declared by SHA256SUMS: $relative"
        }
    }
    $version = (& $candidate --version).Trim()
    if ($LASTEXITCODE -ne 0 -or $version -ne "tracera-agent $($manifest.version)") {
        throw "Windows Agent binary version does not match BUILD-MANIFEST.json."
    }
    return $version
}

function Copy-ReleasePayload {
    # A foreign DLL next to the binary would be loaded by it.
    $binDir = Join-Path $installRoot "bin"
    if (Test-Path -LiteralPath $binDir) { Remove-Item -LiteralPath $binDir -Recurse -Force }
    New-Item -ItemType Directory -Force -Path (Join-Path $installRoot "bin") | Out-Null
    $candidate = Join-Path $packageRoot "tracera-agent.exe"
    Copy-Item -LiteralPath $candidate -Destination (Join-Path $installRoot "bin\tracera-agent.exe.new") -Force
    Move-Item -LiteralPath (Join-Path $installRoot "bin\tracera-agent.exe.new") -Destination $binary -Force
    Copy-Item -LiteralPath (Join-Path $packageRoot "windows-run.ps1") -Destination $runner -Force
    foreach ($name in $lifecycleNames) {
        Copy-Item -LiteralPath (Join-Path $packageRoot $name) -Destination (Join-Path $installRoot $name) -Force
    }
}

function Get-AgentTask {
    return Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
}

function Register-AgentTask {
    $powershell = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
    $taskAction = New-ScheduledTaskAction -Execute $powershell -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$runner`""
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $taskName -Action $taskAction -Trigger $trigger -Principal $principal -Settings $settings -Description "Tracera outbound system monitoring Agent" -Force | Out-Null
}

function Stop-AgentTask {
    $task = Get-AgentTask
    if ($null -ne $task -and $task.State -eq "Running") {
        Stop-ScheduledTask -TaskName $taskName
        $deadline = (Get-Date).AddSeconds(15)
        do {
            Start-Sleep -Milliseconds 250
            $task = Get-AgentTask
        } while ($null -ne $task -and $task.State -eq "Running" -and (Get-Date) -lt $deadline)
        if ($null -ne $task -and $task.State -eq "Running") {
            throw "Timed out while stopping the Tracera Agent task."
        }
    }
}

function Start-AgentTask {
    $task = Get-AgentTask
    if ($null -eq $task) { throw "Tracera Agent task is not installed." }
    Start-ScheduledTask -TaskName $taskName
    Start-Sleep -Seconds 2
    $task = Get-AgentTask
    if ($task.State -ne "Running") {
        $info = Get-ScheduledTaskInfo -TaskName $taskName
        throw "Tracera Agent did not remain running (last result $($info.LastTaskResult))."
    }
}

function Assert-InstalledProfile {
    Assert-RegularFile $profileTarget "installed Agent connection profile"
    $env:TRACERA_AGENT_DATA_DIR = $dataDir
    & $binary profile validate $profileTarget | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Installed Agent connection profile is invalid." }
}

Assert-SafeInstallRoot

switch ($Action) {
    "install" {
        Assert-Administrator
        $releaseVersion = Assert-ReleasePayload
        $candidate = Join-Path $packageRoot "tracera-agent.exe"
        $profileStaging = Join-Path $env:TEMP "tracera-agent-profile-$PID.json"
        $reuseExistingProfile = $false
        if ([string]::IsNullOrWhiteSpace($ServerUrl) -and [string]::IsNullOrWhiteSpace($AccessKeyFile) -and (-not $AccessKeyStdin)) {
            if ($AllowInsecureHttp -or (-not [string]::IsNullOrWhiteSpace($CaCert)) -or (-not [string]::IsNullOrWhiteSpace($ProxyUrl))) {
                throw "-AllowInsecureHttp, -CaCert and -ProxyUrl only apply to a new profile; also supply -ServerUrl and the enrollment key."
            }
            if (Test-Path -LiteralPath $profileTarget -PathType Leaf) {
                Assert-RegularFile $profileTarget "existing Agent connection profile"
                & $candidate profile validate $profileTarget | Out-Null
                if ($LASTEXITCODE -ne 0) { throw "Existing Agent connection profile is invalid." }
                $reuseExistingProfile = $true
            } else {
                throw "-ServerUrl and (-AccessKeyFile or -AccessKeyStdin) are required for initial installation."
            }
        } else {
            if ([string]::IsNullOrWhiteSpace($ServerUrl)) { throw "-ServerUrl is required when bootstrapping a new profile." }
            if ($AccessKeyStdin -and (-not [string]::IsNullOrWhiteSpace($AccessKeyFile))) {
                throw "Use only one of -AccessKeyFile or -AccessKeyStdin."
            }
            if ((-not $AccessKeyStdin) -and [string]::IsNullOrWhiteSpace($AccessKeyFile)) {
                throw "Supply the enrollment key via -AccessKeyFile or -AccessKeyStdin (never via CLI argv)."
            }
            $profileArgs = @("profile", "create", "--server-url", $ServerUrl, "--output", $profileStaging)
            if ($AllowInsecureHttp) { $profileArgs += "--allow-insecure-http" }
            if (-not [string]::IsNullOrWhiteSpace($CaCert)) { $profileArgs += @("--ca-cert", $CaCert) }
            if (-not [string]::IsNullOrWhiteSpace($ProxyUrl)) { $profileArgs += @("--proxy-url", $ProxyUrl) }
            if ($AccessKeyStdin) {
                $profileArgs += "--access-key-stdin"
                $stdinKey = [Console]::In.ReadToEnd()
                $stdinKey | & $candidate @profileArgs | Out-Null
            } else {
                $profileArgs += @("--access-key-file", $AccessKeyFile)
                & $candidate @profileArgs | Out-Null
            }
            if ($LASTEXITCODE -ne 0) { throw "Failed to obtain the Agent connection profile from Tracera." }
        }
        $installed = (Test-Path -LiteralPath $binary) -or $null -ne (Get-AgentTask)
        if ($installed -and ((-not (Test-Path -LiteralPath $binary)) -or $null -eq (Get-AgentTask))) {
            throw "Tracera Agent installation is incomplete; repair or uninstall it explicitly."
        }
        Initialize-InstallRoot
        foreach ($path in @((Join-Path $installRoot "config"), $dataDir)) {
            New-Item -ItemType Directory -Force -Path $path | Out-Null
            Protect-PrivateDirectory $path
        }
        New-Item -ItemType Directory -Force -Path $logsDir | Out-Null
        $backup = Join-Path $env:TEMP "tracera-agent-backup-$PID"
        New-Item -ItemType Directory -Force -Path $backup | Out-Null
        try {
            if ($installed) {
                Stop-AgentTask
                Copy-Item -LiteralPath (Join-Path $installRoot "bin") -Destination (Join-Path $backup "bin") -Recurse
                Copy-Item -LiteralPath $runner -Destination (Join-Path $backup "windows-run.ps1")
                if (Test-Path -LiteralPath $profileTarget -PathType Leaf) {
                    Copy-Item -LiteralPath $profileTarget -Destination (Join-Path $backup "profile.json")
                }
                foreach ($name in $lifecycleNames) {
                    Copy-Item -LiteralPath (Join-Path $installRoot $name) -Destination (Join-Path $backup $name)
                }
            }
            try {
                Copy-ReleasePayload
                if (-not $reuseExistingProfile) {
                    Copy-Item -LiteralPath $profileStaging -Destination $profileTarget -Force
                }
                Assert-InstalledProfile
                Register-AgentTask
                if (-not $NoStart) { Start-AgentTask }
            }
            catch {
                Stop-AgentTask
                if ($installed) {
                    if (Test-Path -LiteralPath (Join-Path $installRoot "bin")) {
                        Remove-Item -LiteralPath (Join-Path $installRoot "bin") -Recurse -Force
                    }
                    Copy-Item -LiteralPath (Join-Path $backup "bin") -Destination (Join-Path $installRoot "bin") -Recurse
                    Copy-Item -LiteralPath (Join-Path $backup "windows-run.ps1") -Destination $runner -Force
                    if (Test-Path -LiteralPath (Join-Path $backup "profile.json") -PathType Leaf) {
                        Copy-Item -LiteralPath (Join-Path $backup "profile.json") -Destination $profileTarget -Force
                    }
                    foreach ($name in $lifecycleNames) {
                        Copy-Item -LiteralPath (Join-Path $backup $name) -Destination (Join-Path $installRoot $name) -Force
                    }
                    if (-not $NoStart) { Start-AgentTask }
                }
                throw
            }
            Write-Host "Installed $releaseVersion at $installRoot. Re-run install.ps1 from a newer release to upgrade (existing profile.json is reused automatically)."
        }
        finally {
            Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath $profileStaging -Force -ErrorAction SilentlyContinue
        }
    }
    "start" {
        Assert-Administrator
        Assert-InstalledProfile
        Start-AgentTask
        Write-Host "Tracera Agent started."
    }
    "stop" {
        Assert-Administrator
        Stop-AgentTask
        Write-Host "Tracera Agent stopped."
    }
    "status" {
        $task = Get-AgentTask
        if ($null -eq $task) { throw "Tracera Agent task is not installed." }
        $info = Get-ScheduledTaskInfo -TaskName $taskName
        [PSCustomObject]@{
            Task = $taskName
            State = $task.State
            LastRunTime = $info.LastRunTime
            LastTaskResult = $info.LastTaskResult
            Binary = $binary
            Version = if (Test-Path -LiteralPath $binary) { (& $binary --version).Trim() } else { "missing" }
        } | Format-List
    }
    "logs" {
        if (-not (Test-Path -LiteralPath $agentLog -PathType Leaf)) {
            throw "Agent log is not available yet: $agentLog"
        }
        Get-Content -LiteralPath $agentLog -Tail $Tail -Wait
    }
    "verify" {
        Assert-RegularFile $binary "installed Agent binary"
        Assert-InstalledProfile
        $task = Get-AgentTask
        if ($null -eq $task) { throw "Tracera Agent task is not installed." }
        if (-not $Offline -and $task.State -ne "Running") { throw "Tracera Agent task is not running." }
        $env:TRACERA_AGENT_DATA_DIR = $dataDir
        & $binary fingerprint view | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Persisted Agent fingerprint is unavailable." }
        if (-not $Offline) {
            & $binary health | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "Authenticated Hub traffic is not fresh." }
        }
        Write-Host "PASS $((& $binary --version).Trim()), profile, fingerprint$(if ($Offline) { ' (offline)' } else { ', task and fresh authenticated Hub traffic' })"
    }
    "uninstall" {
        Assert-Administrator
        Stop-AgentTask
        if ($null -ne (Get-AgentTask)) {
            Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
        }
        if ($Purge) {
            if (Test-Path -LiteralPath $installRoot) { Remove-Item -LiteralPath $installRoot -Recurse -Force }
            Write-Host "Tracera Agent and its local identity were removed. Delete the host in Tracera Admin separately if its history and slot should also be removed."
        }
        else {
            foreach ($path in @((Join-Path $installRoot "bin"), $runner)) {
                if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
            }
            foreach ($name in $lifecycleNames) {
                $path = Join-Path $installRoot $name
                if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
            }
            Write-Host "Tracera Agent was uninstalled; local identity was preserved for reinstall. The host and history remain in Tracera Admin until deleted there separately."
        }
    }
}
