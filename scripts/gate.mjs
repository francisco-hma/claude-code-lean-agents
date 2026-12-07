#!/usr/bin/env node
// lean-agents mechanical gate. Modes: `stop` (SubagentStop), `review` (PreToolUse on Bash).
// Opt-in per task: without <repo>/.lean-agents/task every mode is silent. Fails open on internal errors.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_ATTEMPTS = 2;
const TAIL_LINES = 40;
const MAX_REASON = 8192;
const MAX_LIST = 40;
const MAX_TIMEOUT = 840; // the hook's own timeout is 900 s

function git(cwd, args, raw = false) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) return null;
  return raw ? r.stdout : r.stdout.trim();
}

const nul = (s) => (s ? s.split('\0').filter(Boolean) : []);

function clip(s, max) {
  const b = Buffer.from(s);
  return b.length <= max ? s : b.subarray(0, max).toString() + '\n[...truncated]';
}

function list(paths) {
  const shown = paths.slice(0, MAX_LIST).map((p) => clip(p, 300));
  return shown.join('\n') + (paths.length > MAX_LIST ? `\n[... and ${paths.length - MAX_LIST} more]` : '');
}

// Shell-like tokenizer: quotes, backslashes and the operators ; & | as separate boundary tokens.
function tokenize(cmd) {
  const toks = [];
  let cur = null;
  let q = null;
  const push = () => { if (cur !== null) toks.push(cur); cur = null; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      if (c === q) q = null;
      else if (c === '\\' && q === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else cur += c;
    } else if (c === '"' || c === "'") { q = c; cur = cur ?? ''; }
    else if (c === '\\' && i + 1 < cmd.length) cur = (cur ?? '') + cmd[++i];
    else if (/\s/.test(c)) push();
    else if (c === ';' || c === '&' || c === '|') { push(); toks.push(';'); }
    else cur = (cur ?? '') + c;
  }
  push();
  return toks;
}

const VALUE_OPTS = new Set(['--cwd', '-C', '--base', '--model', '--scope', '--effort']);

// Returns { found, cwd } for a codex-companion adversarial-review invocation.
function parseReview(cmd, hookCwd) {
  const toks = tokenize(cmd);
  const i = toks.findIndex((t) => t.endsWith('codex-companion.mjs'));
  if (i < 0) return { found: false };
  let j = i + 1;
  while (j < toks.length && toks[j] !== 'adversarial-review' && toks[j] !== ';') j++;
  if (toks[j] !== 'adversarial-review') return { found: false };
  let cwd = null;
  for (j++; j < toks.length; j++) {
    const t = toks[j];
    if (t === ';' || t === '--' || !t.startsWith('-')) break;
    if (t.startsWith('--cwd=')) cwd = t.slice(6);
    else if (t === '--cwd' || t === '-C') { cwd = toks[j + 1] ?? null; j++; }
    else if (VALUE_OPTS.has(t)) j++;
  }
  const base = cwd === null ? hookCwd : path.resolve(hookCwd || process.cwd(), cwd);
  return { found: true, cwd: base };
}

function repoRoot(cwd) {
  return cwd && fs.existsSync(cwd) ? git(cwd, ['rev-parse', '--show-toplevel']) : null;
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
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const block = (reason) => out({ decision: 'block', reason });

function ensureExclude(root) {
  const p = git(root, ['rev-parse', '--git-path', 'info/exclude']);
  if (!p) return;
  const file = path.resolve(root, p);
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (cur.split('\n').some((l) => l.trim() === '.lean-agents/')) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, (cur && !cur.endsWith('\n') ? '\n' : '') + '.lean-agents/\n');
}

const notGate = (p) => !p.startsWith('.lean-agents/');

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const dirty = (root) => nul(git(root, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'], true))
  .map((l) => l.slice(3)).filter(notGate);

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

async function stop(input) {
  const root = repoRoot(input.cwd);
  if (!root) return;
  const dir = path.join(root, '.lean-agents');
  const taskFile = path.join(dir, 'task');
  if (!fs.existsSync(taskFile)) return;
  if (git(root, ['ls-files', '--error-unmatch', '--', '.lean-agents/task']) !== null) {
    block('lean-agents gate: .lean-agents/task is tracked by git, so it may not come from the coordinator. The gate refuses to run its check. Ask the coordinator to untrack it (git rm --cached) and rewrite it.');
    return;
  }
  const raw = fs.readFileSync(taskFile, 'utf8');
  const task = parseTask(raw);
  if (!task.base) {
    block('lean-agents gate: malformed .lean-agents/task (missing "base:"). Ask the coordinator to fix it.');
    return;
  }
  ensureExclude(root);
  const hash = sha256(raw);

  const failures = [];
  const allowed = (task.allowed || '').split(/\s+/).filter(Boolean).map(globToRegex);
  // --no-renames: a move reports both source and destination, so both are checked against the scope.
  const tracked = git(root, ['diff', '--no-renames', '-z', '--name-only', task.base], true);
  if (tracked === null) failures.push(`Base "${task.base}" is not a valid revision.`);
  const untracked = git(root, ['ls-files', '-z', '--others', '--exclude-standard'], true);
  const changed = [...new Set([...nul(tracked), ...nul(untracked)])].filter(notGate);
  const outside = changed.filter((p) => !allowed.some((re) => re.test(p)));
  if (outside.length) failures.push(`Files outside the allowed list (${task.allowed || 'none'}):\n${list(outside)}`);

  const pending = dirty(root);
  if (pending.length) failures.push(`Uncommitted work: commit your work before closing; the closing report needs a final SHA.\n${list(pending)}`);

  let checkSeconds = 0;
  const head0 = git(root, ['rev-parse', 'HEAD']) || '';
  // The check runs only when scope and tree are already clean.
  if (task.check && !failures.length) {
    fs.mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, 'last-check.log');
    let timeout = Number(task.timeout) || 600;
    const clamped = Math.min(Math.max(timeout, 1), MAX_TIMEOUT);
    if (clamped !== timeout) process.stderr.write(`lean-agents gate: timeout ${timeout}s clamped to ${clamped}s\n`);
    timeout = clamped;
    const r = await runCheck(root, task.check, timeout, logPath);
    checkSeconds = r.seconds;
    if (r.timedOut || r.status !== 0) {
      const tail = clip(fs.readFileSync(logPath, 'utf8').split('\n').slice(-TAIL_LINES - 1).join('\n').trim(), 4000);
      failures.push(`Check failed (${r.timedOut ? `timeout after ${timeout}s` : `exit ${r.status}`}): ${clip(task.check, 500)}\nLast ${TAIL_LINES} lines (full log: .lean-agents/last-check.log):\n${tail}`);
    } else {
      const headNow = git(root, ['rev-parse', 'HEAD']) || '';
      let rawNow = null;
      try { rawNow = fs.readFileSync(taskFile, 'utf8'); } catch { /* removed */ }
      const left = dirty(root);
      if (headNow !== head0 || rawNow === null || sha256(rawNow) !== hash || left.length) {
        failures.push(`The check changed the tree or HEAD moved (HEAD ${head0.slice(0, 12)} -> ${headNow.slice(0, 12)}; task file ${rawNow !== null && sha256(rawNow) === hash ? 'unchanged' : 'changed'}). A check must not modify files or commit.${left.length ? `\n${list(left)}` : ''}`);
      }
    }
  }

  const stateFile = path.join(dir, 'gate.json');
  const prev = readState(stateFile);
  const prevAttempts = prev && prev.task_hash === hash ? Number(prev.attempts) || 0 : 0;
  let attempts = prevAttempts;
  let st;
  let blocking = false;
  if (!failures.length) st = 'passed';
  else {
    attempts = prevAttempts + 1;
    if (attempts < MAX_ATTEMPTS) { st = 'failed'; blocking = true; } else st = 'blocked';
  }
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(stateFile, JSON.stringify({ task_hash: hash, attempts, status: st, head: head0, updated: now }, null, 2) + '\n');
  const csv = path.join(dir, 'gate-log.csv');
  const header = fs.existsSync(csv) ? '' : 'timestamp,task_hash,attempt,status,head,check_seconds\n';
  fs.appendFileSync(csv, `${header}${now},${hash.slice(0, 12)},${attempts},${st},${head0.slice(0, 12)},${checkSeconds}\n`);
  if (blocking) block(clip(`lean-agents gate: attempt ${attempts} of ${MAX_ATTEMPTS} failed.\n\n${failures.join('\n\n')}\n\nFix these and close again. Do not edit .lean-agents/.`, MAX_REASON));
}

function review(input) {
  const cmd = (input.tool_input && input.tool_input.command) || '';
  const p = parseReview(cmd, input.cwd);
  if (!p.found) return;
  const root = repoRoot(p.cwd);
  if (!root) return;
  const taskFile = path.join(root, '.lean-agents', 'task');
  if (!fs.existsSync(taskFile)) return;
  const head = git(root, ['rev-parse', 'HEAD']) || '';
  const deny = (reason) => out({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
  if (git(root, ['ls-files', '--error-unmatch', '--', '.lean-agents/task']) !== null) {
    deny('lean-agents gate: .lean-agents/task is tracked by git and is not trusted; untrack it and rerun the gate before the Codex review.');
    return;
  }
  const state = readState(path.join(root, '.lean-agents', 'gate.json'));
  const hash = sha256(fs.readFileSync(taskFile, 'utf8'));
  if (state && state.status === 'passed' && state.head === head && state.task_hash === hash) return;
  deny(`lean-agents gate: mechanical checks have not passed on HEAD ${head.slice(0, 12)}; run them before the Codex review.`);
}

try {
  const mode = process.argv[2];
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { /* empty stdin */ }
  if (mode === 'stop') await stop(input);
  else if (mode === 'review') review(input);
} catch (e) {
  process.stderr.write(`lean-agents gate: internal error, failing open: ${e && e.message}\n`);
}
process.exitCode = 0; // no process.exit: let stdout drain when it is a pipe
