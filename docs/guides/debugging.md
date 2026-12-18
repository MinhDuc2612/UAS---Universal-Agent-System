# Debug a run, a plugin or a hook

## See what happens, line by line

Set `UAS_DEBUG` to the areas you want to see. UAS then writes one line to stderr for each event:

```bash
UAS_DEBUG=hooks,tools,provider uas run "fix the failing test"
```

```
[uas:provider] claude-sonnet-5-5 toolCall 1840ms in=5210 out=96
[uas:hooks] PreToolUse plugin:demo blocked 1ms: .env is read-only
[uas:tools] write blocked by a hook: .env is read-only
[uas:tools] read ok 3ms
```

| Area       | One line for                                                                                          |
| ---------- | ----------------------------------------------------------------------------------------------------- |
| `hooks`    | each hook that runs: event, hook name (`plugin:<id>` for a plugin), `ok`, `blocked` or `failed`, time |
| `tools`    | each tool call: tool name, `ok`, `error` or `blocked by a hook`, time                                 |
| `provider` | each model call: model, why it stopped, time, input and output tokens                                 |

`UAS_DEBUG=*` (or `1`) turns on all areas. The lines hold names, results and times only. They never hold your prompt, tool input or file content, so you can paste them into an issue.

## A hook that fails

A hook that throws an error does not stop the run. UAS prints the error and runs the next hook:

```
[uas] hook plugin:demo failed on PostToolUse: Cannot read properties of undefined (reading 'path')
```

A hook that calls `api.block(reason)` stops the action. That is not a failure: see it with `UAS_DEBUG=hooks`.

## A plugin that does not load

`uas plugins` lists each plugin with its state (`loaded`, `disabled` or `failed`) and the error of a failed one. A plugin's own `api.log(message)` lines go to stderr as `[<plugin id>] message`.

## A run that went wrong

- Each run writes a trace to `.uas/traces/<runId>.jsonl` in the project folder.
- The dashboard **Monitor** page shows the runs and the events of each run.
- `uas replay <runId>` rebuilds a run from its trace. Add `--run` to run it again with no side effects and see where it differs from the first run.
- `uas run "…" --dry-run` uses the real model but changes nothing: file reads run; writes, edits and commands are only described, and no hook runs.
- `uas run "…" --mock mocks.json` gives canned answers for some tools, for example `{ "bash": [{ "output": "3 failed" }, { "output": "all passed" }] }`. The answers go in order; the last one repeats.
- `uas doctor` runs pass/fail health checks on your setup.
