#!/usr/bin/env node
// lean-agents mechanical gate. Modes: `stop` (SubagentStop), `review` (PreToolUse on Bash).
// Opt-in per task: without <repo>/.lean-agents/task every mode is silent. Fails open on internal errors.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_ATTEMPTS = 2;
const TAIL_LINES = 40;

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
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

const lines = (s) => (s ? s.split('\n').filter(Boolean) : []);
const notGate = (p) => !p.startsWith('.lean-agents/');

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function stop(input) {
  const root = repoRoot(input.cwd);
  if (!root) return;
  const dir = path.join(root, '.lean-agents');
  const taskFile = path.join(dir, 'task');
  if (!fs.existsSync(taskFile)) return;
  const raw = fs.readFileSync(taskFile, 'utf8');
  const task = parseTask(raw);
  if (!task.base) {
    block('lean-agents gate: malformed .lean-agents/task (missing "base:"). Ask the coordinator to fix it.');
    return;
  }
  ensureExclude(root);

  const failures = [];
  const allowed = (task.allowed || '').split(/\s+/).filter(Boolean).map(globToRegex);
  const tracked = git(root, ['diff', '--name-only', task.base]);
  if (tracked === null) failures.push(`Base "${task.base}" is not a valid revision.`);
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard']);
  const changed = [...new Set([...lines(tracked), ...lines(untracked)])].filter(notGate);
  const outside = changed.filter((p) => !allowed.some((re) => re.test(p)));
  if (outside.length) failures.push(`Files outside the allowed list (${task.allowed || 'none'}):\n${outside.join('\n')}`);

  const status = lines(git(root, ['status', '--porcelain'])).filter((l) => notGate(l.slice(3)));
  if (status.length) failures.push(`Uncommitted work: commit your work before closing; the closing report needs a final SHA.\n${status.join('\n')}`);

  let checkSeconds = 0;
  if (task.check) {
    fs.mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, 'last-check.log');
    const fd = fs.openSync(logPath, 'w');
    const timeout = (Number(task.timeout) || 600) * 1000;
    const t0 = Date.now();
    const r = spawnSync('sh', ['-c', task.check], { cwd: root, stdio: ['ignore', fd, fd], timeout, killSignal: 'SIGKILL' });
    fs.closeSync(fd);
    checkSeconds = Math.round((Date.now() - t0) / 100) / 10;
    const timedOut = r.error && r.error.code === 'ETIMEDOUT';
    if (timedOut || r.status !== 0) {
      const tail = fs.readFileSync(logPath, 'utf8').split('\n').slice(-TAIL_LINES - 1).join('\n').trim();
      failures.push(`Check failed (${timedOut ? `timeout after ${timeout / 1000}s` : `exit ${r.status}`}): ${task.check}\nLast ${TAIL_LINES} lines:\n${tail}`);
    }
  }

  const hash = sha256(raw);
  const stateFile = path.join(dir, 'gate.json');
  const prev = readState(stateFile);
  const prevAttempts = prev && prev.task_hash === hash ? Number(prev.attempts) || 0 : 0;
  const head = git(root, ['rev-parse', 'HEAD']) || '';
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
  fs.writeFileSync(stateFile, JSON.stringify({ task_hash: hash, attempts, status: st, head, updated: now }, null, 2) + '\n');
  const csv = path.join(dir, 'gate-log.csv');
  const header = fs.existsSync(csv) ? '' : 'timestamp,task_hash,attempt,status,head,check_seconds\n';
  fs.appendFileSync(csv, `${header}${now},${hash.slice(0, 12)},${attempts},${st},${head.slice(0, 12)},${checkSeconds}\n`);
  if (blocking) block(`lean-agents gate: attempt ${attempts} of ${MAX_ATTEMPTS} failed.\n\n${failures.join('\n\n')}\n\nFix these and close again. Do not edit .lean-agents/.`);
}

function review(input) {
  const cmd = (input.tool_input && input.tool_input.command) || '';
  if (!cmd.includes('codex-companion.mjs') || !cmd.includes('adversarial-review')) return;
  const m = cmd.match(/--cwd\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const base = m ? m[1] || m[2] || m[3] : input.cwd;
  const root = repoRoot(base);
  if (!root) return;
  const taskFile = path.join(root, '.lean-agents', 'task');
  if (!fs.existsSync(taskFile)) return;
  const head = git(root, ['rev-parse', 'HEAD']) || '';
  const state = readState(path.join(root, '.lean-agents', 'gate.json'));
  const hash = sha256(fs.readFileSync(taskFile, 'utf8'));
  if (state && state.status === 'passed' && state.head === head && state.task_hash === hash) return;
  out({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `lean-agents gate: mechanical checks have not passed on HEAD ${head.slice(0, 12)}; run them before the Codex review.`,
    },
  });
}

try {
  const mode = process.argv[2];
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { /* empty stdin */ }
  if (mode === 'stop') stop(input);
  else if (mode === 'review') review(input);
} catch (e) {
  process.stderr.write(`lean-agents gate: internal error, failing open: ${e && e.message}\n`);
}
process.exit(0);
