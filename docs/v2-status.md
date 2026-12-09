# V2 implementation status

## Implemented and locally exercised

- Provider-category usage ledger with finalized snapshot deduplication, conflicting
  counter detection, explicit unknown coverage/cost, and versioned rate-card inputs.
- JSON and SSE provider recorder with failed-attempt accounting and no raw prompts
  or credentials in its ledger; authenticated loopback OpenAI Responses proxy.
- Codex evaluation adapter with optional API-key proxy accounting and explicitly
  lower-confidence aggregate fallback. Claude-only enforcement is rejected here.
- Randomized paired trial runner, pinned repository clones, independent grader
  checkout, reference-patch preflight, immutable run outputs and artifact hashes.
- Task-cluster bootstrap comparisons, failure-inclusive cost per success, token
  categories, p50/p95 latency, treatment-exposure checks and human-review gates.
- Structured read/output evidence extraction, unchanged-read detection, shadow/on/off
  controls, human-label calibration command, and conservative fleet evidence checks.
- Heuristic trend versus experimental-savings separation in CLI/backend/dashboard.
- Read-only cloud experiment results in the dashboard Efficiency view, including
  loading/error/empty states, synthetic labeling, unknown-cost preservation,
  completion counts, total cost, cost per success, latency and exposure status.
- Deterministic 144-attempt infrastructure smoke run: all attempts passed after a
  fixture quoting correction. This is NOT a representative agent benchmark.

## External evidence blockers

- No OPENAI_API_KEY or ANTHROPIC_API_KEY in the process environment at preflight.
  No real paid model trials or invoice reconciliation have been run.
- Representative held-out tasks, reviewed reference solutions, blinded human
  annotations and a powered confirmatory protocol are not supplied. Synthetic
  tasks cannot substitute for these or calibrate actual waste coefficients.
- Claude CLI is not installed in the inspected environment. Its real runtime
  enforcement trials have not run; existing hooks are covered by local tests.

## Known implementation limits

- API-proxy shielding intercepts string Responses function-call outputs; other
  output shapes and non-proxy runs are not universally intercepted. Fallback shell
  wrapping is instructed and exposure checked. Context reads use receipt validation and delivery events;
  pack generation alone does not count as treatment exposure.
- Parent/worker local-log rollups remain ambiguous without request identities;
  warnings expose that ambiguity. The request-level proxy avoids this for requests
  that actually pass through it but does not certify unobserved traffic.
- The runner uses local isolated checkouts, NOT a security sandbox. Untrusted
  benchmark tasks require external container isolation and restricted credentials.
- Cloud aggregate ingestion and listing endpoints plus a CLI uploader are implemented.
  Uploaded evidence stays client-reported; no automatic production policy
  promotion is implemented. A successful production upload and the authenticated
  dashboard listing remain unverified.

Do not describe the entire research roadmap as validated or production complete.
The runnable infrastructure is a foundation for collecting the missing evidence.

## First paid smoke trial (December 8, 2026)

The `ant` smoke adapter ran the synthetic Claude-paths diagnostic task once per
arm on `claude-sonnet-5-5`. Two adapter bugs were found and fixed first: the
runner rejected every undated current Claude model ID, and current models
return HTTP 400 for forced `tool_choice`, so the diagnostic is now seeded into
the conversation instead of forced.

| Arm | Agent completed | Independent grade | Requests | Uncached input | Output |
|---|---|---|---|---|---|
| baseline | yes | pass | 7 | 354,134 | 1,192 |
| shield | yes | pass | 9 | 52,553 | 1,806 |

One synthetic pair with a deliberately noisy diagnostic: this shows the
pipeline and shield delivery work end to end against a real model. It is not
representative savings evidence, has no interval, and request coverage is
unknown (`ant` responses, not provider-reconciled). Cost is unknown because no
versioned rate card was supplied.

## Latest local verification

- Full CLI test suite passed after adding help-before-dispatch coverage for all
  six v2 commands, including both `--help` and `-h`.
- V2 command help cannot start experiments, read the provided input file, or
  upload evidence. Main help now lists the evaluation commands and avoids
  describing heuristic digest totals as verified savings.
- CLI diff whitespace checks passed.
