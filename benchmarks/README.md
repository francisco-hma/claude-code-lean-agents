# Benchmarks

## What has been measured so far (December 2026)

One comparison on one real research project: phases 1–7 were built before this setup, phase 8 with it. Data: [`results-2026-12-07.csv`](results-2026-12-07.csv).

| Measure | Change |
|---|---:|
| **API-equivalent cost per line of Python, tests included** | **−51%** |
| **API-equivalent cost per line of Python, tests excluded** | **−30%** |
| Phase 8's tokens, actual model mix vs the same tokens all on Opus | −38% |

n = 1. This is a single before/after comparison between different phases of one project, not a controlled benchmark. The headline figure includes tests, which are 48% of phase 8's lines against 26% before and cheaper to write; excluding them, the saving is about 30%. Only the sessions that built the project are counted; planning and tooling conversations outside them are not.

### Method

- **Cost:** every assistant message in the session transcripts (`~/.claude/projects/…/*.jsonl`, subagents included) priced at list API prices per model, input, output, cache reads and cache writes separately. List prices per million tokens (input / output / cache read / 5-minute cache write): Opus 5.5 $4 / $20 / $0.20 / $5; Sonnet 5.5 $2 / $10 / $0.10 / $2.50; Fable 5.1 and 5.2 $10 / $50 / $0.25 / $12.50; Haiku under 1% of spend. On a subscription this is not money spent; it is a common unit to compare quota use.
- **Work:** lines of Python added (`git diff --numstat`), split into code and tests. Phase 8 excludes the lines that Codex built before the measured session.
- **Re-pricing:** phase 8's Sonnet tokens priced as Opus (twice the price per token), everything else unchanged.

### Known limits

- Lines of code are a rough proxy for work: they do not capture difficulty or quality.
- Part of phases 1–7 was built by Codex and could not be separated. That makes the earlier cost per line look lower than it was, so it biases the comparison against this setup.
- Phase 8 was still in progress at the snapshot (7 December 2026, 18:43 UTC), and part of its planning happened in the earlier session. The phase-8 session kept running afterwards; measured later it shows a larger Sonnet share (about 67% instead of 63%), but the published figures stay at the snapshot.
- Correction (7 December 2026): the first version priced the top-tier model (Fable) 20% below list, which understated phases 1–7. Fixing it moved the results from −29% / −50% to −30% / −51% and the "before" mix from 64 / 25 / 11 to 63 / 24 / 13. Phase 8 had no Fable usage and did not change.
- Phase 8 is 48% tests against 26% before. Tests are cheaper to write per line, which is why the "tests included" row looks better.

## Next measurement: cost per finished task

The better unit is cost (or quota) per finished task, not per line. To record it, use [`task-log-template.csv`](task-log-template.csv), one row per task:

| Column | How to fill it |
|---|---|
| `setup` | `lean-agents` or `all-opus` |
| `task_size` | S, M or L, decided before starting |
| `finished` | `yes` only if it passed its acceptance criteria and review |
| `opus_usd` … `total_usd` | From a usage tool such as [ccusage](https://github.com/ccusage/ccusage), filtered to the task's time window |
| `quota_5h_pct_before/after` | The 5-hour window percentage from `/usage` before and after |
| `codex_reviews`, `review_findings`, `fix_rounds` | Count them from the session |
| `wall_minutes` | Start to finish |

Report the median cost per finished task for each setup, with its minimum and maximum. With fewer than ~10 tasks per setup, do not add confidence intervals.
