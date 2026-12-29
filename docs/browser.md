# Browser

**Browser** lets Pi inspect pages, run JavaScript and capture screenshots in your existing tabs. You control access with a switch in the **Bitter Browser** extension, which connects to Pi through a small helper on your computer.

**Works with:** Chrome, Chromium, Brave and Edge on macOS (Apple Silicon and Intel) and Linux. Windows browsers aren’t supported, even if Pi runs in WSL.

[Install](#installing-bitter-browser) · [Control access](#access-and-privacy) · [Troubleshoot](#registration-and-troubleshooting) · [Use in Pi](#using-browser-in-pi) · [Update or remove](#updating-and-removing)

<a id="installing-bitter-browser-on-linux"></a>

## Installing Bitter Browser

Do this on the computer where you browse. **Installing doesn’t turn on access.** Read [what access allows](#access-and-privacy) before step 5.

1. Open the browser you want to use at least once.
2. In interactive Pi on that computer, with Browser loaded, run **`/browser`**. No Pi there? With Node.js 24 or later and Git, run this in a terminal instead:

   ```sh
   npx --allow-git=root github:zenworr/bitter-pi browser
   ```

   Either command installs or updates the files in `~/.local/share/bitter-browser`, registers the helper and prints the folder to load.
3. In the browser’s address bar, open `chrome://extensions` (`brave://extensions` or `edge://extensions`). Turn on **Developer mode**.
4. Select **Load unpacked** and choose the printed **extension** folder. On macOS, press Shift+Command+G in the folder picker to enter the path.
5. Open **Bitter Browser** from the browser’s extensions menu. Choose a duration under **Allow access for**, then turn on **Browser access**.

Pin Bitter Browser to the toolbar to keep the switch handy. A green dot means access is on and a red dot means it’s off. Hover over the icon to see when access ends.

**Pi on another computer?** Follow the steps above where you browse, then [connect over SSH](connect.md) from a terminal there. In Pi over SSH, `/browser` prints the desktop commands instead of configuring the remote machine.

## Access and privacy

**While access is on, any program running under your operating system account can control the browser.** If you [forward Browser over SSH](connect.md), programs in the remote account can too.

- **What they can do:** See tab titles and URLs, open or close tabs and windows, read private pages and act on sites where you’re signed in.
- **What’s covered:** The whole browser profile, not just the current tab. Bitter Browser doesn’t run in incognito windows. Chrome can still open one at a requested URL without returning the window’s details to the extension.
- **What can leave your computer:** Pi can send tab details, page content and screenshots to your model provider. They may also stay in chat history.

### Turning access on and off

Use the **Browser access** switch in the Bitter Browser popup.

- **Turn on:** Choose a duration or **Indefinitely** first. Access stays on, even after a browser restart, until the time runs out or you switch it off.
- **Change the duration:** Turn access off, choose a new duration and turn it back on.
- **Turn off:** This disconnects every agent and program using Bitter Browser and asks Chrome to detach the debugger. It can’t undo commands or stop JavaScript already running on a page.

While a program is controlling a page, Chrome can show a debugging bar at the top of the window. Clicking **Cancel** there also turns access off for the entire profile and everyone connected.

If the popup says **Off for now** because the browser couldn’t save the setting, turn off Bitter Browser on the browser’s [extensions page](#installing-bitter-browser). Otherwise access may turn back on.

### Connected agents

Open the Bitter Browser popup while access is on. Each row shows one connected agent and its latest activity. Hover over the name for counts by request type and short, random labels for the session and run. These aren’t Pi session IDs.

- **Requests** count attempts, including failed ones, but not `ping`. A screenshot request counts once, and a stream doesn’t add a request for each frame. Counts reset when the last connection in a row closes.
- **Idle** means no tracked request has been active for two seconds. Scripts or streams can still be running. An open event subscription shows **Listening** instead. A brief connection may end before the list refreshes.
- **Disconnect** closes that row’s current connections. It can’t undo actions already sent, and the agent can reconnect. To stop everyone, turn **Browser access** off.
- **Names aren’t verified.** Pi sends the helper a display name, project folder name, short hostname and random identifiers, including over forwarded connections. Older clients can appear as separate **Unknown client** rows.
- **The list keeps no history.** It shows categories of action, not typed text, screenshots or page content.

### Extension permissions

| Permission | Used to |
| --- | --- |
| `tabs` | Read tab details such as titles and URLs |
| `debugger` | Inspect and control pages |
| `nativeMessaging` | Communicate with the helper |
| `storage` | Remember when access expires |

Chrome’s [permission warning](https://developer.chrome.com/docs/extensions/reference/permissions-list) for `tabs` reads “Read your browsing history.” Bitter Browser doesn’t request the `history` permission.

## Registration and troubleshooting

### Checking the connection

With **Browser access** on, run this in a terminal on the computer where you browse. It doesn’t read any tabs:

```sh
~/.local/share/bitter-browser/bitter-browser test
```

`Connected` means the helper can reach the extension. If it can’t connect or **Browser access** won’t stay on:

- **Another profile may be using the connection.** Only one browser profile per operating system account can use the default socket at a time. Open the Bitter Browser popup in any other browser profile using it and turn access off there.
- **Python may be missing.** The helper requires `/usr/bin/python3` (Python 3.9 or later). On macOS, install Apple’s Command Line Tools if prompted. On Linux, install Python 3 with your distribution’s package manager.
- **The helper may not be registered.** Check for `NativeMessagingHosts/org.bitter_browser.host.json` in the browser’s [registration directory](#registration-directories). For Brave on macOS, look under `Google/Chrome`, not `BraveSoftware/Brave-Browser`.

### Registration directories

Setup finds the stable browsers you’ve opened and registers the helper in these directories. On Linux, `$XDG_CONFIG_HOME` replaces `~/.config` when set.

| Browser | macOS, under `~/Library/Application Support/` | Linux, under `~/.config/` |
| --- | --- | --- |
| Google Chrome | `Google/Chrome` | `google-chrome` |
| Chromium | `Chromium` | `chromium` |
| Brave | `Google/Chrome` | `BraveSoftware/Brave-Browser` |
| Microsoft Edge | `Microsoft Edge` | `microsoft-edge` |

If a browser is already registered to use another installed copy of the helper, setup leaves it alone. Update that copy at its original location. To switch from a previous Bitter Browser installation, remove its extension and its registration as described [below](#updating-and-removing), then repeat setup and load the printed folder.

### Custom browser directories

**Chrome, Chromium or Edge:** Open `chrome://version` (`edge://version` in Edge) in that browser’s address bar. Use the parent of **Profile Path**, leaving off the last component (usually `Default` or `Profile 1`). Run `/browser --dir /full/path to/user data` in Pi or [`bitter-pi browser --dir "/full/path to/user data"`](setup.md#running-bitter-pi-commands) in a shell. With `--dir`, setup always uses a directory on the machine running the command.

**Brave:** Open it once with its default profile location, then run setup without `--dir`. Even with a custom profile, Brave uses the registration directory in the table. On macOS, setup detects Brave under `BraveSoftware/Brave-Browser` and registers it under `Google/Chrome`.

### Installing without Node.js

1. Extract the [Browser release archive](https://github.com/zenworr/bitter-pi/releases/latest) to a permanent location. It creates a `bitter-browser-VERSION` folder.
2. If you use Brave on macOS without Chrome, create the registration directory if it doesn’t exist: `mkdir -p ~/Library/"Application Support"/Google/Chrome`.
3. In a terminal, go to the extracted folder and run `src/browser/bitter-browser register "PATH"` with the full path to the [registration directory](#registration-directories).
4. [Load](#installing-bitter-browser) `src/browser/extension` from that folder in the browser.

To update, follow [these steps](#updating-without-nodejs) instead of moving or renaming the folder.

## Using Browser in Pi

Browser is included in Bitter Pi. If you [load selected extensions](../README.md#loading-selected-extensions), include `extensions/browser.ts`. Disabling Browser in Pi doesn’t turn off access for other programs.

The model can call `browser` directly when [Code Mode](setup.md#enabling-code-mode) is off. In Code Mode, `await describeTool('browser')` describes the tool and `await tools.browser({ method: 'ping' })` checks the connection.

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

If Pi can’t save a result, the error says the command returned and includes the result if it’s short.

Direct calls automatically return a file path for JSON results over Pi’s output limit (50 KiB in Pi 1.10). Code Mode can process the whole value in JavaScript before applying its own output limit.

In Pi, `debugger.events` returns a target identifier and the `path` to a live JSONL file. `accessRemainingMs` is the number of milliseconds left when the extension prepared the reply. `null` means no time limit. If the field is missing (older extension), the limit is unknown. Access can end earlier.

All subscriptions on the connection share this file. `debugger.onDetach` means the debugger detached from a target. If the connection breaks or closes for a retry, Pi records `debugger.onDisconnect`. If Pi can’t write an event or disconnection to the file, the next subscription reports the error and later ones use a new file. Reconnecting doesn’t restore subscriptions or replay events.

Browser closes the connection when a run ends or you cancel it, and before an automatic retry or end-of-run compaction. Debugger settings and child sessions may not survive detachment. Result and event files last through automatic retries. Pi deletes them when the run finishes or you cancel it. After a retry, Pi connects again on demand, but recording stays stopped until the next `debugger.events` call. Automatic compaction between turns keeps the connection and files. Deleting these files doesn’t delete conversation history, job logs or separate files Pi’s Code Mode saves for displayed images and long text output.

In print and JSON modes, Browser stops recording before Bitter Pi waits for subagents, regardless of which Bitter Pi extension loads first. Pi runs extension callbacks in load order, so an earlier third-party extension can still delay disconnection.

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

### Updating

1. [Update Bitter Pi](setup.md#updating), then restart Pi (not just `/reload`).
2. On the computer where you browse, run `/browser` again. Without Pi there, repeat the [`npx` command](#installing-bitter-browser) in a terminal. Use the same `--dir` if you specified one.
3. Open `chrome://extensions` in the browser and click **Reload** for Bitter Browser.

Keep the same extension directory: Chromium uses the path to identify it.

### Updating without Node.js

If you [installed from the release archive](#installing-without-nodejs), update that copy. `/browser` and the `npx` command leave it unchanged while it’s registered.

1. Extract the new archive to a temporary location.
2. Copy its files over the original installation. Keep the original folder’s path, even if its name contains an older version:

   ```sh
   cp -R "/path/to/new/bitter-browser-VERSION/src/browser/." "/path/to/original/bitter-browser-VERSION/src/browser/"
   ```

   This replaces the `bitter-browser` helper and the contents of the `extension` folder beside it, and adds any new files.
3. Open `chrome://extensions` in the browser and click **Reload** for Bitter Browser. You don’t need to register or load it again.

### Removing

1. Open `chrome://extensions` in the browser and remove Bitter Browser.
2. On the same computer, delete `NativeMessagingHosts/org.bitter_browser.host.json` from the [registration directory](#registration-directories) when no other profile uses it. On macOS, keep the file under `Google/Chrome` if you still use Bitter Browser in Chrome or Brave.
3. When no browser uses the helper, delete `~/.local/share/bitter-browser` too.

To disable the tool in Pi as well, run `pi config` in a terminal on the computer running Pi.
