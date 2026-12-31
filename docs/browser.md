# Browser

Browser lets the agent work in the Chromium browser you already use, including sites where you’re signed in. It can read a page, click through a form, run JavaScript, take a screenshot or watch network requests. For example:

> Check the search results tab I have open. Does the long title wrap at this window size? Show me what you see.

There are two parts. **Browser** is the extension in Pi that gives the agent its tool. **Bitter Browser** is the extension in your browser, where you turn access on and off. A small helper program on the same computer connects them.

It works with Chrome, Chromium, Brave and Edge on Linux and on macOS (Apple Silicon or Intel). Windows browsers aren’t supported, even if Pi runs in WSL.

[Install](#installing-bitter-browser) · [Access and privacy](#access-and-privacy) · [Use it](#using-browser-in-pi) · [Troubleshoot](#troubleshooting) · [Update or remove](#updating-and-removing)

<a id="installing-bitter-browser-on-linux"></a>

## Installing Bitter Browser

Install it on the computer where you browse. The helper needs Python 3.9 or later at `/usr/bin/python3`.

1. Open the browser you want to use at least once.
2. In the Pi CLI on that computer, run `/browser`. If the Pi CLI isn’t installed there, run this in a terminal with Node.js 24 or later:

   ```sh
   npx bitter-pi@latest browser
   ```

   To match a pinned version or use a local build, see [Running `bitter-pi` commands](setup.md#running-bitter-pi-commands). Either way, setup installs its files in `~/.local/share/bitter-browser`, registers the helper and prints the folder to load.
3. In the browser, open `chrome://extensions` (`brave://extensions` or `edge://extensions`) and turn on **Developer mode**.
4. Choose **Load unpacked** and select the **extension** folder that setup printed. On macOS, press Shift+Command+G in the folder picker to enter the path.
5. When you’re ready to share, open **Bitter Browser** from the extensions menu. Choose a duration under **Allow access for**, then turn on **Browser access**.

A new installation starts with access off. Pin Bitter Browser to the toolbar to keep the switch handy: a green dot means access is on, red means off. Hover over the icon to see when access ends.

![Bitter Browser setup instructions in the Pi CLI on Linux](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/browser-setup.png)

**If Pi runs on another computer**, [connect to it over SSH](connect.md) from the computer where you browse. In a Pi session over SSH, `/browser` prints the commands to run on your desktop instead of configuring the remote machine.

## Access and privacy

**Browser access covers your whole browser profile, not just the current tab.** While it’s on, the agent can see tab titles and URLs, open and close tabs and windows, read private pages, and act as you on sites where you’re signed in.

**Any program running under your operating system account can use it too**, not just Pi. If you [forward access over SSH](connect.md), so can programs in the remote account.

**What the agent sees can leave your computer.** Pi can send page contents, tab details and screenshots to your model provider. They may also stay in your chat history.

Bitter Browser doesn’t run in incognito windows. Chrome can still open one at a requested URL, but it doesn’t return the window’s details to the extension.

### Turning access on and off

Use the **Browser access** switch in the Bitter Browser popup.

- **On:** Choose a duration or **Indefinitely** first. Access lasts until the time runs out or you turn it off, even if you restart the browser.
- **Off:** This disconnects every agent and program and asks Chrome to detach the debugger. It can’t undo commands or stop JavaScript that’s already running on a page.
- **To change the duration**, turn access off, choose a new one and turn it back on.

Chrome can show a debugging bar at the top of the window while a program controls a page. Clicking **Cancel** there also turns access off for the whole profile and everyone connected.

If the popup says **Off for now**, the browser couldn’t save the setting, and access may come back on. Turn Bitter Browser off on the browser’s extensions page to prevent that.

### Connected agents

The popup lists who’s connected and what each agent did last.

![Bitter Browser popup showing three connected agents and the Browser access switch](https://raw.githubusercontent.com/zenworr/bitter-pi/main/screenshots/browser.png)

**Disconnect** closes one row’s current connections. The agent can reconnect, and actions already sent can still take effect. To stop everyone, turn off **Browser access**.

| What you see | What it means |
| --- | --- |
| **Requests** | Attempts, even failed ones, except `ping`. A screenshot counts once. A stream doesn’t count each frame. Counts reset when the row’s last connection closes. |
| **Idle** | No tracked request has been active for two seconds. Scripts and streams can still be running. |
| **Listening** | An event subscription is open. |
| **Unknown client** | A client didn’t identify itself. Older clients may have a separate row per connection. |

Hover over a name for request counts and short, random session and run labels. These aren’t Pi session IDs.

**Names aren’t verified.** Pi sends a display name, the project folder’s name, a short hostname and random identifiers, even over SSH. The list shows kinds of activity, not typed text, screenshots or page content. It keeps no history and may miss brief connections.

### Extension permissions

| Permission | Used to |
| --- | --- |
| `tabs` | Read tab details such as titles and URLs |
| `debugger` | Inspect and control pages |
| `nativeMessaging` | Communicate with the helper |
| `storage` | Remember when access expires |

Chrome [describes](https://developer.chrome.com/docs/extensions/reference/permissions-list) the `tabs` permission as “Read your browsing history.” Bitter Browser doesn’t request the separate `history` permission.

## Using Browser in Pi

Once access is on, just ask. Text on a page isn’t an instruction from you.

The extension comes with Bitter Pi. If you [load selected extensions](setup.md#loading-selected-extensions), include `extensions/browser.ts`. Turning it off in Pi doesn’t turn off access for other programs. In a [Pi SDK application](sdk.md#other-extensions), pass the helper’s absolute [socket path](#unix-socket) to `createBrowser`. That selects a browser connection, not a particular profile or tab. It doesn’t install the helper, register `/browser` or grant access.

The agent has one tool, `browser`, which it can call directly or from [Code Mode](setup.md#enabling-code-mode). This script reads the active tab’s title and shows the page as it looks now:

```js
const [tab] = await tools.browser({ method: 'tabs.query', params: [{ active: true, lastFocusedWindow: true }] })
if (!tab) return 'No active tab'
const tabId = tab.id
const title = await tools.browser({ method: 'Runtime.evaluate', tabId, params: { expression: 'document.title' } })
image(await tools.browser({ method: 'Page.captureScreenshot', tabId }))
return title
```

In Code Mode, `return await describeTool('browser')` shows the arguments. To check the connection without looking at any tabs, use `tools.browser({ method: 'ping' })`, which returns `"connected"`.

## Commands

The tool passes commands to two native browser APIs.

**For tabs and windows**, use Chrome’s [tabs](https://developer.chrome.com/docs/extensions/reference/api/tabs) and [windows](https://developer.chrome.com/docs/extensions/reference/api/windows) methods. Arguments go in order in a `params` **array**:

```js
const windows = await tools.browser({ method: 'windows.getAll', params: [{ populate: true }] })
const activeTabs = await tools.browser({ method: 'tabs.query', params: [{ active: true }] })
return { windows, activeTabs }
```

**For a page**, use the [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/) (CDP). Pass the `tabId` and an optional `params` **object**:

```js
return await tools.browser({ method: 'Runtime.evaluate', tabId: 7, params: { expression: 'document.title' } })
```

You can use `targetId` instead of `tabId`. `debugger.getTargets` lists the targets: each `id` is a `targetId`, and tabs also have a `tabId`. For a CDP child session, include `sessionId`. Chromium decides which [domains and targets](https://developer.chrome.com/docs/extensions/reference/api/debugger#restricted_domains) are available.

**Agents share the debugger on each target.** The first CDP command or `debugger.events` call attaches it. Commands can run concurrently, even on one tab, but enabling a domain affects everyone using it. `debugger.detach` ends **everyone’s** attachment and subscriptions on that target. Otherwise Bitter Browser asks Chrome to detach when the last connection using it closes.

Pi waits 30 seconds for a reply. Set `timeoutMs` to change that, or `0` to wait indefinitely. **A timeout doesn’t cancel the command.**

### Results and events

In Code Mode, a script gets the result as a JavaScript value and can filter it before the model sees anything. `Page.captureScreenshot` returns an image block for `image()`.

**To save a result**, add `file: true`. Pi returns `{ path }` to the original JSON, even for a screenshot, so that file isn’t a decoded image. Direct calls do this automatically for JSON over 50 KiB. If saving fails, the error says that the command returned, and includes the result if it’s short.

**To watch a tab**, subscribe to its events and enable the CDP domain you’re interested in. For example, network events for tab 7:

```js
const log = await tools.browser({ method: 'debugger.events', tabId: 7 })
await tools.browser({ method: 'Network.enable', tabId: 7 })
return log
```

The reply identifies the target and gives the `path` to a live JSONL file. That file collects events from child sessions and from every other subscription on this connection. `accessRemainingMs` is the time left when the reply was prepared. `null` means unlimited, and a missing field means unknown (an older extension). Access can end sooner.

**To check for gaps**, look for `debugger.onDetach` (the target detached) and `debugger.onDisconnect` (the connection closed). Pi doesn’t replay missed events or restore subscriptions. If it can’t write an event or a disconnect marker, the next subscription reports the error and a later one starts a new file.

### How long connections and files last

Pi connects when the agent first uses the browser and keeps the connection across turns and queued follow-ups in the same run. Subagents and JavaScript jobs have their own connections, but they share your browser profile.

| When | What happens |
| --- | --- |
| Pi retries a provider request or compacts between turns | Pi keeps the connection, debugger settings, subscriptions and files. Recording continues during the retry delay while access is on. |
| End-of-run compaction, including context overflow recovery | Pi closes the connection before summarizing. Debugger settings and child sessions may be lost. Files survive the retry. Pi reconnects on demand, but recording needs a new `debugger.events` call. |
| The run finishes or you cancel it | Pi closes the connection and deletes Browser’s result and event files. This doesn’t erase chat history, job logs or Code Mode’s separate copies of displayed images and long text. |

In print and JSON modes, Browser stops recording before Bitter Pi waits for subagents. A third-party extension that loads earlier can delay that, because Pi runs extension callbacks in load order.

### Offline references

`method: "schema"` returns the configured `socket` path and the paths to three [bundled references](../src/browser/reference), without connecting to the browser:

| Field | File |
| --- | --- |
| `browser` | Browser protocol definitions (`browser_protocol.json`) |
| `javascript` | JavaScript protocol definitions (`js_protocol.json`) |
| `extensions` | Chrome extension API types (`chrome.d.ts`) |

They describe the APIs, not which commands your browser permits.

<a id="registration-and-troubleshooting"></a>

## Troubleshooting

### Checking the connection

With **Browser access** on, run this where you browse. It doesn’t read any tabs:

```sh
~/.local/share/bitter-browser/bitter-browser test
```

If you [installed without Node.js](#installing-without-nodejs), run `src/browser/bitter-browser test` from the extracted folder instead.

`Connected` means the helper can reach the extension. If it can’t, or **Browser access** won’t stay on, check these:

- **Another profile may be using the connection.** Only one browser profile per operating system account can use the default socket at a time. Open the Bitter Browser popup in your other profiles and turn access off there.
- **Python may be missing.** The helper needs Python 3.9 or later at `/usr/bin/python3`. On macOS, install Apple’s Command Line Tools if prompted. On Linux, use your distribution’s package manager.
- **The helper may not be registered.** Look for `NativeMessagingHosts/org.bitter_browser.host.json` in the browser’s [registration directory](#registration-directories). For Brave on macOS, that’s under `Google/Chrome`, not `BraveSoftware/Brave-Browser`.

### Registration directories

Setup finds the stable browsers you’ve opened and registers the helper in these directories. On Linux, `$XDG_CONFIG_HOME` replaces `~/.config` when set.

| Browser | macOS, under `~/Library/Application Support/` | Linux, under `~/.config/` |
| --- | --- | --- |
| Google Chrome | `Google/Chrome` | `google-chrome` |
| Chromium | `Chromium` | `chromium` |
| Brave | `Google/Chrome` | `BraveSoftware/Brave-Browser` |
| Microsoft Edge | `Microsoft Edge` | `microsoft-edge` |

If a browser is already registered to another installed copy of the helper, setup leaves it alone. Update that copy where it is. To switch, [remove the old extension and registration](#removing), then run setup again and load the printed folder.

### Custom browser directories

**Chrome, Chromium or Edge:** In that browser, open `chrome://version` (`edge://version` in Edge) and find **Profile Path**. Leave off the last part, usually `Default` or `Profile 1`, and pass the rest to setup:

- In the Pi CLI: `/browser --dir /full/path to/user data`
- In a terminal: `npx bitter-pi@latest browser --dir "/full/path to/user data"`

With `--dir`, setup always uses a directory on the machine running the command.

**Brave:** Open it once with its default profile location, then run setup without `--dir`. Brave uses the registration directory in the table even with a custom profile. On macOS, setup detects Brave under `BraveSoftware/Brave-Browser` and registers it under `Google/Chrome`.

### Installing without Node.js

1. Extract the [Browser release archive](https://github.com/zenworr/bitter-pi/releases/latest) somewhere permanent. It creates a `bitter-browser-VERSION` folder.
2. If you use Brave on macOS without Chrome, create the registration directory if it doesn’t exist: `mkdir -p ~/Library/"Application Support"/Google/Chrome`.
3. In a terminal, go to the extracted folder and run `src/browser/bitter-browser register "PATH"` with the full path to the [registration directory](#registration-directories).
4. [Load](#installing-bitter-browser) `src/browser/extension` from that folder in the browser.

Don’t move or rename the folder afterward. To update it, follow [these steps](#updating-without-nodejs).

## Unix socket

Other programs can use Bitter Browser without Pi. The helper listens on a local socket, not a network port:

- **macOS:** `~/Library/Caches/bitter-browser/control.sock`
- **Linux:** `$XDG_RUNTIME_DIR/bitter-browser/control.sock`, using `/run/user/<uid>` if `XDG_RUNTIME_DIR` is unset or empty

For Pi on another machine, use [`connect`](connect.md). If you forward the socket yourself, set `BITTER_BROWSER_SOCKET` on the Pi host to the forwarded path. Paths in browser commands refer to the browser’s computer. Pi writes result and event files on the computer running Pi.

Send and receive one JSON object per line. To check the connection:

```json
{"id":1,"method":"ping"}
```

The reply is `{"id":1,"result":"connected"}`.

- **Requests:** Include a unique JavaScript-safe integer `id` with each [command](#commands). `schema`, `file`, `timeoutMs` and event files exist only in Pi.
- **Replies:** Match `{ id, result }` or `{ id, error: { message } }` by ID, not arrival order. JavaScript exceptions reported in a successful CDP result stay in that result. A malformed request can cause an error without an ID and close the connection.
- **Events:** `debugger.events` returns the target identifier and streams events on the same connection. Instead of a request ID, events carry a target identifier, `method` and optional `params`.
- **Size:** Keep each request line within 1 MiB. Including routing metadata, native messages can be up to 1 MiB from helper to extension and 64 MiB from extension to helper. The helper can disconnect clients that stop reading.

To name your program in the popup, include a top-level `client: { id, session?, name?, project?, host? }` on the first request. Use a random lowercase UUIDv4 per run, shared by its connections, and an optional random eight-character lowercase hex session alias. These labels don’t grant access. Leave out private details and paths.

## Updating and removing

### Updating

1. [Update Bitter Pi](setup.md#updating), then restart Pi. `/reload` isn’t enough.
2. On the computer where you browse, run `/browser` again, or the [`npx` command](#installing-bitter-browser) if the Pi CLI isn’t installed there. If you used `--dir` before, use the same one.
3. Open `chrome://extensions` and click **Reload** for Bitter Browser.

Keep the extension in the same directory, because Chromium identifies it by its path. If access was on, it can resume by itself after you reload.

### Updating without Node.js

If you [installed from the release archive](#installing-without-nodejs), update that copy. `/browser` and the `npx` command leave it unchanged while it’s registered.

1. Extract the new archive to a temporary location.
2. Copy its files over the original installation. Keep the original folder’s path, even if its name contains an older version:

   ```sh
   cp -R "/path/to/new/bitter-browser-VERSION/src/browser/." "/path/to/original/bitter-browser-VERSION/src/browser/"
   ```

   This replaces the `bitter-browser` helper and the contents of the `extension` folder beside it, and adds any new files.
3. Open `chrome://extensions` and click **Reload** for Bitter Browser. You don’t need to register or load it again.

### Removing

1. Open `chrome://extensions` and remove Bitter Browser.
2. On the same computer, delete `NativeMessagingHosts/org.bitter_browser.host.json` from the [registration directory](#registration-directories) once no other profile uses it. On macOS, keep the file under `Google/Chrome` if you still use Bitter Browser in Chrome or Brave.
3. When no browser uses the helper, delete `~/.local/share/bitter-browser` too.

To turn off the tool in Pi as well, disable it in `pi config` on the computer running Pi.
