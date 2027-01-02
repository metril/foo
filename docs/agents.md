# Coding agents

An agent running in a Foo pane can say what it is doing and name its session,
from its own hooks or by running the commands itself. Foo installs nothing and
edits no agent's settings: copy what you want from here.

```
foo agent working | waiting [TEXT] | done     [--stdin]
foo name [TEXT]                               no text: back to automatic
```

A `TEXT` that starts with `-` goes after `--`: `foo name -- "- fix"`.

| State | Means |
|---|---|
| `working` | busy with what it was asked |
| `waiting` | it needs you: a permission, an answer, or a look at an error |
| `done` | finished |

A state and a name last as long as the program that gave them: with shell
integration until its command ends, else until the pane's shell is in front
again.

`--stdin` takes the text from the `message` string of a JSON object on standard
input (64 KiB at most), which is how hooks pass it. The input has to end within
half a second. Without a message there is no text, or `TEXT` if given.

Both commands print nothing and exit 0, within a second, whenever there is
nobody to tell: outside a Foo pane, inside tmux, with no server or an old one,
or when the pane has gone. They never start a server. Only wrong usage exits 2.

## Claude Code

Add to `~/.claude/settings.json`, or to a project's `.claude/settings.json`.
If you already have hooks, add these entries beside them.

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "foo agent working || true" }] }
    ],
    "PreToolUse": [
      {
        "matcher": "AskUserQuestion|ExitPlanMode",
        "hooks": [{ "type": "command", "command": "foo agent waiting || true" }]
      }
    ],
    "PermissionRequest": [
      { "hooks": [{ "type": "command", "command": "foo agent waiting || true" }] }
    ],
    "Notification": [
      {
        "matcher": "permission_prompt",
        "hooks": [{ "type": "command", "command": "foo agent waiting --stdin || true" }]
      }
    ],
    "Elicitation": [
      { "hooks": [{ "type": "command", "command": "foo agent waiting --stdin || true" }] }
    ],
    "ElicitationResult": [
      { "hooks": [{ "type": "command", "command": "foo agent working || true" }] }
    ],
    "PostToolUse": [
      { "hooks": [{ "type": "command", "command": "grep -q '\"agent_id\"' || foo agent working || true" }] }
    ],
    "PostToolUseFailure": [
      { "hooks": [{ "type": "command", "command": "grep -q '\"agent_id\"' || foo agent working || true" }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "foo agent done || true" }] }
    ],
    "StopFailure": [
      { "hooks": [{ "type": "command", "command": "foo agent waiting || true" }] }
    ],
    "Interrupt": [
      { "hooks": [{ "type": "command", "command": "foo agent done || true" }] }
    ]
  }
}
```

- `PermissionRequest` says `waiting` as soon as you are asked. It also runs
  when Claude Code is about to deny a call that it cannot ask you about.
  `Notification` follows some seconds later, if you have neither answered nor
  typed, with its message.
- `PostToolUse` and `PostToolUseFailure` go back to `working` once a tool has
  run, and `ElicitationResult` once you have answered an MCP server. A subagent's
  hook input has `agent_id`, and the `grep` leaves its tools out, so that they do
  not hide a prompt that is still open.
- `Interrupt` needs Claude Code 2.1.335 or later; leave it out before that.
- `|| true` matters: an exit status of 2, which an older `foo` gives these
  commands, would block the prompt or keep the agent from stopping.
- If `foo` is not on the hooks' `PATH`, write `"$HOME/.local/bin/foo"`.

Checked against the [hooks reference](https://code.claude.com/docs/en/hooks)
as it was on 1 January 2027.

What these hooks cannot show:

- No event marks your approval. After you allow a long command, it stays
  `waiting` until the command finishes.
- If you deny a call and the turn goes on, it stays `waiting` until another tool
  finishes, the turn ends or you send a new prompt.
- A subagent's prompt says `waiting`, and answering it changes nothing: the next
  tool of the main agent, the end of its turn or your next prompt does. While
  the main agent waits for a subagent in the foreground, that can be the rest of
  the subagent's run.
- When the main agent runs tools side by side, one that finishes while another
  still asks says `working`.
- `done` is the end of the main agent's turn, even while background subagents
  or shells still run.

## Codex

Add to `~/.codex/hooks.json`, then review and trust the hooks with `/hooks`:
Codex skips them until you do.

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "foo agent working || true" }] }
    ],
    "PermissionRequest": [
      { "hooks": [{ "type": "command", "command": "foo agent waiting || true" }] }
    ],
    "PostToolUse": [
      { "hooks": [{ "type": "command", "command": "foo agent working || true" }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "foo agent done || true" }] }
    ],
    "Interrupt": [
      { "hooks": [{ "type": "command", "command": "foo agent done || true" }] }
    ]
  }
}
```

The limits are much the same: nothing marks an approval or a denial, so
`waiting` stays until a tool finishes or the turn ends. The input of
`PostToolUse` is not documented to say when a subagent ran the tool, so a
subagent's tool can turn `waiting` into `working`.

Checked against the [Codex hooks
documentation](https://developers.openai.com/codex/hooks) on 1 January 2027.

## Naming the session

An agent can run `foo name "fix the login test"` when it starts on a task, and
again when the task changes. Tell it to in its instructions (`CLAUDE.md` for
Claude Code), and allow the command in its permissions if you do not want to be
asked each time. A name you typed yourself is never replaced by an agent's.
