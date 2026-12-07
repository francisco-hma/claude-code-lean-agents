#!/usr/bin/env node
// lean-agents mechanical gate. Modes: `stop` (SubagentStop), `review` (PreToolUse on Bash).
// State lives in the repository's git dir (`git rev-parse --git-path lean-agents`), never in the working tree,
// so a clone or checkout cannot supply it. Opt-in per task: without the task file every mode is silent.
// Fails open on internal errors.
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

const dirty = (root) => nul(git(root, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'], true))
  .map((l) => l.slice(3));

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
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
  const raw = readText(taskFile);
  if (raw === null) return null;
  const task = parseTask(raw);
  if (!task.base) return { decision: 'block', reason: 'lean-agents gate: malformed task file (missing "base:"). Ask the coordinator to fix it.' };
  const hash = sha256(raw);

  // Snapshot first: everything below is measured against this commit.
  const head0 = git(root, ['rev-parse', '--verify', '-q', 'HEAD']) || '';
  if (hooks.afterSnapshot) hooks.afterSnapshot();

  const failures = [];
  const allowed = (task.allowed || '').split(/\s+/).filter(Boolean).map(globToRegex);
  // --no-renames: a move reports both source and destination, so both are checked against the scope.
  const tracked = head0 ? git(root, ['diff', '--no-renames', '-z', '--name-only', task.base, head0, '--'], true) : null;
  if (tracked === null) failures.push(`Base "${clip(task.base, 200)}" is not a valid revision, or HEAD has no commit.`);
  const untracked = git(root, ['ls-files', '-z', '--others', '--exclude-standard'], true);
  const changed = [...new Set([...nul(tracked), ...nul(untracked)])];
  const outside = changed.filter((p) => !allowed.some((re) => re.test(p)));
  if (outside.length) failures.push(`Files outside the allowed list (${clip(task.allowed || 'none', 500)}):\n${list(outside)}`);

  const pending = dirty(root);
  if (pending.length) failures.push(`Uncommitted work: commit your work before closing; the closing report needs a final SHA.\n${list(pending)}`);

  fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(dir, 'last-check.log');
  let checkSeconds = 0;
  // The check runs only when scope and tree are already clean.
  if (task.check && !failures.length) {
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
    const rawNow = readText(taskFile);
    const left = dirty(root);
    if (headNow !== head0 || rawNow === null || sha256(rawNow) !== hash || left.length) {
      failures.push(`The tree changed or HEAD moved while the gate ran (HEAD ${head0.slice(0, 12)} -> ${headNow.slice(0, 12)}; task file ${rawNow !== null && sha256(rawNow) === hash ? 'unchanged' : 'changed'}). A check must not modify files or commit.${left.length ? `\n${list(left)}` : ''}`);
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
  const now = new Date().toISOString();
  fs.writeFileSync(stateFile, JSON.stringify({ task_hash: hash, attempts, status: st, head: head0, updated: now }, null, 2) + '\n');
  const csv = path.join(dir, 'gate-log.csv');
  const header = fs.existsSync(csv) ? '' : 'timestamp,task_hash,attempt,status,head,check_seconds\n';
  fs.appendFileSync(csv, `${header}${now},${hash.slice(0, 12)},${attempts},${st},${head0.slice(0, 12)},${checkSeconds}\n`);
  return blocking ? { decision: 'block', reason: blockReason(attempts, failures, logPath) } : null;
}

// POSIX-shell-like tokenizer: quotes, backslash escapes, backslash-newline continuation removed;
// unquoted ; & | ( ) { } < > and newline become ';' boundary tokens. No expansion is performed; toks.exp[i] is true when
// token i contains an unquoted $, backtick or glob character (* ? [), which the shell would expand.
export function tokenize(cmd) {
  const toks = [];
  toks.exp = [];
  let cur = null;
  let q = null;
  let ex = false;
  const push = () => { if (cur !== null) { toks.push(cur); toks.exp.push(ex); } cur = null; ex = false; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q === "'") {
      if (c === "'") q = null; else cur += c;
    } else if (q === '"') {
      if (c === '"') q = null;
      else if (c === '\\' && i + 1 < cmd.length) {
        const n = cmd[i + 1];
        if (n === '\n') i++;
        else if ('$`"\\'.includes(n)) { cur += n; i++; } else cur += c;
      } else cur += c;
    } else if (c === '\\' && i + 1 < cmd.length) {
      const n = cmd[++i];
      if (n !== '\n') cur = (cur ?? '') + n;
    } else if (c === '"' || c === "'") { q = c; cur = cur ?? ''; }
    else if (c === '\n' || c === ';' || c === '&' || c === '|' || c === '(' || c === ')' || c === '{' || c === '}' || c === '<' || c === '>') { push(); toks.push(';'); toks.exp.push(false); }
    else if (/\s/.test(c)) push();
    else { if (/[$`*?[]/.test(c)) ex = true; cur = (cur ?? '') + c; }
  }
  push();
  return toks;
}

// Ported verbatim from the Codex companion (scripts/lib/args.mjs, plugin 1.0.6).
function parseArgs(argv, config = {}) {
  const valueOptions = new Set(config.valueOptions ?? []);
  const booleanOptions = new Set(config.booleanOptions ?? []);
  const aliasMap = config.aliasMap ?? {};
  const options = {};
  const positionals = [];
  let passthrough = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (passthrough) { positionals.push(token); continue; }
    if (token === '--') { passthrough = true; continue; }
    if (!token.startsWith('-') || token === '-') { positionals.push(token); continue; }
    if (token.startsWith('--')) {
      const [rawKey, inlineValue] = token.slice(2).split('=', 2);
      const key = aliasMap[rawKey] ?? rawKey;
      if (booleanOptions.has(key)) { options[key] = inlineValue === undefined ? true : inlineValue !== 'false'; continue; }
      if (valueOptions.has(key)) {
        const nextValue = inlineValue ?? argv[index + 1];
        if (nextValue === undefined) throw new Error(`Missing value for --${rawKey}`);
        options[key] = nextValue;
        if (inlineValue === undefined) index += 1;
        continue;
      }
      positionals.push(token);
      continue;
    }
    const shortKey = token.slice(1);
    const key = aliasMap[shortKey] ?? shortKey;
    if (booleanOptions.has(key)) { options[key] = true; continue; }
    if (valueOptions.has(key)) {
      const nextValue = argv[index + 1];
      if (nextValue === undefined) throw new Error(`Missing value for -${shortKey}`);
      options[key] = nextValue;
      index += 1;
      continue;
    }
    positionals.push(token);
  }
  return { options, positionals };
}

// Ported verbatim from the Codex companion (scripts/lib/args.mjs, plugin 1.0.6).
function splitRawArgumentString(raw) {
  const tokens = [];
  let current = '';
  let quote = null;
  let escaping = false;
  for (const character of raw) {
    if (escaping) { current += character; escaping = false; continue; }
    if (character === '\\') { escaping = true; continue; }
    if (quote) { if (character === quote) quote = null; else current += character; continue; }
    if (character === "'" || character === '"') { quote = character; continue; }
    if (/\s/.test(character)) { if (current) { tokens.push(current); current = ''; } continue; }
    current += character;
  }
  if (escaping) current += '\\';
  if (current) tokens.push(current);
  return tokens;
}

// normalizeArgv + parseCommandInput from codex-companion.mjs, with the review commands' config.
function parseReviewArgs(argv) {
  const norm = argv.length === 1 ? (argv[0] && argv[0].trim() ? splitRawArgumentString(argv[0]) : []) : argv;
  return parseArgs(norm, {
    valueOptions: ['base', 'scope', 'model', 'cwd'],
    booleanOptions: ['json', 'background', 'wait'],
    aliasMap: { C: 'cwd', m: 'model' },
  });
}

const REVIEW_SUBCOMMANDS = new Set(['adversarial-review', 'review']);

// Returns null (not a review command) or a list of { cwd, expands } per review invocation; cwd null = not usable.
export function reviewTargets(cmd) {
  const bare = cmd.replace(/["'\\]/g, '');
  if (!(cmd.includes('codex-companion.mjs') || bare.includes('codex-companion.mjs')) || !/review/.test(bare)) return null;
  const toks = tokenize(cmd);
  const targets = [];
  let sawScript = false;
  for (let i = 0; i < toks.length; i++) {
    if (!toks[i].endsWith('codex-companion.mjs')) continue;
    sawScript = true;
    if (!REVIEW_SUBCOMMANDS.has(toks[i + 1])) continue;
    let end = i + 2;
    while (end < toks.length && toks[end] !== ';') end++;
    let cwd = null;
    try { cwd = parseReviewArgs(toks.slice(i + 2, end)).options.cwd ?? null; } catch { cwd = null; }
    targets.push({ cwd, expands: toks.exp.slice(i + 2, end).some(Boolean) });
  }
  // Mentions the companion and a review but in a form we cannot read (e.g. wrapped in another shell): not usable.
  if (!sawScript) return [{ cwd: null, expands: false }];
  // A script token followed by an expansion could be a review we cannot read: fail closed (rule 2).
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].endsWith('codex-companion.mjs') && toks.exp[i + 1]) targets.push({ cwd: null, expands: false });
  }
  return targets.length ? targets : null;
}

const literalAbsolute = (p) => typeof p === 'string' && path.isAbsolute(p) && !/[$`~*?[\]{}()<>|&;!#\\]/.test(p);

export function review(input) {
  const cmd = (input.tool_input && input.tool_input.command) || '';
  const targets = reviewTargets(cmd);
  if (!targets) return null;
  const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
  for (const t of targets) {
    const literal = literalAbsolute(t.cwd);
    // No literal --cwd: the repository of the session's directory decides. Without a task file there, no opinion.
    const root = repoRoot(literal ? path.resolve(t.cwd) : input.cwd);
    if (!root) {
      if (literal) return deny(`lean-agents gate: --cwd ${clip(t.cwd, 200)} does not exist or is not inside a git repository.`);
      continue;
    }
    const dir = gateDir(root);
    if (!dir) continue;
    const raw = readText(path.join(dir, 'task'));
    if (raw === null) continue;
    if (!literal) return deny('lean-agents gate: give the review an explicit absolute --cwd so the gate can check the right repository.');
    if (t.expands) return deny('lean-agents gate: the review has an unquoted $, backtick or glob character; the gate cannot see what it expands to. Quote it or write the value out.');
    const head = git(root, ['rev-parse', '--verify', '-q', 'HEAD']) || '';
    const state = readState(path.join(dir, 'gate.json'));
    if (!(state && state.status === 'passed' && state.head === head && state.task_hash === sha256(raw))) {
      return deny(`lean-agents gate: mechanical checks have not passed on HEAD ${head.slice(0, 12)} in ${clip(root, 500)}; run them before the Codex review.`);
    }
    if (dirty(root).length) {
      return deny(`lean-agents gate: ${clip(root, 500)} has uncommitted changes the gate has not checked; commit them and let the gate pass before the Codex review.`);
    }
  }
  return null;
}

async function main() {
  try {
    const mode = process.argv[2];
    let input = {};
    try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { /* empty stdin */ }
    let res = null;
    if (mode === 'stop') res = await stop(input);
    else if (mode === 'review') res = review(input);
    if (res) process.stdout.write(JSON.stringify(res) + '\n');
  } catch (e) {
    process.stderr.write(`lean-agents gate: internal error, failing open: ${e && e.message}\n`);
  }
  process.exitCode = 0; // no process.exit: let stdout drain when it is a pipe
}

let isMain = false;
try { isMain = !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { /* imported */ }
if (isMain) await main();
