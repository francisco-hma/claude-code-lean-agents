# F2 · one model per role for Claude Code

[Español](README.es.md)

<!-- AUTHOR CHECK: one line on what "F2" stands for. -->
**F2** stands for: _[AUTHOR CHECK]_.

F2 is a small set of rules for agentic development with Claude Code and Codex. Each kind of work runs on the cheapest model that does it well, every delegated task carries a written contract, and every change is reviewed by an agent that did not build it.

It adds no new infrastructure: it reuses Claude Code's agents and settings, [Superpowers](https://github.com/obra/superpowers)' subagent-driven development and the [Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc).

## Requirements

- [Claude Code](https://docs.claude.com/en/docs/claude-code/overview).
- [Superpowers](https://github.com/obra/superpowers), for subagent-driven development and as the fallback reviewer.
- The [Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc). It needs a ChatGPT account or an OpenAI API key, and each review spends Codex quota.
- Node 18.18 or later, to run the Codex review script.

**Without Codex** F2 still works: review falls back to Superpowers' reviewer, as the skill says. Review is never skipped.

## The idea

| Work | Who does it | Why |
|---|---|---|
| Architecture, plans, contracts, hard calls | Opus coordinates | Mistakes here are the expensive ones |
| Executing an approved plan | Sonnet coordinates | Designed for the same quality on well-specified work, at lower cost |
| Finding things | `explorer` on Haiku, read-only | Search is cheap work; keep it out of the expensive context |
| Building | `builder` on Sonnet, from a contract | Delicacy goes into the contract and the review, not into a bigger builder |
| Rescue | Opus, after BLOCKED or two failures | Pay for the strongest model only when it is needed |
| Review | Codex, against the contract and the diff | Independent eyes, and it runs on a separate quota |

```mermaid
flowchart LR
    C["Coordinator<br/>Opus or Sonnet"] -->|"where is it?"| E["explorer<br/>Haiku, read-only"]
    E -->|"handoff with path:line"| C
    C -->|"contract"| B["builder<br/>Sonnet"]
    B -->|"DONE + proof"| R["Codex review<br/>contract + diff"]
    R -->|"needs-attention"| B
    R -->|"approve"| C
    B -->|"BLOCKED or 2 failures"| X["Rescue<br/>Opus"]
    X --> R
```

Review depth scales with risk: routine work is reviewed once per batch, critical work once per task with Codex's strongest model, and irreversible steps (freezing a model or protocol, opening a sealed test set) get Codex plus an Opus reviewer.

The skill in [`skills/f2-architecture/SKILL.md`](skills/f2-architecture/SKILL.md) holds the full rules: the two coordination modes, roles, context layers, the contract, the closing report, the review policy and cache hygiene.

## Example

- [A filled-in contract](examples/contract-example.md): a small task in the skill's format.
- [Its closing report](examples/closing-report-example.md): what the builder returns.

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

   > This rule uses wildcards: it lets Claude run any `node` command that calls a file named `codex-companion.mjs` with `adversarial-review`, from any path and with any arguments, without asking. Review it before adding it, and narrow it to your installed plugin's path if you prefer.

3. In each project, keep an `AGENTS.md` with the project's commands, rules and an index of its docs, and a `CLAUDE.md` that only contains `@AGENTS.md`.

To make the cheap explorer replace Claude Code's built-in one, copy `agents/explorer.md` to `~/.claude/agents/Explore.md` and rename it `Explore`: a user agent with that name overrides the built-in.

## Early result

In one real working session (7 December 2026, on the project aviation-weather-risk), the estimated quota cost was about 30% lower than doing the same work entirely with Opus.

This is a single session (n = 1), not a benchmark, and the result depends on the kind of work.

<!-- AUTHOR CHECK: fill in or remove each item below before publishing. -->
- Number of tasks completed in the session: _[AUTHOR CHECK]_
- How quota was measured: _[AUTHOR CHECK]_
- Share of the work on Sonnet, Haiku and Codex: _[AUTHOR CHECK]_

## Measuring it

Measure in real work, not synthetic benchmarks: compare the quota spent per completed task before and after, and check that builds went to the builder and reviews to Codex. Most of the savings come from moving building and coordination of approved plans from Opus to Sonnet and moving review to Codex; exploration on Haiku is a smaller gain.

## License

[MIT](LICENSE) · Francisco Heras Martínez-Amo
