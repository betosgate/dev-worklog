# Uses review/config.local.json when present, else review/config.json.
# Fetch the log repo + project repos, build today's report, open it.
$here = $PSScriptRoot
$out = Join-Path $here ("reports\report-" + (Get-Date -Format 'yyyy-MM-dd') + ".html")
& node (Join-Path $here 'review.js') --out $out @args
if ($LASTEXITCODE -eq 0) { Start-Process $out }
