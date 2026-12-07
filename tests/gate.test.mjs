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
const gate = (dir) => JSON.parse(fs.readFileSync(path.join(gdir(dir), 'gate.json'), 'utf8'));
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
  assert.ok(fs.existsSync(path.join(dir, '.git', 'lean-agents', 'gate.json')));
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
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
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
  assert.equal(fs.existsSync(path.join(gdir(wt), 'gate.json')), false);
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
  // The task identity changed during the check: stale, nothing approved, nothing written to gate.json.
  assert.equal(r.out, null);
  assert.equal(fs.existsSync(path.join(gdir(dir), 'gate.json')), false);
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
  assert.equal(files.includes('gate.json'), false);
  assert.equal(files.some((f) => /^gate\.done-.*\.json$/.test(f)), true);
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
    assert.equal(fs.existsSync(path.join(gdir(dir), 'gate.json')), false);
    assert.equal(verify(dir).code, 1);
  }
});

test('done retires the approval: an identical task on the same SHA starts at attempt 0', () => {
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

test('done interrupted after archiving gate.json: re-activating the same task has no approval', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: '**', check: 'true' });
  assert.equal(stop(dir).out, null);
  assert.equal(verify(dir).code, 0);
  // Simulate a `done` interrupted after archiving gate.json (task rename failed): task still present, approval gone.
  fs.renameSync(path.join(gdir(dir), 'gate.json'), path.join(gdir(dir), 'gate.done-x.json'));
  assert.equal(verify(dir).code, 1);
  // The task is re-dispatched identically: still no approval.
  const raw = fs.readFileSync(path.join(gdir(dir), 'task'), 'utf8');
  fs.rmSync(path.join(gdir(dir), 'task'));
  fs.writeFileSync(path.join(gdir(dir), 'task'), raw);
  assert.equal(verify(dir).code, 1);
});

test('done: a leftover gate.json without a task file is archived by a retry (exit 0)', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: '**', check: 'true' });
  assert.equal(stop(dir).out, null);
  fs.renameSync(path.join(gdir(dir), 'task'), path.join(gdir(dir), 'task.done-manual'));
  const r = spawnSync('node', [GATE, 'done', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  const files = fs.readdirSync(gdir(dir));
  assert.equal(files.includes('gate.json'), false);
  assert.equal(files.some((f) => /^gate\.done-.*\.json$/.test(f)), true);
});

test('done: a failing rename exits 1 and a retry completes without a reusable approval', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: '**', check: 'true' });
  assert.equal(stop(dir).out, null);
  const gd = gdir(dir);
  fs.chmodSync(gd, 0o555); // renames inside the folder now fail for both files
  let r;
  try { r = spawnSync('node', [GATE, 'done', dir], { encoding: 'utf8' }); } finally { fs.chmodSync(gd, 0o755); }
  assert.equal(r.status, 1);
  // The retry now completes both.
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
  assert.equal(fs.existsSync(path.join(gd, 'gate.json')), false);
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
