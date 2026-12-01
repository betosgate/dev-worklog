# Work recorder: instructions for developers

We share one company Claude account. This small recorder keeps a record of the
work done with Claude Code on each computer, so the owner can see who did what,
in which repository, and when. It is part of your work on company systems.

It costs nothing and uses no Claude tokens. It does not slow Claude Code down:
it runs in the background after each step. It covers Claude Code in the terminal,
in VS Code and in the Claude desktop app's Code tab.

## Install once (5 minutes)

You need `git` and Node.js 18 or newer (`node --version`). You need write access
to the private log repository `github.com/betosgate/dev-worklog-logs` (the owner
invites you; accept the invite first). The recorder itself comes from the public
tool repository `github.com/betosgate/dev-worklog`.

Paste one line. It works the same for a first install, a re-install and an update.

**macOS / Linux** (Terminal):

```bash
git clone -q https://github.com/betosgate/dev-worklog.git ~/.dev-worklog/tool 2>/dev/null || git -C ~/.dev-worklog/tool pull -q; bash ~/.dev-worklog/tool/install/install.sh
```

**Windows** (PowerShell):

```powershell
$d="$HOME\.dev-worklog\tool"; if (Test-Path $d) { git -C $d pull -q } else { git clone -q https://github.com/betosgate/dev-worklog.git $d }; powershell -ExecutionPolicy Bypass -File "$d\install\install.ps1"
```

At the end you should see:

```
Self-test: hook wrote event OK; push to log repo OK
DONE. Each morning, in Claude Code, type:  /start-day <your name>
```

If the push fails, check that you accepted the GitHub invite and that `git push`
works for you on GitHub (the installer uses your own Git login).

Restart any open Claude Code sessions after installing.

## Every morning

In Claude Code, type:

```
/start-day Your Name
```

Use the same name every day. Claude replies `DAY STARTED: ...`. Work recorded
before you do this shows as "UNSTAMPED" in the owner's report.

## What is recorded

| Recorded | Not recorded |
|---|---|
| Every prompt you type to Claude (full text) | Claude's answers |
| Commands Claude runs (Bash / PowerShell) | Command output |
| File paths Claude reads, edits or writes | File contents |
| The folder, git remote and branch you work in | Anything outside Claude Code |
| Start and end times of each session | Your screen, keystrokes, browser |
| Your day's name, git email and computer name | |
| Which Claude account Claude Code is signed in to (email, organization) | Passwords, tokens, keys (only the last 4 characters of an API key) |

Obvious secrets (API keys like `sk-...`, `AKIA...`, `ghp_...`, private keys,
`password=...`, `Authorization: Bearer ...`) are replaced with `[REDACTED]`
before anything is saved. Still: do not paste secrets into prompts.

Every 15 minutes a scheduled job (macOS LaunchAgent, Linux crontab, Windows Task
Scheduler; no admin rights) also reads Claude Code's own session files for anything
the hooks missed (only prompts, commands and file paths, as above) and sends a
small heartbeat (computer name, time, recorder version, whether the hooks and the
job are installed).

Each record goes into a local queue (`~/.dev-worklog/queue`) and is pushed every
few minutes, and at the end of each session, to your own branch `log/<your-name>`
in the company log repository. If you are offline, it waits and sends later.

The owner compares these records with the commits in the company repositories.
Work done with the company Claude account in other repositories or in folders
that are not company repositories is shown to the owner.

## Updating

The recorder updates itself from the tool repository (checked at most once an
hour). If you upgrade or move Node.js, paste the install line again, because the
hooks point to your Node program.

## Uninstall

`bash ~/.dev-worklog/tool/install/uninstall.sh` (Windows: `~\.dev-worklog\tool\install\uninstall.ps1`).
This removes the hooks, the 15-minute job and `/start-day`, and sends one last
"uninstalled" record.
The owner sees it, and also sees commits that have no recorded session.

## Check that it works

```bash
node ~/.dev-worklog/recorder/worklog.js status
```

Shows today's name, the last push time and anything waiting to be sent. Errors
(never shown in Claude Code) are written to `~/.dev-worklog/errors.log`.
