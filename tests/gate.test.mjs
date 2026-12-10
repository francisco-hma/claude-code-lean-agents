import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GATE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'gate.mjs');
const gateMod = await import(GATE);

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

// The gate folder lives in the git dir, as the coordinator writes it (see SKILL.md).
const gdir = (dir) => path.resolve(dir, sh(dir, 'git rev-parse --git-path lean-agents'));
function task(dir, fields) {
  fs.mkdirSync(gdir(dir), { recursive: true });
  fs.writeFileSync(path.join(gdir(dir), 'task'), Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('\n') + '\n');
}

function run(mode, input) {
  const r = spawnSync('node', [GATE, mode], { input: JSON.stringify(input), encoding: 'utf8' });
  return { code: r.status, out: r.stdout.trim() ? JSON.parse(r.stdout) : null, err: r.stderr };
}
const stop = (dir) => run('stop', { cwd: dir, agent_type: 'lean-agents:builder' });
const stateDir = (dir) => path.join(gdir(dir), 'state');
// State of the current activation of the task file.
const gate = (dir) => JSON.parse(fs.readFileSync(path.join(stateDir(dir), `${gateMod.readTask(path.join(gdir(dir), 'task')).act}.json`), 'utf8'));
const commitFile = (dir, f, c = 'x\n') => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); sh(dir, `git add -A && git commit -qm "${f}"`); };
const verify = (arg) => { const r = spawnSync('node', [GATE, 'verify', ...(arg === undefined ? [] : [arg])], { encoding: 'utf8' }); return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() }; };
// Make every git command that reads the index fail, run fn, restore.
const withBrokenIndex = (dir, fn) => { const idx = path.join(dir, '.git', 'index'); fs.chmodSync(idx, 0); try { return fn(); } finally { fs.chmodSync(idx, 0o644); } };

test('no task file: silent, no files created', () => {
  const { dir } = mkRepo();
  const r = stop(dir);
  assert.equal(r.code, 0);
  assert.equal(r.out, null);
  assert.equal(fs.existsSync(gdir(dir)), false);
  assert.deepEqual(verify(dir), { code: 0, out: 'no task', err: '' });
});

test('malformed task file blocks', () => {
  const { dir } = mkRepo();
  task(dir, { allowed: 'a.txt' });
  const r = stop(dir);
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /missing "base:"/);
});

test('pass: exit 0, no output, status passed, csv written, working tree untouched', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'src/**', check: 'true' });
  fs.mkdirSync(path.join(dir, 'src', 'x'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'x', 'y.js'), 'x\n');
  sh(dir, 'git add src && git commit -qm y');
  const r = stop(dir);
  assert.equal(r.code, 0);
  assert.equal(r.out, null);
  const g = gate(dir);
  assert.equal(g.status, 'passed');
  assert.equal(g.head, sh(dir, 'git rev-parse HEAD'));
  const csv = fs.readFileSync(path.join(gdir(dir), 'gate-log.csv'), 'utf8').split('\n');
  assert.equal(csv[0], 'timestamp,task_hash,attempt,status,head,check_seconds');
  assert.equal(csv.length, 3);
  assert.equal(sh(dir, 'git status --porcelain --untracked-files=all'), '');
  assert.ok(fs.existsSync(path.join(dir, '.git', 'lean-agents', 'state')));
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
  assert.match(fs.readFileSync(path.join(gdir(dir), 'last-check.log'), 'utf8'), /^1\n/);
});

test('check failure without a final newline: exactly the last 40 lines', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: 'seq 1 99; printf 100; exit 3' });
  const r = stop(dir);
  const numeric = r.out.reason.split('\n').filter((l) => /^\d+$/.test(l)).map(Number);
  assert.deepEqual(numeric, Array.from({ length: 40 }, (_, i) => 61 + i));
  assert.ok(Buffer.byteLength(r.out.reason) <= 8192);
});

test('scope violation on a committed file', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'src/*.js', check: 'true' });
  commitFile(dir, 'src/ok.js');
  commitFile(dir, 'src/deep/no.js');
  const r = stop(dir);
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /src\/deep\/no\.js/);
  assert.doesNotMatch(r.out.reason, /src\/ok\.js/);
});

test('untracked out-of-scope file is a violation', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: 'true' });
  fs.writeFileSync(path.join(dir, 'stray.txt'), 's');
  const r = stop(dir);
  assert.match(r.out.reason, /stray\.txt/);
  assert.doesNotMatch(r.out.reason, /lean-agents\/task/);
});

test('uncommitted work blocks with commit message', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: 'true' });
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

test('fails open on garbage input', () => {
  const r = spawnSync('node', [GATE, 'stop'], { input: 'not json', encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('a tracked .lean-agents/task in the working tree is ignored: the check does not run', () => {
  const { dir, base } = mkRepo();
  const marker = path.join(dir, 'ran');
  fs.mkdirSync(path.join(dir, '.lean-agents'));
  fs.writeFileSync(path.join(dir, '.lean-agents', 'task'), `base: ${base}\nallowed: **\ncheck: touch ${marker}\n`);
  sh(dir, 'git add -f .lean-agents/task && git commit -qm shipped-task');
  const r = stop(dir);
  assert.equal(r.out, null);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.existsSync(gdir(dir)), false);
  assert.equal(verify(dir).out, 'no task');
});

test('rename of an out-of-scope file into an allowed path fails', () => {
  const { dir, base } = mkRepo();
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'protected\n');
  sh(dir, 'git add -A && git commit -qm secret');
  const b2 = sh(dir, 'git rev-parse HEAD');
  task(dir, { base: b2, allowed: 'src/**', check: 'true' });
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
  assert.match(r.out.reason, /tree changed or HEAD moved/);
  assert.equal(gate(dir).status, 'failed');
});

test('a check that commits (HEAD moves) fails', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: 'git commit -q --allow-empty -m sneaky' });
  const r = stop(dir);
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /tree changed or HEAD moved/);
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
  let dead = false;
  try { process.kill(pid, 0); } catch (e) { dead = e.code === 'ESRCH'; }
  if (!dead) {
    // In containers an orphaned child can linger as a zombie: that counts as dead.
    const st = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
    dead = st === '' || st.startsWith('Z');
  }
  assert.ok(dead, 'descendant of the check is still alive');
});

test('output: one huge line and a long scope list stay under 8 KB and the JSON parses through a pipe', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: "head -c 400000 /dev/zero | tr '\\0' x; exit 1" });
  const r = spawnSync('node', [GATE, 'stop'], { input: JSON.stringify({ cwd: dir }), encoding: 'utf8' });
  const o = JSON.parse(r.stdout);
  assert.equal(o.decision, 'block');
  assert.ok(Buffer.byteLength(o.reason) <= 8192, String(Buffer.byteLength(o.reason)));
  assert.match(o.reason, /truncated; full log: .*last-check\.log\]/);
  assert.match(o.reason, /Fix these and close again/);
  const d2 = mkRepo();
  task(d2.dir, { base: d2.base, allowed: 'a.txt', check: 'true' });
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(d2.dir, `f${i}-${'y'.repeat(100)}.txt`), 'z');
  const r2 = spawnSync('node', [GATE, 'stop'], { input: JSON.stringify({ cwd: d2.dir }), encoding: 'utf8' });
  const o2 = JSON.parse(r2.stdout);
  assert.ok(Buffer.byteLength(o2.reason) <= 8192);
  assert.match(o2.reason, /and \d+ more/);
});

test('HEAD moving between the snapshot and the check is never approved', async () => {
  // Deterministic: the in-process test seam commits an out-of-scope file right after HEAD is captured.
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: 'true' });
  const res = await gateMod.stop({ cwd: dir }, { afterSnapshot: () => commitFile(dir, 'outside.txt') });
  assert.equal(res.decision, 'block');
  assert.match(res.reason, /HEAD moved/);
  assert.equal(gate(dir).status, 'failed');
  assert.notEqual(gate(dir).head, sh(dir, 'git rev-parse HEAD'));
});

test('parallel worktrees keep separate gate state', () => {
  const { dir, base } = mkRepo();
  const wt = `${dir}-wt`;
  sh(dir, `git worktree add -q -b side ${wt}`);
  task(dir, { base, allowed: 'a.txt', check: 'true' });
  assert.equal(stop(wt).out, null);
  assert.equal(fs.existsSync(stateDir(wt)), false);
  task(wt, { base, allowed: 'a.txt', check: 'false' });
  assert.equal(stop(wt).out.decision, 'block');
  assert.equal(stop(dir).out, null);
  assert.equal(gate(dir).status, 'passed');
  assert.equal(gate(wt).status, 'failed');
});


test('verify: usage errors exit 2', () => {
  assert.equal(verify().code, 2);
  assert.equal(verify('relative/path').code, 2);
  assert.equal(verify(path.join(os.tmpdir(), 'gate-does-not-exist')).code, 2);
});

test('verify: not passed, passed, HEAD moved, task edited, dirty tree', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: '**', check: 'true' });
  assert.equal(verify(dir).code, 1);
  assert.match(verify(dir).err, /have not passed on HEAD/);
  assert.equal(stop(dir).out, null);
  const ok = verify(dir);
  assert.equal(ok.code, 0);
  assert.equal(ok.out, `passed ${sh(dir, 'git rev-parse HEAD')}`);
  commitFile(dir, 'more.txt');
  assert.equal(verify(dir).code, 1);
  assert.equal(stop(dir).out, null);
  assert.equal(verify(dir).code, 0);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'unchecked\n');
  assert.match(verify(dir).err, /uncommitted changes/);
  sh(dir, 'git checkout a.txt');
  assert.equal(verify(dir).code, 0);
  task(dir, { base, allowed: '**', check: 'true # edited' });
  assert.equal(verify(dir).code, 1);
});

test('verify: a directory that is not a repository exits 1', () => {
  assert.equal(verify(os.tmpdir()).code, 1);
});

test('stop: an unreadable index is a gate failure, never passed', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: 'true' });
  const r = withBrokenIndex(dir, () => stop(dir));
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /could not inspect the repository: git (status|ls-files)/);
  assert.notEqual(gate(dir).status, 'passed');
});

test('verify: an unreadable index exits 1 even after a pass', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: 'true' });
  assert.equal(stop(dir).out, null);
  assert.equal(verify(dir).code, 0);
  const r = withBrokenIndex(dir, () => verify(dir));
  assert.equal(r.code, 1);
  assert.match(r.err, /could not inspect the repository: git status/);
});

test('a check that rewrites the task file is not passed', () => {
  const { dir, base } = mkRepo();
  const tf = path.join(gdir(dir), 'task');
  task(dir, { base, allowed: 'a.txt', check: `echo '# tampered' >> '${tf}'` });
  const r = stop(dir);
  // The task identity changed during the check: stale, nothing approved, nothing written to state/.
  assert.equal(r.out, null);
  assert.equal(fs.existsSync(stateDir(dir)), false);
  assert.equal(verify(dir).code, 1);
});

test('verify: unreadable task file fails closed (exit 1), absent file stays no task', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: '**', check: 'true' });
  const f = path.join(gdir(dir), 'task');
  fs.chmodSync(f, 0);
  try {
    const r = verify(dir);
    assert.equal(r.code, 1);
    assert.match(r.err, /could not read the task file/);
  } finally { fs.chmodSync(f, 0o644); }
});

// Injection: a `git` shim on PATH that answers `--git-path` with a path whose parent does not exist,
// so gateDir's realpath throws; every other git call is passed through to the real git.
test('verify: git-dir resolution failure fails closed (exit 1), stop still fails open', () => {
  const { dir } = mkRepo();
  const realGit = sh(dir, 'command -v git');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-shim-'));
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *--git-path*) echo /nonexistent-dir-xyz/a/lean-agents; exit 0;; esac\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const v = spawnSync('node', [GATE, 'verify', dir], { encoding: 'utf8', env });
  assert.equal(v.status, 1);
  assert.match(v.stderr, /verify failed/);
  const s = spawnSync('node', [GATE, 'stop'], { input: JSON.stringify({ cwd: dir }), encoding: 'utf8', env });
  assert.equal(s.status, 0);
});

test('done: retires the task, keeps state and logs; next stop is silent without running a check', () => {
  const { dir, base } = mkRepo();
  const marker = path.join(dir, '..', `gate-marker-${path.basename(dir)}`);
  task(dir, { base, allowed: '**', check: `touch ${marker}` });
  assert.equal(stop(dir).out, null);
  assert.equal(fs.existsSync(marker), true);
  fs.rmSync(marker);
  const r = spawnSync('node', [GATE, 'done', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /task retired: task\.done-/);
  const files = fs.readdirSync(gdir(dir));
  assert.equal(files.includes('task'), false);
  assert.equal(files.some((f) => f.startsWith('task.done-')), true);
  assert.equal(files.includes('state'), true);
  assert.equal(files.includes('gate-log.csv'), true);
  const s = stop(dir);
  assert.equal(s.code, 0);
  assert.equal(s.out, null);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(verify(dir).out, 'no task');
  const again = spawnSync('node', [GATE, 'done', dir], { encoding: 'utf8' });
  assert.equal(again.status, 0);
  assert.equal(spawnSync('node', [GATE, 'done'], { encoding: 'utf8' }).status, 2);
});

test('task file with check missing or empty is malformed: stop blocks, verify exits 1', () => {
  for (const fields of [{ base: 'HEAD', allowed: '**' }, { base: 'HEAD', allowed: '**', check: '' }]) {
    const { dir, base } = mkRepo();
    task(dir, { ...fields, base });
    const r = stop(dir);
    assert.equal(r.out.decision, 'block');
    assert.match(r.out.reason, /missing or empty "check:"/);
    assert.equal(fs.existsSync(stateDir(dir)), false);
    assert.equal(verify(dir).code, 1);
  }
});

test('done retires the approval (state is per activation): an identical task on the same SHA starts at attempt 0', () => {
  const { dir, base } = mkRepo();
  const fields = { base, allowed: '**', check: 'test -f never-there' };
  task(dir, { ...fields, check: 'true' });
  assert.equal(stop(dir).out, null);
  assert.equal(verify(dir).code, 0);
  assert.equal(spawnSync('node', [GATE, 'done', dir], { encoding: 'utf8' }).status, 0);
  task(dir, { ...fields, check: 'true' });
  assert.equal(verify(dir).code, 1);
  task(dir, fields);
  assert.equal(verify(dir).code, 1);
  const r = stop(dir);
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /attempt 1 of 2/);
  assert.equal(gate(dir).attempts, 1);
});

test('done: a failing rename exits 1 and a retry completes without a reusable approval', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: '**', check: 'true' });
  assert.equal(stop(dir).out, null);
  const gd = gdir(dir);
  fs.chmodSync(gd, 0o555); // the rename inside the folder now fails
  let r;
  try { r = spawnSync('node', [GATE, 'done', dir], { encoding: 'utf8' }); } finally { fs.chmodSync(gd, 0o755); }
  assert.equal(r.status, 1);
  // The retry completes.
  assert.equal(spawnSync('node', [GATE, 'done', dir], { encoding: 'utf8' }).status, 0);
  task(dir, { base, allowed: '**', check: 'true' });
  assert.equal(verify(dir).code, 1);
});

test('a stop that finishes after done + re-activation of an identical task does not approve', async () => {
  const { dir, base } = mkRepo();
  const fields = { base, allowed: '**', check: 'true' };
  task(dir, fields);
  const gd = gdir(dir);
  const res = await gateMod.stop({ cwd: dir }, {
    afterSnapshot: () => {
      assert.equal(gateMod.done(dir).code, 0);
      task(dir, fields); // identical content, same SHA, new activation
    },
  });
  assert.equal(res, null);
  assert.equal(fs.existsSync(stateDir(dir)), false);
  assert.equal(verify(dir).code, 1);
});

test('rewriting the task with identical content is a new activation', () => {
  const { dir, base } = mkRepo();
  const fields = { base, allowed: '**', check: 'true' };
  task(dir, fields);
  assert.equal(stop(dir).out, null);
  assert.equal(verify(dir).code, 0);
  task(dir, fields);
  assert.equal(verify(dir).code, 1);
});

test('a stale stop finishing after the new activation passed leaves the approval intact', async () => {
  const { dir, base } = mkRepo();
  const fields = { base, allowed: '**', check: 'true' };
  task(dir, fields);
  const res = await gateMod.stop({ cwd: dir }, {
    afterSnapshot: () => {
      assert.equal(gateMod.done(dir).code, 0);
      task(dir, fields);
      assert.equal(stop(dir).out, null); // new activation passes while the old check is still "running"
      assert.equal(verify(dir).code, 0);
    },
  });
  assert.equal(res, null);
  assert.equal(verify(dir).code, 0);
  assert.equal(gate(dir).status, 'passed');
  assert.match(fs.readFileSync(path.join(gdir(dir), 'gate-log.csv'), 'utf8'), /,stale,/);
});

test('a stop made stale after its last task read cannot overwrite the new activation approval', async () => {
  const { dir, base } = mkRepo();
  const fields = { base, allowed: '**', check: 'true' };
  task(dir, fields);
  const res = await gateMod.stop({ cwd: dir }, {
    beforeWrite: () => {
      assert.equal(gateMod.done(dir).code, 0);
      task(dir, fields); // identical content, new activation
      assert.equal(stop(dir).out, null);
      assert.equal(verify(dir).code, 0);
    },
  });
  assert.equal(res, null);
  assert.equal(verify(dir).code, 0);
  assert.equal(gate(dir).status, 'passed');
  assert.equal(fs.readdirSync(stateDir(dir)).length, 2); // the old activation wrote only its own file
});

const startGate = (arg) => { const r = spawnSync('node', [GATE, 'start', ...(arg === undefined ? [] : [arg])], { encoding: 'utf8' }); return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() }; };
const put = (dir, f, c = 'x\n') => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); };

test('allowed: a folder covers everything below it, with or without "/" or "./", and nothing beside it', () => {
  for (const allowed of ['src/web', 'src/web/', './src/web']) {
    const { dir, base } = mkRepo();
    commitFile(dir, 'src/web/js/app.js');
    task(dir, { base, allowed, check: 'true' });
    assert.equal(stop(dir).out, null, allowed);
    assert.equal(gate(dir).status, 'passed');
    commitFile(dir, 'src/website.js');
    const r = stop(dir);
    assert.match(r.out.reason, /src\/website\.js/);
    assert.doesNotMatch(r.out.reason, /app\.js/);
  }
});

test('allowed: "*" still stays within one segment', () => {
  const { dir, base } = mkRepo();
  commitFile(dir, 'src/a/b.js');
  task(dir, { base, allowed: 'src/*', check: 'true' });
  assert.match(stop(dir).out.reason, /src\/a\/b\.js/);
});

test('start: untracked files that were already there do not fail the close or verify', () => {
  const { dir, base } = mkRepo();
  put(dir, 'notes/brief.md');
  fs.symlinkSync('nowhere', path.join(dir, 'link'));
  task(dir, { base, allowed: 'b.txt', check: 'true' });
  const s = startGate(dir);
  assert.equal(s.code, 0, s.err);
  assert.match(s.out, /2 untracked file\(s\)/);
  put(dir, 'b.txt');
  sh(dir, 'git add b.txt && git commit -qm b');
  assert.equal(stop(dir).out, null);
  assert.equal(verify(dir).code, 0);
  put(dir, 'notes/brief.md', 'changed\n');
  assert.equal(verify(dir).code, 1);
});

test('start: an ignored file that changes, is staged or is committed is reported again; new ones too', () => {
  for (const act of ['echo y > old.txt', 'git add old.txt', 'git add old.txt && git commit -qm old', 'echo n > new.txt']) {
    const { dir, base } = mkRepo();
    put(dir, 'old.txt');
    task(dir, { base, allowed: 'a.txt', check: 'true' });
    assert.equal(startGate(dir).code, 0);
    sh(dir, act);
    assert.match(stop(dir).out.reason, act.includes('new') ? /new\.txt/ : /old\.txt/, act);
  }
});

test('start: an untracked file inside the allowed list is not excused', () => {
  const { dir, base } = mkRepo();
  put(dir, 'b.txt');
  task(dir, { base, allowed: 'b.txt', check: 'true' });
  const s = startGate(dir);
  assert.equal(s.code, 0);
  assert.match(s.out, /must be committed/);
  assert.match(stop(dir).out.reason, /Uncommitted work/);
});

test('start: the baseline belongs to one activation', () => {
  const { dir, base } = mkRepo();
  put(dir, 'old.txt');
  const fields = { base, allowed: 'a.txt', check: 'true' };
  task(dir, fields);
  assert.equal(startGate(dir).code, 0);
  gateMod.done(dir);
  task(dir, fields);
  assert.match(stop(dir).out.reason, /old\.txt/);
});

test('start: warns about entries that match nothing and about a check that fails before the task', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt docs/typo.md', check: 'echo no module named x; exit 2' });
  const s = startGate(dir);
  assert.equal(s.code, 0);
  assert.match(s.out, /match no file yet[^\n]*\ndocs\/typo\.md/);
  assert.match(s.out, /fails before the task \(exit 2\)/);
  assert.match(s.out, /no module named x/);
  assert.equal(fs.existsSync(stateDir(dir)), false); // spends no attempt, approves nothing
  assert.equal(verify(dir).code, 1);
});

test('start: fails closed on what would make the gate unusable', () => {
  assert.equal(startGate().code, 2);
  const { dir, base } = mkRepo();
  assert.match(startGate(dir).err, /no task file/);
  task(dir, { base, check: 'true' });
  assert.match(startGate(dir).err, /malformed/);
  task(dir, { base: 'deadbeef', allowed: 'a.txt', check: 'true' });
  assert.match(startGate(dir).err, /not a commit/);
  task(dir, { base, allowed: 'a.txt', check: 'echo z > made.txt' });
  assert.match(startGate(dir).err, /leaves changes[^\n]*\nmade\.txt/);
  fs.rmSync(path.join(dir, 'made.txt'));
  task(dir, { base, allowed: 'a.txt', check: 'true' });
  put(dir, 'a.txt', 'edited\n');
  assert.match(startGate(dir).err, /tracked files[^\n]*\na\.txt/);
});

test('start: a slow check is stopped and reported as unknown', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt', check: 'sleep 30', timeout: '1' });
  const s = startGate(dir);
  assert.equal(s.code, 0);
  assert.match(s.out, /still running after 1s/);
});

test('allowed: entries with wildcards keep their exact meaning', () => {
  for (const [allowed, file] of [['src/*/', 'src/a/b.js'], ['./src/*', 'src/a.js']]) {
    const { dir, base } = mkRepo();
    commitFile(dir, file);
    task(dir, { base, allowed, check: 'true' });
    assert.equal(stop(dir).out.decision, 'block', allowed);
  }
});

test('allowed: a folder covers names with a newline', () => {
  const { dir, base } = mkRepo();
  put(dir, 'src/a\nb.js');
  sh(dir, 'git add -A && git commit -qm nl');
  task(dir, { base, allowed: 'src', check: 'true' });
  assert.equal(stop(dir).out, null);
});

test('start: deleting a recorded file fails the close, the check and verify', () => {
  const setup = (check) => {
    const { dir, base } = mkRepo();
    put(dir, 'old.txt');
    task(dir, { base, allowed: 'a.txt', check });
    return dir;
  };
  let dir = setup('true');
  assert.equal(startGate(dir).code, 0);
  assert.equal(stop(dir).out, null);
  fs.rmSync(path.join(dir, 'old.txt'));
  assert.match(verify(dir).err, /old\.txt/);
  assert.match(stop(dir).out.reason, /changed or are gone[^\n]*\nold\.txt/);
  dir = setup('rm old.txt');
  assert.match(startGate(dir).err, /leaves changes[^\n]*\nold\.txt/);
  // The check deletes it only at the close, once start has recorded it.
  dir = setup('test ! -e .git/now || rm old.txt');
  assert.equal(startGate(dir).code, 0);
  fs.writeFileSync(path.join(dir, '.git', 'now'), '');
  assert.match(stop(dir).out.reason, /tree changed[^\n]*\nold\.txt/);
});

test('start: refuses a base with earlier out-of-scope commits and a check that commits', () => {
  const { dir, base } = mkRepo();
  commitFile(dir, 'early.txt');
  task(dir, { base, allowed: 'a.txt', check: 'true' });
  assert.match(startGate(dir).err, /later base[^\n]*\nearly\.txt/);
  task(dir, { base: 'HEAD', allowed: 'a.txt', check: 'git commit -q --allow-empty -m c' });
  assert.match(startGate(dir).err, /HEAD moved/);
});

test('start: a check that edits or stages an untracked file inside the allowed list is refused', () => {
  for (const check of ['echo z >> b.txt', 'git add b.txt']) {
    const { dir, base } = mkRepo();
    put(dir, 'b.txt');
    task(dir, { base, allowed: 'b.txt', check });
    assert.match(startGate(dir).err, /leaves changes[^\n]*\nb\.txt/, check);
  }
});

test('start: a nested repository is refused with its own reason', () => {
  const { dir, base } = mkRepo();
  sh(dir, 'git init -q sub && cd sub && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m s');
  task(dir, { base, allowed: 'a.txt', check: 'true' });
  assert.match(startGate(dir).err, /cannot be recorded[^\n]*\nsub\//);
});

test('start: a recorded file that a new ignore rule hides is still checked', () => {
  const { dir, base } = mkRepo();
  put(dir, 'old.txt');
  task(dir, { base, allowed: '.gitignore', check: 'true' });
  assert.equal(startGate(dir).code, 0);
  put(dir, '.gitignore', 'old.txt\n');
  sh(dir, 'git add .gitignore && git commit -qm ignore');
  assert.equal(stop(dir).out, null);
  put(dir, 'old.txt', 'changed\n');
  assert.match(verify(dir).err, /old\.txt/);
  assert.match(stop(dir).out.reason, /old\.txt/);
});

test('start: a recorded file whose folder became a file blocks the close', () => {
  const { dir, base } = mkRepo();
  put(dir, 'notes/brief.md');
  task(dir, { base, allowed: 'a.txt', check: 'true' });
  assert.equal(startGate(dir).code, 0);
  fs.rmSync(path.join(dir, 'notes'), { recursive: true });
  put(dir, 'notes');
  const r = stop(dir);
  assert.equal(r.err, '');
  assert.match(r.out.reason, /notes\/brief\.md/);
});

// A builder working in a linked worktree while the hook's cwd is the coordinator's folder.
function mkWorktree() {
  const { dir, base } = mkRepo();
  const wt = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-wt-'))), 'w t');
  sh(dir, `git worktree add -q "${wt}" -b side`);
  return { dir, base, wt };
}
function transcript(...records) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-tr-')), 'agent.jsonl');
  fs.writeFileSync(f, records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n');
  return f;
}
const prompt = (content) => ({ type: 'user', message: { role: 'user', content } });
const stopFrom = (cwd, file, extra = {}) => run('stop', { cwd, agent_type: 'lean-agents:builder', agent_transcript_path: file, ...extra });

test('gate-repo: the close is checked in the named worktree, not in the cwd', () => {
  const { dir, base, wt } = mkWorktree();
  task(wt, { base, allowed: 'src', check: 'true' });
  commitFile(wt, 'outside.txt');
  for (const content of [`gate-repo: ${wt}\nDo it.`, [{ type: 'text', text: `Contract: x\ngate-repo: ${wt}` }]]) {
    const r = stopFrom(dir, transcript(prompt(content)));
    if (content[0] === 'g') { assert.equal(r.out.decision, 'block'); assert.match(r.out.reason, /outside\.txt/); }
  }
  assert.equal(gate(wt).attempts, 2);
  assert.equal(fs.existsSync(gdir(dir)), false);
});

test('gate-repo: the named worktree wins over a task in the cwd', () => {
  const { dir, base, wt } = mkWorktree();
  task(dir, { base, allowed: 'a.txt', check: 'false' });
  task(wt, { base, allowed: 'src', check: 'true' });
  commitFile(wt, 'src/x.js');
  assert.equal(stopFrom(dir, transcript(prompt(`gate-repo: ${wt}`))).out, null);
  assert.equal(gate(wt).status, 'passed');
  assert.equal(fs.existsSync(stateDir(dir)), false);
});

test('gate-repo: only the dispatch prompt counts; without the line, or without a readable transcript, the cwd is used', () => {
  const { dir, base, wt } = mkWorktree();
  task(dir, { base, allowed: 'a.txt', check: 'false' });
  const later = transcript(prompt('Do it.'), prompt(`gate-repo: ${wt}`));
  for (const f of [later, transcript('not json'), path.join(dir, 'missing.jsonl'), undefined]) {
    task(dir, { base, allowed: 'a.txt', check: 'false' });
    assert.match(stopFrom(dir, f).out.reason, /Check failed/);
  }
});

test('gate-repo: a path that is not a repository blocks once, then lets the builder close', () => {
  const { dir } = mkRepo();
  for (const bad of ['/no/such/repo', 'relative/path', os.tmpdir()]) {
    const f = transcript(prompt(`gate-repo: ${bad}`));
    assert.match(stopFrom(dir, f).out.reason, /gate-repo/);
    const again = stopFrom(dir, f, { stop_hook_active: true });
    assert.equal(again.out, null);
    assert.match(again.err, /gate-repo/);
  }
});

test('start: prints the gate-repo line for the dispatch prompt', () => {
  const { base, wt } = mkWorktree();
  task(wt, { base, allowed: 'a.txt', check: 'true' });
  const r = spawnSync('node', [GATE, 'start', wt], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.split('\n').includes(`gate-repo: ${wt}`));
  assert.match(r.stdout, /\nready\n$/);
});

test('gate-repo: a dispatch prompt over 1 MiB is still read', () => {
  const { dir, base, wt } = mkWorktree();
  task(wt, { base, allowed: 'src', check: 'false' });
  const f = transcript({ type: 'summary' }, prompt(`gate-repo: ${wt}\n${'x'.repeat(3 * 1024 * 1024)}`), prompt('later'));
  assert.match(stopFrom(dir, f).out.reason, /Check failed/);
});

test('allowed: commas separate entries as spaces do', () => {
  for (const allowed of ['src, docs/*.md, b.txt', 'src,docs/*.md,b.txt', 'src docs/*.md , b.txt,']) {
    const { dir, base } = mkRepo();
    task(dir, { base, allowed, check: 'true' });
    for (const f of ['src/x.js', 'docs/a.md', 'b.txt']) commitFile(dir, f);
    assert.equal(stop(dir).out, null, allowed);
    commitFile(dir, 'other.txt');
    assert.match(stop(dir).out.reason, /other\.txt/);
  }
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: ' , ', check: 'true' });
  assert.equal(spawnSync('node', [GATE, 'start', dir]).status, 1);
});
