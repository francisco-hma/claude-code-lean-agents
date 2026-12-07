# Shared rules · Claude Code and Codex

Single source for both agents: Codex reads this file automatically from `~/.codex/AGENTS.md`, and `~/.claude/CLAUDE.md` imports it with `@~/.codex/AGENTS.md`. Adapt the language line to yours.

## Context in layers: load only what is needed

1. **Global:** this file.
2. **Project:** the repository's CLAUDE.md or AGENTS.md, if any.
3. **Task:** the contract or brief.
4. **References, on demand:**
   - Search before reading and read by ranges.
   - Cite `path:line`.
   - Do not resend whole research, plans or histories: cite them by path and section.
   - Decisions already made are cited from their document (spec, plan, ADR), not repeated.

## Contract of every delegated task

Goal · Out of scope · Invariants (what must not change) · Base SHA · Allowed files · Acceptance criteria with their test command · Inputs (what to read) and Do not load (what not to read) · What to return.

In Superpowers' subagent-driven development the task brief is the contract. The dispatcher fills in what it lacks.

## Closing report

- **Status:** DONE, BLOCKED or NEEDS_CONTEXT.
- **Final SHA.**
- **Proof:** the command run and the output that shows it. Never say something works without that output.
- **Files touched.**
- **Doubts.**

If you fail twice on the same criterion, stop and return BLOCKED with the error and the diff.

## Review: whoever reviews did not build

- Review against the contract and the diff, never against the builder's conversation.
- **Compliance:** every criterion met; nothing out of scope; nothing missing.
- **Quality:** defects, tests that really test, security and maintainability.
- Report only material findings, with `file:line` and a concrete recommendation.
- The reviewer does not edit.
