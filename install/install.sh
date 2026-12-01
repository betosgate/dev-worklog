#!/usr/bin/env bash
# dev-worklog installer (macOS / Linux). Needs only git and node 18+. No arguments needed.
# One line (from docs/DEVELOPERS.md):
#   git clone -q https://github.com/betosgate/dev-worklog.git ~/.dev-worklog/tool 2>/dev/null || git -C ~/.dev-worklog/tool pull -q; bash ~/.dev-worklog/tool/install/install.sh
# Optional: --logs <url> --tool <url> (or DEV_WORKLOG_LOGS_URL / DEV_WORKLOG_TOOL_URL) to use other repositories.
set -e
command -v git  >/dev/null || { echo "git is required"; exit 1; }
command -v node >/dev/null || { echo "node 18+ is required (https://nodejs.org)"; exit 1; }
HERE="$(cd "$(dirname "$0")" && pwd)"
node "$HERE/../recorder/worklog.js" install "$@"
