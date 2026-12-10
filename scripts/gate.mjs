#!/usr/bin/env node
// lean-agents mechanical gate. Modes: `start <abs repo>` (plain CLI the coordinator runs after writing the task file, before dispatching), `stop` (SubagentStop hook), `verify <abs repo>` (plain CLI the coordinator runs before a Codex review), `done <abs repo>` (retires the task file).
// State lives in the repository's git dir (`git rev-parse --git-path lean-agents`), never in the working tree,
// so a clone or checkout cannot supply it. Opt-in per task: without the task file `stop` is silent and `verify` says `no task`.
// `stop` fails open on internal errors; `start`, `verify` and `done` fail closed (exit 1) on anything but a confirmed absent task file; a failed git query is never read as a clean tree.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_ATTEMPTS = 2;
const TAIL_LINES = 40;
const TAIL_BYTES = 64 * 1024;
const MAX_REASON = 8192;
const MAX_LIST = 40;
const MAX_TIMEOUT = 840; // the hook's own timeout is 900 s
const START_TIMEOUT = 100; // `start` only tries the check; it must fit in a 2-minute foreground command
const START_TAIL = 15;

function git(cwd, args, raw = false) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) return null;
  return raw ? r.stdout : r.stdout.trim();
}

const nul = (s) => (s ? s.split('\0').filter(Boolean) : []);
const bytes = (s) => Buffer.byteLength(s);

// Cut s to at most max UTF-8 bytes, never splitting a character.
function cut(s, max) {
  if (bytes(s) <= max) return s;
  let r = Buffer.from(s).subarray(0, Math.max(0, max)).toString();
  while (bytes(r) > max) r = r.slice(0, -1);
  return r;
}

function clip(s, max) {
  const note = '\n[...truncated]';
  return bytes(s) <= max ? s : cut(s, max - bytes(note)) + note;
}

function list(paths) {
  const shown = paths.slice(0, MAX_LIST).map((p) => clip(p, 300));
  return shown.join('\n') + (paths.length > MAX_LIST ? `\n[... and ${paths.length - MAX_LIST} more]` : '');
}

function repoRoot(cwd) {
  return cwd && fs.existsSync(cwd) ? git(cwd, ['rev-parse', '--show-toplevel']) : null;
}

// Per-worktree gate folder inside the git dir, resolved with realpath.
function gateDir(root) {
  const p = git(root, ['rev-parse', '--git-path', 'lean-agents']);
  if (!p) return null;
  const abs = path.resolve(root, p);
  try { return fs.realpathSync(abs); } catch { return path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)); }
}

function parseTask(text) {
  const t = {};
  for (const line of text.split('\n')) {
    const m = line.replace(/\s+#.*$/, '').match(/^\s*([A-Za-z_]+)\s*:\s*(.*?)\s*$/);
    if (m) t[m[1].toLowerCase()] = m[2];
  }
  return t;
}

function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

// Matcher for one entry of `allowed`. An entry without wildcards also covers everything below it: `src/web` means the file or the whole folder.
function entryMatcher(entry) {
  if (/[*?]/.test(entry)) { const re = globToRegex(entry); return (p) => re.test(p); }
  const e = entry.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  return (p) => p === e || p.startsWith(`${e}/`);
}
const allowedEntries = (task) => (task.allowed || '').split(/[\s,]+/).filter(Boolean);

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// null when git status itself fails (never an empty list): callers must treat that as a failure.
// Untracked files that `start` recorded in `known` are left out (`altered` checks their content); anything staged or tracked never is.
const dirty = (root, known = {}) => {
  const out = git(root, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'], true);
  return out === null ? null : nul(out).filter((l) => !(l.startsWith('?? ') && Object.hasOwn(known, l.slice(3)))).map((l) => l.slice(3));
};

// Content fingerprint of a regular file or symlink; null for anything else or on error.
function fingerprint(file) {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) return `link:${sha256(fs.readlinkSync(file))}`;
    if (!st.isFile()) return null;
    const h = createHash('sha256');
    const buf = Buffer.alloc(1024 * 1024);
    const fd = fs.openSync(file, 'r');
    try { for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n)); } finally { fs.closeSync(fd); }
    return `file:${h.digest('hex')}`;
  } catch { return null; }
}

// Recorded files that changed or are gone. Read from disk, not from git, which may have stopped listing them (deleted, or ignored since).
const altered = (root, known) => Object.keys(known).filter((p) => known[p] !== fingerprint(path.join(root, p)));

// Untracked files already there when `start` ran for this activation ({} if it did not run: nothing is excused).
const baselineFile = (dir, act) => path.join(dir, 'baseline', `${act}.json`);
const readBaseline = (dir, act) => readState(baselineFile(dir, act)) || {};

// Identity of one activation of the task file: content plus inode and times, so cancelling and re-dispatching an identical contract is a new activation.
// readTask throws when the file cannot be read; readTaskOrNull maps that to null.
export function readTask(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const raw = fs.readFileSync(fd, 'utf8');
    const st = fs.fstatSync(fd);
    return { raw, act: sha256(`${raw}\0${st.ino}\0${st.mtimeMs}\0${st.ctimeMs}`) };
  } finally { fs.closeSync(fd); }
}
function readTaskOrNull(file) {
  try { return readTask(file); } catch { return null; }
}

// Last TAIL_LINES lines from at most the last TAIL_BYTES of the log, read through a file handle.
function logTail(logPath, max = TAIL_LINES) {
  const fd = fs.openSync(logPath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = fs.readSync(fd, buf, got, len - got, size - len + got);
      if (n <= 0) break;
      got += n;
    }
    const lines = buf.subarray(0, got).toString().split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop(); // final newline, if any
    return lines.slice(-max).join('\n');
  } finally {
    fs.closeSync(fd);
  }
}

function runCheck(root, command, timeoutSec, logPath) {
  return new Promise((resolve) => {
    const fd = fs.openSync(logPath, 'w');
    const t0 = Date.now();
    const child = spawn('sh', ['-c', command], { cwd: root, stdio: ['ignore', fd, fd], detached: true });
    fs.closeSync(fd);
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutSec * 1000);
    const done = (status) => {
      clearTimeout(timer);
      killGroup(); // descendants that outlive the check are not left running
      resolve({ status, timedOut, seconds: Math.round((Date.now() - t0) / 100) / 10 });
    };
    child.on('error', () => done(127));
    child.on('exit', (code, sig) => done(code === null ? (sig || 1) : code));
  });
}

// Whole reason, truncation note included, stays within MAX_REASON bytes.
function blockReason(attempts, failures, logPath) {
  const head = `lean-agents gate: attempt ${attempts} of ${MAX_ATTEMPTS} failed.\n\n`;
  const foot = '\n\nFix these and close again. Do not edit the gate\'s files in the git dir.';
  const note = `\n[...truncated; full log: ${clip(logPath, 1024)}]`;
  let body = failures.join('\n\n');
  const room = MAX_REASON - bytes(head) - bytes(foot);
  if (bytes(body) > room) body = cut(body, room - bytes(note)) + note;
  return head + body + foot;
}

// The worktree the coordinator named in the builder's dispatch prompt, as a line `gate-repo: <absolute path>`. A builder that works in a worktree
// closes with the hook's cwd set to whatever folder the coordinator's session is in, so the cwd alone can point at the wrong tree.
// Only the first user record (the dispatch) is read: later messages and the builder's own output cannot redirect the gate. null: no such line.
function namedRepo(transcript) {
  if (!transcript) return null;
  let raw;
  try { raw = fs.readFileSync(transcript, 'utf8'); } catch { return null; }
  for (let at = 0, end; at < raw.length; at = end + 1) { // line by line: the dispatch is at the top of a file that can be large
    end = raw.indexOf('\n', at);
    if (end < 0) end = raw.length;
    const line = raw.slice(at, end);
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || rec.type !== 'user') continue;
    const c = rec.message && rec.message.content;
    const text = Array.isArray(c) ? c.map((b) => (b && b.type === 'text' ? b.text : '')).join('\n') : String(c || '');
    const m = text.match(/^[ \t]*gate-repo:[ \t]*(.*?)[ \t]*$/m);
    return m ? m[1] : null;
  }
  return null;
}

// hooks.afterSnapshot and hooks.beforeWrite are test seams: they run right after HEAD is captured and right before the state write.
export async function stop(input, hooks = {}) {
  const named = namedRepo(input.agent_transcript_path);
  const root = named === null ? repoRoot(input.cwd) : (path.isAbsolute(named) ? repoRoot(named) : null);
  if (!root) {
    if (named === null) return null;
    const reason = `lean-agents gate: the dispatch prompt says "gate-repo: ${clip(named, 300)}", which is not an absolute path inside a git repository. Nothing was checked. Report this to the coordinator.`;
    if (!input.stop_hook_active) return { decision: 'block', reason };
    process.stderr.write(`${reason}\n`); // the builder cannot fix the prompt: say it once, do not hold it forever
    return null;
  }
  const dir = gateDir(root);
  if (!dir) return null;
  const taskFile = path.join(dir, 'task');
  const t0 = readTaskOrNull(taskFile);
  if (t0 === null) return null;
  const raw = t0.raw;
  const task = parseTask(raw);
  if (!task.base) return { decision: 'block', reason: 'lean-agents gate: malformed task file (missing "base:"). Ask the coordinator to fix it.' };
  if (!task.check) return { decision: 'block', reason: 'lean-agents gate: malformed task file (missing or empty "check:"; every task needs a check command). Ask the coordinator to fix it.' };
  const hash = sha256(raw);
  const act = t0.act;
  const known = readBaseline(dir, act);

  // Snapshot first: everything below is measured against this commit.
  const head0 = git(root, ['rev-parse', '--verify', '-q', 'HEAD']) || '';
  if (hooks.afterSnapshot) hooks.afterSnapshot();

  const failures = [];
  const allowed = allowedEntries(task).map(entryMatcher);
  // --no-renames: a move reports both source and destination, so both are checked against the scope.
  const tracked = head0 ? git(root, ['diff', '--no-renames', '-z', '--name-only', task.base, head0, '--'], true) : null;
  if (!head0) failures.push('could not inspect the repository: git rev-parse HEAD (no commit?)');
  else if (tracked === null) failures.push(`could not inspect the repository: git diff (is base "${clip(task.base, 200)}" a valid revision?)`);
  const untracked = git(root, ['ls-files', '-z', '--others', '--exclude-standard'], true);
  if (untracked === null) failures.push('could not inspect the repository: git ls-files');
  const changed = [...new Set([...nul(tracked), ...nul(untracked).filter((p) => !Object.hasOwn(known, p))])];
  const outside = changed.filter((p) => !allowed.some((m) => m(p)));
  if (outside.length) failures.push(`Files outside the allowed list (${clip(task.allowed || 'none', 500)}):\n${list(outside)}`);

  const lost = altered(root, known);
  if (lost.length) failures.push(`Untracked files that were here before the task changed or are gone; restore them:\n${list(lost)}`);

  const pending = dirty(root, known);
  if (pending === null) failures.push('could not inspect the repository: git status');
  else if (pending.length) failures.push(`Uncommitted work: commit your work before closing; the closing report needs a final SHA.\n${list(pending)}`);

  fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(dir, 'last-check.log');
  let checkSeconds = 0;
  // The check runs only when scope and tree are already clean.
  if (!failures.length) {
    let timeout = Number(task.timeout) || 600;
    const clamped = Math.min(Math.max(timeout, 1), MAX_TIMEOUT);
    if (clamped !== timeout) process.stderr.write(`lean-agents gate: timeout ${timeout}s clamped to ${clamped}s\n`);
    timeout = clamped;
    const r = await runCheck(root, task.check, timeout, logPath);
    checkSeconds = r.seconds;
    if (r.timedOut || r.status !== 0) {
      let tail;
      try { tail = logTail(logPath); } catch (e) { tail = `(could not read the log: ${clip(String(e && e.message), 200)})`; }
      failures.push(`Check failed (${r.timedOut ? `timeout after ${timeout}s` : `exit ${r.status}`}): ${clip(task.check, 500)}\nLast ${TAIL_LINES} lines (full log: ${logPath}):\n${tail}`);
    }
  }
  if (!failures.length) {
    // Only the snapshot may be approved: HEAD, task and tree must still match it.
    const headNow = git(root, ['rev-parse', '--verify', '-q', 'HEAD']) || '';
    const left = dirty(root, known);
    if (left) left.push(...altered(root, known));
    if (left === null) failures.push('could not inspect the repository: git status');
    else if (headNow !== head0 || left.length) {
      failures.push(`The tree changed or HEAD moved while the gate ran (HEAD ${head0.slice(0, 12)} -> ${headNow.slice(0, 12)}). A check must not modify files or commit.${left.length ? `\n${list(left)}` : ''}`);
    }
  }

  // Last look before recording: if this activation is no longer current (task cancelled, retired or re-dispatched), this stop is not its close any more.
  // It records only a `stale` CSV line and does not block.
  const tEnd = readTaskOrNull(taskFile);
  if (tEnd === null || tEnd.act !== act) {
    const csvStale = path.join(dir, 'gate-log.csv');
    const hdr = fs.existsSync(csvStale) ? '' : 'timestamp,task_hash,attempt,status,head,check_seconds\n';
    fs.appendFileSync(csvStale, `${hdr}${new Date().toISOString()},${hash.slice(0, 12)},0,stale,${head0.slice(0, 12)},${checkSeconds}\n`);
    return null;
  }

  // State is keyed by activation: this stop can only ever touch its own activation's file, so a late write cannot disturb the current one.
  const stateDir = path.join(dir, 'state');
  const stateFile = path.join(stateDir, `${act}.json`);
  const prev = readState(stateFile);
  const prevAttempts = prev && prev.activation === act ? Number(prev.attempts) || 0 : 0;
  let attempts = prevAttempts;
  let st;
  let blocking = false;
  if (!failures.length) st = 'passed';
  else {
    attempts = prevAttempts + 1;
    if (attempts < MAX_ATTEMPTS) { st = 'failed'; blocking = true; } else st = 'blocked';
  }
  const now = new Date().toISOString();
  if (hooks.beforeWrite) hooks.beforeWrite();
  fs.mkdirSync(stateDir, { recursive: true });
  const tmp = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ task_hash: hash, activation: act, attempts, status: st, head: head0, updated: now }, null, 2) + '\n');
  fs.renameSync(tmp, stateFile);
  const csv = path.join(dir, 'gate-log.csv');
  const header = fs.existsSync(csv) ? '' : 'timestamp,task_hash,attempt,status,head,check_seconds\n';
  fs.appendFileSync(csv, `${header}${now},${hash.slice(0, 12)},${attempts},${st},${head0.slice(0, 12)},${checkSeconds}\n`);
  return blocking ? { decision: 'block', reason: blockReason(attempts, failures, logPath) } : null;
}

// `start <absolute repo path>`: a plain CLI the coordinator runs after writing the task file and before dispatching the builder.
// Catches what is wrong with the task itself, so the builder's closes are not spent on it. Exit 1 only for what would make the gate unusable;
// doubtful `allowed` entries and a check that fails on the base are warnings (the task may create those files or tests).
export async function start(repoPath) {
  if (!repoPath || !path.isAbsolute(repoPath) || !fs.existsSync(repoPath)) {
    return { code: 2, msg: 'usage: gate.mjs start <absolute path of an existing repository>' };
  }
  const root = repoRoot(repoPath);
  if (!root) return { code: 1, msg: `${clip(repoPath, 300)} is not inside a git repository` };
  const dir = gateDir(root);
  if (!dir) return { code: 1, msg: 'could not inspect the repository: git rev-parse --git-path' };
  const taskFile = path.join(dir, 'task');
  let raw, act;
  try { ({ raw, act } = readTask(taskFile)); } catch (e) {
    return { code: 1, msg: e && e.code === 'ENOENT' ? `no task file: write ${taskFile} first` : `could not read the task file: ${clip(String(e && e.message), 200)}` };
  }
  const task = parseTask(raw);
  const entries = allowedEntries(task);
  if (!task.base || !task.check || !entries.length) return { code: 1, msg: 'malformed task file (needs "base:", "allowed:" and a non-empty "check:")' };
  if (git(root, ['rev-parse', '--verify', '-q', `${task.base}^{commit}`]) === null) return { code: 1, msg: `base "${clip(task.base, 200)}" is not a commit of this repository` };

  const head = git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
  const prior = head ? git(root, ['diff', '--no-renames', '-z', '--name-only', task.base, head, '--'], true) : null;
  if (prior === null) return { code: 1, msg: 'could not inspect the repository: git rev-parse HEAD or git diff' };
  const matchers = entries.map(entryMatcher);
  const inScope = (p) => matchers.some((m) => m(p));
  const early = nul(prior).filter((p) => !inScope(p));
  if (early.length) return { code: 1, msg: `already changed since "base:" and outside the allowed list, so they would be blamed on the builder; use a later base:\n${list(early)}` };

  const tracked = git(root, ['ls-files', '-z'], true);
  const untracked = git(root, ['ls-files', '-z', '--others', '--exclude-standard'], true);
  const before = dirty(root);
  if (tracked === null || untracked === null || before === null) return { code: 1, msg: 'could not inspect the repository: git status or git ls-files' };
  const others = new Set(nul(untracked));
  const modified = before.filter((p) => !others.has(p));
  if (modified.length) return { code: 1, msg: `uncommitted changes to tracked files would be blamed on the builder; commit or restore them first:\n${list(modified)}` };

  const notes = [];
  const files = [...nul(tracked), ...others];
  const unmatched = entries.filter((_, i) => !files.some(matchers[i]));
  if (unmatched.length) notes.push(`warning: these allowed entries match no file yet (fine if the task creates them, otherwise a wrong path):\n${list(unmatched)}`);

  // Only files outside the scope are excused: an untracked file the task may touch still has to be committed.
  const known = {};
  const inside = {};
  const odd = [];
  for (const p of others) {
    const f = fingerprint(path.join(root, p));
    if (f) (inScope(p) ? inside : known)[p] = f;
    else odd.push(p);
  }
  if (odd.length) return { code: 1, msg: `untracked entries that cannot be recorded (a nested repository, or unreadable); move or ignore them first:\n${list(odd)}` };
  if (Object.keys(inside).length) notes.push(`warning: untracked files inside the allowed list must be committed before the builder closes:\n${list(Object.keys(inside))}`);
  fs.mkdirSync(path.join(dir, 'baseline'), { recursive: true });
  fs.writeFileSync(baselineFile(dir, act), JSON.stringify(known) + '\n');
  const count = Object.keys(known).length;
  if (count) notes.push(`${count} untracked file(s) that were already here are ignored while unchanged`);

  const timeout = Math.min(Math.max(Number(task.timeout) || START_TIMEOUT, 1), START_TIMEOUT);
  const logPath = path.join(dir, 'start-check.log');
  const r = await runCheck(root, task.check, timeout, logPath);
  if (r.timedOut) notes.push(`check: still running after ${timeout}s, stopped; it starts, but its result is unknown`);
  else if (r.status === 0) notes.push(`check: passes before the task (${r.seconds}s)`);
  else notes.push(`warning: check fails before the task (exit ${r.status}). Fine if the task adds what is missing; if it is the environment or the command, fix "check:" and run start again.\n${clip(logTail(logPath, START_TAIL), 2048)}`);
  const all = { ...known, ...inside };
  const left = dirty(root, all);
  if (left === null) return { code: 1, msg: 'could not inspect the repository: git status' };
  left.push(...altered(root, all));
  if (left.length) return { code: 1, msg: `${notes.join('\n')}\nthe check leaves changes in the tree, so it can never pass the gate; clean them and fix it:\n${list(left)}` };
  if (git(root, ['rev-parse', '--verify', '-q', 'HEAD']) !== head) return { code: 1, msg: 'HEAD moved while start ran: a check must not commit, and nothing else may work in this tree' };
  const end = readTaskOrNull(taskFile);
  if (end === null || end.act !== act) return { code: 1, msg: 'the task file changed while start ran; run start again' };
  return { code: 0, msg: `${notes.join('\n')}\nput this line in the builder's dispatch prompt, so its close is checked in this tree:\ngate-repo: ${root}\nready` };
}

// `verify <absolute repo path>`: a plain CLI the coordinator runs before the Codex review. Not a hook.
// Returns { code, msg }: 0 passed (or no task), 1 not passed, 2 usage.
export function verify(repoPath) {
  if (!repoPath || !path.isAbsolute(repoPath) || !fs.existsSync(repoPath)) {
    return { code: 2, msg: 'usage: gate.mjs verify <absolute path of an existing repository>' };
  }
  const root = repoRoot(repoPath);
  if (!root) return { code: 1, msg: `${clip(repoPath, 300)} is not inside a git repository` };
  const dir = gateDir(root);
  if (!dir) return { code: 1, msg: 'could not inspect the repository: git rev-parse --git-path' };
  let raw, act;
  try { ({ raw, act } = readTask(path.join(dir, 'task'))); } catch (e) {
    if (e && e.code === 'ENOENT') return { code: 0, msg: 'no task' };
    return { code: 1, msg: `could not read the task file: ${clip(String(e && e.message), 200)}` };
  }
  const parsed = parseTask(raw);
  if (!parsed.base || !parsed.check) return { code: 1, msg: 'malformed task file (needs "base:" and a non-empty "check:")' };
  const head = git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
  if (!head) return { code: 1, msg: 'could not inspect the repository: git rev-parse HEAD' };
  const state = readState(path.join(dir, 'state', `${act}.json`));
  if (!(state && state.status === 'passed' && state.head === head && state.activation === act)) {
    return { code: 1, msg: `mechanical checks have not passed on HEAD ${head.slice(0, 12)}; run them before the Codex review` };
  }
  const known = readBaseline(dir, act);
  const left = dirty(root, known);
  if (left === null) return { code: 1, msg: 'could not inspect the repository: git status' };
  left.push(...altered(root, known));
  if (left.length) return { code: 1, msg: `uncommitted changes the gate has not checked: ${clip(left.slice(0, 5).join(', '), 300)}` };
  return { code: 0, msg: `passed ${head}` };
}

// `done <absolute repo path>`: retires the active task file (renamed aside, state and logs kept) so the next task in this worktree starts ungated.
export function done(repoPath) {
  if (!repoPath || !path.isAbsolute(repoPath) || !fs.existsSync(repoPath)) {
    return { code: 2, msg: 'usage: gate.mjs done <absolute path of an existing repository>' };
  }
  const root = repoRoot(repoPath);
  if (!root) return { code: 1, msg: `${clip(repoPath, 300)} is not inside a git repository` };
  const dir = gateDir(root);
  if (!dir) return { code: 1, msg: 'could not inspect the repository: git rev-parse --git-path' };
  const file = path.join(dir, 'task');
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const aside = path.join(dir, `task.done-${ts}`);
  try { fs.renameSync(file, aside); } catch (e) {
    if (e && e.code === 'ENOENT') return { code: 0, msg: 'no task' };
    return { code: 1, msg: `could not retire the task file: ${clip(String(e && e.message), 200)}` };
  }
  return { code: 0, msg: `task retired: ${path.basename(aside)}` };
}

async function main() {
  const mode = process.argv[2];
  if (mode === 'start' || mode === 'verify' || mode === 'done') {
    // Plain CLIs: fail closed, any unexpected exception is exit 1.
    let r;
    try { r = await { start, verify, done }[mode](process.argv[3]); } catch (e) {
      r = { code: 1, msg: `${mode} failed: ${clip(String(e && e.message), 200)}` };
    }
    (r.code === 0 ? process.stdout : process.stderr).write(r.msg + '\n');
    process.exitCode = r.code;
    return;
  }
  try {
    let input = {};
    try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { /* empty stdin */ }
    let res = null;
    if (mode === 'stop') res = await stop(input);
    if (res) process.stdout.write(JSON.stringify(res) + '\n');
  } catch (e) {
    process.stderr.write(`lean-agents gate: internal error, failing open: ${e && e.message}\n`);
  }
  process.exitCode = 0; // no process.exit: let stdout drain when it is a pipe
}

let isMain = false;
try { isMain = !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { /* imported */ }
if (isMain) await main();
