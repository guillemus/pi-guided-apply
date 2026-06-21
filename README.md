# Guided Apply for Pi

Guided Apply is a Pi extension for human-in-the-loop edits.

When enabled, Pi still proposes normal `edit` and `write` tool calls, but the tool call is shown in a review UI before it runs.

You choose:

- **Apply manually** (`Enter`) — edit the file yourself, then Pi sends the current file content back to the agent when small, or an actual diff when large.
- **Accept patch** (`a`) — let Pi run the normal `edit`/`write` tool directly. Useful for obvious mechanical changes.
- **Reject** (`r`) — block the change; you're asked why, and your feedback is sent to the agent.
- **Cancel** (`Esc`) — block the change; you're asked why, and your feedback is sent to the agent.

## Requirements

- Pi `>= 0.79.9`
- Tested with Pi `0.79.9`
- Node/Bun environment supported by Pi extensions

## Install with Pi package manager

```bash
pi install git:github.com/guillemus/pi-guided-apply
```

Restart Pi, or run:

```text
/reload
```

## Install with curl

This extension depends on the `diff` npm package, so the package-manager install above is preferred.

If you still want a single-file install, you must install `diff` somewhere Pi can resolve it, then:

```bash
mkdir -p ~/.pi/agent/extensions
curl -fsSL https://raw.githubusercontent.com/guillemus/pi-guided-apply/main/guided-apply.ts \
  -o ~/.pi/agent/extensions/guided-apply.ts
```

Then restart Pi or run `/reload`.

## Usage

Toggle in a Pi session:

```text
/guided-apply
```

Explicit on/off:

```text
/guided-apply on
/guided-apply off
```

Alias:

```text
/guided
```

Shortcut:

```text
Ctrl+Shift+A
```

Start Pi with Guided Apply enabled:

```bash
pi --guided-apply
```

## Review UI

The review screen shows a compact diff: only changed hunks with 15 lines of context before and after, separated by `... N unchanged lines ...`. Scroll with `↑`/`↓`, `Ctrl+U`/`Ctrl+D` (page), or `Home`/`End`.

## What gets sent back to the agent?

Manual apply:

- If the resulting file is `<= 32KB`, Guided Apply sends the full current file content back to the agent.
- If larger, it sends the actual diff from before confirmation to after your manual edit.

Accept patch:

- Guided Apply does not add extra context. Pi runs the normal tool and returns the normal tool result.

Reject/cancel:

- No file content is sent. You're prompted for a reason, and that feedback is sent to the agent along with the rejection.

## License

MIT
