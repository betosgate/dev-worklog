# Removes the dev-worklog hooks and /start-day. Records an "uninstall" event first (the owner sees it).
$base = if ($env:DEV_WORKLOG_HOME) { $env:DEV_WORKLOG_HOME } else { Join-Path $HOME '.dev-worklog' }
& node (Join-Path $base 'recorder\worklog.js') uninstall
