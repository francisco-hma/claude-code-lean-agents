<h1 align="center">Lean Agents: make your Claude Code quota last longer</h1>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/version-0.2.0-informational.svg" alt="Version 0.2.0"></a>
  <a href="https://code.claude.com/docs/en/overview"><img src="https://img.shields.io/badge/Claude%20Code-plugin-D97757.svg" alt="Claude Code plugin"></a>
  <a href="https://github.com/openai/codex-plugin-cc"><img src="https://img.shields.io/badge/review-Codex-000000.svg" alt="Review with Codex"></a>
</p>

<p align="center">
  <a href="README.es.md">Español</a>
</p>

<table>
<tr>
<td align="center" width="33%"><h3>−50%</h3>cost per line of code<br><sub>tests included · one project, n = 1 · <a href="#results">results</a></sub></td>
<td align="center" width="33%"><h3>−29%</h3>excluding tests<br><sub>the conservative figure · <a href="#results">results</a></sub></td>
<td align="center" width="33%"><h3>64% → 37%</h3>Opus share of spend<br><sub>before → after · <a href="#results">chart</a></sub></td>
</tr>
</table>

<p align="center">
  <b>Up to 50% less spend per line of code</b>, about 30% excluding tests, in a first before/after
  comparison on a real project (<a href="#results">results</a>, n = 1).
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/model-mix.en.dark.svg">
    <img src="assets/model-mix.en.light.svg" width="760" alt="Share of spend by model. Before, phases 1–7: Opus 64%, Sonnet 25%, top-tier model 11%. After, phase 8: Opus 37%, Sonnet 63%. Haiku under 1% in both.">
  </picture>
</p>

Lean Agents is a Claude Code plugin that makes agentic development cheaper without making it sloppier. It does not add a router, a proxy or a server. It adds rules, two agents and a shared rules file, so that each kind of work runs on the cheapest model that does it well and every change is checked by someone who did not write it. It has five mechanisms:

- **One model per role: pay for the strongest model only where mistakes are expensive.** Opus writes plans and contracts and makes the hard calls. Sonnet builds, and can coordinate plans that are already approved. Haiku looks things up. Codex reviews, on its own quota. Opus builds only as a *rescue*, after a builder reports BLOCKED or fails the same criterion twice.
- **Written contracts: every delegated task says what done means.** A contract has eight fields: goal, out of scope, invariants, base SHA, allowed files, acceptance criteria each with a test command, what to read and what not to load, and what to return. The builder answers with a closing report (DONE, BLOCKED or NEEDS_CONTEXT, final SHA, the test output that proves it, files touched, doubts). A well-specified contract is what lets a cheaper model do the work.
- **Review scaled to risk: whoever reviews did not build.** Codex reviews against the contract and the diff, never against the builder's conversation. Routine work is reviewed once per batch, critical work once per task with Codex's strongest model, and irreversible steps get Codex plus an Opus reviewer. Without Codex, review falls back to Superpowers' reviewer; it is never skipped.
- **Context in layers and cache discipline: load only what the task needs.** Global rules, then the project's `AGENTS.md`, then the contract, then references read by range and cited as `path:line`. The model is chosen when a session starts and never switched midway, and context is never cut by size, only at independent task boundaries, so the prompt cache keeps working.
- **A mechanical gate: checks that do not depend on the model.** When a task opts in, a hook refuses to let the builder close until its changes stay inside the allowed files, everything is committed and the project's own check command passes. Before the Codex review, the coordinator runs `gate.mjs verify`, a plain command that exits 0 only if the checks passed on the current HEAD with a clean tree; that step is a mechanical check the coordinator runs, not something a hook forces. It reuses the check command the project already has and adds no new tools. The exceptions, plainly: the first failed close is blocked; the second lets the builder stop with `blocked` and the task goes to a rescue, dispatched as the builder on Opus so it closes through the same gate; an internal gate error fails open; and approval is read from the gate state, never inferred from the builder stopping. `verify` fails closed: it prints `no task` only when the task file is confirmed absent, and any other error exits 1. When the task ends (last review passed, or cancelled), the coordinator runs `gate.mjs done`, which retires the task file and its approval state so the next task in that worktree starts ungated.

Lean Agents builds on two projects: [Superpowers](https://github.com/obra/superpowers), whose subagent-driven development provides the plan → task → review loop, and the [Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc), which provides the adversarial review. It changes who does each step of that loop, and how much each step costs.

**[Results](#results) · [How it works](#how-it-works) · [Quick start](#quick-start) · [Configuration](#configuration) · [Daily use](#daily-use) · [Enforced vs guidance](#what-is-enforced-and-what-is-guidance) · [Repository](#repository) · [Reproducing](#reproducing-the-measurement) · [FAQ](#faq) · [Limitations](#limitations)**

## Results

One before/after comparison on a real research project: phases 1–7 were built before this setup, phase 8 with it (December 2026). Cost is the API-equivalent price of every message in the session logs, subagents included. Work is lines of Python added, split into code and tests.

| Measure | Change |
|---|---:|
| **Cost per line of Python, tests included** | **−50%** |
| **Cost per line of Python, tests excluded** | **−29%** |
| Phase 8's tokens, actual model mix vs the same tokens all on Opus (assuming Opus would use the same tokens) | −38% |

- **n = 1.** A single comparison between different phases of one project, not a controlled benchmark.
- **The headline figure includes tests**, which are 48% of phase 8's lines against 26% before and cheaper to write; excluding them, the saving is about 30%.
- **Cost on a subscription** measures quota use, not money: it is the price the same tokens would have at API list prices.
- **Not included:** Codex reviews (they run on Codex's quota), and planning or tooling conversations outside the sessions that built the project.

Where the saving comes from is in the chart above. Before, about two thirds of the spend went to Opus and a tenth to a top-tier model; after, Sonnet carries most of the work and Opus is kept for contracts, decisions and rescues. Exploration on Haiku was a negligible share in both.

Data, method and known limits are in [`benchmarks/`](benchmarks/). The next measurement will be cost per finished task, with the template in [`benchmarks/task-log-template.csv`](benchmarks/task-log-template.csv).

## How it works

### The life of a task

```mermaid
flowchart LR
    C["Coordinator<br/>Opus or Sonnet"] -->|"where is it?"| E["explorer<br/>Haiku, read-only"]
    E -->|"handoff with path:line"| C
    C -->|"contract"| B["builder<br/>Sonnet"]
    B -->|"closes"| G["Mechanical gate<br/>tests · scope · commit"]
    G -->|"fails: error tail"| B
    G -->|"passed"| R["Codex review<br/>contract + diff"]
    R -->|"needs-attention"| B
    R -->|"approve"| C
    G -->|"2nd failure"| X["Rescue<br/>Opus"]
    X -->|"closes"| G
```

1. **Plan.** An Opus session turns the idea into a plan, usually with Superpowers' planning skills. Hard decisions are made here, once, and written down.
2. **Contract.** For each task, the coordinator writes or completes the contract. In Superpowers' subagent-driven development the task brief is the contract; the coordinator fills in what it lacks: invariants, allowed files, test commands and what not to load.
3. **Explore, only if needed.** If the coordinator does not know where something is and finding it takes several searches, it sends the `explorer`. If it knows the file, it reads the range itself.
4. **Build.** The `builder` implements exactly the contract from the given base SHA. Parallel builders each get their own git worktree.
5. **Report.** The builder returns a closing report with the command it ran and the output that proves it. A claim without output does not count. If the project uses the mechanical gate (see [Configuration](#configuration)), the first failed close is blocked and the reasons go back to the builder; the second lets it stop with `blocked` in the gate state and the task goes to rescue. An internal gate error fails open. The coordinator confirms approval in the gate state (`state/<activation>.json` in the gate folder of the git dir, `status: passed` on the reported SHA), never from the builder stopping.
6. **Review.** Codex reviews the diff against the contract: compliance (every criterion met, nothing out of scope, nothing missing) and quality (defects, tests that really test, security, maintainability). A `needs-attention` verdict is fixed or escalated before the task closes.
7. **Rescue.** If the builder reports BLOCKED or fails the same criterion twice, the `builder` agent is dispatched again with `model: opus`; it receives the contract, the diff and the error, but not the failed trajectory, and closes through the same gate.

### Two coordination modes on the same infrastructure

| Mode | Use it for | Notes |
|---|---|---|
| **Opus coordinates** | Architecture, plans, contracts, hard decisions | The expensive session, kept short and decisive |
| **Sonnet coordinates** | Executing a plan that is already approved | For an architecture question, an ambiguous contract or a rescue, it asks an Opus subagent with a bounded brief: the question, the options, paths and excerpts, never the history |

The model is chosen when the session starts. Switching models mid-conversation discards the prompt cache, which costs more than it saves.

### Roles

| Role | Model | When | Enforced by |
|---|---|---|---|
| `explorer` | Haiku | Only when finding something takes several searches or reads | Its model and read-only tool list |
| `builder` | Sonnet | Every delegated implementation, delicate ones included | Its model, it cannot spawn agents, and the gate when a task file is present |
| Rescue | Opus | After BLOCKED or two failures on one criterion | Guidance in the skill, and the gate, since it runs as the builder |
| Reviewer | Codex | Every change, at the depth its risk needs | Guidance in the skill, a permission rule for the review command, and `gate.mjs verify`, which the coordinator runs before it |
| Top-tier model | — | Only when the person asks | Guidance in the skill |

### Review policy

| Change | Review | Codex model |
|---|---|---|
| **Routine** | One review per batch of tasks, `--base` at the batch's starting commit | Standard |
| **Critical**: security, data, money, production, migrations, architecture, gates | One review per task, and the final branch review | Strongest |
| **Irreversible**: freezing a model or a protocol, opening a sealed test set | Codex **and** an Opus reviewer: the only double review | Strongest |
| Codex built it | Claude reviews (Opus if critical) | — |
| Codex unavailable or out of quota | Superpowers' reviewer | — |

The reviewer reports only material findings, each with `file:line` and a concrete recommendation, and never edits. The review runs with the repository root as working directory, so Codex reads the project's `AGENTS.md` too.

### Context in layers

| Layer | Where it lives | Loaded |
|---|---|---|
| 1. Global rules | `~/.codex/AGENTS.md`, imported by `~/.claude/CLAUDE.md` | Every session, both agents |
| 2. Project | The repository's `AGENTS.md`, with an index of its docs; `CLAUDE.md` contains only `@AGENTS.md` | When the agent works in that repository |
| 3. Task | The contract | By the agent doing the task |
| 4. References | Plans, research, specs, logs | On demand: search first, read by range, cite `path:line` |

Decisions already made are cited from their document, not repeated. Plans, research and histories are never pasted whole into a subagent's prompt.

## Quick start

### Requirements

- [Claude Code](https://code.claude.com/docs/en/overview).
- [Superpowers](https://github.com/obra/superpowers), for subagent-driven development and as the fallback reviewer.
- The [Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc). It needs a ChatGPT account or an OpenAI API key, and each review spends Codex quota.
- Node 18.18 or later, to run the Codex review script.

Without Codex, Lean Agents still works: review falls back to Superpowers' reviewer.

### Install

```
/plugin marketplace add francisco-hma/claude-code-lean-agents
/plugin install lean-agents@claude-code-lean-agents
```

### Set up

1. **Share one rules file with Codex.** Copy [`agents-md-template.md`](skills/lean-agents/references/agents-md-template.md) to `~/.codex/AGENTS.md`, and add this line to `~/.claude/CLAUDE.md`:

   ```
   @~/.codex/AGENTS.md
   ```

   Codex reads `~/.codex/AGENTS.md` on its own; Claude Code imports it. Both agents then follow the same contract, report and review rules.

2. **Allow the review command**, so the coordinator can run Codex's review without asking each time. In `~/.claude/settings.json`:

   ```json
   { "permissions": { "allow": ["Bash(node *codex-companion.mjs adversarial-review *)"] } }
   ```

   > This rule uses wildcards: it lets Claude run any `node` command that calls a file named `codex-companion.mjs` with `adversarial-review`, from any path and with any arguments, without asking. Review it before adding it, and narrow it to your installed plugin's path if you prefer.

3. **Give each project its own layer.** Keep an `AGENTS.md` in the repository with its commands, its rules and an index of its docs saying what to read and when, and a `CLAUDE.md` that contains only `@AGENTS.md`.

4. **Optional: replace the built-in explorer.** Copy `agents/explorer.md` to `~/.claude/agents/Explore.md` and change its `name` to `Explore`. A user agent with that name overrides Claude Code's built-in one, so every exploration runs on Haiku.

### Check it

- Run `/agents` in Claude Code: `explorer` and `builder` should be listed with their models.
- Start a Sonnet session on an approved plan and ask it to execute the plan with subagent-driven development: tasks should go to `builder`, and each batch should end with a Codex review.

## Configuration

Everything is plain Markdown and Claude Code settings; there is no configuration file of its own.

| What | Where | Default |
|---|---|---|
| Builder model and effort | `agents/builder.md` frontmatter: `model`, `effort` | Sonnet, medium |
| Explorer model, effort and tools | `agents/explorer.md` frontmatter | Haiku, medium, read-only tools |
| Failures before rescue | Skill and shared rules | 2 on the same criterion |
| Mechanical gate | The task file `$(git rev-parse --git-path lean-agents/task)`, in the git dir, never the working tree, written by the coordinator: `base`, `allowed`, `check` (all required; a missing or empty `check` blocks), optional `timeout` in seconds | Off until the file exists; timeout 600 |
| Explorer budget | `agents/explorer.md` | Stops past ~100k tokens of context; handoff under ~2,000 tokens |
| Codex model per tier | The `--model` passed to the review command | Standard for routine, strongest for critical and irreversible |
| Review command permission | `~/.claude/settings.json` | Not set until you add it |
| Rarely used skills | `skillOverrides` in Claude Code settings | Unchanged; setting heavy, rarely used skills to `name-only` makes each cost a line instead of its whole description |

## Daily use

- **New feature, or anything with design decisions:** start an **Opus** session. Plan, write contracts, decide. Stop when the plan is approved.
- **Executing that plan:** start a **Sonnet** session and use subagent-driven development. Sonnet dispatches builders, runs reviews and calls Opus only for bounded questions.
- **Long sessions:** do not restart because the context is large. Start a new session only at a boundary between independent tasks; subagent-driven development already gives each task a fresh context.
- **Waiting on long jobs:** use `--wait` or a monitor, and do not let subagents idle for more than about four minutes.
- **Long outputs:** filter them at the source (tail, grep, a token-filtering proxy) and save the full log to a file.

## What is enforced and what is guidance

Some rules are guaranteed by Claude Code itself; others are instructions the model follows. Knowing which is which tells you what to check.

| Enforced by Claude Code | Followed as guidance |
|---|---|
| Each agent's model and effort | When to explore and when to read directly |
| The explorer's read-only tool list | Review depth by risk tier |
| The builder cannot spawn agents | Waiting limits and output filtering |
| The review command runs without a prompt only if you allow it | The same scope and two-failure rules when there is no task file |
| With a task file: allowed files, commit state and the check before a builder closes (first failure blocked, second to rescue; internal errors fail open) | Codex review only after the checks pass: the coordinator runs `gate.mjs verify` first; no hook enforces it |

## Repository

```
.claude-plugin/
  plugin.json              plugin manifest
  marketplace.json         lets /plugin marketplace add install it
  icon.png
skills/lean-agents/
  SKILL.md                 the rules
  references/
    agents-md-template.md  shared rules for Claude Code and Codex
hooks/
  hooks.json               registers the gate on SubagentStop
scripts/
  gate.mjs                 the mechanical gate
tests/
  gate.test.mjs            tests for the gate
agents/
  builder.md               Sonnet, implements one contract
  explorer.md              Haiku, read-only search
examples/
  contract-example.md      a filled-in contract
  closing-report-example.md
benchmarks/
  README.md                method and limits of the measurement
  results-2026-12-07.csv
  task-log-template.csv    per-task log for the next measurement
assets/                    the model-mix chart, light and dark
```

## Reproducing the measurement

The method in [`benchmarks/README.md`](benchmarks/README.md) works on any project built with Claude Code:

1. Pick a stretch of work done before Lean Agents and a comparable stretch done with it, in the same repository.
2. Price every assistant message in those sessions' logs, subagents included, at API list prices per model, with input, output, cache reads and cache writes priced separately. A usage tool such as [ccusage](https://github.com/ccusage/ccusage) can do this.
3. Count the lines added in each stretch with `git diff --numstat`, split into code and tests, and leave out code built by other tools.
4. Compare cost per line, with and without tests.

For a stronger result, log tasks one by one with [`task-log-template.csv`](benchmarks/task-log-template.csv) and compare the median cost per finished task.

## FAQ

**Does building with Sonnet lower quality?**
It is not designed to: quality comes from the contract and the review. A builder that is unsure returns NEEDS_CONTEXT instead of guessing, a builder that fails twice is rescued by Opus, and every change is reviewed by a different model against the contract. The first measurement did not track quality separately; the per-task log records review findings and fix rounds for that reason.

**Why fixed roles instead of a router that picks a model per prompt?**
A fixed rule per role is predictable, costs no extra model call, and keeps each session on one model, which keeps the prompt cache warm. The decision that matters is made once, when the session starts: plan with Opus, execute with Sonnet.

**Why not build with Haiku?**
Building is test-and-fix loops over real code, where a cheaper model that fails more often is likely to cost more in retries and reviews than it saves. Haiku is used where its work is cheap to check: finding files and lines.

**Do I need Codex?**
No. Without it, review falls back to Superpowers' reviewer. With it, review moves to a separate quota, and a different model family reviews the work.

**Does it work with API billing instead of a subscription?**
Yes. With API billing the saving is money; on a subscription it is quota that lasts longer.

**Does it change Claude Code's behaviour outside subagent work?**
Only through the shared rules file you add and the two agents it installs. The skill loads when Claude coordinates subagent work.

## Limitations

- The only measurement so far is a single before/after comparison on one project (n = 1), with lines of code as a proxy for work. See [`benchmarks/`](benchmarks/README.md#known-limits).
- Most rules are guidance, not enforcement: a coordinator can still dispatch a builder on Opus or skip the explorer. Check the [enforced vs guidance](#what-is-enforced-and-what-is-guidance) table.
- Codex reviews spend Codex quota; frequent use of the strongest model on many critical tasks can exhaust a ChatGPT Plus plan.
- The gate is opt-in per task and only as good as the project's own check command: if the check is weak, passing it proves little. Its task file lives in the git directory, so a cloned repository cannot supply one; anyone with write access to the local filesystem is outside its threat model.
- The review command depends on the Codex plugin's script path and flags, which can change between versions.
- Nothing stops a coordinator from launching the Codex review without running `gate.mjs verify` first: that order is a check the coordinator runs, not an enforced rule. The review only spends quota, so it is not a security boundary.
- The gate assumes one coordinator per worktree that runs `verify`, `done` and the next dispatch one after another. Retiring and re-dispatching a task while a `verify` or a builder's close is still running in the same worktree is not supported.

## License

[MIT](LICENSE) · francisco-hma
