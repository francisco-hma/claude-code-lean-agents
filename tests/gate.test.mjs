import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GATE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'gate.mjs');

function sh(cwd, cmd) {
  const r = spawnSync('sh', ['-c', cmd], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function mkRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-')));
  sh(dir, 'git init -q -b main && git config user.name t && git config user.email t@t && git config commit.gpgsign false');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  sh(dir, 'git add -A && git commit -qm init');
  return { dir, base: sh(dir, 'git rev-parse HEAD') };
}

function task(dir, fields) {
  fs.mkdirSync(path.join(dir, '.lean-agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.lean-agents', 'task'), Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('\n') + '\n');
}

function run(mode, input) {
  const r = spawnSync('node', [GATE, mode], { input: JSON.stringify(input), encoding: 'utf8' });
  return { code: r.status, out: r.stdout.trim() ? JSON.parse(r.stdout) : null, err: r.stderr };
}
const stop = (dir) => run('stop', { cwd: dir, agent_type: 'lean-agents:builder' });
const gate = (dir) => JSON.parse(fs.readFileSync(path.join(dir, '.lean-agents', 'gate.json'), 'utf8'));
const commitFile = (dir, f, c = 'x\n') => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); sh(dir, `git add -A && git commit -qm "${f}"`); };
const reviewCmd = (dir, extra = '') => ({ cwd: os.tmpdir(), tool_input: { command: `node /x/codex-companion.mjs adversarial-review --wait --cwd ${dir} ${extra}` } });

test('no task file: silent, no files created', () => {
  const { dir } = mkRepo();
  const r = stop(dir);
  assert.equal(r.code, 0);
  assert.equal(r.out, null);
  assert.equal(fs.existsSync(path.join(dir, '.lean-agents')), false);
  assert.equal(run('review', reviewCmd(dir)).out, null);
});

test('malformed task file blocks', () => {
  const { dir } = mkRepo();
  task(dir, { allowed: 'a.txt' });
  const r = stop(dir);
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /missing "base:"/);
});

test('pass: exit 0, no output, status passed, csv written, exclude updated', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'src/**', check: 'true' });
  commitFile(dir, 'src/x/y.js');
  const r = stop(dir);
  assert.equal(r.code, 0);
  assert.equal(r.out, null);
  const g = gate(dir);
  assert.equal(g.status, 'passed');
  assert.equal(g.head, sh(dir, 'git rev-parse HEAD'));
  const csv = fs.readFileSync(path.join(dir, '.lean-agents', 'gate-log.csv'), 'utf8').split('\n');
  assert.equal(csv[0], 'timestamp,task_hash,attempt,status,head,check_seconds');
  assert.equal(csv.length, 3);
  const exclude = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
  assert.match(exclude, /^\.lean-agents\/$/m);
  stop(dir);
  const again = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
  assert.equal(again.match(/\.lean-agents\//g).length, 1);
});

test('check failure: block with tail of at most 40 lines', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: 'seq 1 100; exit 3' });
  const r = stop(dir);
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /^lean-agents gate: attempt 1 of 2 failed\./);
  assert.match(r.out.reason, /exit 3/);
  assert.match(r.out.reason, /\n100\n/);
  assert.doesNotMatch(r.out.reason, /\n50\n/);
  const numeric = r.out.reason.split('\n').filter((l) => /^\d+$/.test(l));
  assert.ok(numeric.length <= 40);
  assert.equal(gate(dir).status, 'failed');
  assert.match(fs.readFileSync(path.join(dir, '.lean-agents', 'last-check.log'), 'utf8'), /^1\n/);
});

test('scope violation on a committed file', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'src/*.js' });
  commitFile(dir, 'src/ok.js');
  commitFile(dir, 'src/deep/no.js');
  const r = stop(dir);
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /src\/deep\/no\.js/);
  assert.doesNotMatch(r.out.reason, /src\/ok\.js/);
});

test('untracked out-of-scope file is a violation; .lean-agents is ignored', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt' });
  fs.writeFileSync(path.join(dir, 'stray.txt'), 's');
  const r = stop(dir);
  assert.match(r.out.reason, /stray\.txt/);
  assert.doesNotMatch(r.out.reason, /\.lean-agents\/task/);
});

test('uncommitted work blocks with commit message', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt' });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  const r = stop(dir);
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /commit your work before closing; the closing report needs a final SHA/);
});

test('second failure does not block and marks blocked; new task resets attempts', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: 'false' });
  assert.equal(stop(dir).out.decision, 'block');
  const second = stop(dir);
  assert.equal(second.code, 0);
  assert.equal(second.out, null);
  assert.deepEqual([gate(dir).status, gate(dir).attempts], ['blocked', 2]);
  task(dir, { base, allowed: 'a.txt', check: 'false # new' });
  const r = stop(dir);
  assert.match(r.out.reason, /attempt 1 of 2/);
  assert.equal(gate(dir).attempts, 1);
});

test('timeout fails the check', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: 'sleep 20', timeout: 1 });
  const t0 = Date.now();
  const r = stop(dir);
  assert.ok(Date.now() - t0 < 10000);
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /timeout after 1s/);
});

test('review: deny when no pass recorded', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt' });
  const r = run('review', reviewCmd(dir));
  assert.equal(r.out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(r.out.hookSpecificOutput.permissionDecisionReason, /mechanical checks have not passed on HEAD/);
});

test('review: allow when passed on HEAD; deny after HEAD moves; deny after task changes', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: '**', check: 'true' });
  assert.equal(stop(dir).out, null);
  assert.equal(run('review', reviewCmd(dir)).out, null);
  commitFile(dir, 'more.txt');
  assert.equal(run('review', reviewCmd(dir)).out.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(stop(dir).out, null);
  assert.equal(run('review', reviewCmd(dir)).out, null);
  task(dir, { base, allowed: '**', check: 'true # edited' });
  assert.equal(run('review', reviewCmd(dir)).out.hookSpecificOutput.permissionDecision, 'deny');
});

test('review: non-review Bash commands are silent', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt' });
  assert.equal(run('review', { cwd: dir, tool_input: { command: 'ls -la' } }).out, null);
  assert.equal(run('review', { cwd: dir, tool_input: { command: 'node codex-companion.mjs status' } }).out, null);
});

test('review: --cwd parsing (plain, quoted) and fallback to hook cwd', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt' });
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-other-')));
  const deny = (o) => o && o.hookSpecificOutput.permissionDecision === 'deny';
  assert.ok(deny(run('review', reviewCmd(dir)).out));
  assert.ok(deny(run('review', { cwd: other, tool_input: { command: `node codex-companion.mjs adversarial-review --cwd "${dir}" --base x` } }).out));
  assert.ok(deny(run('review', { cwd: other, tool_input: { command: `node codex-companion.mjs adversarial-review --cwd '${dir}'` } }).out));
  assert.equal(run('review', { cwd: other, tool_input: { command: 'node codex-companion.mjs adversarial-review --wait' } }).out, null);
  assert.ok(deny(run('review', { cwd: dir, tool_input: { command: 'node codex-companion.mjs adversarial-review --wait' } }).out));
});

test('fails open on garbage input', () => {
  const r = spawnSync('node', [GATE, 'stop'], { input: 'not json', encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});
