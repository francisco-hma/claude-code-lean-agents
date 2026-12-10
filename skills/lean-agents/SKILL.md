---
name: lean-agents
description: Use when coordinating multi-step development with subagents in Claude Code — choosing which model coordinates, builds, explores or reviews, writing a task contract, dispatching builders, or deciding how much independent review (Codex or Claude) a change needs. Also use when setting up AGENTS.md shared between Claude Code and Codex.
---

# Lean agents: lightweight contracts, one model per role

Lean agents is a way to split agentic development so that each kind of work runs on the cheapest model that does it well, and every change is reviewed by someone who did not build it. It reuses what Claude Code and Superpowers already provide; it adds rules, not infrastructure.

## Two coordination modes, same infrastructure

- **Opus coordinates** architecture, plans, contracts and hard decisions.
- **Sonnet coordinates** the execution of plans that are already approved.
  - Pick the model when the session starts, never midway: switching models mid-conversation throws away the prompt cache.
  - For an architecture decision, an ambiguous contract or a rescue, Sonnet consults Opus through a subagent (`model: "opus"`) with a bounded brief: the question, the options, paths and excerpts. Never the conversation history.

## Roles

| Role | Model | When |
|---|---|---|
| `explorer` | Haiku, read-only | Only when you do not know where something is and finding it takes several searches or reads. If you know the file, read the range yourself |
| `builder` | Sonnet | Every delegated implementation, even delicate ones. The delicacy goes into the contract and the review, not into building with Opus. In Superpowers' subagent-driven development it is the implementer. Parallel builders each get a worktree that the coordinator creates (`git worktree add`), not `isolation: "worktree"`: see the gate below |
| Rescue | Opus | After a BLOCKED report or two failures on the same criterion: the `builder` agent dispatched with `model: opus` gets the contract, the diff and the error, not the trajectory, and closes through the same gate. Opus builds only here |
| Top-tier model | — | Only when the person asks for it |

## Context in layers: load only what is needed

1. **Global:** the shared rules (`~/.codex/AGENTS.md`, imported from `~/.claude/CLAUDE.md`). Template in `references/agents-md-template.md`.
2. **Project:** the repository's `AGENTS.md` (with `CLAUDE.md` containing just `@AGENTS.md`), including an index of `docs/` that says what to read and when.
3. **Task:** the contract or brief.
4. **References, on demand:** search before reading, read by ranges, cite `path:line`. Never resend whole plans, research or histories; cite them by path and section.

Capabilities follow the same rule: rarely used skills are set to name-only (`skillOverrides`), plugins are enabled per project, MCP tools stay deferred.

## The contract of every delegated task

Goal · Out of scope · Invariants (what must not change) · Base SHA · Allowed files · Acceptance criteria, each with its test command · Inputs (what to read) and Do not load (what not to read) · What to return.

In Superpowers' subagent-driven development the task brief is the contract; the dispatcher fills in what it lacks.

## Closing report

- **Status:** DONE, BLOCKED or NEEDS_CONTEXT.
- **Final SHA.**
- **Proof:** the command run and the output that shows it. Never claim something works without it.
- **Files touched.**
- **Doubts.**

Two failures on the same criterion: stop and return BLOCKED with the error and the diff.

## Mechanical gate (opt-in per task)

When dispatching a builder, the coordinator writes the task file into the repository's git dir, never into the working tree (in a worktree, that worktree's own git dir, so parallel worktrees stay separate). It holds the contract's base SHA, its allowed files and the project's existing check command; reuse that command, do not invent new checks:

```
mkdir -p "$(git rev-parse --git-path lean-agents)" && cat > "$(git rev-parse --git-path lean-agents/task)" <<'EOF'
base: 3f9c2e1
allowed: todo/cli.py tests/test_cli.py
check: pytest -q && ruff check .
timeout: 600
EOF
```

`check` is required: a task file with `check` missing or empty is malformed (`stop` blocks, `verify` exits 1). `timeout` is optional (seconds, default 600). `allowed` takes paths or globs separated by spaces or commas (`*` within a segment, `**` across segments); a folder covers everything below it. The gate keeps its state (one file per activation, `state/<activation>.json`), the check's log and a CSV log in the same folder.

- After writing the task file and before dispatching, run `node "<plugin>/scripts/gate.mjs" start /abs/repo` and read its warnings. It records the untracked files already there so the builder is not blamed for them, warns about `allowed` entries that match nothing (a wrong path, unless the task creates them) and tries the check, so a wrong environment shows up before the builder starts. Exit 1 means the task cannot work as written: fix it and run `start` again. Do not dispatch before it prints `ready`.
- Copy the `gate-repo: <absolute path>` line that `start` prints into the builder's dispatch prompt, on its own line, and tell the builder to work only there. Without it the close is checked in the session's folder, so a builder in another worktree would not be checked. A worktree made by `isolation: "worktree"` has no task file, so do not use it with the gate.
- List in `allowed` every file the task has to touch, including generated files and the tests named in `check`.
- The first failed close is blocked: the reasons go back to the builder, which fixes them and closes again.
- The second failure lets the builder stop and writes `status: blocked` in the state file of the current activation; the coordinator treats that as BLOCKED and dispatches the rescue as the `builder` agent with `model: opus`, so the rescue closes through the same gate and records `passed` itself.
- An internal gate error fails open: the builder may stop, with a note on stderr.
- Approval is read from the gate state, never inferred from the builder stopping: the coordinator confirms `status: passed` in the state file of the current activation on the SHA the builder reported.
- The gate first records HEAD, then checks against that commit, in order: scope (changes from the base to that commit, plus untracked files except the ones `start` recorded, stay inside the allowed files; renames count both source and destination), everything committed, and then the check command, which runs only if the first two pass. The check must exit 0 and finish within `timeout` (clamped to 1-840 s; descendants are killed with it). The gate writes `passed` for that commit only if HEAD, the task file and a clean tree still match it afterwards.
- Before the Codex review the coordinator runs `node "<plugin>/scripts/gate.mjs" verify /abs/repo`. It exits 0 and prints `passed <sha>` only if the current activation's state file says `passed` on the current HEAD for this task file and the tree is verifiably clean (a failed git query counts as not clean); with the task file confirmed absent it exits 0 with `no task`; any other failure (unreadable task file, git error, unexpected exception) or unmet check exits 1 with a one-line reason (2 for a relative or missing path). It is a plain command the coordinator runs, not a hook: nothing forces the order.
- Task lifecycle: after the last review passes, or when the task is cancelled, and before reusing the worktree, the coordinator runs `node "<plugin>/scripts/gate.mjs" done /abs/repo`. It renames the active task file to `task.done-<timestamp>` in the same folder (logs, CSV and state stay; an identical contract re-dispatched on the same SHA is a new activation, so it starts with no approval and zero attempts); with no task it exits 0. Without it the next task in that worktree would inherit this task's base, allowed files and check.
- Provenance: the task file lives in the git dir, which a clone or checkout cannot populate; a folder with the same name in the working tree is ignored. Anyone with write access to the local filesystem is outside the threat model.
- Without a task file the gate does nothing.

## Independent review: whoever reviews did not build

Codex replaces Superpowers' per-task and final reviewers and covers both spec compliance and code quality. Run its adversarial review against the contract and the diff, with the repository root as working directory so it reads the project's `AGENTS.md`:

```
node "<plugin>/scripts/gate.mjs" verify /absolute/path/to/repo && \
node <codex-plugin>/scripts/codex-companion.mjs adversarial-review --wait \
  --cwd /absolute/path/to/repo --base <BASE> --model <model> \
  "Contract: <path to brief or plan>. Review compliance (every requirement, nothing out of scope, nothing missing) and quality (defects, tests that really test, security, maintainability)."
```

The slash command `/codex:adversarial-review` cannot be invoked by the model, so the coordinator calls the companion script directly. Use the same absolute path for `verify` and `--cwd`; each continued line ends in a single backslash. If `verify` exits non-zero, do not launch the review. Pre-approve it with a permission rule such as `Bash(node *codex-companion.mjs adversarial-review *)`.

| Change | Review |
|---|---|
| **Routine** | One review per batch of tasks, with Codex's standard model and `--base` at the batch's BASE |
| **Critical** (security, data, money, production, migrations, architecture, gates) | One review per task with Codex's strongest model. The final branch review also uses it |
| **Irreversible** (freezing models or protocols, runs that open a sealed test set) | Codex's strongest model **and** an Opus reviewer. The only case with double review |
| Codex built it | Claude reviews (Opus if critical) |
| Codex unavailable or out of quota | Superpowers' reviewer. Never skip review |

A `needs-attention` verdict is fixed or escalated before closing. The reviewer reports only material findings, with `file:line` and a concrete recommendation, and never edits.

## Cache and context

- Do not switch models inside a conversation.
- Do not cut context by size. Start a new session or subagent only at an independent task boundary; subagent-driven development already does this per task.
- To wait, use `--wait` or a monitor; no subagent sits idle for more than ~4 minutes.
- Filter long outputs at the source (tail, grep, a token-filtering proxy) and save the full log to a file.

## What is effective and what is guidance

Effective (enforced by Claude Code): each agent's model, the explorer's read-only tools, the builder's inability to spawn agents. Also enforced, only when the gate's task file is present: allowed files, the first failed close blocked and the second handed to rescue (the gate fails open on internal errors). Guidance (followed by the model, with a mechanical check the coordinator runs): review only after the checks pass, via `gate.mjs verify`; no hook forces it. Guidance: the same three rules without a task file, waits, when to explore. Measure in real work, not synthetic benchmarks: compare quota usage per completed task before and after.
