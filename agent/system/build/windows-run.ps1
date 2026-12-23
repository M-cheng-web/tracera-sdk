$ErrorActionPreference = "Stop"

$installRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$binary = Join-Path $installRoot "bin\tracera-agent.exe"
$profile = Join-Path $installRoot "config\profile.json"
$dataDir = Join-Path $installRoot "data"
$logDir = Join-Path $installRoot "logs"
$log = Join-Path $logDir "agent.log"

New-Item -ItemType Directory -Force -Path $dataDir, $logDir | Out-Null
$env:TRACERA_AGENT_DATA_DIR = $dataDir

try {
    # Windows PowerShell 5.1 turns the first redirected stderr line into a terminating error
    # under "Stop", and the Agent logs to stderr. Its exit code is the only failure signal.
    $ErrorActionPreference = "Continue"
    & $binary --profile $profile 2>&1 | ForEach-Object { "$_" } | Out-File -FilePath $log -Append -Encoding utf8
    exit $LASTEXITCODE
}
catch {
    "$(Get-Date -Format o) $($_.Exception.Message)" | Out-File -FilePath $log -Append -Encoding utf8
    exit 1
}
