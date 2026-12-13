# Prismo v2 evaluation protocol

## Evidence boundaries

Legacy waste estimates are uncalibrated signals, not measured unnecessary work.
Before/after repair verdicts are observational trends, not causal savings.
Output bytes withheld are not provider tokens saved. Neither blocked file size
nor command-denial counts can establish avoided spend.

## Running an experiment

`prismo eval manifest.json output-directory` runs a frozen manifest in randomized
within-task arm order. Output directories cannot be reused. The runner clones a
pinned commit for each agent attempt and a separate grading checkout, transfers
the patch, and executes the manifest's independent grading command. Commands are
argv arrays, never shell strings. `prismo calibrate labels.json` evaluates human
labels of flagged and unflagged events; it does not claim causal savings.

Manifest fields: `id`, integer `seed`, positive `trials`, `arms`, `tasks`, optional
`rates`, and `synthetic`. Each arm has `id` and `shield`, `enforce`, `context` modes
(`off`, `shadow`, `on`). Include a `baseline` arm. Each task needs `id`, `repo`,
40-character `commit`, `timeoutMs`, `agent` argv, `grade` argv, and optional `setup`
argv and `prompt`. The agent receives the prompt through `PRISMO_TASK_PROMPT`.

The adapter must write provider response records to `PRISMO_USAGE_LEDGER` as JSONL:
`provider`, stable `requestId`, resolved `model`, `usage`, `final`, and optional
`billedCost`. Every attempted request must appear, including failures and retries.
Rate cards keyed by resolved model require `version`, `uncachedInput`, `cacheRead`,
`cacheWrite`, `output` dollars per million tokens. Unknown rates remain unknown.
Reasoning is a detail of output, not an extra billable category.

Use trusted external grading scripts with hidden target and regression tests;
never use an agent-modifiable test file as the sole oracle. Validate each task's
starter failure and reference solution before freezing the manifest. Local
clones are isolation for reproducibility, NOT a security sandbox. Run untrusted
agents in externally sandboxed containers without host credentials. The generic
runner intentionally does not claim to provide that security boundary.

Set task `protectedPaths` to repo-relative grading files/directories. The runner
rejects agent patches touching those paths before applying them to the grading
checkout. Confirmatory manifests require this list. This protects test integrity
inside transferred patches, not arbitrary host access by unsandboxed processes.

Context-arm adapters should retrieve packs using `prismo context-read <pack.md>`.
This checks the receipt age and content hash and records tool-boundary delivery.
Generation alone no longer qualifies as observed context treatment. Delivery is
still not proof that the model understood or used the supplied content.

## Treatment exposure

Each trial keeps its assigned arm and records `exposure` per control:

| Status | Meaning |
|---|---|
| `not-assigned` | The control was off |
| `not-triggered` | Configured, but nothing qualified |
| `not-applied` | Evaluated, but the output was not reduced |
| `would-apply` | Shadow mode only; the agent received the original |
| `applied-not-delivered` | Transformed, but no successful provider response followed |
| `delivered` | The change reached the agent or provider |

`treatmentObserved` is true only when every control set to `on` or `shadow` is
`delivered`, so shadow arms are never observed treatment. It is `null` for an
untreated baseline; cloud uploads send `false` there. `exposedAttempts` counts
trials with delivery. Trials without exposure stay in the assigned arm and its
costs. Results written before these fields existed remain readable but are held
with `legacy-exposure-evidence`. Delivery is not evidence of benefit.

## Experiment sequence

For the exploratory eight-task historical pilot, run
`node bin/prismo-eval-history.js <fresh-output-directory>`. This requires the
Prismo Git history (not just the npm package). It exports separate grading and
reference patches, checks the broken and reference checkouts, and emits a
48-attempt manifest only if all eight checks pass. No model calls are made.
Keep the output outside the agent's workspace. The public tasks all come from
one project, are not held out, and may already be familiar to a model.
Check actual shielding exposure before interpreting any cost difference.
Set `manifest.model` to a dated model snapshot and supply its versioned
`rates` entry before freezing the manifest. The runner refuses to launch
this pilot without these fields and `OPENAI_API_KEY`. Use a dedicated provider
project with an agreed spending limit; the runner does not enforce a dollar
cap. The manifest is exploratory, not a release gate.

`prismo eval-design manifest.json shield-pilot` prints the two-arm design;
`prismo eval-design manifest.json ablation` prints all eight combinations:
baseline, each individual intervention, the combined treatment, and each
leave-one-out arm. It also reports planned attempt count. Freeze the resulting
manifest before running. Use a compatible adapter: the Codex adapter rejects
Claude enforcement arms instead of silently running them without enforcement.

1. Reconcile request usage against provider records before measuring efficiency.
2. Freeze 24 tasks across at least three repositories, three trials per arm.
3. Start with baseline versus shield only (144 runs); other controls disabled.
4. Evaluate file blocking, loop stopping and packs separately, then bundle and
   leave-one-out ablations. Verify adapters actually exercise each control.
5. Pin agent/model versions and budgets, balance cache conditions, and avoid
   sharing agent memories. Count failed attempts and their cost. Preregister
   infrastructure exclusions; never discard treatment failures after inspection.
6. Use task-clustered intervals. The pilot estimates variance; power a separate
   held-out confirmatory trial rather than treating repetitions as new tasks.

## Release gates

The API-only smoke adapter (`bin/prismo-eval-ant.js`) uses the active
`ant` profile. It does not require Claude Code or a separately exported key.
A manifest with `antAccounting: true` must use one task, one trial, baseline
and shield arms, and a pinned Claude model ID (dated or undated, never a
`-latest` alias). The runner allows at most six CLI
calls per attempt with a 1,800-output-token request limit and a request-size
limit. These are not a dollar cap. It records usage from each returned
Messages response but does not certify internal CLI retry coverage. The
checkout tools can run Node tests; use trusted tasks and external isolation.
Shell access and hosted tools are not exposed to the model by the adapter.
The optional synthetic Claude-paths diagnostic raises the limit to 12 turns,
forces the noisy diagnostic first, and reserves the final response for a
tool-free summary. It exercises delivery, not representative savings.
Reports distinguish clean agent exits, independently passing patches, and the
intersection used for the success gate. Recorded-usage cost is shown separately
from complete measured cost. One paired task produces no confidence interval.
`runner-provenance.json` fingerprints the evaluator and local agent entrypoints;
it does not pin the full transitive runtime or replace freezing the protocol.

For an exploratory Claude Code pilot, generate the historical manifest with
`PRISMO_HISTORY_AGENT=claude node bin/prismo-eval-history.js <fresh-output-directory>`.
Install Claude Code or set `PRISMO_CLAUDE_BINARY`, export `ANTHROPIC_API_KEY`,
and set the manifest's `model` to an available pinned Claude model ID and
`attemptBudgetUsd` to a positive per-attempt Claude Code budget. Start with
one task and one trial in both arms. The CLI budget is not an invoice cap.
Only use trusted tasks in a properly isolated environment: the child receives
the Anthropic credential and has shell access. Shielding depends on the agent
using the same instructed shell wrapper in both arms. Native tools are not
intercepted. Session usage (including cache counts) is not per-request coverage
and cannot qualify for confirmatory savings. The adapter rejects enforcement
and context modes other than off.

`prismo eval-upload experiment-directory --dry-run` previews the allowlisted
aggregate upload. Without `--dry-run`, it uploads through the existing cloud
connection. No prompts, patches, stdout, stderr, raw tool results or credentials
are included. The server labels uploads client-reported, never validated savings.
Migration `e2a71b0c940f` has been applied and the API is live. Use a designated
test workspace for a production upload smoke test, not a customer workspace.

Run `prismo eval-review experiment-directory review.json` after independent
review. The review requires `reviewer`, `reviewedAt`, `protocolHash` (SHA-256 of
the parsed manifest re-serialized with JSON.stringify), `resultsHash` (SHA-256
of the exact results.jsonl bytes), and nonnegative `criticalRegressions`.
The command rejects missing, duplicate or unexpected trials, recomputes statistics,
and evaluates the frozen gates. The human attestation is recorded, not magically
authenticated. Eligibility never automatically deploys a policy.

Proposed frozen gates: >=99% identified finalized request coverage, correctness
non-inferiority lower 95% bound above -3 percentage points, no critical regression,
>=10% point estimate reduction in cost per successful task with an interval
excluding zero, and <=10% p95 latency degradation. Synthetic runs cannot pass a
real-world release gate. Report all arms and task strata, including harm.

## External evidence still required

### Executed infrastructure checks

The deterministic smoke runner (`node bin/prismo-eval-smoke.js <fresh-output>`)
executed 144 trials: 72 baseline and 72 shield, all independently graded as passing
after correcting a fixture quoting error. The initial failed run was retained.
Both runs are synthetic; repeated variants are not representative coding tasks.
The passing run recorded shield exposure and higher shield p95 latency, with
unknown cost and no validated savings. Do not use it as product efficacy evidence.

`lib/prismo-dev/provider-recorder.js` provides `recordRequest` for instrumented
adapters. Wrap each physical HTTP attempt (disable hidden SDK retries), supply
`extractUsage(body)` returning `{model, usage}`, and pass `PRISMO_USAGE_LEDGER`.
It records request headers latency and full response duration, not first-token
latency. SSE framing supports split chunks and requires a completion marker;
`firstEventMs` is event latency, not necessarily first generated-token latency. Failed
requests stay in the denominator with unknown usage, never assumed free.
Tests use injected HTTP responses and do not contact a paid provider.

The runnable Codex adapter is `node bin/prismo-eval-codex.js`. Pin
`PRISMO_EVAL_MODEL`; it uses ephemeral sessions and ignores personal configuration.
It routes shell instructions through the same wrapper in all arms. Exposure is
checked from intervention events because instructions do not guarantee compliance.
With `OPENAI_API_KEY` set, the adapter starts an authenticated loopback Responses
proxy and configures Codex to use it. The real key is removed from the child
environment; the child receives only a short-lived proxy token. The proxy forwards
only `/v1/responses` to the fixed OpenAI API endpoint, captures JSON/SSE usage,
and closes after the agent exits. All physical HTTP attempts enter the ledger.
Without that key, Codex turn usage is recorded as aggregate usage with unknown
request coverage and cannot qualify for request-reconciled savings. Claude
enforcement arms are explicitly rejected by this adapter.

With the API proxy enabled, shielding transforms string `function_call_output`
items in outgoing Responses requests, rather than relying on wrapper compliance.
The v1 policy selects diagnostics for outputs >=100,000 bytes, keeps a local raw
copy, and supplies an excerpt-retrieval path. Off/shadow arms forward original
contents. Repeated histories transform deterministically and event counting is
deduplicated. Unsupported output shapes remain untouched. This is not universal
native-tool interception and is not yet efficacy-validated. Local `.prismo`
capture artifacts are excluded from patches transferred to graders.

A process-environment preflight found neither `OPENAI_API_KEY` nor
`ANTHROPIC_API_KEY` available. No paid provider trial was attempted. Existing
interactive login is not evidence of API billing access and is not used to
manufacture dollar savings. Supply a versioned model rate card for derived cost;
usage counters alone never imply invoice-reconciled spend.

Provider credentials and an instrumented coding-agent adapter; independently
reviewed representative tasks and reference patches; blinded human labels;
live paid trials and provider reconciliation. Tests exercise infrastructure,
not actual model efficiency. No calibrated waste coefficients or validated
provider savings are shipped without that evidence.
