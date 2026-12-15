# Prep retrieval replay

Historical results below predate the two-source compact prompt. The current
picker returns at most one related test in JSON but omits tests from the prompt.
Do not compare these simulated totals to Claude Code billing.

Run `node bin/prismo-eval-prep.js` from a full Git clone with tar, Python 3 and
tiktoken (o200k_base cached for offline use). This uses the eight development
tasks in the history pilot. It extracts pre-fix lib, bin, tests and package.json,
not the full repositories. Never use this development set as held-out evidence.

| Metric | Original path picker | Path + declaration hints |
| --- | ---: | ---: |
| First source was changed | 5/8 | 7/8 |
| Changed source files suggested | 9/12 | 10/12 |
| Changed tests suggested | 5/8 | 6/8 |
| All changed source and tests suggested | 4/8 | 5/8 |
| Brief tokens | 592 | 741 |
| Brief plus all suggestions in full | 105,210 | 115,220 |

The original column is a historical run before modifying prep. The script
measures the current picker. Tokens count each local text once, not chat turns.
With the new picker, reading ten lines before each hint and fifty after
(whole files without hints) took 26,230 tokens but covered just 9/30 source
diff hunks versus 26/30 for whole suggestions. Insertions use their old
line as a proxy. Reopening each selected source with missed hunks once
cost 57,971 tokens including initial reads. That assumes an oracle tells us
when to reopen, excludes searches for missing files and ignores test retries.
It is not a measured agent saving. Changed files are imperfect relevance labels.

Next: freeze unseen tasks and randomize no prep vs prep with identical
agents, tools, budgets, environment and independent graders. Count the brief,
all model requests, failures, cache usage, follow-up reads and wall time.
Compare tokens per correct task and completion with task-clustered intervals.
Do not claim correctness or savings from this replay.
