# Example contract

An illustrative contract in the format the `lean-agents` skill defines. The project, paths and SHA are made up. The coordinator writes it and passes the builder only its path.

---

**Task:** add a `--json` flag to `todo list`

**Goal.** `todo list --json` prints the task list as a JSON array, so other tools can read it. Without the flag the output stays exactly as it is now.

**Out of scope.**
- Any other command (`add`, `done`, `remove`).
- Changing the text output's format.
- New dependencies.

**Invariants.**
- `todo list` without `--json` prints byte-for-byte the same as before.
- The storage file format (`~/.todo.json`) does not change.
- All existing tests keep passing.

**Base SHA.** `3f9c2e1`

**Allowed files.**
- `todo/cli.py`
- `tests/test_cli.py`

**Acceptance criteria.**

| # | Criterion | Test command |
|---|---|---|
| 1 | `todo list --json` prints a JSON array of objects with `id`, `title` and `done` | `pytest -q tests/test_cli.py -k json_output` |
| 2 | With no tasks it prints `[]` | `pytest -q tests/test_cli.py -k json_empty` |
| 3 | Without `--json` the output is unchanged | `pytest -q tests/test_cli.py -k text_output_unchanged` |
| 4 | The whole suite and the linter pass | `pytest -q && ruff check .` |

**Inputs (read these).**
- `todo/cli.py`: the `list` command and its argument parser.
- `tests/test_cli.py`: the existing tests, to follow their style.

**Do not load.**
- `docs/`: nothing there is needed.
- `todo/storage.py`: use its public `load_tasks()` without reading the rest.

**Task file.** The coordinator also writes this to the git dir, at `$(git rev-parse --git-path lean-agents/task)`, so the mechanical gate can enforce the base, the allowed files and the check:

```
base: 3f9c2e1
allowed: todo/cli.py tests/test_cli.py
check: pytest -q && ruff check .
timeout: 600
```

Then it runs `node "<plugin>/scripts/gate.mjs" start /abs/repo` and, once it prints `ready`, dispatches the builder with the `gate-repo: /abs/repo` line it printed.

**What to return.** The closing report from the shared rules: status, final SHA, the test command with the output that proves it, files touched and doubts. If something above is ambiguous, return NEEDS_CONTEXT instead of guessing. After two failures on the same criterion, return BLOCKED with the error and the diff.
