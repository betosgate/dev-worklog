#!/usr/bin/env node
// dev-worklog recorder. One dependency-free file (Node 18+).
//   node worklog.js hook            <- called by Claude Code hooks, JSON on stdin
//   node worklog.js stamp <name>    <- called by /start-day
//   node worklog.js sync            <- pushes the queue to your branch log/<name> in the log repo
//   node worklog.js sweep           <- run by the OS scheduler every 15 min: transcripts + heartbeat + push
//   node worklog.js install [--logs URL] [--tool URL]  <- one-time setup (run by install/install.sh|ps1)
//   node worklog.js uninstall
//   node worklog.js status
// The hook path never throws, never prints to stdout and always exits 0.
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process'), crypto = require('crypto');

const BASE = process.env.DEV_WORKLOG_HOME || path.join(os.homedir(), '.dev-worklog');
const CLAUDE = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const QUEUE = path.join(BASE, 'queue'), OUTBOX = path.join(BASE, 'outbox');
const REPO = path.join(BASE, 'repo');   // clone of the private LOGS repo: records are pushed to log/<name> branches
const TOOL = path.join(BASE, 'tool');   // clone of the public TOOL repo: the only source of recorder updates
const TOOL_URL = process.env.DEV_WORKLOG_TOOL_URL || 'https://github.com/betosgate/dev-worklog.git';
const LOGS_URL = process.env.DEV_WORKLOG_LOGS_URL || 'https://github.com/betosgate/dev-worklog-logs.git';
const STAMP = path.join(BASE, 'stamp.json'), LASTSYNC = path.join(BASE, 'last-sync'), ERRLOG = path.join(BASE, 'errors.log');
const MARK = '.dev-worklog/recorder/worklog.js';
const VERSION = '2026.12.01.3';
const HOOK_INDEX = path.join(BASE, 'hook-index.txt'), SWEEP_STATE = path.join(BASE, 'sweep-state.json');
const TASK_NAME = process.env.DEV_WORKLOG_TASK_NAME || 'DevWorklogSweep'; // Windows scheduled task
const PLIST_LABEL = 'com.devworklog.sweep', CRON_MARK = '# dev-worklog-sweep';
const SYNC_EVERY_MS = 10 * 60 * 1000, SYNC_ON_STOP_MS = 60 * 1000;
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' };

// ---------- small helpers ----------
const pad = (n) => String(n).padStart(2, '0');
function isoLocal(d = new Date()) { // 2026-12-01T09:15:02.123-07:00
  const off = -d.getTimezoneOffset(), s = off >= 0 ? '+' : '-', a = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}${s}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}
const today = () => isoLocal().slice(0, 10);
const slug = (s) => String(s || '').toLowerCase().replace(/\.local$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'unknown';
const host = () => (process.env.DEV_WORKLOG_HOST || os.hostname()).replace(/\.local$/i, ''); // env override is for tests
function git(args, cwd, timeout = 1500, input) {
  return cp.execFileSync('git', args, { cwd, env: GIT_ENV, timeout, input, encoding: 'utf8', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'], windowsHide: true }).trim();
}
const tryGit = (args, cwd, timeout) => { try { return git(args, cwd, timeout); } catch { return ''; } };
function logErr(where, e) { try { fs.mkdirSync(BASE, { recursive: true }); fs.appendFileSync(ERRLOG, `${isoLocal()} ${where}: ${(e && e.message) || e}\n`); } catch {} }
const readJSON = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };

// ---------- redaction: never store secrets ----------
const REDACTIONS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]'],
  [/-----BEGIN [A-Z ]+-----[\s\S]*?(-----END [A-Z ]+-----|$)/g, '[REDACTED PEM BLOCK]'],
  [/\b(Authorization|Proxy-Authorization)\s*:\s*(Bearer|Basic|token)?\s*[^\s"'\\]+/gi, '$1: [REDACTED]'],
  [/\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/g, 'Bearer [REDACTED]'],
  [/\bsk-(ant-|proj-|live_|test_)?[A-Za-z0-9_-]{12,}/g, 'sk-[REDACTED]'],
  [/\b(rk|pk)_(live|test)_[A-Za-z0-9]{10,}/g, '$1_$2_[REDACTED]'],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED AWS KEY]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, 'gh_[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_[REDACTED]'],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, 'glpat-[REDACTED]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, 'xox-[REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '[REDACTED GOOGLE KEY]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[REDACTED JWT]'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)([^\/\s:@"']+):([^\/\s@"']+)@/gi, '$1$2:[REDACTED]@'],   // scheme://user:pass@
  [/(https?:\/\/)([^\/\s:@"']{20,})@/gi, '$1[REDACTED]@'],                            // https://TOKEN@github.com
  [/\b([A-Za-z0-9_]*(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)[A-Za-z0-9_]*)(["']?\s*[:=]\s*["']?)([^\s"'&;,]{3,})/gi, '$1$3[REDACTED]'],
  [/(--?(password|passwd|token|secret|api-key)[= ]+)(\S+)/gi, '$1[REDACTED]'],
];
function redact(s) {
  if (typeof s !== 'string') return s;
  for (const [re, rep] of REDACTIONS) s = s.replace(re, rep);
  return s;
}

// ---------- identity and git context ----------
function identity() {
  const st = readJSON(STAMP, null);
  if (st && st.date === today() && st.name) return { name: st.name, stamped: true };
  return { name: 'UNSTAMPED', stamped: false };
}
const gitInfoCache = new Map();
function gitInfo(dir) {
  if (!dir) return {};
  if (gitInfoCache.has(dir)) return gitInfoCache.get(dir);
  const info = {};
  const root = tryGit(['rev-parse', '--show-toplevel'], dir);
  if (root) { info.root = root; info.branch = tryGit(['symbolic-ref', '-q', '--short', 'HEAD'], dir) || 'detached'; } // works on a repo with no commits yet
  for (const line of tryGit(['config', '--get-regexp', '^(remote\\.origin\\.url|user\\.email)$'], dir).split(/\r?\n/)) {
    const m = line.match(/^(\S+)\s+(.*)$/);
    if (!m) continue;
    if (m[1] === 'user.email') info.email = m[2];
    else if (info.root) info.remote = redact(m[2]);
  }
  if (info.root && !info.remote) { // no origin: take the first remote, if any
    const any = tryGit(['remote', '-v'], dir).split(/\r?\n/)[0];
    if (any) info.remote = redact(any.split(/\s+/)[1] || '');
  }
  gitInfoCache.set(dir, info);
  return info;
}
// directories a shell command cd's into (so a hop into another repo is visible)
function cdTargets(command, cwd) {
  const out = [], re = /(?:^|[;&|(]\s*|\s)(?:cd|pushd|Set-Location)\s+("([^"]+)"|'([^']+)'|([^\s;&|)]+))/g;
  let m;
  while ((m = re.exec(command)) && out.length < 5) {
    let d = m[2] || m[3] || m[4];
    if (!d || d === '-' ) continue;
    if (d.startsWith('~')) d = path.join(os.homedir(), d.slice(1));
    const abs = path.resolve(cwd || '.', d);
    const gi = fs.existsSync(abs) ? gitInfo(abs) : {};
    out.push({ dir: abs, root: gi.root || null, remote: gi.remote || null });
  }
  return out;
}

// is a file outside the repo root? (resolved on this machine, so short/long/linked paths compare right)
function real(p) { let q = p; for (let i = 0; i < 40 && q; i++) { try { return path.join(fs.realpathSync.native(q), path.relative(q, p)); } catch { const up = path.dirname(q); if (up === q) break; q = up; } } return p; }
function outsideRoot(file, root) {
  const norm = (x) => real(x).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const f = norm(file), r = norm(root);
  return !(f === r || f.startsWith(r + '/'));
}

// ---------- which Claude account is signed in (never tokens) ----------
// Claude Code keeps the signed-in account in .claude.json under "oauthAccount".
// We copy only emailAddress, organizationName, organizationUuid, accountUuid.
const ACCT_CACHE = path.join(BASE, 'accounts.json');
function readClaudeAccount() {
  const files = process.env.CLAUDE_CONFIG_DIR
    ? [path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')]
    : [path.join(os.homedir(), '.claude.json'), path.join(os.homedir(), '.claude', '.claude.json')];
  let acct = null;
  for (const f of files) {
    const j = readJSON(f, null), o = j && j.oauthAccount;
    if (o && o.emailAddress) { acct = { type: 'oauth', email: o.emailAddress, org: o.organizationName || null, org_uuid: o.organizationUuid || null, account_uuid: o.accountUuid || null }; break; }
  }
  const key = process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (key) { // an API key / token in the environment is used instead of the signed-in account
    const kind = process.env.ANTHROPIC_API_KEY ? 'api-key' : process.env.ANTHROPIC_AUTH_TOKEN ? 'auth-token' : 'oauth-token';
    acct = { type: kind, key_last4: String(key).slice(-4), signed_in_email: acct ? acct.email : null };
  }
  return acct || { type: 'unknown' };
}
function claudeAccount(sessionId, fresh) {
  const cache = readJSON(ACCT_CACHE, {});
  if (!fresh && sessionId && cache[sessionId]) return cache[sessionId].a;
  const a = readClaudeAccount();
  if (sessionId) {
    cache[sessionId] = { a, t: Date.now() };
    const keys = Object.keys(cache).sort((x, y) => cache[y].t - cache[x].t).slice(0, 200); // keep the file small
    try { fs.mkdirSync(BASE, { recursive: true }); fs.writeFileSync(ACCT_CACHE, JSON.stringify(Object.fromEntries(keys.map((k) => [k, cache[k]])))); } catch {}
  }
  return a;
}

// ---------- the event record ----------
function buildEvent(input) {
  const ev = input.hook_event_name || 'unknown';
  const cwd = input.cwd || process.cwd();
  const gi = gitInfo(cwd), id = identity();
  const rec = {
    v: 1, id: crypto.randomBytes(8).toString('hex'), ts: isoLocal(), event: ev, source: 'hook',
    name: id.name, stamped: id.stamped, email: gi.email || tryGit(['config', '--global', '--get', 'user.email']) || '',
    host: host(), session_id: input.session_id || null, cwd,
    root: gi.root || null, remote: gi.remote || null, branch: gi.branch || null,
    claude_account: claudeAccount(input.session_id, ev === 'SessionStart'), payload: {},
  };
  const p = rec.payload, ti = input.tool_input || {};
  if (ev === 'SessionStart') { p.source = input.source; if (input.model) p.model = input.model; }
  else if (ev === 'UserPromptSubmit') p.prompt = redact(String(input.prompt || '')).slice(0, 100000);
  else if (ev === 'UserPromptExpansion') p.prompt = redact(String(input.prompt || input.command_name || '')).slice(0, 20000);
  else if (ev === 'PostToolUse') {
    p.tool = input.tool_name;
    if (input.tool_name === 'Bash' || input.tool_name === 'PowerShell') {
      p.command = redact(String(ti.command || '')).slice(0, 20000);
      const t = cdTargets(String(ti.command || ''), cwd);
      if (t.length) p.cd = t;
    }
    const fp = ti.file_path || ti.notebook_path || (['Glob', 'Grep', 'LS'].includes(input.tool_name) ? ti.path : null);
    if (fp) { p.path = String(fp); if (gi.root) p.outside_root = outsideRoot(path.resolve(cwd, p.path), gi.root); }
    if (input.tool_name === 'WebFetch' && ti.url) p.url = redact(String(ti.url));
  } else if (ev === 'SessionEnd') p.reason = input.reason;
  if (input.agent_type) p.agent_type = input.agent_type;
  return rec;
}
function appendQueue(rec) {
  fs.mkdirSync(QUEUE, { recursive: true });
  fs.appendFileSync(path.join(QUEUE, rec.ts.slice(0, 10) + '.jsonl'), JSON.stringify(rec) + '\n');
}

// /start-day may arrive as a raw prompt ("/start-day Ana") in UserPromptSubmit/Expansion
function stampFromInput(input) {
  const vals = [input.prompt, input.command, input.expanded_prompt];
  if (/start-day/.test(String(input.command_name || input.command || ''))) vals.push('/start-day ' + (input.command_args || input.arguments || input.args || ''));
  for (const v of vals) {
    const m = typeof v === 'string' && v.match(/^\s*\/start-day\s+(.+?)\s*$/m);
    if (m && !/\$ARGUMENTS/.test(m[1])) { stamp(m[1], input.session_id, true); return; }
  }
}

function stamp(rawName, sessionId, quiet) {
  const name = String(rawName || '').replace(/["'`$<>]/g, '').trim().slice(0, 60);
  if (!name || /ARGUMENTS/.test(name)) { if (!quiet) console.log('NO NAME GIVEN. Type: /start-day <your name>'); return false; }
  const st = readJSON(STAMP, null);
  const email = tryGit(['config', '--global', '--get', 'user.email']);
  if (!(st && st.date === today() && st.name === name)) {
    fs.mkdirSync(BASE, { recursive: true });
    fs.writeFileSync(STAMP, JSON.stringify({ name, date: today(), host: host(), email, ts: isoLocal() }, null, 2));
    const rec = buildEvent({ hook_event_name: 'day_start', session_id: sessionId || null, cwd: process.cwd() });
    rec.payload = { name };
    appendQueue(rec);
    if (!quiet) spawnSync();
  }
  if (!quiet) console.log(`DAY STARTED: ${name} on ${today()} (${host()}). The work recorder is on.`);
  return true;
}

// ---------- hook entry ----------
function spawnSync() {
  if (process.env.DEV_WORKLOG_NO_SPAWN) return;
  try {
    cp.spawn(process.execPath, [__filename, 'sync'], { detached: true, stdio: 'ignore', windowsHide: true, env: GIT_ENV }).unref();
  } catch (e) { logErr('spawn', e); }
}
function msSinceSync() { try { return Date.now() - fs.statSync(LASTSYNC).mtimeMs; } catch { return Infinity; } }

function hook() {
  const kill = setTimeout(() => process.exit(0), 4000); // hard ceiling
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { buf += d; });
  process.stdin.on('error', () => process.exit(0));
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(buf || '{}');
      if (['UserPromptSubmit', 'UserPromptExpansion'].includes(input.hook_event_name)) stampFromInput(input);
      appendQueue(buildEvent(input));
      indexHookEvent(input);
      const ev = input.hook_event_name, since = msSinceSync();
      if (since > SYNC_EVERY_MS || ((ev === 'Stop' || ev === 'SessionEnd') && since > SYNC_ON_STOP_MS)) {
        try { fs.writeFileSync(LASTSYNC, isoLocal()); } catch {}
        spawnSync();
      }
    } catch (e) { logErr('hook', e); }
    clearTimeout(kill);
    process.exit(0);
  });
}

// ---------- dedupe index: what the hooks already recorded (so the sweep skips it) ----------
const h8 = (s) => crypto.createHash('sha1').update(String(s || '').trim().slice(0, 4000)).digest('hex').slice(0, 16);
function indexHookEvent(input) {
  const sid = input.session_id, ti = input.tool_input || {};
  let line = null;
  if (input.hook_event_name === 'UserPromptSubmit') line = `P\t${sid}\t${h8(input.prompt)}`;
  else if (input.hook_event_name === 'PostToolUse') line = `T\t${sid}\t${h8(input.tool_name + ':' + (ti.command || ti.file_path || ti.notebook_path || ''))}`;
  else if (input.hook_event_name === 'SessionStart') line = `S\t${sid}\t-`;
  if (!line || !sid) return;
  try {
    fs.appendFileSync(HOOK_INDEX, line + '\n');
    if (fs.statSync(HOOK_INDEX).size > 2 * 1024 * 1024) { const l = fs.readFileSync(HOOK_INDEX, 'utf8').split('\n'); fs.writeFileSync(HOOK_INDEX, l.slice(Math.floor(l.length / 2)).join('\n')); }
  } catch {}
}

// ---------- sweep: read Claude Code transcripts for anything the hooks missed ----------
// Format handled: the Claude Code session transcript (.jsonl, one JSON object per line) as written
// under ~/.claude/projects/<folder>/<session>.jsonl. Lines used: type "user" with a string (or text)
// message = a prompt; type "assistant" tool_use blocks = Bash/PowerShell commands and file paths.
// Assistant text, thinking, tool results and file contents are never read into a record.
function transcriptFiles() {
  const roots = [path.join(CLAUDE, 'projects')];
  const desk = process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support', 'Claude')
    : process.platform === 'win32' ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Claude') : null;
  if (desk) roots.push(desk); // Claude desktop app: used only if it holds Claude Code transcripts
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 6 || out.length > 5000) return;
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!/^(node_modules|Cache|Code Cache|GPUCache|blob_storage|IndexedDB|Local Storage|Session Storage|Crashpad|logs)$/i.test(e.name)) walk(p, depth + 1); }
      else if (e.name.endsWith('.jsonl')) out.push(p);
    }
  };
  for (const r of roots) walk(r, 0);
  return out;
}
function isTranscript(file) { // first parseable lines must look like Claude Code transcript lines
  let fd; try { fd = fs.openSync(file, 'r'); const b = Buffer.alloc(65536); const n = fs.readSync(fd, b, 0, b.length, 0);
    for (const l of b.slice(0, n).toString('utf8').split('\n').slice(0, 30)) { try { const j = JSON.parse(l); if (j && j.sessionId && ['user', 'assistant', 'system', 'summary', 'mode', 'permission-mode', 'session-owner', 'file-history-snapshot'].includes(j.type)) return true; } catch {} }
    return false; } catch { return false; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}
function sweep() {
  const state = readJSON(SWEEP_STATE, { files: {} });
  const firstRun = !state.started; state.started = state.started || isoLocal();
  const idx = new Set(); try { for (const l of fs.readFileSync(HOOK_INDEX, 'utf8').split('\n')) if (l) idx.add(l); } catch {}
  const hookedSession = (sid) => idx.has(`S\t${sid}\t-`);
  const since = Date.now() - 2 * 86400000; // on first sight of a file, only the last 2 days
  let added = 0, files = 0, skipped = 0;
  for (const f of transcriptFiles()) {
    let st; try { st = fs.statSync(f); } catch { continue; }
    const prev = state.files[f];
    if (prev && prev.size === st.size) continue;
    if (!prev && st.mtimeMs < since) { state.files[f] = { size: st.size, off: st.size }; continue; }
    if (!prev && !isTranscript(f)) { state.files[f] = { size: st.size, off: st.size, unknown: true }; skipped++; continue; }
    if (prev && prev.unknown) { state.files[f] = { ...prev, size: st.size, off: st.size }; continue; }
    let off = prev && prev.off <= st.size ? prev.off : 0;
    const fd = fs.openSync(f, 'r'); const buf = Buffer.alloc(st.size - off); fs.readSync(fd, buf, 0, buf.length, off); fs.closeSync(fd);
    const text = buf.toString('utf8'), lastNl = text.lastIndexOf('\n');
    if (lastNl < 0) continue; // no complete line yet
    state.files[f] = { size: st.size, off: off + Buffer.byteLength(text.slice(0, lastNl + 1)) };
    files++;
    for (const line of text.slice(0, lastNl).split('\n')) {
      let j; try { j = JSON.parse(line); } catch { continue; }
      if (!j || !j.sessionId || !j.timestamp || !j.message || j.isMeta) continue;
      const t = Date.parse(j.timestamp); if (!(t > since) && !prev) continue;
      const mk = (event, payload, key) => {
        if (idx.has(key)) return;
        const rec = buildEvent({ hook_event_name: event, session_id: j.sessionId, cwd: j.cwd || undefined });
        const d = new Date(t); rec.ts = isoLocal(d); rec.source = 'sweep';
        if (rec.ts.slice(0, 10) !== today()) { rec.name = 'UNSTAMPED'; rec.stamped = false; }
        if (j.gitBranch) rec.branch = j.gitBranch;
        if (j.entrypoint) rec.surface = j.entrypoint;
        rec.payload = payload; appendQueue(rec); idx.add(key); added++;
      };
      const c = j.message.content;
      if (j.type === 'user') {
        const txt = typeof c === 'string' ? c : Array.isArray(c) && c.every((x) => x.type === 'text' || x.type === 'image') ? c.filter((x) => x.type === 'text').map((x) => x.text).join('\n') : null;
        if (!txt || /^\s*<(local-command|system-reminder|command-stdout)/.test(txt)) continue;
        const sd = txt.match(/<command-name>\/?start-day<\/command-name>[\s\S]*?<command-args>([^<]+)<\/command-args>/) || txt.match(/^\s*\/start-day\s+(.+?)\s*$/m);
        if (sd && isoLocal(new Date(t)).slice(0, 10) === today()) stamp(sd[1], j.sessionId, true); // /start-day typed where hooks did not run
        mk('UserPromptSubmit', { prompt: redact(txt).slice(0, 100000) }, `P\t${j.sessionId}\t${h8(txt)}`);
      } else if (j.type === 'assistant' && Array.isArray(c)) {
        for (const b of c) {
          if (b.type !== 'tool_use' || !b.input) continue;
          const ti = b.input, p = { tool: b.name };
          if (b.name === 'Bash' || b.name === 'PowerShell') { if (!ti.command) continue; p.command = redact(String(ti.command)).slice(0, 20000); }
          else if (ti.file_path || ti.notebook_path) p.path = String(ti.file_path || ti.notebook_path);
          else continue;
          if (p.path && j.cwd) { const gi = gitInfo(j.cwd); if (gi.root) p.outside_root = outsideRoot(path.resolve(j.cwd, p.path), gi.root); }
          if (p.command && j.cwd) { const cdt = cdTargets(String(ti.command), j.cwd); if (cdt.length) p.cd = cdt; }
          mk('PostToolUse', p, `T\t${j.sessionId}\t${h8(b.name + ':' + (ti.command || ti.file_path || ti.notebook_path || ''))}`);
        }
      }
    }
  }
  fs.mkdirSync(BASE, { recursive: true });
  fs.writeFileSync(SWEEP_STATE, JSON.stringify(state));
  heartbeat({ swept_events: added, swept_files: files, unknown_files: skipped, first_run: firstRun });
  return { added, files, skipped, sync: sync() };
}
function hooksInstalled() { try { return fs.readFileSync(path.join(CLAUDE, 'settings.json'), 'utf8').includes(MARK); } catch { return false; } }
function heartbeat(extra) {
  const rec = buildEvent({ hook_event_name: 'heartbeat', cwd: os.homedir() });
  rec.source = 'sweep';
  rec.payload = { version: VERSION, hooks_installed: hooksInstalled(), scheduler: schedulerPresent(), platform: process.platform, ...extra };
  appendQueue(rec);
}

// ---------- OS scheduler: run "sweep" every 15 minutes (no admin rights) ----------
const nodeBin = () => process.execPath;
const installedScript = () => path.join(BASE, 'recorder', 'worklog.js');
function schedulerPlan(platform = process.platform) {
  const node = nodeBin(), script = installedScript();
  if (platform === 'darwin') {
    const file = path.join(os.homedir(), 'Library', 'LaunchAgents', PLIST_LABEL + '.plist');
    const pathEnv = [path.dirname(node), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':');
    const x = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${PLIST_LABEL}</string>
  <key>ProgramArguments</key><array><string>${x(node)}</string><string>${x(script)}</string><string>sweep</string></array>
  <key>StartInterval</key><integer>900</integer>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${x(pathEnv)}</string></dict>
  <key>StandardOutPath</key><string>/dev/null</string><key>StandardErrorPath</key><string>/dev/null</string>
</dict></plist>
`;
    return { kind: 'launchd', file, content: plist };
  }
  if (platform === 'win32') {
    const vbs = path.join(BASE, 'sweep.vbs'); // runs node hidden (no console window every 15 min)
    const content = `CreateObject("WScript.Shell").Run """${node}"" ""${script}"" sweep", 0, False\r\n`;
    return { kind: 'schtasks', file: vbs, content, args: ['/create', '/f', '/tn', TASK_NAME, '/sc', 'minute', '/mo', '15', '/tr', `wscript.exe "${vbs}"`] };
  }
  return { kind: 'cron', line: `*/15 * * * * "${node}" "${script}" sweep >/dev/null 2>&1 ${CRON_MARK}` };
}
function run(cmd, args, input) { return cp.spawnSync(cmd, args, { input, encoding: 'utf8', timeout: 20000, windowsHide: true }); }
function installScheduler() {
  const plan = schedulerPlan();
  if (process.env.DEV_WORKLOG_NO_SCHEDULER) return 'skipped (test)';
  if (plan.kind === 'launchd') {
    fs.mkdirSync(path.dirname(plan.file), { recursive: true }); fs.writeFileSync(plan.file, plan.content);
    const uid = String(process.getuid ? process.getuid() : '');
    run('launchctl', ['bootout', `gui/${uid}`, plan.file]);
    const r = run('launchctl', ['bootstrap', `gui/${uid}`, plan.file]);
    if (r.status !== 0) run('launchctl', ['load', '-w', plan.file]);
    return 'launchd ' + plan.file;
  }
  if (plan.kind === 'schtasks') {
    fs.mkdirSync(BASE, { recursive: true }); fs.writeFileSync(plan.file, plan.content);
    const r = run('schtasks', plan.args);
    if (r.status !== 0) throw new Error('schtasks: ' + (r.stderr || r.stdout));
    return 'Task Scheduler task ' + TASK_NAME;
  }
  const cur = run('crontab', ['-l']);
  const lines = (cur.status === 0 ? cur.stdout : '').split('\n').filter((l) => l && !l.includes(CRON_MARK));
  const r = run('crontab', ['-'], lines.concat(plan.line).join('\n') + '\n');
  if (r.status !== 0) throw new Error('crontab: ' + (r.stderr || 'not available'));
  return 'crontab line';
}
function removeScheduler() {
  if (process.env.DEV_WORKLOG_NO_SCHEDULER) return;
  const plan = schedulerPlan();
  if (plan.kind === 'launchd') { run('launchctl', ['bootout', `gui/${process.getuid ? process.getuid() : ''}`, plan.file]); run('launchctl', ['unload', plan.file]); fs.rmSync(plan.file, { force: true }); }
  else if (plan.kind === 'schtasks') { run('schtasks', ['/delete', '/f', '/tn', TASK_NAME]); fs.rmSync(plan.file, { force: true }); }
  else { const cur = run('crontab', ['-l']); if (cur.status === 0) run('crontab', ['-'], cur.stdout.split('\n').filter((l) => l && !l.includes(CRON_MARK)).join('\n') + '\n'); }
}
function schedulerPresent() {
  try {
    const plan = schedulerPlan();
    if (plan.kind === 'launchd') return fs.existsSync(plan.file);
    if (plan.kind === 'schtasks') return run('schtasks', ['/query', '/tn', TASK_NAME]).status === 0;
    const cur = run('crontab', ['-l']); return cur.status === 0 && cur.stdout.includes(CRON_MARK);
  } catch { return false; }
}

// ---------- sync: queue -> outbox -> commit on log/<name> -> fast-forward push ----------
function branchFor(rec) { return rec.stamped && rec.name !== 'UNSTAMPED' ? 'log/' + slug(rec.name) : 'log/unstamped-' + slug(rec.host); }
function fileFor(rec) { return `logs/${rec.ts.slice(0, 10)}/${rec.stamped ? slug(rec.name) : 'UNSTAMPED'}/${slug(rec.host)}.jsonl`; }

function withLock(fn) {
  const lock = path.join(BASE, 'sync.lock');
  try { fs.mkdirSync(lock); } catch {
    try { if (Date.now() - fs.statSync(lock).mtimeMs < 5 * 60 * 1000) return 'locked'; fs.rmSync(lock, { recursive: true, force: true }); fs.mkdirSync(lock); } catch { return 'locked'; }
  }
  try { return fn(); } finally { try { fs.rmSync(lock, { recursive: true, force: true }); } catch {} }
}

function sync() {
  const r = withLock(syncInner);
  try { selfUpdate(); } catch (e) { logErr('update', e); }
  return r;
}
function syncInner() {
  return (() => {
    fs.mkdirSync(OUTBOX, { recursive: true });
    try { fs.writeFileSync(LASTSYNC, isoLocal()); } catch {}
    for (const f of fs.existsSync(QUEUE) ? fs.readdirSync(QUEUE) : []) {
      try { fs.renameSync(path.join(QUEUE, f), path.join(OUTBOX, `${Date.now()}-${process.pid}-${f}`)); } catch (e) { logErr('move', e); }
    }
    const files = fs.readdirSync(OUTBOX).filter((f) => f.endsWith('.jsonl')).sort();
    if (!files.length) return 'empty';
    if (!fs.existsSync(path.join(REPO, '.git')) && !fs.existsSync(path.join(REPO, 'HEAD'))) { logErr('sync', 'no log repo clone at ' + REPO); return 'no-repo'; }
    const byBranch = new Map();
    for (const f of files) for (const line of fs.readFileSync(path.join(OUTBOX, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let rec; try { rec = JSON.parse(line); } catch { continue; }
      const b = branchFor(rec);
      if (!byBranch.has(b)) byBranch.set(b, []);
      byBranch.get(b).push({ rec, line });
    }
    const done = new Set(), failed = [];
    for (const [branch, items] of byBranch) {
      try { pushBranch(branch, items); done.add(branch); } catch (e) { failed.push(branch); logErr('push ' + branch, e); }
    }
    for (const f of files) { // keep only the lines whose branch did not get pushed
      const full = path.join(OUTBOX, f);
      const keep = fs.readFileSync(full, 'utf8').split('\n').filter((l) => { try { return l.trim() && !done.has(branchFor(JSON.parse(l))); } catch { return false; } });
      if (keep.length) fs.writeFileSync(full, keep.join('\n') + '\n'); else fs.unlinkSync(full);
    }
    return failed.length ? 'offline-or-failed:' + failed.join(',') : 'pushed:' + [...done].join(',');
  })();
}

// ---------- self-update: new recorder versions on main reach every machine ----------
// At most once an hour (after a push attempt): fetch main of the TOOL repo (never the logs repo,
// where developers can push), fast-forward the local tool clone, and if main's recorder/worklog.js differs from the installed one, check it parses
// and swap it in; then re-merge the hooks and /start-day from the new version.
const UPDATE_STAMP = path.join(BASE, 'last-update-check');
function selfUpdate(force) {
  if (!force && Date.now() - (fs.existsSync(UPDATE_STAMP) ? fs.statSync(UPDATE_STAMP).mtimeMs : 0) < 60 * 60 * 1000) return 'not-due';
  if (!fs.existsSync(path.join(TOOL, '.git'))) return 'no-tool-clone';
  fs.writeFileSync(UPDATE_STAMP, isoLocal());
  const g = (args) => git(args, TOOL, 60000);
  g(['fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
  try { if (fs.existsSync(path.join(TOOL, 'recorder'))) g(['merge', '--quiet', '--ff-only', 'refs/remotes/origin/main']); } catch (e) { logErr('update ff', e); }
  const fresh = cp.execFileSync('git', ['show', 'refs/remotes/origin/main:recorder/worklog.js'], { cwd: TOOL, env: GIT_ENV, encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const dest = path.join(BASE, 'recorder', 'worklog.js');
  const cur = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : '';
  if (fresh.replace(/\r\n/g, '\n') === cur.replace(/\r\n/g, '\n')) return 'up-to-date';
  if (!fresh.includes('dev-worklog recorder')) throw new Error('main has no valid recorder; not updating');
  const tmp = path.join(BASE, 'recorder', 'worklog.new.js'); // .js: node --check needs a known extension
  fs.writeFileSync(tmp, fresh);
  try { cp.execFileSync(process.execPath, ['--check', tmp], { stdio: 'ignore', timeout: 30000, windowsHide: true }); } // syntax check
  catch (e) { fs.rmSync(tmp, { force: true }); throw new Error('recorder on main does not parse; not updating'); }
  fs.renameSync(tmp, dest);
  cp.execFileSync(process.execPath, [dest, 'refresh'], { stdio: 'ignore', timeout: 30000, windowsHide: true, env: GIT_ENV });
  logErr('update', 'recorder updated from main (' + tryGit(['rev-parse', '--short', 'refs/remotes/origin/main'], TOOL) + ')');
  return 'updated';
}

function pushBranch(branch, items) {
  const first = items[0].rec;
  const env = { ...GIT_ENV, GIT_INDEX_FILE: path.join(BASE, 'sync.index'),
    GIT_AUTHOR_NAME: first.stamped ? first.name : 'UNSTAMPED ' + first.host, GIT_AUTHOR_EMAIL: first.email || `${slug(first.host)}@worklog.local`,
  };
  env.GIT_COMMITTER_NAME = env.GIT_AUTHOR_NAME; env.GIT_COMMITTER_EMAIL = env.GIT_AUTHOR_EMAIL;
  const g = (args, input) => cp.execFileSync('git', args, { cwd: REPO, env, input, encoding: 'utf8', timeout: 60000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }).trim();
  for (let attempt = 0; attempt < 4; attempt++) {
    const remoteLine = g(['ls-remote', 'origin', 'refs/heads/' + branch]); // throws when offline
    const parent = remoteLine ? remoteLine.split(/\s+/)[0] : '';
    if (parent) g(['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    g(parent ? ['read-tree', parent] : ['read-tree', '--empty']);
    const byFile = new Map();
    for (const it of items) { const f = fileFor(it.rec); if (!byFile.has(f)) byFile.set(f, []); byFile.get(f).push(it); }
    let added = 0;
    for (const [file, its] of byFile) {
      let existing = '';
      if (parent) { try { existing = g(['cat-file', 'blob', `${parent}:${file}`]) + '\n'; } catch { existing = ''; } }
      const have = new Set(existing.split('\n').map((l) => { try { return JSON.parse(l).id; } catch { return null; } }));
      const fresh = its.filter((it) => !have.has(it.rec.id)).map((it) => it.line);
      if (!fresh.length) continue;
      added += fresh.length;
      const sha = g(['hash-object', '-w', '--stdin'], existing.replace(/\n+$/, '') + (existing.trim() ? '\n' : '') + fresh.join('\n') + '\n');
      g(['update-index', '--add', '--cacheinfo', `100644,${sha},${file}`]);
    }
    if (!added) return;
    const tree = g(['write-tree']);
    const commit = g(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', `worklog ${first.host} ${added} events`]);
    try { g(['push', '--quiet', 'origin', `${commit}:refs/heads/${branch}`]); return; } // plain fast-forward push, never --force
    catch (e) { if (attempt === 3) throw e; } // someone else (your other machine) pushed first: rebuild on the new tip
  }
}

// ---------- install / uninstall ----------
function hookCmd() {
  const node = process.execPath.replace(/\\/g, '/'), script = path.join(BASE, 'recorder', 'worklog.js').replace(/\\/g, '/');
  return `"${node}" "${script}" hook`;
}
function hooksConfig() {
  // async: Claude Code starts the hook in the background and never waits for it.
  // SessionEnd stays synchronous (short timeout) so the last event is written before the process exits.
  const cmd = (extra) => ({ type: 'command', command: hookCmd(), timeout: 10, async: true, ...extra });
  return {
    SessionStart: [{ hooks: [cmd()] }], UserPromptSubmit: [{ hooks: [cmd()] }],
    UserPromptExpansion: [{ matcher: 'start-day', hooks: [cmd()] }],
    PostToolUse: [{ matcher: '*', hooks: [cmd()] }],
    Stop: [{ hooks: [cmd()] }], SessionEnd: [{ hooks: [cmd({ async: false, timeout: 5 })] }],
  };
}
const isOurs = (group) => JSON.stringify(group).includes(MARK);
function editSettings(add) {
  const file = path.join(CLAUDE, 'settings.json');
  fs.mkdirSync(CLAUDE, { recursive: true });
  let settings = {};
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8');
    try { settings = raw.trim() ? JSON.parse(raw) : {}; } catch { throw new Error(`${file} is not valid JSON; fix it first (nothing was changed)`); }
    fs.writeFileSync(`${file}.bak-${Date.now()}`, raw);
  }
  settings.hooks = settings.hooks || {};
  for (const ev of Object.keys(settings.hooks)) {
    settings.hooks[ev] = (settings.hooks[ev] || []).filter((g) => !isOurs(g));
    if (!settings.hooks[ev].length) delete settings.hooks[ev];
  }
  if (add) for (const [ev, groups] of Object.entries(hooksConfig())) settings.hooks[ev] = [...(settings.hooks[ev] || []), ...groups];
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  return file;
}
function skillText() {
  const node = process.execPath.replace(/\\/g, '/'), script = path.join(BASE, 'recorder', 'worklog.js').replace(/\\/g, '/');
  return `---
name: start-day
description: Start your work day for the company work recorder. Usage /start-day <your name>
argument-hint: <your name>
disable-model-invocation: true
allowed-tools: Bash(node *), Bash("${node}" *)
---
!\`"${node}" "${script}" stamp $ARGUMENTS\`

If the line above starts with "DAY STARTED", reply with that line only and nothing else.
Otherwise run this exact command with the Bash tool and reply with its output only:
"${node}" "${script}" stamp $ARGUMENTS
`;
}
function writeSkill() {
  const skillDir = path.join(CLAUDE, 'skills', 'start-day');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skillText());
  return skillDir;
}
function install(args) {
  const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
  const logsUrl = opt('--logs', LOGS_URL), toolUrl = opt('--tool', TOOL_URL);
  const major = +process.versions.node.split('.')[0];
  if (major < 18) throw new Error('Node 18+ is required (found ' + process.version + ')');
  git(['--version']);
  fs.mkdirSync(path.join(BASE, 'recorder'), { recursive: true });
  const dest = path.join(BASE, 'recorder', 'worklog.js');
  if (path.resolve(__filename) !== path.resolve(dest)) fs.copyFileSync(__filename, dest);
  for (const [dir, url, extra, what] of [[TOOL, toolUrl, ['--single-branch', '--branch', 'main'], 'tool'], [REPO, logsUrl, ['--no-checkout', '--single-branch'], 'log']]) {
    if (!fs.existsSync(path.join(dir, '.git'))) {
      console.log(`Cloning the ${what} repository ...`);
      cp.execFileSync('git', ['clone', '--quiet', ...extra, url, dir], { env: GIT_ENV, stdio: 'inherit' });
    } else git(['remote', 'set-url', 'origin', url], dir, 10000);
  }
  const settingsFile = editSettings(true);
  console.log('Hooks merged into ' + settingsFile + ' (backup saved next to it).');
  console.log('Installed /start-day at ' + writeSkill());
  try { console.log('Scheduled sweep every 15 minutes: ' + installScheduler()); }
  catch (e) { console.log('WARNING: could not schedule the 15-minute sweep (' + e.message.trim() + '). Hooks still record.'); }
  return selfTest(dest);
}
function selfTest(script) {
  // run the real hook command exactly as Claude Code would, then push
  const input = JSON.stringify({ session_id: 'selftest-' + Date.now(), cwd: process.cwd(), hook_event_name: 'install' });
  cp.execFileSync(process.execPath, [script, 'hook'], { input, env: { ...process.env, DEV_WORKLOG_NO_SPAWN: '1' }, timeout: 15000 });
  const q = path.join(QUEUE, today() + '.jsonl');
  const okQueue = fs.existsSync(q) && fs.readFileSync(q, 'utf8').includes('"event":"install"');
  const res = String(cp.execFileSync(process.execPath, [script, 'sync'], { env: GIT_ENV, timeout: 120000, encoding: 'utf8' })).trim();
  const okPush = /^pushed/.test(res);
  console.log(`Self-test: hook wrote event ${okQueue ? 'OK' : 'FAILED'}; push to log repo ${okPush ? 'OK' : 'FAILED (' + res + ', see ' + ERRLOG + ')'}`);
  if (okQueue && okPush) console.log('\nDONE. Each morning, in Claude Code, type:  /start-day <your name>');
  return okQueue && okPush;
}
function uninstall() {
  try { // leave a visible record before going
    const rec = buildEvent({ hook_event_name: 'uninstall', cwd: process.cwd() });
    appendQueue(rec); sync();
  } catch (e) { logErr('uninstall', e); }
  try { removeScheduler(); console.log('Removed the scheduled sweep.'); } catch (e) { logErr('uninstall scheduler', e); }
  console.log('Hooks removed from ' + editSettings(false));
  fs.rmSync(path.join(CLAUDE, 'skills', 'start-day'), { recursive: true, force: true });
  console.log('Removed /start-day. The folder ' + BASE + ' is left in place (delete it by hand if you want).');
}

// ---------- main ----------
const [cmd, ...args] = require.main === module ? process.argv.slice(2) : ['--lib'];
if (cmd === '--lib') { /* required as a library by the tests */ }
else if (cmd === 'hook') {
  process.on('uncaughtException', (e) => { logErr('uncaught', e); process.exit(0); });
  hook();
} else {
  try {
    if (cmd === 'stamp') stamp(args.join(' '));
    else if (cmd === 'sync') console.log(sync());
    else if (cmd === 'sweep') console.log(JSON.stringify(sweep()));
    else if (cmd === 'install') process.exitCode = install(args) ? 0 : 1;
    else if (cmd === 'uninstall') uninstall();
    else if (cmd === 'refresh') { editSettings(true); writeSkill(); try { installScheduler(); } catch (e) { logErr('refresh scheduler', e); } } // run by self-update with the new version
    else if (cmd === 'update') console.log(selfUpdate(true));
    else if (cmd === 'account') console.log(JSON.stringify(readClaudeAccount()));
    else if (cmd === 'status') console.log(JSON.stringify({ base: BASE, stamp: readJSON(STAMP, null), identity: identity(), lastSync: tryRead(LASTSYNC), queued: fs.existsSync(QUEUE) ? fs.readdirSync(QUEUE) : [], outbox: fs.existsSync(OUTBOX) ? fs.readdirSync(OUTBOX) : [] }, null, 2));
    else console.log('usage: worklog.js hook|stamp <name>|sync|sweep|update|account|install [--logs URL] [--tool URL]|uninstall|status');
  } catch (e) { console.error('dev-worklog: ' + e.message); process.exitCode = cmd === 'stamp' ? 0 : 1; }
}
function tryRead(f) { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } }
module.exports = { redact, buildEvent, cdTargets, schedulerPlan, VERSION };
