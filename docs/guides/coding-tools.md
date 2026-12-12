# Use UAS from your coding tool

UAS can work inside Zed, Cursor, VS Code, Claude Code, OpenCode and Codex. You ask in your tool. UAS does the task with its own models and its own safety rules, and gives back the answer and the file changes.

## Set up

Run one command in your project folder:

| Tool | Command | File it changes |
| --- | --- | --- |
| Cursor | `uas connect cursor` | `.cursor/mcp.json` |
| VS Code | `uas connect vscode` | `.mcp.json` |
| Claude Code | `uas connect claude-code` | `.mcp.json` |
| OpenCode | `uas connect opencode --allow-edits` | `opencode.json` |
| Codex | `uas connect codex` | `.codex/config.toml` |

The command adds one entry, `uas`, and keeps the rest of the file. If it cannot change the file safely (for example, the file has comments), it does not touch it and shows the text to paste. Run the command again to change an option.

Options:

- `--model <id>`: the model UAS uses. Without it, UAS uses your default model.
- `--allow-edits`: UAS changes project files without a question. Commands and protected files (such as `package.json` and `.env`) still need your approval.

Zed uses another protocol (ACP). Put this in Zed's `settings.json`:

```json
"agent_servers": { "UAS": { "command": "uas", "args": ["acp"] } }
```

## Use

Ask your tool to give a task to UAS, for example: "Use UAS to add a test for `src/math.ts`."

Your tool calls `run_task`. It has two inputs:

- `task`: the complete task. UAS does not see the chat in your tool.
- `session` (optional): continue an earlier task. The id is at the end of each result.

## What UAS may do

- It works only in the open project folder. It refuses to work in your whole home folder or the whole disk.
- It reads files without a question.
- Before it changes a file, your tool shows a question from UAS with the complete change. Choose "Allow once", "Always allow", "Reject" or "Always reject". If you close the question, the answer is no.
- The rules of your project (`.uas/policy.json`) and of your organization always apply. Your tool cannot turn them off.

**OpenCode cannot show questions.** Without `--allow-edits`, UAS can only read there.

`codex exec` and `claude -p` have no window, so they answer every question with "no". Use `--allow-edits` for them too.

## Check it

`node tests/e2e/coding-tools.mjs` runs a task in the real Claude Code, Codex and OpenCode with a fake model. It needs no login and does not change your own settings. Cursor and VS Code use the same server and the same kind of settings file, but this check does not run them.
