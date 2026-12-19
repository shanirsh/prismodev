# Prismo

Give coding agents the test result without filling their context with passing logs.
Prismo is a local CLI for Claude Code, Codex and Cursor workflows. No account is needed for Shield.

## Try it in a trusted Node project

```sh
npx getprismo shield -- npm test
```

Shield runs the command. Short output passes through. For noisy test runs, it summarizes totals and highlights errors.
Use `npx getprismo shield last` to inspect the latest capture. Treat local command output as sensitive.

In Claude Code, `npx getprismo protect` installs hooks that run unfiltered test and build
commands through Shield automatically. Claude Code's own permission rules still apply.
Set `PRISMO_AUTOSHIELD_MODE=off` to turn this off.

### One passing npm test run

| Output | Bytes | Estimated tokens |
| --- | ---: | ---: |
| Original | 15,591 | 3,796 |
| Shield summary | 236 | 59 |

This was one local development run, not a benchmark of billed tokens or task cost.
Results depend on the command, agent and follow-up reads.

## Measure Claude Code's fixed context

```sh
npx getprismo preamble --measure
```

Claude Code sends a fixed block of context on every request before any work:
its system prompt, tools, MCP servers, claude.ai connectors, plugins, skills,
CLAUDE.md and memory. This command sizes each layer with five one-word Haiku
requests on your own login, and estimates the cost per session.
`--disable-plugins name@marketplace` turns plugins off for one repo, in the
uncommitted `.claude/settings.local.json`. Global settings are never edited.

On one developer machine the fixed context was 60,335 tokens, 29,143 of them
MCP servers and connectors. In a small, unregistered pilot on 8 bug-fix tasks,
switching off the unused connectors and plugin cut estimated cost by 44%
(95% CI 15-60%). A larger study is under way; treat this as a lead, not a result.

## Prepare a task (experimental)

Run `npx getprismo prep fix login redirect` from the repository root for a short agent prompt.
Prismo ranks paths and checks local declarations and test titles for line hints.
The prompt includes at most one source hint. With weak or ambiguous matches it
returns the task alone. Append `--json` for scope, line numbers, a possible related
test and an existing context pack when available. Matches are suggestions, not
proof of relevance. Prep does not edit files or launch an agent. Savings are not
yet proven: early paired tests with Claude were mixed.

## Find other sources of token use

```sh
npm install -g getprismo
prismo doctor --dry-run
prismo report
prismo watch
prismo help --all
```

Review the dry run before running doctor without it: repairs can change repo files.
Repeated reads and command loops are leads to investigate, not proof of wasted tokens.

## Optional team workspace

[Prismo Cloud](https://getprismo.dev/dashboard/dev) brings session summaries together across repositories.
Read the [privacy guide](docs/privacy-telemetry.md) before connecting. Keep credentials out of source control.

[Manual](docs/manual.md) · [MCP](docs/mcp.md) · [Evaluation protocol](docs/v2-evaluation.md) · [Evidence and limits](docs/v2-status.md) · [MIT license](LICENSE)
