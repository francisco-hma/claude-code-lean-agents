#!/usr/bin/env node
// lean-agents mechanical gate. Modes: `stop` (SubagentStop hook), `verify <abs repo>` (plain CLI the coordinator runs before a Codex review), `done <abs repo>` (retires the task file).
// State lives in the repository's git dir (`git rev-parse --git-path lean-agents`), never in the working tree,
// so a clone or checkout cannot supply it. Opt-in per task: without the task file `stop` is silent and `verify` says `no task`.
// `stop` fails open on internal errors; `verify` and `done` fail closed (exit 1) on anything but a confirmed absent task file; a failed git query is never read as a clean tree.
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

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// null when git status itself fails (never an empty list): callers must treat that as a failure.
const dirty = (root) => {
  const out = git(root, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'], true);
  return out === null ? null : nul(out).map((l) => l.slice(3));
};

// Identity of one activation of the task file: content plus inode and times, so cancelling and re-dispatching an identical contract is a new activation.
// readTask throws when the file cannot be read; readTaskOrNull maps that to null.
function readTask(file) {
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
function logTail(logPath) {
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
    return lines.slice(-TAIL_LINES).join('\n');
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

// hooks.afterSnapshot is a test seam: it runs right after HEAD is captured.
export async function stop(input, hooks = {}) {
  const root = repoRoot(input.cwd);
  if (!root) return null;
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

  // Snapshot first: everything below is measured against this commit.
  const head0 = git(root, ['rev-parse', '--verify', '-q', 'HEAD']) || '';
  if (hooks.afterSnapshot) hooks.afterSnapshot();

  const failures = [];
  const allowed = (task.allowed || '').split(/\s+/).filter(Boolean).map(globToRegex);
  // --no-renames: a move reports both source and destination, so both are checked against the scope.
  const tracked = head0 ? git(root, ['diff', '--no-renames', '-z', '--name-only', task.base, head0, '--'], true) : null;
  if (!head0) failures.push('could not inspect the repository: git rev-parse HEAD (no commit?)');
  else if (tracked === null) failures.push(`could not inspect the repository: git diff (is base "${clip(task.base, 200)}" a valid revision?)`);
  const untracked = git(root, ['ls-files', '-z', '--others', '--exclude-standard'], true);
  if (untracked === null) failures.push('could not inspect the repository: git ls-files');
  const changed = [...new Set([...nul(tracked), ...nul(untracked)])];
  const outside = changed.filter((p) => !allowed.some((re) => re.test(p)));
  if (outside.length) failures.push(`Files outside the allowed list (${clip(task.allowed || 'none', 500)}):\n${list(outside)}`);

  const pending = dirty(root);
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
    const left = dirty(root);
    if (left === null) failures.push('could not inspect the repository: git status');
    else if (headNow !== head0 || left.length) {
      failures.push(`The tree changed or HEAD moved while the gate ran (HEAD ${head0.slice(0, 12)} -> ${headNow.slice(0, 12)}). A check must not modify files or commit.${left.length ? `\n${list(left)}` : ''}`);
    }
  }

  // Last look before recording: if this activation is no longer current (task cancelled, retired or re-dispatched), this stop is not its close any more.
  // It writes nothing to gate.json (a late write must never replace the live approval), only a `stale` CSV line, and does not block.
  const tEnd = readTaskOrNull(taskFile);
  if (tEnd === null || tEnd.act !== act) {
    const csvStale = path.join(dir, 'gate-log.csv');
    const hdr = fs.existsSync(csvStale) ? '' : 'timestamp,task_hash,attempt,status,head,check_seconds\n';
    fs.appendFileSync(csvStale, `${hdr}${new Date().toISOString()},${hash.slice(0, 12)},0,stale,${head0.slice(0, 12)},${checkSeconds}\n`);
    return null;
  }

  const stateFile = path.join(dir, 'gate.json');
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
  fs.writeFileSync(stateFile, JSON.stringify({ task_hash: hash, activation: act, attempts, status: st, head: head0, updated: now }, null, 2) + '\n');
  const csv = path.join(dir, 'gate-log.csv');
  const header = fs.existsSync(csv) ? '' : 'timestamp,task_hash,attempt,status,head,check_seconds\n';
  fs.appendFileSync(csv, `${header}${now},${hash.slice(0, 12)},${attempts},${st},${head0.slice(0, 12)},${checkSeconds}\n`);
  return blocking ? { decision: 'block', reason: blockReason(attempts, failures, logPath) } : null;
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
  const state = readState(path.join(dir, 'gate.json'));
  if (!(state && state.status === 'passed' && state.head === head && state.activation === act)) {
    return { code: 1, msg: `mechanical checks have not passed on HEAD ${head.slice(0, 12)}; run them before the Codex review` };
  }
  const left = dirty(root);
  if (left === null) return { code: 1, msg: 'could not inspect the repository: git status' };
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
  // Approval first, task second: if the second step fails, no approval survives; a retry finishes the job (also when only a leftover gate.json remains).
  let archivedState = false;
  try { fs.renameSync(path.join(dir, 'gate.json'), path.join(dir, `gate.done-${ts}.json`)); archivedState = true; } catch (e) {
    if (!(e && e.code === 'ENOENT')) return { code: 1, msg: `could not retire the gate state: ${clip(String(e && e.message), 200)}` };
  }
  try { fs.renameSync(file, aside); } catch (e) {
    if (e && e.code === 'ENOENT') return { code: 0, msg: archivedState ? 'no task (leftover gate state retired)' : 'no task' };
    return { code: 1, msg: `gate state retired but could not retire the task file: ${clip(String(e && e.message), 200)}` };
  }
  return { code: 0, msg: `task retired: ${path.basename(aside)}` };
}

async function main() {
  const mode = process.argv[2];
  if (mode === 'verify' || mode === 'done') {
    // Plain CLIs: fail closed, any unexpected exception is exit 1.
    let r;
    try { r = (mode === 'verify' ? verify : done)(process.argv[3]); } catch (e) {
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
