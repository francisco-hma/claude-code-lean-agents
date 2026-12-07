# Benchmarks

## What has been measured so far (December 2026)

One comparison on one project, aviation-weather-risk (a private research repository; <!-- AUTHOR CHECK: link it if you make it public -->): phases 1–7 were built before this setup, phase 8 with it. Data: [`results-2026-12-07.csv`](results-2026-12-07.csv).

| Measure | Before (phases 1–7) | After (phase 8) | Change |
|---|---:|---:|---:|
| API-equivalent cost per 1,000 lines of Python, tests excluded | $14.02 | $10.02 | **−29%** |
| API-equivalent cost per 1,000 lines of Python, tests included | $10.34 | $5.20 | −50% |
| Phase 8's own tokens, actual mix vs re-priced as all-Opus | $179 | $110.6 | −38% |

n = 1. This is a single before/after comparison between different phases of one project, not a controlled benchmark. The headline uses the lowest figure.

### Method

- **Cost:** every assistant message in the session transcripts (`~/.claude/projects/…/*.jsonl`, subagents included) priced at list API prices per model, input, output, cache reads and cache writes separately. On a subscription this is not money spent; it is a common unit to compare quota use.
- **Work:** lines of Python added (`git diff --numstat`), split into code and tests. Phase 8 excludes 1,257 lines that Codex built before the measured session.
- **Re-pricing:** phase 8's Sonnet tokens priced as Opus (twice the price per token), everything else unchanged.

### Known limits

<!-- AUTHOR CHECK: confirm the "before" session (806.8 USD) covered phases 1–7 and little else. -->
- Lines of code are a rough proxy for work: they do not capture difficulty or quality.
- Part of phases 1–7 was built by Codex and could not be separated. That makes the earlier cost per line look lower than it was, so it biases the comparison against this setup.
- Phase 8 was still in progress at the snapshot, and part of its planning happened in the earlier session.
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
