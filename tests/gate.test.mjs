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

// The coordinator excludes .lean-agents/ when it writes the task file (see SKILL.md); pass exclude=false to leave that to the gate.
function task(dir, fields, exclude = true) {
  if (exclude) fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '.lean-agents/\n');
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
  task(dir, { base, allowed: 'src/**', check: 'true' }, false);
  fs.mkdirSync(path.join(dir, 'src', 'x'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'x', 'y.js'), 'x\n');
  sh(dir, 'git add src && git commit -qm y');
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

test('tracked task file: refuses to act and does not run the check', () => {
  const { dir, base } = mkRepo();
  const marker = path.join(dir, 'ran');
  task(dir, { base, allowed: '**', check: `touch ${marker}` });
  sh(dir, 'git add -f .lean-agents/task && git commit -qm shipped-task');
  const r = stop(dir);
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /tracked by git/);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(run('review', reviewCmd(dir)).out.hookSpecificOutput.permissionDecision, 'deny');
});

test('rename of an out-of-scope file into an allowed path fails', () => {
  const { dir, base } = mkRepo();
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'protected\n');
  sh(dir, 'git add -A && git commit -qm secret');
  const b2 = sh(dir, 'git rev-parse HEAD');
  task(dir, { base: b2, allowed: 'src/**' });
  fs.mkdirSync(path.join(dir, 'src'));
  sh(dir, 'git mv secret.txt src/secret.txt && git commit -qm move');
  const r = stop(dir);
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /^secret\.txt$/m);
  assert.doesNotMatch(r.out.reason, /^src\/secret\.txt$/m);
  void base;
});

test('scope and tree failures are reported without running the check', () => {
  const { dir, base } = mkRepo();
  const marker = path.join(dir, 'ran');
  task(dir, { base, allowed: 'a.txt', check: `touch ${marker}` });
  fs.writeFileSync(path.join(dir, 'stray.txt'), 's');
  const r = stop(dir);
  assert.match(r.out.reason, /stray\.txt/);
  assert.equal(fs.existsSync(marker), false);
});

test('a check that leaves a modified file fails', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: 'echo changed >> a.txt' });
  const r = stop(dir);
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /check changed the tree or HEAD moved/);
  assert.equal(gate(dir).status, 'failed');
});

test('a check that commits (HEAD moves) fails', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: 'git commit -q --allow-empty -m sneaky' });
  const r = stop(dir);
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /check changed the tree or HEAD moved/);
  assert.notEqual(gate(dir).status, 'passed');
});

test('timeout is clamped to 840 s with a stderr note', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: 'true', timeout: 99999 });
  const r = stop(dir);
  assert.equal(r.out, null);
  assert.match(r.err, /clamped to 840s/);
  assert.equal(gate(dir).status, 'passed');
});

test('timeout kills descendants of the check', async () => {
  const { dir, base } = mkRepo();
  const pidFile = path.join(dir, 'child.pid');
  task(dir, { base, allowed: 'a.txt', check: `sleep 30 & echo $! > ${pidFile}; wait`, timeout: 1 });
  const r = stop(dir);
  assert.match(r.out.reason, /timeout after 1s/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0);
  await new Promise((res) => setTimeout(res, 300));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('output: one huge line and a long scope list stay under 8 KB and the JSON parses through a pipe', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: "head -c 400000 /dev/zero | tr '\\0' x; exit 1" });
  const r = spawnSync('node', [GATE, 'stop'], { input: JSON.stringify({ cwd: dir }), encoding: 'utf8' });
  const o = JSON.parse(r.stdout);
  assert.equal(o.decision, 'block');
  assert.ok(Buffer.byteLength(o.reason) <= 8300, String(Buffer.byteLength(o.reason)));
  assert.match(o.reason, /truncated|last-check\.log/);
  const d2 = mkRepo();
  task(d2.dir, { base: d2.base, allowed: 'a.txt' });
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(d2.dir, `f${i}-${'y'.repeat(100)}.txt`), 'z');
  const r2 = spawnSync('node', [GATE, 'stop'], { input: JSON.stringify({ cwd: d2.dir }), encoding: 'utf8' });
  const o2 = JSON.parse(r2.stdout);
  assert.ok(Buffer.byteLength(o2.reason) <= 8300);
  assert.match(o2.reason, /and \d+ more/);
});

test('review: target parsing with two repos in different states', () => {
  const a = mkRepo(); // task, not passed -> deny
  task(a.dir, { base: a.base, allowed: 'a.txt' });
  const b = mkRepo(); // task, passed -> allow
  task(b.dir, { base: b.base, allowed: 'a.txt', check: 'true' });
  assert.equal(stop(b.dir).out, null);
  const verdict = (cwd, command) => {
    const o = run('review', { cwd, tool_input: { command: `node /x/codex-companion.mjs adversarial-review ${command}` } }).out;
    return o ? o.hookSpecificOutput.permissionDecision : 'allow';
  };
  assert.equal(verdict(a.dir, `--cwd ${b.dir}`), 'allow');
  assert.equal(verdict(a.dir, `--cwd=${b.dir}`), 'allow');
  assert.equal(verdict(a.dir, `-C ${b.dir}`), 'allow');
  assert.equal(verdict(a.dir, `--wait --cwd "${b.dir}" --base x`), 'allow');
  assert.equal(verdict(b.dir, `--cwd ${a.dir}`), 'deny');
  assert.equal(verdict(b.dir, `-C ${a.dir}`), 'deny');
  // relative path resolves against the hook cwd, not the hook process cwd
  assert.equal(verdict(path.dirname(b.dir), `--cwd ./${path.basename(b.dir)}`), 'allow');
  assert.equal(verdict(path.dirname(a.dir), `--cwd=${path.basename(a.dir)}`), 'deny');
  // a --cwd inside the focus text (after the first positional) is ignored
  assert.equal(verdict(b.dir, `--wait "Contract: x" --cwd ${a.dir}`), 'allow');
  assert.equal(verdict(b.dir, `--wait "see --cwd ${a.dir} for details"`), 'allow');
  assert.equal(verdict(a.dir, `--wait "see --cwd ${b.dir}"`), 'deny');
});
