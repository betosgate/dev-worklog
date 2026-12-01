#!/usr/bin/env node
// dev-worklog report generator (owner side). No dependencies, Node 18+.
//   node review.js --config config.json --out report.html [--no-fetch] [--days 14]
// Reads the log repo (every log/<name> branch), the project repos' git histories,
// checks the log branches for rewrites/deletions, and writes one self-contained HTML page.
'use strict';
const fs = require('fs'), path = require('path'), cp = require('child_process');

// ---------- args / config ----------
const argv = process.argv.slice(2), arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const cfgPath = path.resolve(arg('--config', fs.existsSync(path.join(__dirname, 'config.local.json')) ? path.join(__dirname, 'config.local.json') : path.join(__dirname, 'config.json')));
const cfgDir = path.dirname(cfgPath);
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const rel = (p) => path.resolve(cfgDir, p);
const LOGREPO = rel(cfg.logRepo), OUT = path.resolve(arg('--out', path.join(cfgDir, 'report.html')));
const ARCHIVE = rel(cfg.archiveDir || 'archive'), DAYS = +arg('--days', cfg.days || 14), FETCH = !argv.includes('--no-fetch');
const IDLE_MS = (cfg.idleMinutes || 15) * 60000, NOW = new Date(arg('--now', new Date().toISOString()));
const sinceDay = new Date(NOW.getTime() - (DAYS - 1) * 86400000).toISOString().slice(0, 10);
const warnings = [];

function git(dir, args, input) {
  return cp.execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', input, maxBuffer: 512 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).replace(/\s+$/, '');
}
const tryGit = (dir, args) => { try { return git(dir, args); } catch { return ''; } };

// ---------- repo keys and the allowlist ----------
function repoKey(url) {
  if (!url) return null;
  let u = String(url).trim().replace(/^git\+/, '');
  let m = u.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@\/]+@)?([^\/:]+)(?::\d+)?\/(.+)$/i) || u.match(/^(?:[^@\/]+@)?([^\/:]+):(?!\/)(.+)$/);
  if (!m || /^[a-z]$/i.test(m[1])) return 'local:' + u.replace(/\\/g, '/').toLowerCase();
  return (m[1] + '/' + m[2]).toLowerCase().replace(/\.git$/, '').replace(/\/+$/, '');
}
const allowRes = (cfg.allowlist || []).map((p) => new RegExp('^' + p.toLowerCase().replace(/^https?:\/\//, '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '(/.*)?$'));
const allowed = (key) => !!key && allowRes.some((re) => re.test(key));
// Claude account label for a recorded claude_account object
function acctLabel(a) {
  if (!a || a.type === 'unknown') return 'not recorded';
  if (a.type === 'oauth') return a.email + (a.org ? ' (' + a.org + ')' : '');
  return a.type + ' ...' + a.key_last4 + (a.signed_in_email ? ' (signed in: ' + a.signed_in_email + ')' : '');
}
const acctKey = (a) => (!a || a.type === 'unknown' ? 'not recorded' : a.type === 'oauth' ? a.email.toLowerCase() : (a.type + ' ...' + a.key_last4).toLowerCase());
const known = (cfg.knownAccounts || []).map((k) => String(typeof k === 'string' ? k : k.email || k.label || '').toLowerCase()).filter(Boolean);
const watchRes = (cfg.watchPatterns || []).map((p) => new RegExp(p, 'i'));
const ignorePath = (p) => (cfg.ignorePathPatterns || []).some((s) => normPath(p).includes(s.toLowerCase()));
const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const HOSTED = /(?:https?:\/\/|ssh:\/\/git@|git@|\b)(github\.com|gitlab\.com|bitbucket\.org)[\/:]([\w.-]+)\/([\w.-]+)/gi;
function hostedRepos(text) { // every github/gitlab/bitbucket owner/repo named in a text
  const out = []; let m; HOSTED.lastIndex = 0;
  while ((m = HOSTED.exec(text || ''))) out.push(`${m[1]}/${m[2]}/${m[3].replace(/\.git$/, '')}`.toLowerCase());
  return out;
}
function commandFindings(cmd, ev) { // (c) a shell command reaching outside the allowlist
  const f = [], c = cmd || '';
  for (const k of hostedRepos(c)) if (!allowed(k)) f.push(`names off-list repo ${k}`);
  const gm = c.match(/\bgit\s+(clone|remote\s+(?:add|set-url)\s+\S+|push|pull|fetch)\s+(?:-\S+\s+)*((?:https?|ssh|git|file):\/\/\S+|[\w.-]+@[\w.-]+:\S+)/i);
  if (gm && !hostedRepos(gm[2]).length && !allowed(repoKey(gm[2].replace(/["']/g, '')))) f.push(`git ${gm[1].split(/\s/)[0]} to off-list ${gm[2]}`);
  if (/\bgh\s+repo\s+create\b/i.test(c)) f.push('creates a new GitHub repo (gh repo create)');
  const gh = [...c.matchAll(/\bgh\s+[^\n;&|]*?(?:(?:-R|--repo)[ =]|repo\s+(?:clone|view|fork|edit|delete|sync|archive)\s+|api\s+\/?repos\/)([\w.-]+)\/([\w.-]+)/gi)];
  for (const m of gh) { const k = `github.com/${m[1]}/${m[2]}`.toLowerCase(); if (!allowed(k)) f.push(`gh on off-list repo ${k}`); }
  for (const t of (ev.payload.cd || [])) if (t.remote && !allowed(repoKey(t.remote))) f.push(`cd into ${t.dir} (remote ${t.remote})`);
  for (const re of watchRes) if (re.test(c)) f.push(`matches watch pattern /${re.source}/`);
  return [...new Set(f)];
}

// ---------- people ----------
const index = new Map(); // lowercased name/alias/email/host/github -> canonical name
for (const [name, p] of Object.entries(cfg.people || {})) {
  for (const k of [name, ...(p.aliases || []), ...(p.emails || []), ...(p.hosts || []), ...(p.github || [])]) index.set(String(k).toLowerCase(), name);
}
const learnedEmail = new Map(), learnedHost = new Map();
const canon = (n) => index.get(String(n).toLowerCase()) || n;

// ---------- 1. fetch ----------
if (FETCH) {
  try { git(LOGREPO, ['fetch', '--prune', '--quiet', 'origin', '+refs/heads/*:refs/remotes/origin/*']); } catch (e) { warnings.push('Could not fetch the log repo: ' + e.message.split('\n')[0]); }
  if (cfg.fetchProjects !== false) for (const r of cfg.projectRepos || []) { try { git(rel(r), ['fetch', '--all', '--prune', '--quiet']); } catch (e) { warnings.push(`Could not fetch ${r}: ${e.message.split('\n')[0]}`); } }
}

// ---------- 2. tamper evidence ----------
fs.mkdirSync(ARCHIVE, { recursive: true });
const seenFile = path.join(ARCHIVE, 'seen.json');
const seen = fs.existsSync(seenFile) ? JSON.parse(fs.readFileSync(seenFile, 'utf8')) : { branches: {}, incidents: [] };
const current = {};
for (const line of tryGit(LOGREPO, ['for-each-ref', '--format=%(refname)\t%(objectname)', 'refs/remotes/origin/log/']).split('\n')) {
  const [ref, sha] = line.split('\t'); if (ref && sha) current[ref.replace('refs/remotes/origin/', '')] = sha;
}
const stamp = NOW.toISOString().replace(/[:.]/g, '-');
function saveOld(branch, oldTip, kind, missing) {
  const ref = `refs/worklog-archive/${branch}/${kind}-${stamp}`;
  tryGit(LOGREPO, ['update-ref', ref, oldTip]);
  seen.incidents.push({ when: NOW.toISOString(), branch, kind, missingCommits: missing, oldTip, savedRef: ref });
}
for (const [branch, rec] of Object.entries(seen.branches)) {
  if (!current[branch]) { if (!rec.deleted) { saveOld(branch, rec.tip, 'deleted', rec.shas.length); rec.deleted = true; } continue; }
  const now = new Set(tryGit(LOGREPO, ['rev-list', current[branch]]).split('\n'));
  const missing = rec.shas.filter((s) => !now.has(s));
  if (missing.length) { saveOld(branch, rec.tip, 'rewritten', missing.length); rec.shas = rec.shas.filter((s) => now.has(s)); }
  rec.deleted = false;
}
for (const [branch, tip] of Object.entries(current)) {
  const rec = seen.branches[branch] || (seen.branches[branch] = { shas: [] });
  const all = new Set([...rec.shas, ...tryGit(LOGREPO, ['rev-list', tip]).split('\n').filter(Boolean)]);
  rec.shas = [...all]; rec.tip = tip; rec.deleted = false;
  tryGit(LOGREPO, ['update-ref', `refs/worklog-archive/${branch}/last`, tip]); // pins the objects even after --prune
}
fs.writeFileSync(seenFile, JSON.stringify(seen, null, 1));

// ---------- 3. read events (live branches + saved copies of rewritten/deleted ones) ----------
const refs = [...Object.values(current)];
for (const line of tryGit(LOGREPO, ['for-each-ref', '--format=%(refname)', 'refs/worklog-archive/']).split('\n')) if (line && !line.endsWith('/last')) refs.push(line);
const events = new Map();
for (const ref of refs) {
  const files = tryGit(LOGREPO, ['ls-tree', '-r', '--name-only', ref, '--', 'logs/']).split('\n').filter((f) => f.endsWith('.jsonl') && f.slice(5, 15) >= sinceDay);
  for (const f of files) for (const line of tryGit(LOGREPO, ['cat-file', 'blob', `${ref}:${f}`]).split('\n')) {
    try { const e = JSON.parse(line); if (e && e.id && !events.has(e.id)) events.set(e.id, { ...e, fromRef: ref }); } catch {}
  }
}
const evs = [...events.values()].filter((e) => e.ts && e.ts.slice(0, 10) >= sinceDay).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
for (const e of evs) if (e.stamped) { if (e.email) learnedEmail.set(e.email.toLowerCase(), canon(e.name)); learnedHost.set(String(e.host).toLowerCase(), canon(e.name)); }
function personOfEvent(e) {
  if (e.stamped) return canon(e.name);
  return index.get(String(e.email).toLowerCase()) || index.get(String(e.host).toLowerCase()) || learnedHost.get(String(e.host).toLowerCase()) || learnedEmail.get(String(e.email).toLowerCase()) || `UNSTAMPED (${e.host})`;
}

// ---------- 4. commits from the project repos ----------
const commits = new Map();
for (const r of cfg.projectRepos || []) {
  const dir = rel(r);
  const key = repoKey(tryGit(dir, ['config', '--get', 'remote.origin.url'])) || 'local:' + normPath(dir);
  let out = '';
  try { out = git(dir, ['log', '--all', `--since=${sinceDay}T00:00:00`, '--format=%H%x1f%ae%x1f%an%x1f%aI%x1f%cI%x1f%s%x1e']); } catch (e) { warnings.push(`Could not read ${r}: ${e.message.split('\n')[0]}`); continue; }
  for (const rec of out.split('\x1e')) {
    const [sha, email, author, aI, cI, subject] = rec.trim().split('\x1f');
    if (!sha || commits.has(sha) || aI.slice(0, 10) < sinceDay) continue;
    const person = index.get(email.toLowerCase()) || index.get(author.toLowerCase()) || learnedEmail.get(email.toLowerCase()) || `${author} <${email}>`;
    commits.set(sha, { sha, email, author, aI, cI, subject, repo: key, repoName: path.basename(dir), day: aI.slice(0, 10), person, t: [Date.parse(aI), Date.parse(cI)] });
  }
}

// ---------- 5. sessions ----------
const SYSTEM = new Set(['day_start', 'install', 'uninstall', 'heartbeat']);
const sessions = new Map(), system = [];
for (const e of evs) {
  e.day = e.ts.slice(0, 10); e.person = personOfEvent(e); e.key = repoKey(e.remote);
  e.cls = e.key && allowed(e.key) ? 'in' : 'out';
  if (SYSTEM.has(e.event)) { system.push(e); continue; }
  const id = `${e.day}|${e.person}|${e.session_id || e.id}`;
  if (!sessions.has(id)) sessions.set(id, { id, sid: e.session_id, day: e.day, person: e.person, host: e.host, email: e.email, unstamped: !e.stamped, events: [], commits: [], red: [] });
  const s = sessions.get(id); s.events.push(e); if (e.stamped) s.unstamped = false;
}
for (const s of sessions.values()) {
  s.start = Date.parse(s.events[0].ts); s.end = Date.parse(s.events[s.events.length - 1].ts);
  s.startTs = s.events[0].ts; s.endTs = s.events[s.events.length - 1].ts;
  s.locs = []; const seenLoc = new Set();
  for (const e of s.events) { const k = `${e.cwd}|${e.remote}|${e.branch}`; if (!seenLoc.has(k)) { seenLoc.add(k); s.locs.push({ cwd: e.cwd, root: e.root, remote: e.remote, branch: e.branch, key: e.key }); } }
  s.keys = new Set(s.events.map((e) => e.key).filter(Boolean));
  s.prompts = s.events.filter((e) => e.event === 'UserPromptSubmit');
  s.cmds = s.events.filter((e) => e.payload && e.payload.command);
  s.night = s.events.some((e) => +e.ts.slice(11, 13) < 6);
  const accts = [...new Map(s.events.filter((e) => e.claude_account).map((e) => [acctKey(e.claude_account), e.claude_account])).values()];
  s.accounts = accts.length ? accts : [{ type: 'unknown' }];
  s.sources = [...new Set(s.events.map((e) => e.source || 'hook'))].sort();
  s.surfaces = [...new Set(s.events.map((e) => e.surface).filter(Boolean))];
  s.via = 'via ' + s.sources.join('+') + (s.surfaces.length ? ' · ' + s.surfaces.join(', ') : '');
  s.acctKey = acctKey(s.accounts[s.accounts.length - 1]); s.acctLabel = s.accounts.map(acctLabel).join(' + ');
  // minutes and prompts, inside vs outside the allowlist
  s.min = { in: 0, out: 0 }; s.pr = { in: 0, out: 0 };
  s.events.forEach((e, i) => { const n = s.events[i + 1]; if (n) s.min[e.cls] += Math.min(Date.parse(n.ts) - Date.parse(e.ts), IDLE_MS) / 60000; });
  for (const p of s.prompts) s.pr[p.cls]++;
  // ----- outside-work red flags (a)-(e) -----
  const red = (kind, e, text) => { if (!s.red.some((r) => r.kind === kind && r.text === text)) s.red.push({ kind, ts: e.ts, text }); };
  if (known.length) for (const a of s.accounts) if (!known.includes(acctKey(a))) red('f', s.events[0], `Claude account ${acctLabel(a)} is not one of the company accounts`);
  for (const e of s.events) {
    const p = e.payload || {};
    if (e.remote && !allowed(e.key)) red('a', e, `working in off-list repo ${e.remote} (${e.cwd})`);
    else if (!e.root) red('b', e, `folder is not a git repo: ${e.cwd}`);
    else if (!e.remote) red('b', e, `git repo with no remote: ${e.root}`);
    if (p.command) for (const f of commandFindings(p.command, e)) red('c', e, `${f}  ::  ${p.command}`);
    if (p.path && e.root && !ignorePath(p.path)) {
      const fp = normPath(path.isAbsolute(p.path) ? p.path : path.join(e.cwd || '', p.path));
      const out = typeof p.outside_root === 'boolean' ? p.outside_root : fp !== normPath(e.root) && !fp.startsWith(normPath(e.root) + '/');
      if (out) red('d', e, `${p.tool} ${p.path} (outside ${e.root})`);
    }
    for (const k of hostedRepos(p.prompt)) if (!allowed(k)) red('e', e, `prompt names ${k}`);
    if (p.url) for (const k of hostedRepos(p.url)) if (!allowed(k)) red('e', e, `fetched ${p.url}`);
  }
}

// ---------- 6. match commits to sessions ----------
const SL = [...sessions.values()];
for (const c of commits.values()) {
  let best = null, bestD = Infinity;
  for (const s of SL) {
    if (!s.keys.has(c.repo)) continue;
    if (s.person !== c.person && String(s.email).toLowerCase() !== c.email.toLowerCase()) continue;
    for (const t of c.t) {
      if (t < s.start - 15 * 60000 || t > s.end + 60 * 60000) continue;
      const d = t < s.start ? s.start - t : t > s.end ? t - s.end : 0;
      if (d < bestD) { bestD = d; best = s; }
    }
  }
  c.session = best; if (best) best.commits.push(c);
}

// ---------- 7. organise by day -> person ----------
const days = new Map();
const slot = (day, person) => {
  if (!days.has(day)) days.set(day, new Map());
  const d = days.get(day);
  if (!d.has(person)) d.set(person, { person, sessions: [], loose: [], system: [], flags: [] });
  return d.get(person);
};
for (const s of SL) slot(s.day, s.person).sessions.push(s);
for (const e of system) slot(e.day, e.person).system.push(e);
for (const c of commits.values()) if (!c.session) slot(c.day, c.person).loose.push(c);
// every record time per person (heartbeats included), for the heartbeat check
const evTimes = new Map();
for (const e of evs) { const p = e.person || personOfEvent(e); if (!evTimes.has(p)) evTimes.set(p, []); evTimes.get(p).push(Date.parse(e.ts)); }
for (const v of evTimes.values()) v.sort((a, b) => a - b);
// machines: last record and last heartbeat per host
const machines = new Map();
for (const e of evs) {
  const m = machines.get(e.host) || { host: e.host, people: new Set(), last: null, hb: null };
  m.people.add(e.person || personOfEvent(e)); m.last = e;
  if (e.event === 'heartbeat') m.hb = e;
  machines.set(e.host, m);
}
const otherFlags = [];
const flag = (day, person, kind, text, anchor) => otherFlags.push({ day, person, kind, text, anchor });
// the logs repo main should only ever hold the owner README: any commit there by someone else is a flag
// (the logs repo's main holds only the owner's README; with ownerEmails empty, every commit there is flagged)
{
  const owners = (cfg.ownerEmails || []).map((e) => e.toLowerCase());
  for (const l of tryGit(LOGREPO, ['log', 'refs/remotes/origin/main', `--since=${sinceDay}T00:00:00`, '--format=%aI%x09%ae%x09%h %s']).split('\n')) {
    const [d, em, rest] = l.split('\t');
    if (em && !owners.includes(em.toLowerCase())) flag(d.slice(0, 10), em, 'Logs repo main changed by non-owner', rest);
  }
}
for (const [day, people] of days) for (const [person, p] of people) {
  const dayCommits = [...commits.values()].filter((c) => c.day === day && c.person === person);
  const stamped = evs.some((e) => e.day === day && e.person === person && e.stamped);
  const anyLog = evs.some((e) => e.day === day && e.person === person);
  for (const c of p.loose) flag(day, person, 'Commit with no logged session', `${c.repoName} ${c.sha.slice(0, 8)} ${c.aI.slice(11, 16)} "${c.subject}" (${c.email})`);
  for (const s of p.sessions) {
    if (s.night) flag(day, person, 'Night session (00:00-06:00)', `${s.startTs.slice(11, 16)}-${s.endTs.slice(11, 16)} on ${s.host}`, s.id);
    if (s.unstamped) flag(day, person, 'UNSTAMPED session', `${s.startTs.slice(11, 16)} on ${s.host}, ${s.email}`, s.id);
  }
  if (dayCommits.length && !stamped) flag(day, person, 'Commits but no /start-day stamp', `${dayCommits.length} commit(s)`);
  if (dayCommits.length && !anyLog) flag(day, person, 'Commits but NO log activity at all', `${dayCommits.length} commit(s); the recorder was off or removed`);
  const sweepOnly = p.sessions.filter((s) => s.sources.length === 1 && s.sources[0] === 'sweep');
  if (sweepOnly.length) flag(day, person, 'Recorded only by sweep (info)', `${sweepOnly.length} session(s) seen only in transcripts: hooks did not fire there${[...new Set(sweepOnly.flatMap((s) => s.surfaces))].length ? ' (surface: ' + [...new Set(sweepOnly.flatMap((s) => s.surfaces))].join(', ') + ')' : ''}`);
  if (dayCommits.length) { // the machine must have sent something (at least a heartbeat) in the 24 h before each commit
    const times = (evTimes.get(person) || []);
    const late = dayCommits.map((c) => ({ c, last: times.filter((t) => t <= Math.max(...c.t) + 60000).pop() })).filter((x) => x.last === undefined || Math.max(...x.c.t) - x.last > 24 * 3600000);
    if (late.length) flag(day, person, 'No heartbeat for 24 h+ while committing', `${late.length} commit(s), e.g. ${late[0].c.repoName} ${late[0].c.sha.slice(0, 8)} at ${late[0].c.aI.slice(11, 16)}; last record from their machine: ${late[0].last ? new Date(late[0].last).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'none in range'}`);
  }
  for (const e of p.system) if (e.event !== 'day_start' && e.event !== 'heartbeat') flag(day, person, e.event === 'uninstall' ? 'Recorder UNINSTALLED' : 'Recorder installed', `${e.ts.slice(11, 16)} on ${e.host}`);
}

// ---------- 8. HTML ----------
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hm = (ts) => ts.slice(11, 16), mins = (m) => (m >= 60 ? `${Math.floor(m / 60)}h ${Math.round(m % 60)}m` : `${Math.round(m)}m`);
const aid = (s) => 's-' + s.replace(/[^a-z0-9]+/gi, '-');
const KIND = { f: 'Unknown Claude account', a: 'Off-list repo', b: 'Untraceable folder', c: 'Command reaches outside', d: 'File outside the repo', e: 'Prompt/URL names outside repo' };
const dayList = [...days.keys()].sort().reverse();
const redSessions = SL.filter((s) => s.red.length);
const redCount = redSessions.reduce((n, s) => n + s.red.length, 0);
const kindCount = Object.fromEntries(Object.keys(KIND).map((k) => [k, redSessions.reduce((n, s) => n + s.red.filter((r) => r.kind === k).length, 0)]));
const locLine = (s) => s.locs.map((l) => `<span class="loc ${l.key && allowed(l.key) ? '' : 'bad'}">${esc(l.remote || (l.root ? 'no remote' : 'not a repo'))}${l.branch ? ' @ ' + esc(l.branch) : ''} <span class="mut">${esc(l.cwd)}</span></span>`).join('');
const promptList = (s) => s.prompts.length ? `<ol class="prompts">${s.prompts.map((e) => `<li class="srch"><span class="t">${hm(e.ts)}</span>${e.cls === 'out' ? '<span class="tag bad">outside</span>' : ''}<pre>${esc(e.payload.prompt)}</pre></li>`).join('')}</ol>` : '<p class="mut">No prompts.</p>';

let redHtml = '';
for (const day of dayList) {
  const items = redSessions.filter((s) => s.day === day);
  if (!items.length) continue;
  redHtml += `<h3>${day}</h3>`;
  for (const person of [...new Set(items.map((s) => s.person))].sort()) {
    redHtml += `<div class="redp"><h4>${esc(person)}</h4>`;
    for (const s of items.filter((x) => x.person === person)) {
      redHtml += `<div class="card red srch"><div class="ch"><b>${hm(s.startTs)}-${hm(s.endTs)}</b> <span class="acct">Claude: ${esc(s.acctLabel)}</span><span class="acct">${esc(s.via)}</span> <span class="mut">${esc(s.host)} · ${esc(s.email)} · session ${esc(String(s.sid).slice(0, 8))}</span> <a href="#${aid(s.id)}">detail</a></div>
<div>${locLine(s)}</div><ul class="reasons">${s.red.map((r) => `<li><span class="tag bad">${KIND[r.kind]}</span> <span class="t">${hm(r.ts)}</span> <code>${esc(r.text)}</code></li>`).join('')}</ul>
<details><summary>Prompts in this session (${s.prompts.length})</summary>${promptList(s)}</details></div>`;
    }
    redHtml += '</div>';
  }
}
const tamperHtml = seen.incidents.length ? `<ul>${seen.incidents.map((i) => `<li class="srch"><span class="tag bad">${i.kind.toUpperCase()}</span> branch <b>${esc(i.branch)}</b> · detected ${esc(i.when.slice(0, 16).replace('T', ' '))} UTC · ${i.missingCommits} commit(s) no longer on the branch · old copy kept at <code>${esc(i.savedRef)}</code> (included in this report)</li>`).join('')}</ul>` : '<p class="ok">No log branch has been rewritten or deleted.</p>';

const groupFlags = (list) => list.length ? `<table><tr><th>Day</th><th>Person</th><th>Flag</th><th>Detail</th></tr>${list.sort((a, b) => b.day.localeCompare(a.day) || a.person.localeCompare(b.person)).map((f) => `<tr class="srch"><td>${f.day}</td><td>${esc(f.person)}</td><td><span class="tag warn">${esc(f.kind)}</span></td><td>${esc(f.text)}${f.anchor ? ` <a href="#${aid(f.anchor)}">detail</a>` : ''}</td></tr>`).join('')}</table>` : '<p class="ok">No flags.</p>';

let sumHtml = '<table><tr><th>Day</th><th>Person</th><th>Minutes in allowed repos</th><th>Minutes outside</th><th>Prompts allowed</th><th>Prompts outside</th><th>Commits</th></tr>';
for (const day of dayList) for (const [person, p] of [...days.get(day)].sort()) {
  const m = { in: 0, out: 0 }, pr = { in: 0, out: 0 };
  for (const s of p.sessions) { m.in += s.min.in; m.out += s.min.out; pr.in += s.pr.in; pr.out += s.pr.out; }
  const nc = [...commits.values()].filter((c) => c.day === day && c.person === person).length;
  sumHtml += `<tr class="srch"><td>${day}</td><td>${esc(person)}</td><td>${mins(m.in)}</td><td class="${m.out >= 1 ? 'badc' : ''}">${mins(m.out)}</td><td>${pr.in}</td><td class="${pr.out ? 'badc' : ''}">${pr.out}</td><td>${nc}</td></tr>`;
}
sumHtml += '</table>';
let acctHtml = '<table><tr><th>Day</th><th>Claude account</th><th>Sessions</th><th>Minutes</th><th>Prompts</th><th>People</th></tr>';
const acctSeen = new Map();
for (const day of dayList) {
  const by = new Map();
  for (const s of SL.filter((x) => x.day === day)) {
    if (!by.has(s.acctKey)) by.set(s.acctKey, { label: s.acctLabel, n: 0, m: 0, p: 0, people: new Set() });
    const a = by.get(s.acctKey); a.n++; a.m += s.min.in + s.min.out; a.p += s.prompts.length; a.people.add(s.person);
    acctSeen.set(s.acctKey, s.acctLabel);
  }
  for (const [k, a] of [...by].sort()) {
    const bad = known.length && !known.includes(k);
    acctHtml += `<tr class="srch"><td>${day}</td><td class="${bad ? 'badc' : ''}">${esc(a.label)}${bad ? ' (unknown)' : ''}</td><td>${a.n}</td><td>${mins(a.m)}</td><td>${a.p}</td><td>${esc([...a.people].sort().join(', '))}</td></tr>`;
  }
}
acctHtml += '</table>';
const unknownAccts = [...acctSeen.keys()].filter((k) => known.length && !known.includes(k));
const acctChip = known.length
  ? `<span class="chip ${unknownAccts.length ? 'bad' : ''}">Unknown Claude accounts: ${unknownAccts.length}</span>`
  : `<span class="chip warn">Claude accounts seen (fill knownAccounts): ${esc([...acctSeen.values()].join(' | ') || 'none')}</span>`;

const machHtml = '<table><tr><th>Machine</th><th>People</th><th>Last record</th><th>Last heartbeat</th><th>Recorder version</th><th>Hooks installed</th><th>15-min sweep scheduled</th></tr>' +
  [...machines.values()].sort((a, b) => a.host.localeCompare(b.host)).map((m) => { const hb = m.hb && m.hb.payload || {}; const stale = !m.hb || Date.parse(m.hb.ts) < NOW.getTime() - 24 * 3600000;
    return `<tr class="srch"><td>${esc(m.host)}</td><td>${esc([...m.people].join(', '))}</td><td>${esc(m.last.ts.slice(0, 16).replace('T', ' '))}</td><td class="${stale ? 'badc' : ''}">${m.hb ? esc(m.hb.ts.slice(0, 16).replace('T', ' ')) : 'never'}</td><td>${esc(hb.version || '')}</td><td class="${m.hb && !hb.hooks_installed ? 'badc' : ''}">${m.hb ? (hb.hooks_installed ? 'yes' : 'NO') : ''}</td><td class="${m.hb && !hb.scheduler ? 'badc' : ''}">${m.hb ? (hb.scheduler ? 'yes' : 'NO') : ''}</td></tr>`; }).join('') + '</table>';
const commitLi = (c) => `<li class="srch"><span class="t">${c.aI.slice(11, 16)}</span> <code>${c.sha.slice(0, 8)}</code> <b>${esc(c.repoName)}</b> ${esc(c.subject)} <span class="mut">${esc(c.email)}</span></li>`;
let detailHtml = '', nav = '';
for (const day of dayList) {
  const people = [...days.get(day).values()].sort((a, b) => a.person.localeCompare(b.person));
  nav += `<li><a href="#${aid('d' + day)}">${day}</a><ul>${people.map((p) => `<li><a href="#${aid('d' + day + p.person)}">${esc(p.person)}</a></li>`).join('')}</ul></li>`;
  detailHtml += `<h3 id="${aid('d' + day)}">${day}</h3>`;
  for (const p of people) {
    const np = p.sessions.reduce((n, s) => n + s.prompts.length, 0), nc = p.sessions.reduce((n, s) => n + s.cmds.length, 0), ncm = p.sessions.reduce((n, s) => n + s.commits.length, 0) + p.loose.length;
    detailHtml += `<div class="person" id="${aid('d' + day + p.person)}"><h4>${esc(p.person)} <span class="mut">${p.sessions.length} sessions · ${np} prompts · ${nc} commands · ${ncm} commits</span></h4>`;
    if (p.system.some((e) => e.event !== 'heartbeat')) detailHtml += `<p class="mut">${p.system.filter((e) => e.event !== 'heartbeat').map((e) => `${hm(e.ts)} ${esc(e.event)} on ${esc(e.host)}`).join(' · ')}</p>`;
    for (const s of p.sessions.sort((a, b) => a.start - b.start)) {
      const badges = (s.red.length ? `<span class="tag bad">${s.red.length} outside</span>` : '') + (s.unstamped ? '<span class="tag warn">UNSTAMPED</span>' : '') + (s.night ? '<span class="tag warn">night</span>' : '');
      const tl = s.events.filter((e) => e.event === 'UserPromptSubmit' || (e.payload && (e.payload.command || e.payload.path || e.payload.url))).map((e) => {
        const pl = e.payload;
        if (e.event === 'UserPromptSubmit') return `<li class="srch pr"><span class="t">${hm(e.ts)}</span><span class="tag">prompt</span><pre>${esc(pl.prompt)}</pre></li>`;
        if (pl.command) return `<li class="srch"><span class="t">${hm(e.ts)}</span><span class="tag">${esc(pl.tool)}</span><code>${esc(pl.command)}</code>${e.cls === 'out' ? ' <span class="mut">in ' + esc(e.remote || e.cwd) + '</span>' : ''}</li>`;
        return `<li class="srch"><span class="t">${hm(e.ts)}</span><span class="tag">${esc(pl.tool)}</span><span class="mut">${esc(pl.path || pl.url)}</span></li>`;
      }).join('');
      detailHtml += `<details class="card" id="${aid(s.id)}"><summary><b>${hm(s.startTs)}-${hm(s.endTs)}</b> (${mins((s.end - s.start) / 60000)}) ${badges} <span class="acct">Claude: ${esc(s.acctLabel)}</span><span class="acct">${esc(s.via)}</span> <span class="mut">${esc(s.host)} · ${s.prompts.length} prompts · ${s.cmds.length} commands · ${s.commits.length} commits</span><div>${locLine(s)}</div></summary>
${s.commits.length ? `<h5>Commits matched to this session</h5><ul class="commits">${s.commits.map(commitLi).join('')}</ul>` : ''}<h5>Timeline</h5><ol class="tl">${tl || '<li class="mut">No prompts or commands.</li>'}</ol></details>`;
    }
    if (p.loose.length) detailHtml += `<div class="card warnc"><h5>Commits with no logged session</h5><ul class="commits">${p.loose.map(commitLi).join('')}</ul></div>`;
    detailHtml += '</div>';
  }
}

const totals = { sessions: SL.length, prompts: SL.reduce((n, s) => n + s.prompts.length, 0), commands: SL.reduce((n, s) => n + s.cmds.length, 0), commits: commits.size };
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Developer Work Log</title>
<style>
:root{--bg:#f7f7f5;--card:#fff;--fg:#1d1d1f;--mut:#6b6b70;--line:#e3e3e0;--bad:#b42318;--badbg:#fdecea;--warn:#8a5a00;--warnbg:#fff4d6;--ok:#1a7f37;--acc:#2456c9;--code:#f1f1ee}
@media (prefers-color-scheme:dark){:root{--bg:#141416;--card:#1d1d20;--fg:#e9e9ec;--mut:#9a9aa2;--line:#2e2e33;--bad:#ff8a80;--badbg:#3a1714;--warn:#ffcf66;--warnbg:#3a2e10;--ok:#6fdc8c;--acc:#8fb0ff;--code:#26262a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
header{position:sticky;top:0;z-index:5;background:var(--card);border-bottom:1px solid var(--line);padding:10px 16px;display:flex;flex-wrap:wrap;gap:10px;align-items:center}
header h1{font-size:17px;margin:0 12px 0 0}.chip{padding:3px 10px;border-radius:99px;background:var(--code);font-size:13px}.chip.bad{background:var(--badbg);color:var(--bad);font-weight:700}.chip.warn{background:var(--warnbg);color:var(--warn)}
#q{flex:1;min-width:180px;padding:6px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg)}
.wrap{display:flex}nav{position:sticky;top:58px;align-self:flex-start;width:210px;max-height:calc(100vh - 60px);overflow:auto;padding:12px;font-size:13px}
nav ul{list-style:none;padding-left:10px;margin:2px 0}nav>ul{padding:0}a{color:var(--acc);text-decoration:none}
main{flex:1;min-width:0;padding:12px 16px 60px}section{margin-bottom:28px}h2{font-size:18px;border-bottom:2px solid var(--line);padding-bottom:4px}h2.bad{color:var(--bad);border-color:var(--bad)}
h3{font-size:15px;margin:18px 0 6px}h4{margin:10px 0 6px}h5{margin:10px 0 4px;font-size:13px}.mut{color:var(--mut)}.ok{color:var(--ok)}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:8px 0}.card.red{border-left:4px solid var(--bad)}.warnc{border-left:4px solid var(--warn)}
summary{cursor:pointer}.tag{display:inline-block;font-size:11px;padding:1px 7px;border-radius:6px;background:var(--code);margin-right:6px}.tag.bad{background:var(--badbg);color:var(--bad);font-weight:600}.tag.warn{background:var(--warnbg);color:var(--warn)}
.loc{display:block;font-size:12px}.loc.bad{color:var(--bad)}.t{color:var(--mut);font-variant-numeric:tabular-nums;margin-right:6px}
pre{white-space:pre-wrap;word-break:break-word;background:var(--code);padding:6px 8px;border-radius:6px;margin:4px 0;max-height:320px;overflow:auto}code{background:var(--code);padding:1px 4px;border-radius:4px;word-break:break-all}
ol,ul{padding-left:20px}.tl li,.prompts li{margin:4px 0}table{border-collapse:collapse;width:100%;background:var(--card)}td,th{border:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top}.badc{color:var(--bad);font-weight:700}
.acct{font-size:12px;padding:1px 7px;border-radius:6px;border:1px solid var(--line);margin-right:6px}.hide{display:none!important}@media (max-width:760px){nav{display:none}}
</style></head><body>
<header><h1>Developer Work Log</h1><span class="chip ${redCount ? 'bad' : ''}">Outside work: ${redCount} in ${redSessions.length} sessions</span>${acctChip}<span class="chip ${seen.incidents.length ? 'bad' : ''}">Log tampering: ${seen.incidents.length}</span><span class="chip ${otherFlags.length ? 'warn' : ''}">Other flags: ${otherFlags.length}</span><span class="chip">${totals.sessions} sessions · ${totals.prompts} prompts · ${totals.commands} commands · ${totals.commits} commits</span><input id="q" placeholder="Search prompts, commands, repos, people..."></header>
<div class="wrap"><nav><b>Days</b><ul><li><a href="#outside">Outside work</a></li><li><a href="#tamper">Tampering</a></li><li><a href="#flags">Other flags</a></li><li><a href="#summary">Allowlist summary</a></li><li><a href="#machines">Machines</a></li><li><a href="#accounts">Claude accounts</a></li></ul><ul>${nav}</ul></nav><main>
<p class="mut">${sinceDay} to ${NOW.toISOString().slice(0, 10)} · generated ${esc(new Date().toISOString().slice(0, 16).replace('T', ' '))} UTC · allowlist: ${esc((cfg.allowlist || []).join(', '))}${warnings.length ? '<br><b>Warnings:</b> ' + warnings.map(esc).join('; ') : ''}</p>
<section id="outside"><h2 class="bad">Outside work: red flags</h2><p class="mut">${Object.entries(KIND).map(([k, v]) => `${v}: <b>${kindCount[k]}</b>`).join(' · ')}</p>${redHtml || '<p class="ok">No work outside the allowed repositories.</p>'}</section>
<section id="tamper"><h2 class="${seen.incidents.length ? 'bad' : ''}">Log tampering</h2>${tamperHtml}</section>
<section id="flags"><h2>Other flags</h2>${groupFlags(otherFlags)}</section>
<section id="summary"><h2>Allowlist summary (per person, per day)</h2>${sumHtml}</section>
<section id="machines"><h2>Machines (is the recorder alive?)</h2>${machHtml}</section>
<section id="accounts"><h2>Claude accounts (per account, per day)</h2>${acctHtml}</section>
<section id="detail"><h2>Daily detail</h2>${detailHtml || '<p class="mut">No activity in this range.</p>'}</section>
</main></div>
<script>
const q=document.getElementById('q');q.addEventListener('input',()=>{const v=q.value.trim().toLowerCase();
document.querySelectorAll('.srch').forEach(el=>{const hit=!v||el.textContent.toLowerCase().includes(v);el.classList.toggle('hide',!hit);if(v&&hit){let p=el.parentElement;while(p){if(p.tagName==='DETAILS')p.open=true;p=p.parentElement;}}});});
</script></body></html>`;
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, html);
console.log(JSON.stringify({ out: OUT, days: dayList.length, sessions: totals.sessions, prompts: totals.prompts, commits: totals.commits, outsideFlags: redCount, outsideByKind: kindCount, accounts: [...acctSeen.values()], tamper: seen.incidents.length, otherFlags: otherFlags.length, warnings }, null, 1));
