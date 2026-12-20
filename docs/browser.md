# Browser

Browser is an experimental Pi extension for the Chromium-based browser you already use. A separate extension, **Bitter Browser**, controls access from the browser toolbar. It accepts [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/) (CDP) commands over a private Unix socket. Other programs can use the [socket](#unix-socket) without Pi.

## Upgrading from the standalone Pi package

Bitter Pi 1.1.0 includes Browser. Loading both Pi extensions registers `browser` twice and can break JavaScript jobs. If both packages are already installed, follow these steps before reloading Pi.

1. **Check the browser files before running `pi remove`.** It can delete the package checkout. If `bitter-browser` and `extension/` are already in a separate, stable directory, keep them there. If the browser uses the package checkout, copy both items out of it first. Moving `extension/` changes its Chromium ID. Remove the old unpacked extension and its [native messaging manifest](#updating-and-removing), then [register and load the copies](#installing-bitter-browser-on-linux).
2. Use `pi list` to find the standalone `bitter-browser` package. Remove it with `pi remove <source>` using the source shown. For a project-local install, add `-l`. You can also disable the standalone Pi extension with `pi config`.
3. Install or update Bitter Pi. If your package settings list individual extensions, add `extensions/browser.ts`. Start Pi or run `/reload`.
4. [Update the browser files](#installing-bitter-browser-on-linux) in place and reload the unpacked extension. The new Pi client also works with Bitter Browser 0.8.0, but not earlier versions.

## Access and privacy

**While access is on, any program running as your user can debug your signed-in browser.** This includes running JavaScript in pages, reading private data and acting on your behalf. There’s no per-tab approval. Forwarding the socket extends that trust to the other machine. Page content and screenshots the model reads can go to your model provider.

Bitter Browser uses `debugger` to control tabs, `nativeMessaging` to communicate with the local executable and `storage` to remember the access deadline. It doesn’t run in incognito mode.

Choose a duration in the toolbar popup or leave access on until you switch it off. Closing the popup or restarting the browser doesn’t reset the deadline. Switching off disconnects clients and detaches the debuggers. It can’t undo commands already sent or stop page code that’s already running.

## Installing Bitter Browser on Linux

The browser machine needs Python 3.9 or later and a Chromium-based browser with native messaging and [`chrome.debugger`](https://developer.chrome.com/docs/extensions/reference/api/debugger). It needs only the `bitter-browser` executable and the `extension/` directory from [src/browser](../src/browser). You don’t need Pi, Node.js, a build step or any Python packages.

Run `pi list` to find the installed checkout. On a separate browser machine, you can [download Bitter Pi](https://github.com/zenworr/bitter-pi/releases/latest) instead. From the root of the checkout or extracted archive:

```sh
mkdir -p ~/.local/share/bitter-browser
cp -R src/browser/bitter-browser src/browser/extension ~/.local/share/bitter-browser/
```

Chromium derives the unpacked extension’s ID from its path. To keep an existing ID, substitute the directory **containing** your existing `extension/` for `~/.local/share/bitter-browser` above. If both paths are already registered, reload the unpacked extension instead of repeating steps 1 and 2.

1. In the directory containing `bitter-browser`, run `./bitter-browser register ~/.config/chromium`. Substitute your browser’s existing user data directory, not its `Default` subdirectory. Registration won’t overwrite an existing [native messaging manifest](#updating-and-removing).
2. Open `chrome://extensions`, enable Developer mode, select **Load unpacked** and choose `extension/` next to the executable.
3. Pin **Bitter Browser**. When you want to grant access, choose a duration and switch it on. `./bitter-browser test` checks the local connection without reading any tabs.

## Using Browser in Pi

[Install Bitter Pi](../README.md#installation) on the machine running Pi. To load Browser alone, select `extensions/browser.ts`. Disabling the Pi extension doesn’t turn off the toolbar switch.

Pi uses the local socket by default. If you forward the socket to another machine, set `BITTER_BROWSER_SOCKET` to the forwarded socket path on the Pi machine. Pi connects on the first browser command and shares one connection for the run.

In Code Mode, `await api('browser')` describes `tools.browser()`. Without Code Mode, the model calls `browser` directly.

### Offline references

`method: "schema"` works without a browser connection. It returns paths on the Pi machine:

| Field | Path |
| --- | --- |
| `browser` | Browser CDP definitions (`browser_protocol.json`). |
| `javascript` | JavaScript CDP definitions (`js_protocol.json`). |
| `extensions` | Chrome extension API types (`chrome.d.ts`). |
| `socket` | The Unix socket Pi uses. |

The three reference files ship with Bitter Pi and remain available between runs. They’re snapshots, not a list of what your browser permits.

### Results and events

Code Mode receives native results for processing in JavaScript. `Page.captureScreenshot` returns an image block for `image()`.

- `file: true` returns `{ path }` pointing to the original JSON result, including for screenshots. Large direct JSON replies automatically use this form.
- `debugger.events` returns a target identifier and a `path` to a live JSONL file. Subscribed targets share one file per run. It starts empty and can grow while domains are enabled. Pi records `debugger.onDisconnect` if the connection breaks. Subscriptions don’t resume automatically.

Browser removes its result and event files from the Pi machine when the run ends. Copies in the conversation, Code Mode output or job logs can outlive the run.

The default reply timeout is 30 seconds. Set `timeoutMs` to change it or use `0` to wait indefinitely. Timing out doesn’t cancel the command.

## Commands

For a CDP command, supply its name as `method`, either `tabId` or `targetId`, and an object for `params` if needed. Use `sessionId` for a child session. Chromium determines which [domains and targets](https://developer.chrome.com/docs/extensions/reference/api/debugger#restricted_domains) are available.

The first CDP command attaches the debugger. Clients share the attachment, including enabled domains and object handles. Commands can run concurrently, even on the same tab.

| Other method | Effect |
| --- | --- |
| `debugger.getTargets` | List targets. Each `id` is a `targetId`. Tabs also have a `tabId`. |
| `debugger.events` | Subscribe this connection to events from a target and its child sessions. Attach if necessary. |
| `debugger.detach` | Release the attachment for all clients and end its subscriptions. |
| `tabs.*` | Call a [Chrome tabs method](https://developer.chrome.com/docs/extensions/reference/api/tabs) with a positional array in `params`. Chrome may omit the URL and title. |
| `ping` | Return `"connected"` without inspecting tabs. |

## Unix socket

Bitter Browser uses `$XDG_RUNTIME_DIR/bitter-browser/control.sock`, with `/run/user/<uid>` as the fallback runtime directory. There’s no network listener. The socket uses the same message stream as Bitter Browser 0.8.0, not a WebSocket debugging server.

Send and receive one JSON object per line. Include a unique JavaScript-safe integer `id` with each [command](#commands). Replies arrive as `{ id, result }` or `{ id, error: { message } }`, possibly out of order. JavaScript exceptions reported in a successful CDP result remain part of that result.

Events carry `method`, optional `params` and a target identifier instead of a request ID. `debugger.events` returns the target identifier; events arrive on the same connection. `schema`, `file`, `timeoutMs` and event files are Pi features.

Detachment sends `debugger.onDetach`. Closing a connection ends its subscriptions. Bitter Browser releases the debugger when the last connection using that target closes. It never replays commands or events.

Native messages can be up to 1 MiB toward the browser and 64 MiB back, including metadata. A stalled reader can be disconnected.

## Updating and removing

Bitter Browser now ships with Bitter Pi and uses the same version. Update the checkout or package, repeat the copy if you used a separate directory, then reload the unpacked extension and Pi. The old single-request socket and event cursors from before 0.8 are no longer supported. Access granted by web-only versions before 0.7 doesn’t authorize debugging.

To remove Bitter Browser, remove the unpacked extension and delete `NativeMessagingHosts/org.bitter_browser.host.json` under the browser’s user data directory. You can disable Browser in Pi separately with `pi config`.
