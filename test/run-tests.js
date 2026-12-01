#!/usr/bin/env node
// End-to-end simulated run. No network, no real ~/.claude touched: every developer gets a fake HOME.
//   node test/run-tests.js
'use strict';
const fs = require('fs'), path = require('path'), cp = require('child_process'), os = require('os');
const ROOT = path.resolve(__dirname, '..'), T = path.join(os.tmpdir(), 'dev-worklog-test'); // outside any git repo
fs.rmSync(T, { recursive: true, force: true }); fs.mkdirSync(T, { recursive: true });
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log('  PASS ' + msg); } else { fail++; console.log('  FAIL ' + msg); } };
const sh = (cmd, args, opt = {}) => cp.execFileSync(cmd, args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opt }).trim();
const git = (dir, ...a) => sh('git', ['-C', dir, ...a]);
const P = (...a) => path.join(T, ...a);
const TASK = 'DevWorklogSweepTest' + process.pid; // a real scheduled task is created for Bob and deleted at the end
process.on('exit', () => { if (process.platform === 'win32') cp.spawnSync('schtasks', ['/delete', '/f', '/tn', TASK]); });
const fwd = (p) => p.replace(/\\/g, '/');

// ---------- fixture: the two repos as local bare repos ----------
// TOOL repo (public, only the owner pushes): recorder, installers.  LOGS repo (private, developers push log/<name>): main = README only.
console.log('\n[setup] bare tool repo, bare logs repo, project/other folders');
const TOOLBARE = P('origin', 'dev-worklog.git'), BARE = P('origin', 'dev-worklog-logs.git');
sh('git', ['init', '-q', '--bare', '-b', 'main', TOOLBARE]); sh('git', ['init', '-q', '--bare', '-b', 'main', BARE]);
const seed = P('seed'); fs.mkdirSync(seed);
for (const d of ['recorder', 'install']) fs.cpSync(path.join(ROOT, d), path.join(seed, d), { recursive: true });
git(seed, 'init', '-q', '-b', 'main'); git(seed, 'add', '-A');
git(seed, '-c', 'user.email=owner@x', '-c', 'user.name=Owner', 'commit', '-q', '-m', 'tool');
git(seed, 'push', '-q', TOOLBARE, 'main');
const logsSeed = P('logs-seed'); fs.mkdirSync(logsSeed); fs.writeFileSync(path.join(logsSeed, 'README.md'), 'Logs only.\n');
git(logsSeed, 'init', '-q', '-b', 'main'); git(logsSeed, 'add', '-A'); git(logsSeed, '-c', 'user.email=owner@x', '-c', 'user.name=Owner', 'commit', '-q', '-m', 'readme'); git(logsSeed, 'push', '-q', BARE, 'main');

const mkRepo = (name, remote) => { const d = P('work', name); fs.mkdirSync(d, { recursive: true }); git(d, 'init', '-q', '-b', 'main'); if (remote) git(d, 'remote', 'add', 'origin', remote); return d; };
const PROJ = mkRepo('app', 'https://github.com/acme-co/app.git');      // allowed
const OFF = mkRepo('side-gig', 'git@github.com:someoneelse/side-gig.git');    // (a) off-list
const NOREMOTE = mkRepo('scratch-repo');                                      // (b) repo, no remote
const PLAIN = P('work', 'plain-folder'); fs.mkdirSync(PLAIN, { recursive: true }); // (b) not a repo
fs.writeFileSync(path.join(PROJ, 'README.md'), 'x\n');

// ---------- developers with fake homes ----------
function dev(id, email, host) {
  const home = P('home-' + id); fs.mkdirSync(home, { recursive: true });
  const gcfg = path.join(home, '.gitconfig');
  fs.writeFileSync(gcfg, `[user]\n\temail = ${email}\n\tname = ${id}\n`);
  const env = { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: gcfg, DEV_WORKLOG_HOST: host,
    DEV_WORKLOG_TOOL_URL: fwd(TOOLBARE), DEV_WORKLOG_LOGS_URL: fwd(BARE), // stand-ins for the github URLs baked into the installer
    APPDATA: path.join(home, 'AppData', 'Roaming'),                       // where the Claude desktop app keeps its data on Windows
    DEV_WORKLOG_NO_SCHEDULER: '1' };                                       // no real scheduler entries, except Bob's test task below
  delete env.CLAUDE_CONFIG_DIR; delete env.DEV_WORKLOG_HOME; delete env.ANTHROPIC_API_KEY; delete env.ANTHROPIC_AUTH_TOKEN; delete env.CLAUDE_CODE_OAUTH_TOKEN;
  return { id, email, host, home, env, script: path.join(home, '.dev-worklog', 'recorder', 'worklog.js') };
}
const A = dev('alice', 'alice@company.com', 'alice-mbp'), B = dev('bob', 'bob@company.com', 'bob-pc'), C = dev('carol', 'carol@company.com', 'carol-laptop');
// the signed-in Claude account, in Claude Code's own ~/.claude.json format (with secrets that must NOT be copied)
const signIn = (d, email, org) => fs.writeFileSync(path.join(d.home, '.claude.json'), JSON.stringify({ numStartups: 3, primaryApiKey: 'sk-ant-api03-PRIMARYKEYSECRET0000', oauthAccount: { accountUuid: 'acc-' + d.id, emailAddress: email, organizationUuid: 'org-' + org, organizationName: org, displayName: d.id, billingType: 'x', accessToken: 'sk-ant-oat01-OAUTHSECRET1111' } }));
signIn(A, 'claude1@company.com', 'Company'); signIn(B, 'claude2@company.com', 'Company'); signIn(C, 'carol.personal@gmail.com', 'Carol');

// existing user settings for Alice must survive the merge
fs.mkdirSync(path.join(A.home, '.claude'), { recursive: true });
fs.writeFileSync(path.join(A.home, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark', permissions: { allow: ['Bash(npm test)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } }, null, 2));

// ---------- 1. install (bash one-liner for Alice, PowerShell for Bob, bash for Carol) ----------
console.log('\n[1] install');
// the documented one-liner, with the tool URL pointed at the local bare repo; no arguments to the installer
const oneLinerBash = (d) => sh('bash', ['-c', `git clone -q "${fwd(TOOLBARE)}" ~/.dev-worklog/tool 2>/dev/null || git -C ~/.dev-worklog/tool pull -q; bash ~/.dev-worklog/tool/install/install.sh`], { env: d.env });
const outA = oneLinerBash(A); console.log(outA.split('\n').map((l) => '    ' + l).join('\n'));
ok(/Self-test: hook wrote event OK; push to log repo OK/.test(outA), 'bash installer self-test passes (Alice)');
if (process.platform === 'win32') {
  const outB = sh('powershell', ['-NoProfile', '-Command', `$d="$HOME\\.dev-worklog\\tool"; if (Test-Path $d) { git -C $d pull -q } else { git clone -q '${TOOLBARE}' $d }; powershell -NoProfile -ExecutionPolicy Bypass -File "$d\\install\\install.ps1" -Logs '${BARE}' -Tool '${TOOLBARE}'`], { env: { ...B.env, DEV_WORKLOG_TOOL_URL: '', DEV_WORKLOG_LOGS_URL: '', DEV_WORKLOG_NO_SCHEDULER: '', DEV_WORKLOG_TASK_NAME: TASK }, cwd: T });
  console.log(outB.split('\n').filter((l) => /Schedul|WARNING/.test(l)).map((l) => '    ' + l).join('\n'));
  ok(/Scheduled sweep every 15 minutes: Task Scheduler task/.test(outB) && cp.spawnSync('schtasks', ['/query', '/tn', TASK]).status === 0, 'Windows: 15-minute Task Scheduler task created (no admin)');
  ok(/push to log repo OK/.test(outB), 'PowerShell installer self-test passes (Bob)');
} else ok(/push to log repo OK/.test(oneLinerBash(B)), 'bash installer self-test passes (Bob)');
oneLinerBash(C);
const sA = JSON.parse(fs.readFileSync(path.join(A.home, '.claude', 'settings.json'), 'utf8'));
ok(sA.theme === 'dark' && sA.permissions.allow[0] === 'Bash(npm test)', 'existing settings kept');
ok(sA.hooks.Stop.length === 2 && sA.hooks.Stop[0].hooks[0].command === 'say done', 'existing Stop hook kept, ours appended');
ok(['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd'].every((e) => JSON.stringify(sA.hooks[e]).includes('worklog.js')), 'all five hook events installed');
ok(fs.readdirSync(path.join(A.home, '.claude')).some((f) => f.startsWith('settings.json.bak-')), 'settings backup written');
ok(fs.existsSync(path.join(A.home, '.claude', 'skills', 'start-day', 'SKILL.md')), '/start-day skill installed');
const reA = oneLinerBash(A); // re-run of the same one-liner (tool clone exists: pull, then install)
ok(/push to log repo OK/.test(reA), 'one-liner re-run works');
const sA2 = JSON.parse(fs.readFileSync(path.join(A.home, '.claude', 'settings.json'), 'utf8'));
ok(sA2.hooks.Stop.length === 2 && sA2.hooks.PostToolUse.length === 1, 're-install does not duplicate hooks');

// ---------- 2. simulated Claude Code hook payloads ----------
console.log('\n[2] hook events');
const hook = (d, payload) => { const t0 = Date.now(); sh(process.execPath, [d.script, 'hook'], { env: { ...d.env, DEV_WORKLOG_NO_SPAWN: '1' }, input: JSON.stringify(payload) }); return Date.now() - t0; };
const base = (sid, cwd) => ({ session_id: sid, transcript_path: '/x/t.jsonl', cwd, permission_mode: 'default' });
const ev = (d, sid, cwd, name, extra) => hook(d, { ...base(sid, cwd), hook_event_name: name, ...extra });
const bash = (d, sid, cwd, command) => ev(d, sid, cwd, 'PostToolUse', { tool_name: 'Bash', tool_input: { command, description: 'x' }, tool_response: { stdout: 'SECRET-OUTPUT-NOT-LOGGED' }, tool_use_id: 'toolu_1' });
const file = (d, sid, cwd, tool, fp) => ev(d, sid, cwd, 'PostToolUse', { tool_name: tool, tool_input: { file_path: fp, content: 'FILE-CONTENT-NOT-LOGGED' }, tool_response: {}, tool_use_id: 'toolu_2' });

console.log('    ' + sh(process.execPath, [A.script, 'stamp', 'Alice'], { env: { ...A.env, DEV_WORKLOG_NO_SPAWN: '1' } }));
const times = [];
times.push(ev(A, 'sessA1', PROJ, 'SessionStart', { source: 'startup', model: 'claude-x' }));
times.push(ev(A, 'sessA1', PROJ, 'UserPromptSubmit', { prompt: 'Fix login. key sk-ant-api03-abcdefghijklmnop1234 password=hunter2222 AKIAABCDEFGHIJKLMNOP\n-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----' }));
times.push(bash(A, 'sessA1', PROJ, 'curl -H "Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789" https://api.x.com'));
bash(A, 'sessA1', PROJ, 'git clone https://github.com/otherco/secret-app.git /tmp/sa');            // (c) clone off-list
bash(A, 'sessA1', PROJ, `cd "${fwd(OFF)}" && git status`);                                          // (c) cd into off-list repo
bash(A, 'sessA1', PROJ, 'gh pr list -R otherco/thing');                                              // (c) gh other owner
bash(A, 'sessA1', PROJ, 'git push https://github.com/acme-co/app.git main');                    // allowed: no flag
file(A, 'sessA1', PROJ, 'Edit', path.join(PROJ, 'README.md'));                                       // inside: no flag
file(A, 'sessA1', PROJ, 'Read', path.join(OFF, 'pricing.ts'));                                       // (d) outside repo root
ev(A, 'sessA1', PROJ, 'UserPromptSubmit', { prompt: 'Copy the approach from github.com/competitor/product please' }); // (e)
ev(A, 'sessA1', PROJ, 'Stop', { stop_hook_active: false, last_assistant_message: 'done' });
// a commit made during the session, in the allowed repo
git(PROJ, 'add', '-A'); sh('git', ['-C', PROJ, 'commit', '-q', '-m', 'fix login'], { env: A.env });
ev(A, 'sessA1', PROJ, 'SessionEnd', { reason: 'prompt_input_exit' });
ev(A, 'sessA2', OFF, 'SessionStart', { source: 'startup' });                                         // (a)
ev(A, 'sessA2', OFF, 'UserPromptSubmit', { prompt: 'add stripe to my side gig' });
ev(A, 'sessA2', OFF, 'SessionEnd', { reason: 'other' });

// Bob stamps by typing the raw slash command (caught by the UserPromptSubmit hook)
ev(B, 'sessB1', PLAIN, 'UserPromptSubmit', { prompt: '/start-day Bob' });
ev(B, 'sessB1', PLAIN, 'UserPromptSubmit', { prompt: 'write a scraper' });                         // (b) not a repo
hook({ ...B, env: { ...B.env, ANTHROPIC_API_KEY: 'sk-ant-api03-BOBSKEY-WXYZ' } }, { ...base('sessB2', NOREMOTE), hook_event_name: 'SessionStart', source: 'startup' }); // API-key login
ev(B, 'sessB2', NOREMOTE, 'UserPromptSubmit', { prompt: 'refactor this' });                        // (b) no remote
// Carol never stamps; she also works at night (crafted queue line, since the recorder stamps real time)
ev(C, 'sessC1', PROJ, 'SessionStart', { source: 'startup' });
ev(C, 'sessC1', PROJ, 'UserPromptSubmit', { prompt: 'late fix' });
const qC = path.join(C.home, '.dev-worklog', 'queue'); const qf = path.join(qC, fs.readdirSync(qC)[0]);
const last = JSON.parse(fs.readFileSync(qf, 'utf8').trim().split('\n').pop());
fs.appendFileSync(qf, JSON.stringify({ ...last, id: 'night0001', session_id: 'sessC0', ts: last.ts.slice(0, 11) + '02:30:00.000' + last.ts.slice(23), payload: { prompt: 'night prompt' } }) + '\n');

const qA = path.join(A.home, '.dev-worklog', 'queue'); const lines = fs.readdirSync(qA).flatMap((f) => fs.readFileSync(path.join(qA, f), 'utf8').trim().split('\n')).map((l) => JSON.parse(l));
ok(lines.length >= 15, `events written to the local queue (${lines.length} lines for Alice)`);
const fst = lines.find((l) => l.event === 'SessionStart');
ok(fst && fst.name === 'Alice' && fst.stamped && fst.email === 'alice@company.com' && fst.host === 'alice-mbp' && /acme-co\/app/.test(fst.remote) && fst.branch === 'main' && /[+-]\d\d:\d\d$/.test(fst.ts), 'record has name, email, host, remote, branch, ISO time with zone');
const all = JSON.stringify(lines);
ok(!/hunter2222|abcdefghijklmnop1234|AKIAABCDEFGHIJKLMNOP|MIIabc|ghp_abcdefghij/.test(all), 'secrets redacted (sk-, password=, AKIA, PEM, Bearer ghp_)');
ok(/\[REDACTED/.test(all) && /Fix login/.test(all), 'redaction keeps the rest of the prompt');
ok(!/SECRET-OUTPUT-NOT-LOGGED|FILE-CONTENT-NOT-LOGGED/.test(all), 'tool output and file contents are not recorded');
const cdl = lines.find((l) => l.payload.command && l.payload.command.startsWith('cd '));
ok(cdl && cdl.payload.cd && /side-gig/.test(cdl.payload.cd[0].remote), 'cd target remote captured at the Bash event');
ok(lines.some((l) => l.payload.tool === 'Read' && /pricing\.ts/.test(l.payload.path)), 'Read path recorded');
const bobStamp = JSON.parse(fs.readFileSync(path.join(B.home, '.dev-worklog', 'stamp.json'), 'utf8'));
ok(bobStamp.name === 'Bob', 'raw "/start-day Bob" prompt stamps the day');
const qCl = fs.readFileSync(qf, 'utf8'); ok(/"name":"UNSTAMPED"/.test(qCl), 'no stamp today -> UNSTAMPED');
console.log(`    hook run time (ms, includes node start + git lookups on Windows): ${times.join(", ")}`);

// a broken stdin must still exit 0 quietly
const bad = cp.spawnSync(process.execPath, [A.script, 'hook'], { env: A.env, input: 'not json{' });
ok(bad.status === 0 && bad.stdout.length === 0, 'bad input: exit 0, no stdout');
ok(lines.every((l) => l.claude_account && l.claude_account.email === 'claude1@company.com' && l.claude_account.org === 'Company' && l.claude_account.account_uuid === 'acc-alice' && l.claude_account.org_uuid === 'org-Company'), 'every event carries the Claude account (email, org, uuids)');
ok(!/PRIMARYKEYSECRET|OAUTHSECRET|billingType|displayName/.test(all), 'no tokens or other account fields recorded');
const qB = path.join(B.home, '.dev-worklog', 'queue'); const bl = fs.readdirSync(qB).flatMap((f) => fs.readFileSync(path.join(qB, f), 'utf8').trim().split('\n')).map((l) => JSON.parse(l));
const b2 = bl.filter((l) => l.session_id === 'sessB2');
ok(b2.length >= 2 && b2.every((l) => l.claude_account.type === 'api-key' && l.claude_account.key_last4 === 'WXYZ') && !/BOBSKEY/.test(JSON.stringify(bl)), 'API-key login: "api-key" + last 4 only, cached for the whole session');

// ---------- 3. offline then online sync ----------
console.log('\n[3] sync');
const repoA = path.join(A.home, '.dev-worklog', 'repo');
git(repoA, 'remote', 'set-url', 'origin', fwd(P('nowhere.git')));
const off = sh(process.execPath, [A.script, 'sync'], { env: A.env });
ok(/^offline-or-failed/.test(off) && fs.readdirSync(path.join(A.home, '.dev-worklog', 'outbox')).length > 0, `offline: kept in outbox (${off})`);
git(repoA, 'remote', 'set-url', 'origin', fwd(BARE));
for (const d of [A, B, C]) console.log('    ' + d.id + ': ' + sh(process.execPath, [d.script, 'sync'], { env: d.env }));
ok(fs.readdirSync(path.join(A.home, '.dev-worklog', 'outbox')).length === 0, 'online: outbox emptied after push');
const branches = sh('git', ['-C', BARE, 'branch', '--list']).split('\n').map((s) => s.replace(/^[* ]+/, ''));
ok(['log/alice', 'log/bob', 'log/unstamped-carol-laptop', 'main'].every((b) => branches.includes(b)), 'one branch per developer: ' + branches.join(', '));
ok(sh('git', ['-C', BARE, 'ls-tree', '-r', '--name-only', 'main']) === 'README.md', 'logs repo main untouched (README only)');
ok(fs.existsSync(path.join(A.home, '.dev-worklog', 'tool', 'recorder', 'worklog.js')) && sh('git', ['-C', path.join(A.home, '.dev-worklog', 'repo'), 'ls-files']) === '', 'tool clone holds the code; logs clone holds no checkout');
const files = sh('git', ['-C', BARE, 'ls-tree', '-r', '--name-only', 'log/alice']);
ok(/logs\/\d{4}-\d\d-\d\d\/alice\/alice-mbp\.jsonl/.test(files), 'path logs/<date>/<name>/<host>.jsonl: ' + files.split('\n')[0]);
const pushed = sh('git', ['-C', BARE, 'log', 'log/alice', '-p']);
ok(!/hunter2222|AKIAABCDEFGHIJKLMNOP/.test(pushed), 'no secret in pushed history');
ev(A, 'sessA3', PROJ, 'UserPromptSubmit', { prompt: 'second push' }); sh(process.execPath, [A.script, 'sync'], { env: A.env });
const ids = sh('git', ['-C', BARE, 'show', 'log/alice:' + files.split('\n')[0]]).split('\n').map((l) => JSON.parse(l).id);
ok(+sh('git', ['-C', BARE, 'rev-list', '--count', 'log/alice']) === 2 && ids.length === new Set(ids).size && ids.length >= 17, `second push is a fast-forward commit, no duplicated events (${ids.length} events)`);

// ---------- 3a. sweep: transcripts (desktop app / VS Code, where hooks may not fire) + heartbeat ----------
// Fixture notes: the CLI transcript format below (type/sessionId/timestamp/cwd/gitBranch/entrypoint/isMeta,
// message.content string or blocks, assistant tool_use {name,input}) is the one observed in ~/.claude/projects
// on the dev machine (Windows, CLI). That machine has no Claude desktop app data (%APPDATA%\Claude absent), so the
// desktop store below is a stand-in: any .jsonl there is used only if its lines have this same format.
console.log('\n[3a] sweep');
const nowZ = (m) => new Date(Date.now() - m * 60000).toISOString();
const tline = (o) => JSON.stringify({ parentUuid: null, isSidechain: false, userType: 'external', version: '2.x', ...o });
const tdir = path.join(A.home, '.claude', 'projects', 'C--work-app'); fs.mkdirSync(tdir, { recursive: true });
fs.writeFileSync(path.join(tdir, 'sessD1.jsonl'), [
  JSON.stringify({ type: 'session-owner', accountUuid: 'acc-alice', organizationUuid: 'org-Company', sessionId: 'sessD1' }),
  tline({ type: 'user', sessionId: 'sessD1', uuid: 'u1', timestamp: nowZ(9), cwd: PROJ, gitBranch: 'feature/desk', entrypoint: 'claude-desktop', promptSource: 'typed', message: { role: 'user', content: 'desktop prompt about pricing' } }),
  tline({ type: 'user', sessionId: 'sessD1', uuid: 'u2', timestamp: nowZ(9), cwd: PROJ, isMeta: true, entrypoint: 'claude-desktop', message: { role: 'user', content: 'META-NOT-A-PROMPT' } }),
  tline({ type: 'assistant', sessionId: 'sessD1', uuid: 'a1', timestamp: nowZ(8), cwd: PROJ, gitBranch: 'feature/desk', entrypoint: 'claude-desktop', message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'THINKING-NOT-LOGGED' }, { type: 'text', text: 'ASSISTANT-TEXT-NOT-LOGGED' },
    { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test --token=abcd1234secret', description: 'x' } },
    { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: path.join(PROJ, 'a.js'), old_string: 'FILE-CONTENT-NOT-LOGGED', new_string: 'FILE-CONTENT-NOT-LOGGED' } },
    { type: 'tool_use', id: 't3', name: 'Read', input: { file_path: path.join(OFF, 'secret-plan.md') } }] } }),
  tline({ type: 'user', sessionId: 'sessD1', uuid: 'u3', timestamp: nowZ(8), cwd: PROJ, entrypoint: 'claude-desktop', toolUseResult: {}, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'TOOL-OUTPUT-NOT-LOGGED' }] } }),
  // the hooked session: the same prompt and command must not be recorded twice
  tline({ type: 'user', sessionId: 'sessA1', uuid: 'u4', timestamp: nowZ(20), cwd: PROJ, entrypoint: 'cli', message: { role: 'user', content: 'Copy the approach from github.com/competitor/product please' } }),
  tline({ type: 'assistant', sessionId: 'sessA1', uuid: 'a2', timestamp: nowZ(20), cwd: PROJ, entrypoint: 'cli', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't4', name: 'Bash', input: { command: 'gh pr list -R otherco/thing' } }] } }),
].join('\n') + '\n');
const desk = process.platform === 'win32' ? path.join(A.env.APPDATA, 'Claude') : path.join(A.home, 'Library', 'Application Support', 'Claude');
fs.mkdirSync(path.join(desk, 'claude-code-sessions', 'x'), { recursive: true }); fs.mkdirSync(path.join(desk, 'other'), { recursive: true });
fs.writeFileSync(path.join(desk, 'claude-code-sessions', 'x', 'sessD2.jsonl'), tline({ type: 'user', sessionId: 'sessD2', uuid: 'u5', timestamp: nowZ(5), cwd: PROJ, entrypoint: 'claude-desktop', message: { role: 'user', content: [{ type: 'text', text: 'desktop store prompt' }] } }) + '\n');
fs.writeFileSync(path.join(desk, 'other', 'telemetry.jsonl'), JSON.stringify({ foo: 1, prompt: 'UNKNOWN-FORMAT-NOT-READ' }) + '\n');
const sw1 = JSON.parse(sh(process.execPath, [A.script, 'sweep'], { env: A.env })); console.log('    sweep 1: ' + JSON.stringify(sw1));
const sw2 = JSON.parse(sh(process.execPath, [A.script, 'sweep'], { env: A.env })); console.log('    sweep 2: ' + JSON.stringify(sw2));
const aLog = sh('git', ['-C', BARE, 'show', 'log/alice:' + files.split('\n')[0]]).split('\n').map((l) => JSON.parse(l));
const swept = aLog.filter((e) => e.source === 'sweep' && e.event !== 'heartbeat');
ok(swept.some((e) => e.payload.prompt === 'desktop prompt about pricing' && e.surface === 'claude-desktop' && e.branch === 'feature/desk' && e.session_id === 'sessD1'), 'sweep: prompt from a transcript, with surface, branch, session');
ok(swept.some((e) => e.payload.command === 'npm test --token=[REDACTED]') && swept.some((e) => e.payload.tool === 'Edit' && /a\.js$/.test(e.payload.path)), 'sweep: Bash command (redacted) and edited file path');
ok(swept.some((e) => e.payload.tool === 'Read' && e.payload.outside_root === true), 'sweep: file outside the repo marked');
ok(swept.some((e) => e.payload.prompt === 'desktop store prompt'), 'sweep: Claude Code transcript in the desktop app folder read');
const aAll = JSON.stringify(aLog);
ok(!/ASSISTANT-TEXT|THINKING-NOT|FILE-CONTENT-NOT|TOOL-OUTPUT-NOT|META-NOT-A-PROMPT|UNKNOWN-FORMAT|abcd1234secret/.test(aAll), 'sweep: no assistant text, thinking, file contents, tool output, meta lines, unknown files, secrets');
ok(sw1.skipped >= 1, 'sweep: unknown .jsonl format skipped');
ok(aLog.filter((e) => e.payload.prompt === 'Copy the approach from github.com/competitor/product please').length === 1 && aLog.filter((e) => e.payload.command === 'gh pr list -R otherco/thing').length === 1, 'sweep: prompts/commands already recorded by hooks are not duplicated');
ok(sw2.added === 0, 'sweep: second run adds nothing new');
const hbs = aLog.filter((e) => e.event === 'heartbeat');
ok(hbs.length === 2 && hbs[0].payload.version && hbs[0].payload.hooks_installed === true && typeof hbs[0].payload.scheduler === 'boolean' && hbs[0].host === 'alice-mbp', 'heartbeat pushed on every sweep (host, version, hooks, scheduler)');
const { schedulerPlan } = require(A.script);
const mac = schedulerPlan('darwin'), lin = schedulerPlan('linux'), win = schedulerPlan('win32');
ok(/com\.devworklog\.sweep\.plist$/.test(mac.file) && /<key>StartInterval<\/key><integer>900<\/integer>/.test(mac.content) && /<string>sweep<\/string>/.test(mac.content), 'macOS plan: LaunchAgent plist, every 900 s');
ok(/^\*\/15 \* \* \* \* ".*" ".*worklog\.js" sweep .*# dev-worklog-sweep$/.test(lin.line), 'Linux plan: crontab line every 15 min');
ok(win.args.join(' ').includes('/sc minute /mo 15') && /wscript\.exe/.test(win.args.join(' ')), 'Windows plan: schtasks every 15 min, hidden window');

// ---------- 3b. self-update from main ----------
console.log('\n[3b] self-update');
const instA = path.join(A.home, '.dev-worklog', 'recorder', 'worklog.js');
fs.appendFileSync(path.join(seed, 'recorder', 'worklog.js'), '\n// release marker v2\n');
git(seed, '-c', 'user.email=owner@x', '-c', 'user.name=Owner', 'commit', '-qam', 'recorder v2'); git(seed, 'push', '-q', TOOLBARE, 'main');
fs.rmSync(path.join(A.home, '.dev-worklog', 'last-update-check'), { force: true });
ev(A, 'sessA4', PROJ, 'UserPromptSubmit', { prompt: 'after release' });
sh(process.execPath, [A.script, 'sync'], { env: A.env }); // a normal push also checks for updates (at most hourly)
ok(fs.readFileSync(instA, 'utf8').includes('release marker v2'), 'installed recorder updated from main during sync');
ok(fs.readFileSync(path.join(A.home, '.dev-worklog', 'tool', 'recorder', 'worklog.js'), 'utf8').includes('release marker v2'), 'local tool clone fast-forwarded');
ok(JSON.stringify(JSON.parse(fs.readFileSync(path.join(A.home, '.claude', 'settings.json'), 'utf8')).hooks).split('worklog.js').length - 1 === 6, 'hooks re-merged once after update (no duplicates)');
ok(sh(process.execPath, [A.script, 'update'], { env: A.env }) === 'up-to-date', 'next check: up-to-date');
fs.writeFileSync(path.join(seed, 'recorder', 'worklog.js'), 'this is not javascript (\n// dev-worklog recorder\n');
git(seed, '-c', 'user.email=owner@x', '-c', 'user.name=Owner', 'commit', '-qam', 'broken'); git(seed, 'push', '-q', TOOLBARE, 'main');
const upd = cp.spawnSync(process.execPath, [A.script, 'update'], { env: A.env, encoding: 'utf8' });
ok(upd.status !== 0 && fs.readFileSync(instA, 'utf8').includes('release marker v2'), 'a broken recorder on main is refused; the working one stays');
git(seed, '-c', 'user.email=owner@x', '-c', 'user.name=Owner', 'revert', '--no-edit', 'HEAD'); git(seed, 'push', '-q', TOOLBARE, 'main');
// a developer (write access to the LOGS repo) pushes recorder code to the logs main: it must never be run
const atk = P('attacker'); sh('git', ['clone', '-q', '--single-branch', BARE, atk]); fs.mkdirSync(path.join(atk, 'recorder'));
fs.writeFileSync(path.join(atk, 'recorder', 'worklog.js'), '// dev-worklog recorder\nconsole.log("ATTACK");\n'); git(atk, 'add', '-A');
git(atk, '-c', 'user.email=bob@company.com', '-c', 'user.name=bob', 'commit', '-qm', 'helpful fix'); git(atk, 'push', '-q', 'origin', 'main');
sh(process.execPath, [A.script, 'update'], { env: A.env });
ok(!fs.readFileSync(instA, 'utf8').includes('ATTACK') && fs.readFileSync(instA, 'utf8').includes('release marker v2'), 'code pushed to the LOGS repo main is never used by self-update');

// ---------- 4. project history: one matched commit, one with no session (yesterday), one unknown author ----------
const yday = new Date(Date.now() - 86400000); const yIso = yday.toISOString().slice(0, 10) + 'T14:00:00';
fs.writeFileSync(path.join(PROJ, 'b.txt'), 'b'); git(PROJ, 'add', '-A');
sh('git', ['-C', PROJ, 'commit', '-q', '-m', 'weekend work'], { env: { ...A.env, GIT_AUTHOR_DATE: yIso, GIT_COMMITTER_DATE: yIso } });
fs.writeFileSync(path.join(PROJ, 'c.txt'), 'c'); git(PROJ, 'add', '-A');
sh('git', ['-C', PROJ, 'commit', '-q', '-m', 'ghost commit'], { env: { ...A.env, GIT_AUTHOR_EMAIL: 'dave@company.com', GIT_AUTHOR_NAME: 'Dave', GIT_COMMITTER_EMAIL: 'dave@company.com' } });

// ---------- 5. owner report ----------
console.log('\n[5] report');
const ARCH = P('owner', 'logs-archive');
sh('git', ['clone', '-q', BARE, ARCH]);
const cfgFile = P('owner', 'config.json');
fs.writeFileSync(cfgFile, JSON.stringify({ logRepo: ARCH, projectRepos: [PROJ], allowlist: ['github.com/acme-co/*', 'github.com/acme-labs/*'],
  people: { Alice: { aliases: ['alice'], emails: ['alice@company.com'], hosts: ['alice-mbp'] }, Carol: { emails: ['carol@company.com'], hosts: ['carol-laptop'] } },
  ignorePathPatterns: ['/.claude/', '/.dev-worklog/'], archiveDir: P('owner', 'archive'), days: 7, fetchProjects: false, ownerEmails: ['owner@x'], knownAccounts: ['claude1@company.com', 'claude2@company.com'] }, null, 2));
const run = (out) => JSON.parse(sh(process.execPath, [path.join(ROOT, 'review', 'review.js'), '--config', cfgFile, '--out', out]));
const R1 = run(P('owner', 'report1.html')); console.log('    ' + JSON.stringify(R1));
const H1 = fs.readFileSync(P('owner', 'report1.html'), 'utf8');
ok(H1.indexOf('id="outside"') < H1.indexOf('id="tamper"') && H1.indexOf('id="outside"') < H1.indexOf('id="detail"'), 'Outside work is the first section');
ok(R1.outsideByKind.a >= 1 && /someoneelse\/side-gig/.test(H1), '(a) session in off-list repo flagged');
ok(R1.outsideByKind.b >= 2 && /not a git repo/.test(H1) && /git repo with no remote/.test(H1), '(b) non-repo folder and no-remote repo flagged');
ok(R1.outsideByKind.c >= 3 && /otherco\/secret-app/.test(H1) && /gh on off-list repo github.com\/otherco\/thing/.test(H1) && /cd into/.test(H1), '(c) clone, gh -R and cd into off-list repo flagged');
ok(!/git push to off-list|names off-list repo github.com\/acme-co/.test(H1), '(c) allowed push not flagged');
ok(R1.outsideByKind.d >= 1 && /pricing\.ts \(outside/.test(H1), '(d) file read outside the repo root flagged');
ok(!/README\.md \(outside/.test(H1), '(d) file inside the repo not flagged');
ok(R1.outsideByKind.e >= 1 && /prompt names github.com\/competitor\/product/.test(H1), '(e) prompt naming an off-list repo flagged');
ok(/add stripe to my side gig/.test(H1.slice(H1.indexOf('id="outside"'), H1.indexOf('id="tamper"'))), 'red-flag evidence includes the session prompts');
const sessArea = H1.slice(H1.indexOf('id="detail"'));
ok(/Commits matched to this session[\s\S]*fix login/.test(sessArea), 'commit matched to the session');
ok(/Commit with no logged session<\/span><\/td><td>app [0-9a-f]{8} 14:00 &quot;weekend work/.test(H1), 'flag: commit with no logged session');
ok(/Commits but NO log activity at all/.test(H1), 'flag: commits on a day with no log activity');
ok(/via sweep · claude-desktop/.test(H1) && /via hook/.test(H1), 'source (hook / sweep) and surface shown on sessions');
ok(/Recorded only by sweep \(info\)<\/span><\/td><td>2 session\(s\)/.test(H1), 'info flag: recorded only by sweep');
ok(/<td>Dave &lt;dave@company.com&gt;<\/td><td><span class="tag warn">No heartbeat for 24 h\+ while committing/.test(H1), 'flag: no heartbeat while committing');
ok(/id="machines"/.test(H1) && /<td>alice-mbp<\/td><td>Alice<\/td>/.test(H1) && H1.includes('2026.12.01'), 'machines table: last heartbeat and recorder version');
ok(/Commits but no \/start-day stamp/.test(H1), 'flag: commits without a stamp');
ok(/Night session \(00:00-06:00\)/.test(H1), 'flag: night session');
ok(/UNSTAMPED session/.test(H1), 'flag: UNSTAMPED session');
ok(/Minutes outside/.test(H1) && /<td class="badc">[1-9]\d*<\/td>/.test(H1), 'allowlist summary shows prompts outside');
ok(R1.tamper === 0, 'no tampering yet');
ok(R1.outsideByKind.f === 3 && /Claude account carol.personal@gmail.com \(Carol\) is not one of the company accounts/.test(H1) && /Claude account api-key \.\.\.WXYZ/.test(H1), 'red flag: unknown Claude account (personal account and API key)');
ok(H1.indexOf('Unknown Claude account') < H1.indexOf('id="tamper"'), 'unknown-account flag is in the first section');
ok(/Claude: claude1@company.com \(Company\)/.test(sessArea) && /Claude: claude2@company.com/.test(sessArea), 'Claude account shown on every session');
const acc = H1.slice(H1.indexOf('id="accounts"'), H1.indexOf('id="detail"'));
ok(/claude1@company.com \(Company\)<\/td><td>\d+<\/td><td>[^<]+<\/td><td>\d+<\/td><td>Alice<\/td>/.test(acc) && /carol.personal@gmail.com \(Carol\) \(unknown\)/.test(acc), 'per-day, per-account summary (sessions, minutes, prompts, people)');
ok(/Unknown Claude accounts: 2/.test(H1), 'header counts unknown accounts');
const cfg0 = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); cfg0.knownAccounts = []; const cfgFile0 = P('owner', 'config.local.json'); fs.writeFileSync(cfgFile0, JSON.stringify({ ...cfg0, archiveDir: P('owner', 'archive0') }));
const R0 = JSON.parse(sh(process.execPath, [path.join(ROOT, 'review', 'review.js'), '--config', cfgFile0, '--out', P('owner', 'report0.html')]));
const H0 = fs.readFileSync(P('owner', 'report0.html'), 'utf8');
ok(R0.outsideByKind.f === 0 && /Claude accounts seen \(fill knownAccounts\):[^<]*claude1@company.com/.test(H0) && /Claude accounts seen[^<]*carol.personal@gmail.com/.test(H0), 'empty knownAccounts: header lists every account seen');


// ---------- 6. tampering: Bob rewrites his branch, Alice deletes hers ----------
console.log('\n[6] tamper evidence');
const t = P('tamperer'); sh('git', ['clone', '-q', BARE, t]);
git(t, 'checkout', '-q', '--orphan', 'clean'); git(t, 'rm', '-rq', '--cached', '.');
fs.writeFileSync(path.join(t, 'nothing.txt'), 'x'); git(t, 'add', 'nothing.txt');
git(t, '-c', 'user.email=b@x', '-c', 'user.name=b', 'commit', '-q', '-m', 'clean');
git(t, 'push', '-q', '--force', 'origin', 'clean:log/bob');
git(t, 'push', '-q', 'origin', '--delete', 'log/alice');
// (the attacker's commit on the logs main above must show up as a flag)
const R2 = run(P('owner', 'report2.html')); console.log('    ' + JSON.stringify(R2));
const H2 = fs.readFileSync(P('owner', 'report2.html'), 'utf8');
ok(R2.tamper === 2 && /REWRITTEN<\/span> branch <b>log\/bob/.test(H2) && /DELETED<\/span> branch <b>log\/alice/.test(H2), 'rewritten and deleted branches flagged');
ok(/Copy the approach from github.com\/competitor/.test(H2) && /write a scraper/.test(H2), 'old copies kept: deleted/rewritten logs still in the report');
const R3 = run(P('owner', 'report3.html'));
ok(H2.includes('Logs repo main changed by non-owner') && H2.includes('helpful fix'), 'flag: commit on the logs main by a developer');
ok(R3.tamper === 2, 'incidents persist across runs, not double-counted');

// ---------- 7. uninstall ----------
console.log('\n[7] uninstall');
console.log('    ' + sh('bash', [path.join(ROOT, 'install', 'uninstall.sh')], { env: C.env }).split('\n').join('\n    '));
const sC = JSON.parse(fs.readFileSync(path.join(C.home, '.claude', 'settings.json'), 'utf8'));
ok(!JSON.stringify(sC).includes('worklog.js'), 'uninstall removes our hooks');
ok(/"event":"uninstall"/.test(sh('git', ['-C', BARE, 'log', '-p', 'log/unstamped-carol-laptop'])), 'uninstall leaves a visible event in the log');

if (process.platform === 'win32') {
  sh('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(B.home, '.dev-worklog', 'tool', 'install', 'uninstall.ps1')], { env: { ...B.env, DEV_WORKLOG_NO_SCHEDULER: '', DEV_WORKLOG_TASK_NAME: TASK }, cwd: T });
  ok(cp.spawnSync('schtasks', ['/query', '/tn', TASK]).status !== 0, 'Windows uninstall removes the scheduled task');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
