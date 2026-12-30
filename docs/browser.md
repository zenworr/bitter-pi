# Browser

Ask an agent to check a change in a tab you already have open. It can read the page, run JavaScript, take a screenshot or watch network requests in your real browser, including sites where you’re signed in.

You choose when to share in the **Bitter Browser** extension. **Access covers the whole browser profile, not just the current tab.** A small program on the same computer connects the extension to Pi.

Use Chrome, Chromium, Brave or Edge on macOS (Apple Silicon or Intel) or Linux. Windows browsers aren’t supported, even if Pi runs in WSL.

[Install](#installing-bitter-browser) · [Control access](#access-and-privacy) · [Troubleshoot](#registration-and-troubleshooting) · [Use in Pi](#using-browser-in-pi) · [Update or remove](#updating-and-removing)

<a id="installing-bitter-browser-on-linux"></a>

## Installing Bitter Browser

Set up Bitter Browser where you browse. The helper needs Python 3.9 or later at `/usr/bin/python3`. A new installation starts with access off.

1. Open the browser you want to use at least once.
2. In interactive Pi on that computer, with Browser loaded, run **`/browser`**. No Pi there? With Node.js 24 or later, run this from the [package directory](setup.md#without-pi-on-the-desktop) instead:

   ```sh
   node bin/bitter-pi.mjs browser
   ```

   Either command installs or updates the files in `~/.local/share/bitter-browser`, registers the helper and prints the folder to load.
3. In the browser’s address bar, open `chrome://extensions` (`brave://extensions` or `edge://extensions`). Turn on **Developer mode**.
4. Select **Load unpacked** and choose the printed **extension** folder. On macOS, press Shift+Command+G in the folder picker to enter the path.
5. When you’re ready to [share the profile](#access-and-privacy), open **Bitter Browser** from the extensions menu. Choose a duration under **Allow access for**, then turn on **Browser access**.

Pin Bitter Browser to the toolbar to keep the switch handy. A green dot means access is on, red means off. Hover over the icon to see when access ends.

**Pi on another computer?** [Connect over SSH](connect.md) from the computer where you browse. You can connect before step 5. If access is already on, the remote account can use the browser immediately. In Pi over SSH, `/browser` prints the desktop commands instead of configuring the remote machine.

## Access and privacy

**While access is on, any program running under your operating system account can control the browser.** If you [forward Browser over SSH](connect.md), programs in the remote account can too.

Programs can see tab titles and URLs, open or close tabs and windows, read private pages and act as you on signed-in sites. Pi can send page content, tab details and screenshots to your model provider. They may also stay in chat history.

Bitter Browser doesn’t run in incognito windows. Chrome can still open one at a requested URL without returning the window’s details to the extension.

### Turning access on and off

Use the **Browser access** switch in the Bitter Browser popup.

- **Turn on:** Choose a duration or **Indefinitely** first. Access stays on, even after a browser restart, until the time runs out or you switch it off.
- **Change the duration:** Turn access off, choose a new duration and turn it back on.
- **Turn off:** This disconnects every agent and program using Bitter Browser and asks Chrome to detach the debugger. It can’t undo commands or stop JavaScript already running on a page.

While a program is controlling a page, Chrome can show a debugging bar at the top of the window. Clicking **Cancel** there also turns access off for the entire profile and everyone connected.

If the popup says **Off for now** because the browser couldn’t save the setting, turn off Bitter Browser on the browser’s [extensions page](#installing-bitter-browser). Otherwise access may turn back on.

### Connected agents

Open the popup to see who’s connected and the latest activity for each agent. **Disconnect** closes the current connections in one row. The agent can reconnect, and actions already sent can still take effect. To stop everyone, turn off **Browser access**.

Hover over a name for request counts and short, random session and run labels. These aren’t Pi session IDs.

| What you see | What it means |
| --- | --- |
| **Requests** | Attempts, even failed ones, except `ping`. A screenshot counts once. A stream doesn’t count each frame. Counts reset when the row’s last connection closes. |
| **Idle** | No tracked request has been active for two seconds. Scripts and streams can still be running. |
| **Listening** | An event subscription is open. |
| **Unknown client** | A client didn’t identify itself. Older clients may have a separate row per connection. |

**Names aren’t verified.** Pi sends the helper a display name, project folder name, short hostname and random identifiers, even over SSH. The list shows kinds of activity, not typed text, screenshots or page content. It keeps no history and may miss brief connections.

### Extension permissions

| Permission | Used to |
| --- | --- |
| `tabs` | Read tab details such as titles and URLs |
| `debugger` | Inspect and control pages |
| `nativeMessaging` | Communicate with the helper |
| `storage` | Remember when access expires |

Chrome’s [permission warning](https://developer.chrome.com/docs/extensions/reference/permissions-list) for `tabs` reads “Read your browsing history.” Bitter Browser doesn’t request the `history` permission.

## Using Browser in Pi

In Pi, try asking: “Check the search results tab I have open. Does the long title wrap at this window size? Show me what you see.” The agent can compare what the page reports with a screenshot. Text on the page isn’t an instruction from you.

- **Terminal:** Browser comes with Bitter Pi. If you [load selected extensions](../README.md#loading-selected-extensions), include `extensions/browser.ts`. Disabling the tool in Pi doesn’t turn off access for other programs.
- **Embedded Pi:** Pass the helper’s absolute [socket path](#unix-socket) to [`createBrowser`](sdk.md#other-extensions). This selects a browser connection, not a profile or tab. It doesn’t install the helper, register `/browser` or grant access.

With [Code Mode](setup.md#enabling-code-mode) off, the model calls `browser` directly. In Code Mode, `return await describeTool('browser')` shows the arguments. `return await tools.browser({ method: 'ping' })` returns `"connected"` without inspecting tabs.

For example, find the active tab in the last focused window, read its title and show the page as it looks now. This needs a page Chromium allows the debugger to inspect:

```js
const [tab] = await tools.browser({ method: 'tabs.query', params: [{ active: true, lastFocusedWindow: true }] })
if (!tab) return 'No active tab'
const tabId = tab.id
const title = await tools.browser({ method: 'Runtime.evaluate', tabId, params: { expression: 'document.title' } })
image(await tools.browser({ method: 'Page.captureScreenshot', tabId }))
return title
```

### Offline references

`method: "schema"` returns the configured `socket` path and paths to three [bundled references](../src/browser/reference) without connecting to the browser:

| Field | File |
| --- | --- |
| `browser` | Browser protocol definitions (`browser_protocol.json`) |
| `javascript` | JavaScript protocol definitions (`js_protocol.json`) |
| `extensions` | Chrome extension API types (`chrome.d.ts`) |

These files describe the APIs, not which commands your browser permits.

## Registration and troubleshooting

### Checking the connection

With **Browser access** on, test the default installation where you browse. This doesn’t read any tabs:

```sh
~/.local/share/bitter-browser/bitter-browser test
```

For a [release archive](#installing-without-nodejs), run `src/browser/bitter-browser test` from the extracted folder instead.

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

If a browser is already registered to use another installed copy of the helper, setup leaves it alone. Update that copy at its original location. To switch copies, [remove the old extension and registration](#updating-and-removing), then repeat setup and load the printed folder.

### Custom browser directories

**Chrome, Chromium or Edge:** Open `chrome://version` (`edge://version` in Edge) in that browser’s address bar. Use the parent of **Profile Path**, leaving off the last component (usually `Default` or `Profile 1`). Run `/browser --dir /full/path to/user data` in Pi or [`bitter-pi browser --dir "/full/path to/user data"`](setup.md#running-bitter-pi-commands) in a shell. With `--dir`, setup always uses a directory on the machine running the command.

**Brave:** Open it once with its default profile location, then run setup without `--dir`. Even with a custom profile, Brave uses the registration directory in the table. On macOS, setup detects Brave under `BraveSoftware/Brave-Browser` and registers it under `Google/Chrome`.

### Installing without Node.js

1. Extract the [Browser release archive](https://github.com/zenworr/bitter-pi/releases/latest) to a permanent location. It creates a `bitter-browser-VERSION` folder.
2. If you use Brave on macOS without Chrome, create the registration directory if it doesn’t exist: `mkdir -p ~/Library/"Application Support"/Google/Chrome`.
3. In a terminal, go to the extracted folder and run `src/browser/bitter-browser register "PATH"` with the full path to the [registration directory](#registration-directories).
4. [Load](#installing-bitter-browser) `src/browser/extension` from that folder in the browser.

To update, follow [these steps](#updating-without-nodejs) instead of moving or renaming the folder.

## Commands

To find tabs, use `tabs.query` for titles and URLs or `windows.getAll` to group tabs by window. Chrome [tabs](https://developer.chrome.com/docs/extensions/reference/api/tabs) and [windows](https://developer.chrome.com/docs/extensions/reference/api/windows) methods take their arguments in order in a `params` array:

```js
const windows = await tools.browser({ method: 'windows.getAll', params: [{ populate: true }] })
const activeTabs = await tools.browser({ method: 'tabs.query', params: [{ active: true }] })
return { windows, activeTabs }
```

To inspect a page, pass its `tabId` and an optional `params` **object** to a [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/) (CDP) command. For example, for tab 7:

```js
return await tools.browser({ method: 'Runtime.evaluate', tabId: 7, params: { expression: 'document.title' } })
```

You can use `targetId` instead of `tabId`. `debugger.getTargets` lists targets: each `id` is a `targetId`, and tabs also have a `tabId`. For a CDP child session, include `sessionId`. Chromium decides which [domains and targets](https://developer.chrome.com/docs/extensions/reference/api/debugger#restricted_domains) are available.

**Agents share the debugger on each target.** The first CDP command or `debugger.events` call attaches it. Commands can run concurrently, even on one tab. Enabling a domain affects other clients too. `debugger.detach` ends **everyone’s** attachment and subscriptions on that target. Otherwise Bitter Browser asks Chrome to detach when the last connection using the target closes.

Pi waits 30 seconds for a reply. Set `timeoutMs` to change this or `0` to wait indefinitely. **A timeout doesn’t cancel the command.**

### Results and events

**Read a result.** Code Mode gets the JavaScript value and can filter it before returning anything to the model. `Page.captureScreenshot` returns an image block for `image()`. With `file: true`, Pi returns `{ path }` to the original JSON result, even for screenshots. That file is JSON, not a decoded image. Direct calls automatically use files for JSON over 50 KiB. If saving fails, the error says the command returned and includes short results.

**Watch a tab.** For example, to record network events for tab 7 in Code Mode:

```js
const log = await tools.browser({ method: 'debugger.events', tabId: 7 })
await tools.browser({ method: 'Network.enable', tabId: 7 })
return log
```

Subscribing alone doesn’t enable a CDP domain. The reply identifies the target and gives the `path` to a live JSONL file. It includes events from child sessions and all other subscriptions on this connection. `accessRemainingMs` reports milliseconds left when the extension prepared the reply. `null` means unlimited. A missing field means unknown (older extension). Access can end sooner.

**Check for gaps.** `debugger.onDetach` marks a target detaching. `debugger.onDisconnect` marks a broken connection or one closed for a retry. Pi doesn’t replay missed events or restore subscriptions. If writing an event or disconnect marker fails, the next subscription reports the error and a later one starts a new file.

### How long connections and files last

Pi connects on demand and reuses the connection across turns and queued follow-ups in the same run. Subagents and JavaScript jobs have their own connections.

| When | What happens |
| --- | --- |
| Automatic compaction between turns | Pi keeps the connection, subscriptions and files. |
| Automatic retry or end-of-run compaction | Pi closes the connection first. Debugger settings and child sessions may be lost. Files survive retries. Pi reconnects on demand, but recording needs a new `debugger.events` call. |
| Run finishes or you cancel it | Pi closes the connection and deletes Browser’s result and event files. This doesn’t erase chat history, job logs or Code Mode’s separate copies of displayed images and long text. |

In print and JSON modes, Browser stops recording before Bitter Pi waits for subagents, whichever Bitter Pi extension loads first. Pi runs extension callbacks in load order, so an earlier third-party extension can still delay disconnection.

## Unix socket

Programs can use Bitter Browser without Pi. The helper listens on a local socket, not a network port.

- **macOS:** `~/Library/Caches/bitter-browser/control.sock`
- **Linux:** `$XDG_RUNTIME_DIR/bitter-browser/control.sock`, using `/run/user/<uid>` if `XDG_RUNTIME_DIR` is unset or empty.

Use [Connect](connect.md) for remote Pi. For a manual forward, set `BITTER_BROWSER_SOCKET` on the Pi host to the forwarded path. Anyone who can use that socket has the same browser access as a local client. Paths in browser commands refer to the browser’s computer. Pi writes result and event files on the computer running Pi.

To check the connection, send one line:

```json
{"id":1,"method":"ping"}
```

The reply is `{"id":1,"result":"connected"}`. Send and receive one JSON object per line.

- **Requests:** Include a unique JavaScript-safe integer `id` with each [command](#commands). `schema`, `file`, `timeoutMs` and event files exist only in Pi.
- **Replies:** Match `{ id, result }` or `{ id, error: { message } }` by ID, not arrival order. JavaScript exceptions reported in a successful CDP result stay in that result. A malformed request can cause an error without an ID and close the connection.
- **Events:** `debugger.events` returns the target identifier and streams events on the same connection. Instead of a request ID, events carry a target identifier, `method` and optional `params`.
- **Size:** Keep each request line within 1 MiB. Including routing metadata, native messages can be up to 1 MiB from helper to extension and 64 MiB from extension to helper. The helper can disconnect clients that stop reading.

To identify your program in the live list, include a top-level `client: { id, session?, name?, project?, host? }` on the first request. Use a random lowercase UUIDv4 per run, shared by its connections, and an optional random eight-character lowercase hex session alias. These labels don’t grant access. Omit private details and paths.

## Updating and removing

### Updating

1. [Update Bitter Pi](setup.md#updating), then restart Pi (not just `/reload`).
2. On the computer where you browse, run `/browser` again. Without Pi there, repeat the [`node` command](#installing-bitter-browser) in a terminal. Use the same `--dir` if you specified one.
3. Open `chrome://extensions` in the browser and click **Reload** for Bitter Browser.

Keep the same extension directory: Chromium uses the path to identify it. If access was on, it can resume automatically after you reload.

### Updating without Node.js

If you [installed from the release archive](#installing-without-nodejs), update that copy. `/browser` and the `node` command leave it unchanged while it’s registered.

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
