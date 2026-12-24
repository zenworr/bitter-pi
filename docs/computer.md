# Computer

**Computer** lets Pi see and operate a graphical desktop through **Bitter Computer**, a separate helper that runs in the desktop session.

**Status:** the helper is in development for KDE Plasma on Wayland and has no release yet. The Pi extension and its socket client are tested against a scripted helper, not a live desktop. Without a helper, only `schema` works. Loading the extension doesn’t install a helper, open a connection or turn on access.

## Access and privacy

**Any program that can reach the helper’s socket can see and operate the desktop while access is on.** Access is turned on at the desktop. Pi has no command to enable or extend it.

Screenshots and application content that Pi sends to the model go to your model provider and can remain in the conversation.

## Using Computer in Pi

Computer is included in Bitter Pi. If you [load selected extensions](../README.md#loading-selected-extensions), include `extensions/computer.ts`. It doesn’t need the Browser extension.

The model can call `computer` directly when [Code Mode](../README.md#enabling-code-mode) is off. In Code Mode, `await api('computer')` describes the tool.

```js
const shot = await tools.computer({ method: 'capture' });
image(shot);
await tools.computer({ method: 'input', params: { view: shot.view, events: [
  { type: 'move', x: 412, y: 230 }, { type: 'button', button: 272 }
] } });
```

Pass the `view` from a capture with positions measured in that image. The [protocol reference](../src/computer/reference/protocol.md) lists every method, input event and accessibility call. `method: "schema"` returns its local path, the path to the AT-SPI interface definitions and the configured `socket` without connecting.

Pi connects on the first call that needs the desktop and disconnects when it finishes responding or you cancel the run. Each main session, subagent and JavaScript job uses its own connections, so several can work at once. They share the desktop’s pointer and keyboard.

### Results

- `capture` returns an image and its `view`. With `file: true`, it returns the `path` to the decoded image instead.
- Other results over Pi’s output limit are saved to a file when called directly. Lists are saved as JSONL.
- `atspi.subscribe` returns the `path` to a live JSONL file shared by all subscriptions in the run. If the connection breaks, Pi records `{"method":"disconnect"}`. Reconnecting doesn’t restore subscriptions.

Computer deletes these files when the run finishes or is cancelled.

### Accessibility on KDE

KDE and other Qt applications can be missing from accessibility results until accessibility is enabled for the desktop session. `capture` and `input` don’t depend on this setting. Bitter Computer doesn’t change it. To enable it yourself, run this in the desktop session:

```sh
gdbus call --session -d org.a11y.Bus -o /org/a11y/bus -m org.freedesktop.DBus.Properties.Set org.a11y.Status IsEnabled '<true>'
```

The setting persists. In a test session with Plasma 6.3 and Qt 6.8, a running Qt application appeared without a restart. This hasn’t been checked on other versions.

Don’t use accessibility bounds as screen positions on Wayland. Take positions from a capture.

### Timeouts and partial input

The default reply timeout is 30 seconds. Set `timeoutMs` to change it or use `0` to wait indefinitely.

If an `input` call times out or is cancelled, Pi closes its input connection. Some events may already have been delivered. Other input calls waiting on that connection fail too. Pi never sends them again. Captures and accessibility calls use a separate connection and continue.

`submitted` counts events handed to the operating system. It doesn’t confirm that an application reacted.

## Socket path

- **Linux:** `$XDG_RUNTIME_DIR/bitter-computer/control.sock`, using `/run/user/<uid>` if `XDG_RUNTIME_DIR` is unset or empty.
- **macOS:** `~/Library/Caches/bitter-computer/control.sock`. The macOS helper isn’t supported yet.

Set `BITTER_COMPUTER_SOCKET` to use another path. Pi writes result files on the computer running Pi.
