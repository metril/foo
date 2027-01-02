# Coding agents

An agent running in a Foo pane can say what it is doing and name its session,
from its own hooks or by running the commands itself. Foo installs nothing and
edits no agent's settings: copy what you want from here.

```
foo agent working | waiting [TEXT] | done     [--stdin]
foo name [TEXT]                               no text: back to automatic
```

| State | Means |
|---|---|
| `working` | busy with what it was asked |
| `waiting` | it needs you: a permission, an answer, or a look at an error |
| `done` | finished |

A state and a name last as long as the program that gave them: with shell
integration until its command ends, else until the pane's shell is in front
again.

`--stdin` takes the text from the `message` string of a JSON object on standard
input (64 KiB at most), which is how hooks pass it. Without one there is no
text, or `TEXT` if given.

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
        "matcher": "permission_prompt|agent_needs_input",
        "hooks": [{ "type": "command", "command": "foo agent waiting --stdin || true" }]
      }
    ],
    "Elicitation": [
      { "hooks": [{ "type": "command", "command": "foo agent waiting --stdin || true" }] }
    ],
    "PostToolUse": [
      { "hooks": [{ "type": "command", "command": "foo agent working || true" }] }
    ],
    "PostToolUseFailure": [
      { "hooks": [{ "type": "command", "command": "foo agent working || true" }] }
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

- `PermissionRequest` says `waiting` as soon as you are asked. `Notification`
  follows a few seconds later, if you have not answered, with its message.
- `PostToolUse` and `PostToolUseFailure` go back to `working` after an answer.
- `Interrupt` needs Claude Code 2.1.335 or later; leave it out before that.
- `|| true` matters: an exit status of 2, which an older `foo` gives these
  commands, would block the prompt or keep the agent from stopping.
- If `foo` is not on the hooks' `PATH`, write `"$HOME/.local/bin/foo"`.

Checked against the [hooks reference](https://code.claude.com/docs/en/hooks)
as it was on 1 January 2027.

## Codex

Codex runs one program when it finishes a turn, and no other state. In
`~/.codex/config.toml`:

```toml
notify = ["sh", "-c", "foo agent done"]
```

Checked against its
[advanced configuration](https://developers.openai.com/codex/config-advanced)
on 1 January 2027.

## Naming the session

An agent can run `foo name "fix the login test"` when it starts on a task, and
again when the task changes. Tell it to in its instructions (`CLAUDE.md` for
Claude Code), and allow the command in its permissions if you do not want to be
asked each time. A name you typed yourself is never replaced by an agent's.
