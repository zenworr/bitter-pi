# Browser

**Browser** lets Pi inspect pages, run JavaScript and capture screenshots in your existing tabs. The **Bitter Browser** extension adds an access switch to Chromium’s toolbar. A small helper connects Pi and other local programs to the extension.

**Supported systems:** macOS (Apple Silicon and Intel) and Linux. The helper runs on the same computer as the browser. Windows browsers aren’t supported, even if Pi runs in WSL.

## Access and privacy

**While access is on, any program running under your operating system account can control the browser.** It can see tab titles and URLs, open or close tabs and windows, read private pages and act on sites where you’re signed in. Access covers the whole browser profile, not just the current tab. Tab details, page content and screenshots that Pi sends to the model go to your model provider.

Bitter Browser doesn’t run in incognito windows. Chrome can still open one at a requested URL without returning the window’s details to the extension.

Choose a duration or **Indefinitely**. Access stays on across browser restarts until the deadline or until you switch it off. Turning it off disconnects clients and detaches the debugger. It can’t undo commands or stop JavaScript already running on a page.

Bitter Browser uses four Chromium permissions: `tabs` to read tab details such as titles and URLs, `debugger` to inspect and control pages, `nativeMessaging` to communicate with the helper and `storage` to remember when access expires. Chrome’s [permission warning](https://developer.chrome.com/docs/extensions/reference/permissions-list) for `tabs` reads “Read your browsing history.” Bitter Browser doesn’t request the `history` permission.

<a id="installing-bitter-browser-on-linux"></a>

## Installing Bitter Browser

Use a Chromium-based browser that supports native messaging and [`chrome.debugger`](https://developer.chrome.com/docs/extensions/reference/api/debugger). The helper requires Python 3.9 or later. Run `/usr/bin/python3 --version` to check.

- **macOS:** If prompted, install Apple’s Command Line Tools.
- **Linux:** If `/usr/bin/python3` is missing, install Python 3 with your distribution’s package manager.

If you [installed Bitter Pi](../README.md#installation), run `pi list` and change to the directory shown under `bitter-pi`. Otherwise, download `bitter-browser-<version>.tar.gz` from the [latest release](https://github.com/zenworr/bitter-pi/releases/latest), extract it and change to the extracted directory.

Copy the helper and extension to a permanent location:

```sh
mkdir -p ~/.local/share/bitter-browser
cp -R src/browser/bitter-browser src/browser/extension ~/.local/share/bitter-browser/
```

The `register` command puts a file in `NativeMessagingHosts` under the directory you specify. These are the default registration directories for stable releases:

| Browser | macOS, under `~/Library/Application Support/` | Linux, under `~/.config/` |
| --- | --- | --- |
| Google Chrome | `Google/Chrome` | `google-chrome` |
| Chromium | `Chromium` | `chromium` |
| Brave | `Google/Chrome` | `BraveSoftware/Brave-Browser` |
| Microsoft Edge | `Microsoft Edge` | `microsoft-edge` |

For Chrome, Chromium and Edge, check `chrome://version` (`edge://version` in Edge). Use the parent of **Profile Path**, leaving off the last component (usually `Default` or `Profile 1`).

**Brave** uses the default registration directory even with a custom profile path. On macOS, Brave shares Google Chrome’s registration even if Chrome isn’t installed. The `mkdir` command below creates the directory if needed.

Run the commands for your system, substituting your registration directory for the one shown.

**macOS (Chrome and Brave)**

```sh
mkdir -p "$HOME/Library/Application Support/Google/Chrome"
~/.local/share/bitter-browser/bitter-browser register "$HOME/Library/Application Support/Google/Chrome"
```

**Linux (Chrome)**

```sh
~/.local/share/bitter-browser/bitter-browser register ~/.config/google-chrome
```

Registration tells the browser where the helper is and which extension can launch it. Keep the `extension` directory next to the helper. If the registration points to an old copy, run `register` from the new copy with the same registration directory. It replaces only a matching Bitter Browser registration. If it reports `Registration already exists`, it leaves the file at the printed path untouched.

1. Open `chrome://extensions` (`brave://extensions` or `edge://extensions`) and enable **Developer mode**.
2. Select **Load unpacked** and choose `~/.local/share/bitter-browser/extension`. On macOS, press Shift+Command+G to enter the path.
3. Open **Bitter Browser** from the extensions menu, choose a duration and turn access on. You can pin Bitter Browser to the toolbar. A green dot means access is on. A red dot means it’s off.

To check the local connection without reading any tabs, run:

```sh
~/.local/share/bitter-browser/bitter-browser test
```

`Connected` means the helper can reach the extension. Only one browser profile per operating system account can use the default socket at a time. If the switch won’t stay on, turn off Bitter Browser in any other profile using it. Check for `NativeMessagingHosts/org.bitter_browser.host.json` in the registration directory. For Brave on macOS, look under `Google/Chrome`, not `BraveSoftware/Brave-Browser`.

## Using Browser in Pi

Browser is included in Bitter Pi. If you [load selected extensions](../README.md#loading-selected-extensions), include `extensions/browser.ts`. Disabling Browser in Pi doesn’t turn off access for other programs.

The model can call `browser` directly when [Code Mode](../README.md#enabling-code-mode) is off. In Code Mode, `await api('browser')` describes the tool and `await tools.browser({ method: 'ping' })` checks the connection.

Pi connects on the first command that needs the browser and reuses the connection across turns in the same run, including queued follow-ups. Subagents and JavaScript jobs use their own connections.

### Offline references

`method: "schema"` returns the configured `socket` path and paths to three [bundled references](../src/browser/reference) without connecting to the browser:

| Field | File |
| --- | --- |
| `browser` | Browser protocol definitions (`browser_protocol.json`) |
| `javascript` | JavaScript protocol definitions (`js_protocol.json`) |
| `extensions` | Chrome extension API types (`chrome.d.ts`) |

These files describe the APIs, not which commands your browser permits.

## Commands

`debugger.getTargets` lists targets. Each `id` is a `targetId`. Tabs also have a `tabId`.

Chrome [tabs](https://developer.chrome.com/docs/extensions/reference/api/tabs) and [windows](https://developer.chrome.com/docs/extensions/reference/api/windows) methods take a positional array in `params`. `tabs.query` returns tab details including titles and URLs. [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/) (CDP) commands take either `tabId` or `targetId`, an optional `params` object and, for a CDP child session, a `sessionId`.

```js
await tools.browser({ method: 'windows.getAll', params: [{ populate: true }] })
await tools.browser({ method: 'tabs.query', params: [{ active: true }] })
await tools.browser({ method: 'Runtime.evaluate', tabId: 7, params: { expression: 'document.title' } })
```

The first CDP command attaches the debugger. Commands can run concurrently on the same tab. Clients share the attachment, so enabling a domain or detaching affects everyone using that target. Chromium determines which [domains and targets](https://developer.chrome.com/docs/extensions/reference/api/debugger#restricted_domains) are available.

- `debugger.events` attaches if needed and subscribes to events from the target and its child sessions. Subscribing doesn’t enable CDP domains. Network events, for instance, require `Network.enable`.
- `debugger.detach` detaches all clients from the target and ends their subscriptions. Otherwise, Bitter Browser releases the debugger when the last connection using that target closes.
- `ping` returns `"connected"` without inspecting tabs.

### Results and events

Code Mode receives JavaScript values. `Page.captureScreenshot` returns an image block for `image()`. With `file: true`, Browser returns `{ path }` to the original JSON result, even for screenshots. The file contains JSON, not a decoded image.

Direct calls automatically return a file path for JSON results over Pi’s output limit (50 KiB in Pi 1.10). Code Mode can process the whole value in JavaScript before applying its own output limit.

In Pi, `debugger.events` returns a target identifier and the `path` to a live JSONL file. All subscriptions on the connection share this file. `debugger.onDetach` means the debugger detached from a target. If the connection breaks, Pi records `debugger.onDisconnect`. Reconnecting doesn’t restore subscriptions or replay events.

When a run ends or you cancel it, Browser closes the connection and deletes its result and event files. This happens before manual or end-of-run compaction. Automatic compaction between turns in the same run keeps the connection and files. If Pi starts another run to retry or continue, it connects again on demand. Text already in the conversation or saved in a job log remains there.

Pi runs extension callbacks in load order. If you load extensions individually, put Browser before Agents and Jobs. Otherwise, in print and JSON modes, Browser can keep recording events while Pi waits for subagents.

The default reply timeout is 30 seconds. Set `timeoutMs` to change it or use `0` to wait indefinitely. Timing out doesn’t cancel the command.

## Unix socket

Programs can use Bitter Browser without Pi. The helper listens on a local socket, not a network port.

- **macOS:** `~/Library/Caches/bitter-browser/control.sock`
- **Linux:** `$XDG_RUNTIME_DIR/bitter-browser/control.sock`, using `/run/user/<uid>` if `XDG_RUNTIME_DIR` is unset or empty.

If you forward the socket to a computer running Pi, set `BITTER_BROWSER_SOCKET` there to the forwarded path. Anyone who can use that socket has the same browser access as a local client. Paths in browser commands refer to the browser’s computer. Pi writes result and event files on the computer running Pi.

Send and receive one JSON object per line. Include a unique JavaScript-safe integer `id` with each [command](#commands). For example, `{"id":1,"method":"ping"}` returns `{"id":1,"result":"connected"}`.

Replies arrive as `{ id, result }` or `{ id, error: { message } }`, possibly out of order. JavaScript exceptions reported in a successful CDP result remain part of that result. Malformed requests can produce an error without an ID and close the connection.

`debugger.events` returns the target identifier and streams events on the same connection. Events carry `method`, optional `params` and a target identifier instead of a request ID. `schema`, `file`, `timeoutMs` and event files are Pi features.

Keep each request line within 1 MiB. Native messages, including routing metadata, are limited to 1 MiB from helper to extension and 64 MiB from extension to helper. The helper can disconnect clients that stop reading.

## Updating and removing

To update, repeat the [file copy](#installing-bitter-browser) with the new files, then click **Reload** for Bitter Browser in `chrome://extensions`. Keep the same directory: Chromium uses its path to identify the extension. You don’t need to register it again. If you also updated Bitter Pi, [reload Pi](../README.md#installation) after active jobs and agents finish.

To uninstall Bitter Browser, remove it from `chrome://extensions`. Delete `NativeMessagingHosts/org.bitter_browser.host.json` from the [registration directory](#installing-bitter-browser) when no other profile uses it. On macOS, keep the file under `Google/Chrome` if you still use Bitter Browser in Chrome or Brave.

When no browser uses the helper, delete `~/.local/share/bitter-browser`. To disable the tool in Pi as well, use `pi config`.
