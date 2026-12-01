# dev-worklog installer (Windows PowerShell). Needs only git and node 18+. No arguments needed.
# One line (from docs/DEVELOPERS.md):
#   $d="$HOME\.dev-worklog\tool"; if (Test-Path $d) { git -C $d pull -q } else { git clone -q https://github.com/betosgate/dev-worklog.git $d }; powershell -ExecutionPolicy Bypass -File "$d\install\install.ps1"
# Optional: -Logs <url> -Tool <url> (or DEV_WORKLOG_LOGS_URL / DEV_WORKLOG_TOOL_URL) to use other repositories.
param([string]$Logs = '', [string]$Tool = '')
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Write-Output 'git is required'; exit 1 }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Write-Output 'node 18+ is required (https://nodejs.org)'; exit 1 }
$a = @('install'); if ($Logs) { $a += @('--logs', $Logs) }; if ($Tool) { $a += @('--tool', $Tool) }
& node (Join-Path $PSScriptRoot '..\recorder\worklog.js') @a
exit $LASTEXITCODE
