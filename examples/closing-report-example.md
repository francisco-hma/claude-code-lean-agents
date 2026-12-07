# Example closing report

The builder's report for the [example contract](contract-example.md). Illustrative: the SHA and outputs are made up.

---

**Status:** DONE

**Final SHA:** `8a41d07` (one commit on top of `3f9c2e1`)

**Proof:**

```
$ pytest -q tests/test_cli.py -k "json_output or json_empty or text_output_unchanged"
...                                                              [100%]
3 passed, 14 deselected in 0.21s

$ pytest -q && ruff check .
.................                                                [100%]
17 passed in 0.48s
All checks passed!
```

**Files touched:**
- `todo/cli.py`: `--json` flag on `list`; serialises the result of `load_tasks()` with `json.dumps`.
- `tests/test_cli.py`: three new tests, one per criterion 1–3.

**Doubts:**
- `json.dumps` is called with `ensure_ascii=False` so accented titles stay readable. If consumers need pure ASCII, it is a one-word change.
- Nothing was changed outside the allowed files.
