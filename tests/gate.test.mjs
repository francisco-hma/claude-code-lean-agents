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
const reviewCmd = (dir, extra = '') => ({ cwd: os.tmpdir(), tool_input: { command: `node /x/codex-companion.mjs adversarial-review --wait --cwd ${dir} ${extra}` } });
const verdict = (command, cwd = os.tmpdir()) => {
  const o = run('review', { cwd, tool_input: { command } }).out;
  return o ? o.hookSpecificOutput.permissionDecision : 'allow';
};

test('no task file: silent, no files created', () => {
  const { dir } = mkRepo();
  const r = stop(dir);
  assert.equal(r.code, 0);
  assert.equal(r.out, null);
  assert.equal(fs.existsSync(gdir(dir)), false);
  assert.equal(run('review', reviewCmd(dir)).out, null);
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
  task(dir, { base, allowed: 'src/*.js' });
  commitFile(dir, 'src/ok.js');
  commitFile(dir, 'src/deep/no.js');
  const r = stop(dir);
  assert.equal(r.out.decision, 'block');
  assert.match(r.out.reason, /src\/deep\/no\.js/);
  assert.doesNotMatch(r.out.reason, /src\/ok\.js/);
});

test('untracked out-of-scope file is a violation', () => {
  const { dir, base } = mkRepo();
  task(dir, { base, allowed: 'a.txt' });
  fs.writeFileSync(path.join(dir, 'stray.txt'), 's');
  const r = stop(dir);
  assert.match(r.out.reason, /stray\.txt/);
  assert.doesNotMatch(r.out.reason, /lean-agents\/task/);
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
  assert.equal(run('review', reviewCmd(dir)).out, null);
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
  task(d2.dir, { base: d2.base, allowed: 'a.txt' });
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

test('review: target parsing follows the companion, with two repos in different states', () => {
  const a = mkRepo(); // task, not passed -> deny
  task(a.dir, { base: a.base, allowed: 'a.txt' });
  const b = mkRepo(); // task, passed -> allow
  task(b.dir, { base: b.base, allowed: 'a.txt', check: 'true' });
  assert.equal(stop(b.dir).out, null);
  const cmd = (args) => `node /x/codex-companion.mjs adversarial-review ${args}`;
  // the documented multi-line invocation
  const documented = (repo) => `node /p/scripts/codex-companion.mjs adversarial-review --wait \\\n  --cwd ${repo} --base ${b.base} --model m \\\n  "Contract: /c.md. Review compliance and quality."`;
  assert.equal(verdict(documented(b.dir), a.dir), 'allow');
  assert.equal(verdict(documented(a.dir), b.dir), 'deny');
  assert.equal(verdict(cmd(`--cwd ${b.dir}`), a.dir), 'allow');
  assert.equal(verdict(cmd(`--cwd=${b.dir}`)), 'allow');
  assert.equal(verdict(cmd(`--cwd=${a.dir}`)), 'deny');
  assert.equal(verdict(cmd(`-C ${b.dir}`)), 'allow');
  assert.equal(verdict(cmd(`-C ${a.dir}`)), 'deny');
  assert.equal(verdict(cmd(`--wait --cwd "${b.dir}" --base x`)), 'allow');
  // -m takes a value, so it cannot swallow --cwd
  assert.equal(verdict(cmd(`-m gpt --cwd ${a.dir}`)), 'deny');
  assert.equal(verdict(cmd(`-m gpt --cwd ${b.dir}`)), 'allow');
  // options after the focus text count, and the last value wins
  assert.equal(verdict(cmd(`--wait "Contract: x" --cwd ${a.dir}`)), 'deny');
  assert.equal(verdict(cmd(`--cwd ${a.dir} "focus" --cwd ${b.dir}`)), 'allow');
  assert.equal(verdict(cmd(`--cwd ${b.dir} "focus" -C ${a.dir}`)), 'deny');
  // after -- everything is focus text
  assert.equal(verdict(cmd(`--cwd ${b.dir} -- --cwd ${a.dir}`)), 'allow');
  // a quoted focus text containing --cwd is one positional
  assert.equal(verdict(cmd(`--cwd ${b.dir} "see --cwd ${a.dir}"`)), 'allow');
  // a single argument is re-split like the companion does
  assert.equal(verdict(cmd(`"--wait --cwd ${a.dir}"`)), 'deny');
  // the plain review subcommand is gated too
  assert.equal(verdict(`node /x/codex-companion.mjs review --cwd ${a.dir}`), 'deny');
  // any review in a compound command is checked
  assert.equal(verdict(`${cmd(`--cwd ${b.dir}`)}; ${cmd(`--cwd ${a.dir}`)}`), 'deny');
  for (const op of [' && ', ' || ', ' | ', ' & ', '\n']) {
    assert.equal(verdict(`${cmd(`--cwd ${b.dir}`)}${op}${cmd(`--cwd ${a.dir}`)}`), 'deny', JSON.stringify(op));
    assert.equal(verdict(`${cmd(`--cwd ${b.dir}`)}${op}${cmd(`--cwd ${b.dir}`)}`), 'allow', JSON.stringify(op));
  }
});

test('review: no explicit literal absolute --cwd is denied', () => {
  const b = mkRepo();
  task(b.dir, { base: b.base, allowed: 'a.txt', check: 'true' });
  assert.equal(stop(b.dir).out, null);
  const cmd = (args) => `node /x/codex-companion.mjs adversarial-review ${args}`;
  for (const args of ['--wait', '--cwd $PWD', '--cwd "$PWD"', `--cwd ${b.dir}/\`echo\``, '--cwd ~/repo', `--cwd ./${path.basename(b.dir)}`, '--cwd']) {
    const o = run('review', { cwd: b.dir, tool_input: { command: cmd(args) } }).out;
    assert.equal(o && o.hookSpecificOutput.permissionDecision, 'deny', args);
    assert.match(o.hookSpecificOutput.permissionDecisionReason, /explicit absolute --cwd/);
  }
  assert.equal(verdict(`bash -c "node /x/codex-companion.mjs adversarial-review --cwd ${b.dir}"`, b.dir), 'deny');
  // a repository without a task file: no opinion once the target is explicit
  const plain = mkRepo();
  assert.equal(verdict(cmd(`--cwd ${plain.dir}`)), 'allow');
  // no task anywhere and no --cwd: zero behaviour change
  for (const args of ['--wait', '--cwd $PWD', '--cwd']) assert.equal(verdict(cmd(args), plain.dir), 'allow', args);
  assert.equal(verdict(`bash -c "node /x/codex-companion.mjs adversarial-review"`, plain.dir), 'allow');
  assert.equal(verdict(cmd('--wait'), os.tmpdir()), 'allow');
});

test('review: a dirty tree after passed is denied', () => {
  const b = mkRepo();
  task(b.dir, { base: b.base, allowed: 'a.txt', check: 'true' });
  assert.equal(stop(b.dir).out, null);
  assert.equal(run('review', reviewCmd(b.dir)).out, null);
  fs.writeFileSync(path.join(b.dir, 'a.txt'), 'unchecked\n');
  const o = run('review', reviewCmd(b.dir)).out;
  assert.equal(o.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(o.hookSpecificOutput.permissionDecisionReason, /uncommitted changes/);
});

test('review: expansions the hook cannot see are denied only when the target repo has a task', () => {
  const b = mkRepo();
  task(b.dir, { base: b.base, allowed: 'a.txt', check: 'true' });
  assert.equal(stop(b.dir).out, null);
  const plain = mkRepo();
  const cmd = (args) => `node /x/codex-companion.mjs adversarial-review ${args}`;
  for (const extra of ['$EXTRA', '`echo x`', '*.md', 'a?b', '[ab]']) {
    assert.equal(verdict(cmd(`--cwd ${b.dir} ${extra}`)), 'deny', extra);
    assert.equal(verdict(cmd(`--cwd ${plain.dir} ${extra}`)), 'allow', extra);
  }
  // quoted or escaped characters are text: allowed with a passed state
  assert.equal(verdict(cmd(`--cwd ${b.dir} "costs $5 for *"`)), 'allow');
  assert.equal(verdict(cmd(`--cwd ${b.dir} 'a $b' \\$c`)), 'allow');
  assert.equal(verdict(cmd(`--cwd ${b.dir} --wait`)), 'allow');
});

test('review: shell metacharacters, bad --cwd and unreadable forms fail closed', () => {
  const b = mkRepo();
  task(b.dir, { base: b.base, allowed: 'a.txt', check: 'true' });
  assert.equal(stop(b.dir).out, null);
  const plain = mkRepo();
  const cmd = (args) => `node /x/codex-companion.mjs adversarial-review ${args}`;
  // (a) metacharacters: not a literal cwd, so rule 2 applies to the hook's repository
  for (const c of [cmd(`--cwd '${plain.dir}/{a,b}'`), cmd(`--cwd $(echo ${plain.dir})`), cmd(`--cwd '${plain.dir};x'`)]) {
    assert.equal(verdict(c, b.dir), 'deny', c);
    assert.equal(verdict(c, plain.dir), 'allow', c);
  }
  // metacharacters around a literal cwd still parse cleanly
  assert.equal(verdict(`(${cmd(`--cwd ${plain.dir}`)})`, b.dir), 'allow');
  assert.equal(verdict(cmd(`--cwd ${b.dir} > /dev/null`), plain.dir), 'allow');
  // (b) a literal absolute --cwd that is missing or not a repository
  assert.equal(verdict(cmd(`--cwd ${plain.dir}/nope`), plain.dir), 'deny');
  assert.equal(verdict(cmd(`--cwd ${os.tmpdir()}`), plain.dir), 'deny');
  // (c) hidden spellings of the companion or the subcommand
  for (const c of ['node /x/codex-comp""anion.mjs adversarial-review', 'node /x/codex-companion.mjs adversarial-rev\\iew', 'sh -c "node /x/codex-companion.mjs adv\\"ersarial-review"', 'node /x/codex-companion.mjs $SUB review']) {
    assert.equal(verdict(c, b.dir), 'deny', c);
    assert.equal(verdict(c, plain.dir), 'allow', c);
  }
});
