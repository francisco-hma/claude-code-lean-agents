# Changelog

## 0.2.0 · 2026-12-07

Mechanical gate.

- `scripts/gate.mjs` and `hooks/hooks.json`: a builder cannot close a task whose allowed-files scope, commit state or check command fail, and the Codex review command is denied until those checks have passed on the current HEAD.
- Opt-in per task through `.lean-agents/task`; without it nothing changes. Two failed closes mark the task `blocked` in `.lean-agents/gate.json` for rescue.
- The first failed close is blocked; the second lets the builder stop with `blocked` for rescue; an internal gate error fails open. Approval is read from `.lean-agents/gate.json` (`status: passed` on the reported SHA), never inferred from the builder stopping.
- Hardening: refuses a `.lean-agents/task` tracked by git; checks both sides of renames; runs the check only after scope and tree pass, and fails if the check changes the tree or moves HEAD; clamps the timeout to 840 s and kills the check's whole process group; caps the block reason at 8 KB; reads the review target from `--cwd`, `--cwd=` and `-C` like the companion does.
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
