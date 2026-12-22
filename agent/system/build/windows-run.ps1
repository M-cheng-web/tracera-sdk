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
    & $binary --profile $profile >> $log 2>&1
    exit $LASTEXITCODE
}
catch {
    "$(Get-Date -Format o) $($_.Exception.Message)" | Out-File -FilePath $log -Append -Encoding utf8
    exit 1
}
