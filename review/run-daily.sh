#!/usr/bin/env bash
# Uses review/config.local.json when present, else review/config.json.
# Fetch the log repo + project repos, build today's report, open it.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$HERE/reports/report-$(date +%F).html"
node "$HERE/review.js" --out "$OUT" "$@"
if command -v open >/dev/null; then open "$OUT"; elif command -v xdg-open >/dev/null; then xdg-open "$OUT"; else echo "Open $OUT"; fi
