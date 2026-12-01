#!/usr/bin/env bash
# Removes the dev-worklog hooks and /start-day. Records an "uninstall" event first (the owner sees it).
node "${DEV_WORKLOG_HOME:-$HOME/.dev-worklog}/recorder/worklog.js" uninstall
