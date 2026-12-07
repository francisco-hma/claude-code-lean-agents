# F2 · one model per role for Claude Code

[Español](README.es.md)

F2 is a small set of rules for agentic development with Claude Code and Codex. Each kind of work runs on the cheapest model that does it well, every delegated task carries a written contract, and every change is reviewed by an agent that did not build it.

It adds no new infrastructure: it reuses Claude Code's agents and settings, [Superpowers](https://github.com/obra/superpowers)' subagent-driven development and the [Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc).

## The idea

| Work | Who does it | Why |
|---|---|---|
| Architecture, plans, contracts, hard calls | Opus coordinates | Mistakes here are the expensive ones |
| Executing an approved plan | Sonnet coordinates | Same quality on well-specified work, at lower cost |
| Finding things | `explorer` on Haiku, read-only | Search is cheap work; keep it out of the expensive context |
| Building | `builder` on Sonnet, from a contract | Delicacy goes into the contract and the review, not into a bigger builder |
| Rescue | Opus, after BLOCKED or two failures | Pay for the strongest model only when it is needed |
| Review | Codex, against the contract and the diff | Independent eyes, and it runs on a separate quota |

Review depth scales with risk: routine work is reviewed once per batch, critical work once per task with Codex's strongest model, and irreversible steps (freezing a model or protocol, opening a sealed test set) get Codex plus an Opus reviewer.

The skill in [`skills/f2-architecture/SKILL.md`](skills/f2-architecture/SKILL.md) holds the full rules: the two coordination modes, roles, context layers, the contract, the closing report, the review policy and cache hygiene.

## What is in the plugin

- **Skill `f2-architecture`:** the rules, loaded when Claude coordinates subagent work.
- **Agent `explorer`:** Haiku, read-only tools, short handoffs with `path:line`.
- **Agent `builder`:** Sonnet, implements one contract, cannot spawn agents, stops with BLOCKED after two failures.
- **Template [`agents-md-template.md`](skills/f2-architecture/references/agents-md-template.md):** shared rules for Claude Code and Codex, to copy to `~/.codex/AGENTS.md`.

## Install

```
/plugin marketplace add francisco-hma/claude-code-f2
/plugin install f2@claude-code-f2
```

Then:

1. Copy the template to `~/.codex/AGENTS.md` and add `@~/.codex/AGENTS.md` to `~/.claude/CLAUDE.md`, so both agents share one set of rules.
2. Install Superpowers and the Codex plugin, and allow the review command: `Bash(node *codex-companion.mjs adversarial-review *)`.
3. In each project, keep an `AGENTS.md` with the project's commands, rules and an index of its docs, and a `CLAUDE.md` that only contains `@AGENTS.md`.

To make the cheap explorer replace Claude Code's built-in one, copy `agents/explorer.md` to `~/.claude/agents/Explore.md` and rename it `Explore`: a user agent with that name overrides the built-in.

## Measuring it

Measure in real work, not synthetic benchmarks: compare the quota spent per completed task before and after, and check that builds went to the builder and reviews to Codex. Most of the savings come from moving building and coordination of approved plans from Opus to Sonnet and moving review to Codex; exploration on Haiku is a smaller gain.

## License

MIT
