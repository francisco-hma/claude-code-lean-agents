# Changelog

## Unreleased

The gate no longer blames the builder for mistakes in the task.

- A folder in `allowed` covers everything below it (`src/web` equals `src/web/**`). Before, it matched nothing inside.
- New `node scripts/gate.mjs start <absolute repo>`, run after writing the task file and before dispatching: records the untracked files already there, which the gate ignores while unchanged; warns about `allowed` entries that match nothing; tries the check for up to 100 s. Exit 1 if the task cannot work as written. Optional: without it, no untracked file is ignored.
- `allowed` accepts commas as well as spaces between entries. Before, `a.js, b.js` did not match `a.js`. A name that contains a comma is now written with `?`.
- Parallel builders: a close is now checked in the worktree named by a `gate-repo: <absolute path>` line in the builder's dispatch prompt. Before, the gate looked only at the session's folder, so a builder working in another worktree closed without any check. `start` prints the line to copy.

## 0.2.0 · 2026-12-07

Mechanical gate.

- `scripts/gate.mjs` and `hooks/hooks.json`: a builder cannot close a task whose allowed-files scope, commit state or check command fail, and `node scripts/gate.mjs verify <absolute repo>` is a plain command the coordinator runs before the Codex review: exit 0 only if the checks passed on the current HEAD with a clean tree (`no task` also exits 0), exit 1 otherwise, exit 2 on a bad path. It is not a hook: nothing forces the order.
- `verify` fails closed: `no task` (exit 0) only when the task file is confirmed absent; an unreadable task file, a git-dir resolution error or any unexpected exception exits 1. `stop` still fails open. New `node scripts/gate.mjs done <absolute repo>` retires the active task file (renamed to `task.done-<timestamp>`, logs, CSV and state kept; a re-dispatched identical contract is a new activation with no approval and zero attempts; no task exits 0); the coordinator runs it after the last review or on cancellation, before reusing the worktree.
- Each activation of a task file has its own identity (sha256 of content plus inode, mtime and ctime). State is one file per activation (`state/<activation>.json`, written via temp file + rename): `stop` reads and writes only its own activation's file and `verify` reads only the current one, so a `stop` that finishes late (after the task was cancelled and re-dispatched, even identical, same SHA, even right before its write) can never touch the live approval of the new activation. A `stop` found stale at its last check logs a `stale` line in the CSV and does not block.
- Opt-in per task through a task file in the git dir (`git rev-parse --git-path lean-agents/task`), never the working tree, so a clone or checkout cannot supply one; state (`state/`), check log and CSV log live beside it, per worktree. Without it nothing changes. Two failed closes mark the task `blocked` in the activation's state file for rescue. `check` is required: a task file with `check` missing or empty is malformed (`stop` blocks, `verify` exits 1).
- The first failed close is blocked; the second lets the builder stop with `blocked` for rescue; an internal gate error fails open. Approval is read from the activation's state file (`status: passed` on the reported SHA), never inferred from the builder stopping. The rescue is dispatched as the builder on Opus, so it closes through the same gate.
- Hardening: records HEAD first and measures scope from the base to that commit; checks both sides of renames; runs the check only after scope and tree pass, and approves only if HEAD, the task file and a clean tree still match the recorded commit; clamps the timeout to 840 s and kills the check's whole process group; reads at most the last 64 KB of the check log and keeps the whole block reason within 8 KB. A failed git query (status, ls-files, diff, rev-parse) is a gate failure, never a clean tree, in both `stop` and `verify`.
- Docs: gate details moved to `docs/gate.md` and `docs/gate.es.md`; CI workflow running the gate tests on Linux and macOS; the gate needs a POSIX shell (Windows not supported).
- Tests in `tests/gate.test.mjs` (`node --test tests/gate.test.mjs`); no dependencies.

## 0.1.0 · 2026-12-07

First release.

- Skill `lean-agents`: two coordination modes, roles, context in layers, task contract, closing report, risk-based review policy with Codex, cache hygiene.
- Agent `explorer`: Haiku, read-only, short handoffs with `path:line`.
- Agent `builder`: Sonnet, implements one contract, cannot spawn agents.
- Template `agents-md-template.md`: shared rules for Claude Code and Codex.
- Examples: a filled-in contract and its closing report.
- README in English and Spanish: headline stat cards, before/after chart of spend by model, how it works (task life cycle, roles, review policy, context layers), quick start, configuration, daily use, enforced vs guidance, how to reproduce the measurement, FAQ and limitations.
- Benchmarks: first before/after comparison, its data and a per-task log template.
