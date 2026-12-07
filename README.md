# Make your Claude Code quota last longer

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.1.0-informational.svg)](CHANGELOG.md)
[![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin-D97757.svg)](https://code.claude.com/docs/en/overview)

[Español](README.es.md)

<table>
<tr>
<td align="center" width="33%"><h3>−50%</h3>cost per line of code<br><sub>tests included · one project, n = 1 · <a href="#results">results</a></sub></td>
<td align="center" width="33%"><h3>−29%</h3>excluding tests<br><sub>the conservative figure · <a href="#results">results</a></sub></td>
<td align="center" width="33%"><h3>64% → 37%</h3>Opus share of spend<br><sub>before → after · <a href="#results">chart</a></sub></td>
</tr>
</table>

**Up to 50% less spend per line of code**, about 30% excluding tests, in a first before/after comparison on a real project ([results](#results), n = 1). Lean agents sends each kind of work to the cheapest model that does it well: Opus plans, Sonnet builds from a written contract, Haiku searches, and Codex reviews on its own quota.

**[Quick start](#quick-start) · [Requirements](#requirements) · [How it works](#how-it-works) · [Results](#results) · [What is in the plugin](#what-is-in-the-plugin) · [Example](#example) · [Setup](#setup) · [Measure it yourself](#measure-it-yourself)**

## Quick start

```
/plugin marketplace add francisco-hma/claude-code-lean-agents
/plugin install lean-agents@claude-code-lean-agents
```

Then finish the [setup](#setup): share one rules file with Codex and allow the review command.

## Requirements

- [Claude Code](https://code.claude.com/docs/en/overview).
- [Superpowers](https://github.com/obra/superpowers), for subagent-driven development and as the fallback reviewer.
- The [Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc). It needs a ChatGPT account or an OpenAI API key, and each review spends Codex quota.
- Node 18.18 or later, to run the Codex review script.

**Without Codex** it still works: review falls back to Superpowers' reviewer, as the skill says. Review is never skipped.

## How it works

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

It adds no new infrastructure: it reuses Claude Code's agents and settings, Superpowers' subagent-driven development and the Codex plugin. The full rules live in the skill, [`skills/lean-agents/SKILL.md`](skills/lean-agents/SKILL.md): coordination modes, roles, context layers, the contract, the closing report, the review policy and cache hygiene.

## Results

One before/after comparison on a real research project: phases 1–7 built before this setup, phase 8 with it (December 2026).

| Measure | Change |
|---|---:|
| **Cost per line of Python, tests included** | **−50%** |
| **Cost per line of Python, tests excluded** | **−29%** |
| Phase 8's tokens, actual model mix vs the same tokens all on Opus (assuming Opus would use the same tokens) | −38% |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/model-mix.en.dark.svg">
  <img src="assets/model-mix.en.light.svg" alt="Share of spend by model. Before, phases 1–7: Opus 64%, Sonnet 25%, top-tier model 11%. After, phase 8: Opus 37%, Sonnet 63%. Haiku under 1% in both." width="760">
</picture>

- **n = 1.** A single comparison between different phases of one project, not a controlled benchmark. The headline figure includes tests, which are 48% of phase 8's lines against 26% before and cheaper to write; excluding them, the saving is about 30%.
- **Cost** is the API-equivalent price of every message in the session logs, subagents included; on a subscription it measures quota use, not money.
- **Work** is lines of Python added, split into code and tests. Details, data and known limits: [`benchmarks/`](benchmarks/).

The next measurement will be cost per finished task, with the template in [`benchmarks/`](benchmarks/README.md#next-measurement-cost-per-finished-task).

## What is in the plugin

- **Skill `lean-agents`:** the rules, loaded when Claude coordinates subagent work.
- **Agent `explorer`:** Haiku, read-only tools, short handoffs with `path:line`.
- **Agent `builder`:** Sonnet, implements one contract, cannot spawn agents, stops with BLOCKED after two failures.
- **Template [`agents-md-template.md`](skills/lean-agents/references/agents-md-template.md):** shared rules for Claude Code and Codex, to copy to `~/.codex/AGENTS.md`.

## Example

- [A filled-in contract](examples/contract-example.md): a small task in the skill's format.
- [Its closing report](examples/closing-report-example.md): what the builder returns.

## Setup

1. Copy the template to `~/.codex/AGENTS.md` and add `@~/.codex/AGENTS.md` to `~/.claude/CLAUDE.md`, so both agents share one set of rules.
2. Install Superpowers and the Codex plugin, and allow the review command: `Bash(node *codex-companion.mjs adversarial-review *)`.

   > This rule uses wildcards: it lets Claude run any `node` command that calls a file named `codex-companion.mjs` with `adversarial-review`, from any path and with any arguments, without asking. Review it before adding it, and narrow it to your installed plugin's path if you prefer.

3. In each project, keep an `AGENTS.md` with the project's commands, rules and an index of its docs, and a `CLAUDE.md` that only contains `@AGENTS.md`.

To make the cheap explorer replace Claude Code's built-in one, copy `agents/explorer.md` to `~/.claude/agents/Explore.md` and rename it `Explore`: a user agent with that name overrides the built-in.

## Measure it yourself

Measure in real work, not synthetic benchmarks: compare quota per finished task before and after, and check that builds went to the builder and reviews to Codex. Most of the savings come from moving building and the coordination of approved plans from Opus to Sonnet, and review to Codex; exploration on Haiku is a smaller gain.

## License

[MIT](LICENSE) · Francisco Heras Martínez-Amo
