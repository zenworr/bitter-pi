# Browser

**Browser** lets Pi inspect pages, run JavaScript and capture screenshots in your existing tabs. The **Bitter Browser** extension adds an access switch to Chromium’s toolbar. A small helper connects Pi and other local programs to the extension.

**Supported systems:** macOS (Apple Silicon and Intel) and Linux. The helper runs on the same computer as the browser. Windows browsers aren’t supported, even if Pi runs in WSL.

## Access and privacy

**While access is on, any program running under your operating system account can control the browser.** It can see tab titles and URLs, open or close tabs and windows, read private pages and act on sites where you’re signed in. Access covers the whole browser profile, not just the current tab. Pi can send tab details, page content and screenshots to your model provider. They may also stay in chat history.

Bitter Browser doesn’t run in incognito windows. Chrome can still open one at a requested URL without returning the window’s details to the extension.

In the Bitter Browser popup, choose a duration or **Indefinitely** before turning on **Browser access**. To change the duration later, turn **Browser access** off, choose a new duration and turn it back on. Turning access off disconnects all agents and programs using Bitter Browser. Access stays on, even after a browser restart, until the time runs out or you switch it off.

While Pi or another program is controlling a page, Chrome can show a debugging bar at the top of the browser window. Clicking **Cancel** there, or turning **Browser access** off in the Bitter Browser popup, ends access for the entire profile, for every connected agent and program. Bitter Browser disconnects them and asks Chrome to detach the debugger. This can’t undo commands or stop JavaScript already running on a page.

If the popup warns that access is **Off for now** because the browser couldn’t save the setting, disable Bitter Browser on the browser’s [extensions page](#installing-bitter-browser). Otherwise access may turn back on.

While access is on, click **Bitter Browser** in the browser toolbar or extensions menu to see connected agents. Each row shows the current action and how many actions the agent has taken. After two seconds without activity, it shows **Idle**, or **Listening** if the agent is subscribed to events. Hover over the name for short session and run IDs and counts by type of action.

Pi sends a display name, project folder name, short hostname and random identifiers to the Browser helper, including over forwarded connections. The list shows categories, not typed text, screenshots or page content. It keeps no history. Older clients can appear as separate **Unknown client** rows.

In the popup, **Disconnect** closes that row’s current connections. It can’t undo actions already sent. Names aren’t verified. Agents can reconnect. To stop everyone, turn **Browser access** off.

Bitter Browser uses four Chromium permissions: `tabs` to read tab details such as titles and URLs, `debugger` to inspect and control pages, `nativeMessaging` to communicate with the helper and `storage` to remember when access expires. Chrome’s [permission warning](https://developer.chrome.com/docs/extensions/reference/permissions-list) for `tabs` reads “Read your browsing history.” Bitter Browser doesn’t request the `history` permission.

<a id="installing-bitter-browser-on-linux"></a>

## Installing Bitter Browser

On the computer where you browse, open Chrome, Chromium, Brave or Edge once. Then run `/browser` in interactive Pi on that computer, with Browser loaded.

Without Pi on that computer, run [`bitter-pi browser`](../README.md#desktop-setup) in a terminal. Both commands install or update the helper and extension in `~/.local/share/bitter-browser` and register the helper with the browsers they find. Neither command loads the extension or turns on access.

1. In the browser’s address bar, open `chrome://extensions` (`brave://extensions` or `edge://extensions`). On that page, enable **Developer mode**.
2. On the same page, select **Load unpacked**. In the folder picker, choose the **extension** folder printed by setup. On macOS, press Shift+Command+G in the picker to enter the path.
3. Open **Bitter Browser** from the browser’s extensions menu. In its popup, choose a duration and turn on **Browser access**. You can pin Bitter Browser to the toolbar. On its icon, a green dot means access is on. A red dot means it’s off.

If Pi runs on another computer, [forward Browser over SSH](connect.md) from a terminal on the computer where you browse. In Pi over SSH, `/browser` prints the desktop commands instead of configuring the remote machine. With `--dir`, setup always uses a directory on the machine running the command.

### Registration and troubleshooting

The helper requires `/usr/bin/python3` (Python 3.9 or later). On macOS, install Apple’s Command Line Tools if prompted. On Linux, install Python 3 with your distribution’s package manager if it’s missing.

Setup finds the stable browsers you’ve opened and registers the helper in these directories. On Linux, `$XDG_CONFIG_HOME` replaces `~/.config` when set.

| Browser | macOS, under `~/Library/Application Support/` | Linux, under `~/.config/` |
| --- | --- | --- |
| Google Chrome | `Google/Chrome` | `google-chrome` |
| Chromium | `Chromium` | `chromium` |
| Brave | `Google/Chrome` | `BraveSoftware/Brave-Browser` |
| Microsoft Edge | `Microsoft Edge` | `microsoft-edge` |

Without Node.js, extract the [Browser release archive](https://github.com/zenworr/bitter-pi/releases/latest) to a permanent location. From there run `src/browser/bitter-browser register "PATH"` with the registration directory above, then load `src/browser/extension` as described above.

For a custom Chrome, Chromium or Edge directory, open `chrome://version` (`edge://version` in Edge) in that browser’s address bar. Use the parent of **Profile Path**, leaving off the last component (usually `Default` or `Profile 1`). Run `/browser --dir /full/path to/user data` in Pi or `bitter-pi browser --dir "/full/path to/user data"` in a shell.

For Brave, open it once with its default profile location, then run setup without `--dir`. Even with a custom profile, Brave uses the registration directory in the table. On macOS, setup detects Brave under `BraveSoftware/Brave-Browser` and registers it under `Google/Chrome`.

If a browser is already registered to use another installed copy of the helper, setup leaves it alone. Update that copy at its original location. To switch from a previous Bitter Browser installation, remove its extension and its registration as described [below](#updating-and-removing), then repeat setup and load the printed folder.

To check the local connection without reading any tabs, run this in a terminal on the computer where you browse:

```sh
~/.local/share/bitter-browser/bitter-browser test
```

`Connected` means the helper can reach the extension. Only one browser profile per operating system account can use the default socket at a time. If **Browser access** won’t stay on, open the Bitter Browser popup in any other browser profile using it and turn access off there. Check for `NativeMessagingHosts/org.bitter_browser.host.json` in the registration directory. For Brave on macOS, look under `Google/Chrome`, not `BraveSoftware/Brave-Browser`.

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
- `debugger.detach` detaches all clients from the target and ends their subscriptions. Otherwise, Bitter Browser asks Chrome to detach when the last connection using that target closes.
- `ping` returns `"connected"` without inspecting tabs.

### Results and events

Code Mode receives JavaScript values. `Page.captureScreenshot` returns an image block for `image()`. With `file: true`, Browser returns `{ path }` to the original JSON result, even for screenshots. The file contains JSON, not a decoded image.

Direct calls automatically return a file path for JSON results over Pi’s output limit (50 KiB in Pi 1.10). Code Mode can process the whole value in JavaScript before applying its own output limit.

In Pi, `debugger.events` returns a target identifier and the `path` to a live JSONL file. All subscriptions on the connection share this file. `debugger.onDetach` means the debugger detached from a target. If the connection breaks, Pi records `debugger.onDisconnect`. If Pi can’t write an event or disconnection to the file, the next subscription reports the error and later ones use a new file. Reconnecting doesn’t restore subscriptions or replay events.

When a run ends or you cancel it, Browser closes the connection and deletes its result and event files. This happens before manual or end-of-run compaction. Debugger settings and child sessions may not survive detachment. Automatic compaction between turns in the same run keeps the connection and files. If Pi starts another run to retry or continue, it connects again on demand. This doesn’t delete conversation history, job logs or separate files Pi’s Code Mode saves for displayed images and long text output.

Pi runs extension callbacks in load order. If you load extensions individually, put Browser before Agents and Jobs. Otherwise, in print and JSON modes, Browser can keep recording events while Pi waits for subagents.

The default reply timeout is 30 seconds. Set `timeoutMs` to change it or use `0` to wait indefinitely. Timing out doesn’t cancel the command.

## Unix socket

Programs can use Bitter Browser without Pi. The helper listens on a local socket, not a network port.

- **macOS:** `~/Library/Caches/bitter-browser/control.sock`
- **Linux:** `$XDG_RUNTIME_DIR/bitter-browser/control.sock`, using `/run/user/<uid>` if `XDG_RUNTIME_DIR` is unset or empty.

Use [Connect](connect.md) for remote Pi. For a manual forward, set `BITTER_BROWSER_SOCKET` on the Pi host to the forwarded path. Anyone who can use that socket has the same browser access as a local client. Paths in browser commands refer to the browser’s computer. Pi writes result and event files on the computer running Pi.

Send and receive one JSON object per line. Include a unique JavaScript-safe integer `id` with each [command](#commands). For example, `{"id":1,"method":"ping"}` returns `{"id":1,"result":"connected"}`.

The first request on a connection can include a top-level `client: { id, session?, name?, project?, host? }` for the live list. Use a random lowercase UUIDv4 per run, shared by its connections, and an optional random eight-character lowercase hex session alias. These labels are only for display and don’t grant access. Omit private details and paths.

Replies arrive as `{ id, result }` or `{ id, error: { message } }`, possibly out of order. JavaScript exceptions reported in a successful CDP result remain part of that result. Malformed requests can produce an error without an ID and close the connection.

`debugger.events` returns the target identifier and streams events on the same connection. Events carry `method`, optional `params` and a target identifier instead of a request ID. `schema`, `file`, `timeoutMs` and event files are Pi features.

Keep each request line within 1 MiB. Native messages, including routing metadata, are limited to 1 MiB from helper to extension and 64 MiB from extension to helper. The helper can disconnect clients that stop reading.

## Updating and removing

After [updating Bitter Pi](../README.md#updating-and-removing), restart Pi (not just `/reload`) and run `/browser` again on the computer where you browse. Without Pi there, repeat `bitter-pi browser` in a terminal with the updated package. Use the same `--dir` if you specified one. Then open `chrome://extensions` in the browser and click **Reload** for Bitter Browser. Keep the same extension directory: Chromium uses the path to identify it.

To uninstall Bitter Browser, open `chrome://extensions` in the browser and remove it there. On the same computer, delete `NativeMessagingHosts/org.bitter_browser.host.json` from the [registration directory](#installing-bitter-browser) when no other profile uses it. On macOS, keep the file under `Google/Chrome` if you still use Bitter Browser in Chrome or Brave.

When no browser uses the helper, delete `~/.local/share/bitter-browser` too. To disable the tool in Pi as well, run `pi config` in a terminal on the computer running Pi.
