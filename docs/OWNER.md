# Work recorder: owner guide

## How it fits together

- The **tool repository** `github.com/betosgate/dev-worklog` (public, only you
  push): recorder, installers, review tool, docs. Installed recorders update
  themselves from its `main`, and only from it.
- The **logs repository** `github.com/betosgate/dev-worklog-logs` (private,
  developers have Write): `main` holds only a README; `log/<name>` holds one
  developer's records (`log/unstamped-<computer>` for work before `/start-day`).
  On a personal GitHub account collaborators always get Write and `main` cannot
  be restricted, which is why no code lives there.
- Each developer installs the recorder once. Claude Code hooks write a record
  for every session start, prompt, tool step, stop and session end, and push it
  to their branch with plain fast-forward pushes (never force, never `main`).
- Every 15 minutes an OS-scheduled sweep (LaunchAgent `com.devworklog.sweep`,
  a crontab line, or the Windows task `DevWorklogSweep`) reads Claude Code's
  session transcripts (`~/.claude/projects/**/*.jsonl`, and Claude Code
  transcripts in the desktop app's folder if present) and records the prompts,
  commands and file paths the hooks did not (in case hooks do not fire in VS Code
  or the desktop app), marked `source: sweep`. It never reads assistant text or
  file contents. Each sweep also pushes a heartbeat.
- You keep an **archive clone** of the repository on your computer. The review
  tool fetches it, keeps a copy of everything it has ever seen, and builds one
  HTML report.

## One-time setup

1. Tool repository: this folder, pushed to `github.com/betosgate/dev-worklog`
   (only you push; commit as `betosgate <betosgate@users.noreply.github.com>` so
   no private email is published).
2. Logs repository: private, `main` = one README commit.
3. Invite each developer to the logs repository only: Settings > Collaborators,
   role **Write** (they need it to push their `log/<name>` branch).
4. Optional rules on the logs repository: block force pushes and deletions on
   `main` and `log/**` where your plan allows. The report detects rewrites,
   deletions and commits to the logs `main` anyway.
5. Send each developer `docs/DEVELOPERS.md` (the install line needs no URL).
6. Make your archive clone next to this folder:
   ```bash
   git clone https://github.com/betosgate/dev-worklog-logs.git ../dev-worklog-logs-archive
   ```
   Keep this clone. It holds the saved copies of any branch that is later
   rewritten or deleted (under `refs/worklog-archive/`).
7. Copy `review/config.json` to `review/config.local.json` (kept out of git; the
   report uses it when present) and edit it:
   - `logRepo`: path to the archive clone.
   - `projectRepos`: paths to your local clones of the company repositories
     (the tool fetches them, all branches, before each report).
   - `allowlist`: repository patterns that count as company work, such as
     `github.com/YOUR-ORG/*`.
   - `knownAccounts`: the emails of the company Claude accounts the developers
     use (e.g. the two shared logins). Any session on another account (a personal
     login, an API key) is a red flag. Leave it empty at first: the report header
     then lists every account seen, so you can copy the right ones in.
   - `ownerEmails`: the author emails of your commits to the logs repository
     `main` (e.g. `betosgate@users.noreply.github.com`). Any other commit there is
     flagged; with the list empty, every commit there is flagged.
   - `people`: one entry per developer, with the emails, computer names and
     GitHub names they use, so commits and records join up under one name.
   - `watchPatterns`: optional regular expressions for other product names,
     app identifiers or domains you want flagged when they appear in commands.
   Paths are relative to `review/`.

## Every day

macOS / Linux: `bash review/run-daily.sh`
Windows: `powershell -ExecutionPolicy Bypass -File review\run-daily.ps1`

This fetches everything, writes `review/reports/report-<date>.html` (one file,
works offline) and opens it. `--days 30` shows more days (default 14).

## Reading the report

Header counts: outside-work red flags, unknown Claude accounts, log tampering,
other flags, totals. Every session shows the Claude account it ran on.
Search box filters prompts, commands, repositories and people. Left menu jumps
by day and person.

**1. Outside work: red flags** (first section). Per day and person, per session,
with the folder, remote, times and the session's prompts as evidence:
- **Unknown Claude account**: the session ran on a Claude account that is not in
  `knownAccounts`, or with an API key (shown as `api-key ...` plus its last 4 characters).
- **Off-list repo**: Claude worked in a repository whose remote is not on the allowlist.
- **Untraceable folder**: a folder that is not a git repository, or a repository
  with no remote. Work there cannot be traced to your repositories.
- **Command reaches outside**: a command clones, pushes, pulls or adds a remote
  for an off-list URL, `cd`s into an off-list repository, runs `gh` against
  another owner's repository, runs `gh repo create`, or matches a watch pattern.
- **File outside the repo**: Claude read or changed a file outside the session's
  repository (another project open in the same session).
- **Prompt/URL names outside repo**: a prompt or fetched URL names a
  github/gitlab/bitbucket repository that is not on the allowlist.

**2. Log tampering**: a `log/<name>` branch was rewritten (commits the archive
saw before are gone) or deleted. The old copy is kept in the archive clone and
its records are still shown in the report.

**3. Other flags**: recorded only by sweep (info: the hooks did not fire on that
surface, e.g. the desktop app); no heartbeat for 24 h+ while committing (the
machine sent nothing, not even a heartbeat, before a commit); commit with no logged session; commits on a day with no
log activity at all; commits but no `/start-day` stamp; UNSTAMPED sessions;
night sessions (00:00 to 06:00, the developer's local time); recorder installed
or **uninstalled**; a commit to the logs repository `main` by someone other than you.

**4. Allowlist summary**: per person and day, minutes and prompts in allowed
repositories versus outside. Minutes count time between recorded steps, with
gaps over 15 minutes capped (`idleMinutes`).

**Machines**: per computer, the last record, the last heartbeat (red if older
than 24 h), the recorder version, and whether the hooks and the 15-minute job
are installed.

**Claude accounts**: per day and per account, sessions, minutes, prompts and
the people who used it, next to the per-person summary.

**5. Daily detail**: per day and person, each session (start, end, duration,
repository, branch, Claude account, source `via hook` / `via sweep` and the
surface such as `cli` or `claude-desktop` when the transcript names it, badges) with its full timeline of prompts, commands and
files, and the commits matched to it (same repository, same person or email,
from 15 minutes before the session to 60 minutes after).

## Updating the recorder

Push a new `recorder/worklog.js` to the tool repository `main`. Each installed
recorder checks it at most once an hour (after a push), fast-forwards its tool
clone (`~/.dev-worklog/tool`), checks that the new file parses, swaps it in and
re-merges its hooks. A file that does not parse is refused. Code pushed to the
logs repository is never run. Whoever can push to the tool repository controls
the code on every developer's machine: keep it to yourself.

## Limits (what this can and cannot prove)

- A developer controls their own computer. They can uninstall the recorder,
  edit it, or run Claude Code with a different settings file. What they cannot
  hide is their commits: commits with no matching session, and days with
  commits but no log activity, are flagged. An uninstall leaves an event.
- Developers can push to their own log branch, so they could rewrite or delete
  it. The report flags that and keeps the copy it already fetched; anything
  pushed and removed between two of your fetches is lost, so run the report daily.
- The name comes from `/start-day`. Someone could type another person's name;
  the computer name and git email in every record show it.
- Redaction catches common secret formats, not every possible secret.
- Use outside Claude Code (Claude on the web or desktop chat with the same
  account) is not recorded. The Claude account is read from Claude Code's own
  sign-in file (`~/.claude.json`, `oauthAccount`: email, organization, ids only,
  never tokens) and from `ANTHROPIC_API_KEY` (last 4 characters only). Claude's answers and command output are not recorded.
- The hooks point to the Node program found at install time; after a Node
  upgrade that moves it, the developer must re-run the installer (the report
  then shows commits with no session).
