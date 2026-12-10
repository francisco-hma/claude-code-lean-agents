# The mechanical gate

[Español](gate.es.md) · [Back to the README](../README.md)

The gate is a set of checks that do not depend on the model. When a task opts in, a hook refuses to let the builder close until its changes stay inside the allowed files, everything is committed and the project's own check command passes. It reuses the check command the project already has and adds no new tools. It is implemented in `scripts/gate.mjs`, registered on `SubagentStop` by `hooks/hooks.json`, and tested by `tests/gate.test.mjs`.

## Requirements

The gate runs the check command through a POSIX shell and kills its process group on timeout, so it needs macOS or Linux. Windows is not supported.

## The task file

The coordinator opts a task in by writing a task file into the repository's git dir, never into the working tree: `$(git rev-parse --git-path lean-agents/task)`. In a worktree that is the worktree's own git dir, so parallel worktrees stay separate, and a cloned repository cannot supply one. Without the file nothing changes.

```
base: 3f9c2e1
allowed: todo/cli.py tests/test_cli.py
check: pytest -q && ruff check .
timeout: 600
```

- `base`, `allowed` and `check` are required. A task file with `check` missing or empty is malformed: `stop` blocks and `verify` exits 1.
- `allowed` takes paths or globs separated by spaces or commas (`*` within a segment, `**` across segments). For a name that contains a space or a comma, write `?` in its place. An entry without wildcards also covers everything below it: the folder `src/web` is the same as `src/web/**`.
- `timeout` is optional, in seconds, default 600.

The gate keeps its state (one file per activation, `state/<activation>.json`), the check's log and a CSV log in the same folder.

## Start

After writing the task file, and before dispatching the builder, the coordinator runs `node "<plugin>/scripts/gate.mjs" start /abs/repo`. It looks for mistakes in the task itself, so the builder's two closes are not spent on them. It spends no attempt and approves nothing.

- It records the untracked files already in the tree, outside the allowed list. The gate ignores them while they stay untracked and unchanged; if one changes, is deleted, staged or committed, it counts again. An untracked file inside the allowed list is never ignored: it has to be committed.
- It warns about `allowed` entries that match no file yet: either the task creates them or the path is wrong.
- It tries the check for up to 100 s (or `timeout`, if shorter) and shows the result. A failure is only a warning, because the task may add the missing tests, but an import error usually means the wrong environment.
- Exit 0 and `ready`: the builder can be dispatched, once the warnings have been read.
- Exit 1: no task file or a malformed one, a `base` that is not a commit or already has out-of-scope commits after it, uncommitted changes to tracked files, an untracked entry that cannot be recorded (a nested repository), a check that commits or leaves changes in the tree, or a failed git query.
- Exit 2: a bad path.

Editing the task file creates a new activation, so run `start` again afterwards. Without `start` the gate still works, but it ignores no untracked file.

## Parallel builders and worktrees

When a builder closes, Claude Code tells the gate which folder the session is in, not which worktree the builder worked in. So the dispatch prompt names it, on a line of its own:

```
gate-repo: /abs/path/of/the/worktree
```

`start` prints this line, ready to copy. For each parallel builder the coordinator:

1. Creates the worktree: `git worktree add ../repo-task -b task`.
2. Writes the task file in that worktree and runs `start` on it.
3. Dispatches the builder with the `gate-repo:` line and the order to work only in that folder.

- Do not use `isolation: "worktree"` with the gate. Claude Code creates that worktree at dispatch, so it has no task file and the close is not checked.
- Only the dispatch prompt counts: a line in a later message or in the builder's output is ignored.
- Without the line the gate uses the session's folder, as before.
- If the path is not inside a repository, the close is blocked once with the reason and then let through. Nothing is recorded as `passed`, so `verify` on the real worktree still exits 1.

## What a close checks

When a builder closes, the gate first records HEAD, then checks against that commit, in order:

1. Scope: the changes from the base to that commit, plus untracked files (except the ones `start` recorded), stay inside the allowed files. Renames count both source and destination.
2. Everything is committed (clean tree).
3. The check command, which runs only if the first two pass. It must exit 0 and finish within `timeout`, clamped to 1-840 s; on timeout the check's whole process group is killed, descendants included.

The gate writes `passed` for that commit only if HEAD, the task file and a clean tree still match the recorded commit when the check ends. A failed git query (status, ls-files, diff, rev-parse) is a gate failure, never a clean tree. The log keeps at most the last 64 KB of the check output, and the whole block reason stays within 8 KB.

## First failure, second failure and rescue

- The first failed close is blocked: the reasons go back to the builder, which fixes them and closes again.
- The second failure lets the builder stop and writes `status: blocked` in the state file of the current activation. The coordinator treats that as BLOCKED and dispatches the rescue as the `builder` agent with `model: opus`, so the rescue closes through the same gate and records `passed` itself.
- An internal gate error fails open: the builder may stop, with a note on stderr.

## Approval

Approval is read from the gate state, never inferred from the builder stopping. The coordinator confirms `status: passed` in the state file of the current activation (`state/<activation>.json` in the gate folder of the git dir) on the SHA the builder reported.

## Verify

Before the Codex review the coordinator runs `node "<plugin>/scripts/gate.mjs" verify /abs/repo`. It is a plain command, not a hook: nothing forces the order, and the review only spends quota, so it is not a security boundary.

- Exit 0 and `passed <sha>`: the current activation's state file says `passed` on the current HEAD for this task file and the tree is verifiably clean (a failed git query counts as not clean).
- Exit 0 and `no task`: the task file is confirmed absent.
- Exit 1 with a one-line reason: any other failure (unreadable task file, git-dir resolution error, unexpected exception) or an unmet check. `verify` fails closed.
- Exit 2: a bad path.

## Done

When the task ends (the last review passed, or it was cancelled), and before reusing the worktree, the coordinator runs `node "<plugin>/scripts/gate.mjs" done /abs/repo`. It renames the active task file to `task.done-<timestamp>` in the same folder; logs, CSV and state stay. With no task it exits 0. Without `done`, the next task in that worktree would inherit this task's file and approval state. An identical contract re-dispatched on the same SHA is a new activation, so it starts with no approval and zero attempts, and the next task in that worktree starts ungated.

## Activations and state

Each activation of a task file has its own identity: the sha256 of its content plus its inode, mtime and ctime. State is one file per activation, `state/<activation>.json`, written through a temp file and a rename. `stop` reads and writes only its own activation's file and `verify` reads only the current one, so a `stop` that finishes late (after the task was cancelled and re-dispatched, even identical, same SHA, even right before its write) can never touch the live approval of the new activation. A `stop` found stale at its last check logs a `stale` line in the CSV and does not block.

## Fail-open and fail-closed

- `stop` fails open: an internal gate error lets the builder stop, with a note on stderr.
- `verify` fails closed: it prints `no task` (exit 0) only when the task file is confirmed absent, and any other error exits 1.

## Logs

Beside the task file, in the same folder:

- `state/<activation>.json`: the approval state, one file per activation.
- `baseline/<activation>.json`: the untracked files `start` recorded, with their fingerprints.
- `start-check.log`: the output of the check `start` tried.
- `last-check.log`: the output of the last check run; the block reason points to it when it truncates.
- `gate-log.csv`: one line per close, with the columns `timestamp,task_hash,attempt,status,head,check_seconds`; a stale `stop` adds a `stale` line.

## Limits

- The gate is opt-in per task and only as good as the project's own check command: if the check is weak, passing it proves little.
- Its task file lives in the git directory, so a cloned repository cannot supply one; anyone with write access to the local filesystem is outside its threat model.
- It assumes one coordinator per worktree that runs `verify`, `done` and the next dispatch one after another. Retiring and re-dispatching a task while a `verify` or a builder's close is still running in the same worktree is not supported.
- Nothing stops a coordinator from launching the Codex review without running `verify` first.
- It needs a POSIX shell (macOS or Linux); Windows is not supported.
