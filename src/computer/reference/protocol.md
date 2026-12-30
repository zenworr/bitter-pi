# Bitter Computer protocol

Use `ping` to check the connection, `capabilities` to see what the desktop allows, and `capture` to get an image and the coordinates for `input`. To inspect individual controls, see [Linux accessibility](#accessibility-on-linux) or [macOS accessibility](ax.md).

In Pi, call `computer({ method, params?, file?, timeoutMs? })`. Pi handles `schema`, timeouts and files locally. With `file: true`, Pi saves trees as JSONL, captures as images and other results (including arrays) as JSON.

## Connecting directly

Send one JSON object per line over the Unix socket. The socket exists only while access is on.

- Linux: `$XDG_RUNTIME_DIR/bitter-computer/control.sock`, using `/run/user/<uid>` if the variable is unset or empty.
- macOS: `~/Library/Caches/bitter-computer/control.sock`

| Message | Shape |
| --- | --- |
| Request | `{ id, method, params?, client? }`. `id` is a unique safe integer and `params` is an object. |
| Reply | `{ id, result }` or `{ id, error: { message, ... } }`, possibly out of order. |
| Event | `{ method, params }`, without an `id`. |

To identify a caller in the app’s connection list, include `client: { id, session?, name?, project?, host? }` at the top level of the first request. Use the same random lowercase UUIDv4 for `client.id` on all connections from one run. The optional `session` alias is eight random lowercase hexadecimal characters. These labels don’t authenticate the caller. Leave out private details and paths.

A malformed request gets an error without an `id`, then the connection closes. Every connection closes when access is turned off or expires, or when the helper detects a locked screen, sleep or a lost system permission. Access can be enabled only at the desktop.

For example, send `{"id":1,"method":"ping"}`. The reply is `{"id":1,"result":"connected"}`. Match replies to requests by `id`, not by arrival order.

## General

`ping` returns `"connected"`.

`capabilities` reports permissions and available devices without taking a screenshot or inspecting applications:

```ts
{
  platform: "linux" | "macos",
  desktop: string,
  version: string,             // of the helper
  accessRemainingMs?: number | null, // when preparing the reply; null: no time limit; absent: unknown
  capture: { available: boolean, reason?: string,
    sources?: { source: number, size: [w, h], position?: [x, y] }[] },  // logical units
  input: { available: boolean, reason?: string, devices?: ("pointer" | "keyboard")[],
    absoluteMotion?: { available: boolean, reason?: string } },         // Linux
  accessibility: { available: boolean, reason?: string, api?: "at-spi2" | "ax",
    IsEnabled?: boolean, ScreenReaderEnabled?: boolean }               // Linux
}
```

On Linux, check `input.absoluteMotion` before moving to a point in a screenshot. You need a shared pointer and screen. GNOME disables absolute moves if any display is scaled.

## cancel (socket only)

Pi can cancel `capture`, `atspi.tree` (Linux) and `ax.tree` (macOS). For example, `{"id":8,"method":"cancel","params":{"id":7}}` asks the helper to stop request 7. After a timeout or abort, Pi sends this request if the connection is still open and doesn’t wait for the reply. Older helpers reply with an unknown-method error and may finish the read.

The result is `true` if the helper requested cancellation of a pending capture or tree, otherwise `false`. A cancelled read gets no reply of its own. A reply already in flight can still arrive. Other methods and other connections are unaffected.

## capture

```ts
{ source?: number,             // optional when only one is shared
  region?: [x, y, w, h],       // whole pixels in the full frame
  size?: [w, h],               // output pixels
  format?: "png" | "jpeg" }
```

The socket returns `{ data, mimeType, view }` with a base64-encoded image in `data`. Pi returns an image block, or `{ path, mimeType, view }` with `file: true`. The file contains the decoded image. Use `view` from this capture when you send [pointer input](#input).

```ts
view = {
  source: number,
  geometry: string,            // changes with the sharing session or detected display layout
  logical: [left, top, w, h],  // captured area in logical units, relative to the source
  pixels: [W, H],              // returned image
  frame: [W, H]                // full frame, the coordinate space of region
}
```

Captures include the pointer where the desktop supports it. Pi may display a smaller preview. A pixel center at `(x, y)` in a preview of size `P × Q` corresponds to `((x + 0.5) * W / P - 0.5, (y + 0.5) * H / Q - 0.5)` in `view.pixels`. A rounded scale factor can put a point outside the image.

On Linux the helper runs up to two captures at once. It stops a capture and returns `timedOut: true` after 20 seconds, including opening the PipeWire remote but excluding time in the queue. This limit is independent of Pi’s `timeoutMs`.

Accessibility positions use different coordinates. On macOS, subtract the source’s `position` from them to match `view.logical`. On Linux, see [below](#accessibility-on-linux).

## input

`{ view?, events }` delivers `events` in order. Batches from all clients run one at a time.

| Event | Fields |
| --- | --- |
| `move` | `x`, `y`: pixels in the image described by `view`. Fractions are allowed, from 0 to `W - 1` and `H - 1`. Or `dx`, `dy`: relative logical units, without `view`. |
| `button` | `button`: a [platform code](#platform-codes). `down?` |
| `key` | `keycode`: a [platform code](#platform-codes). Or, on Linux, `keysym`: an XKB name, character or number. `down?` |
| `text` | `text`. A newline presses Return and a tab presses Tab. Other control characters are rejected. |
| `scroll` | `dx`, `dy`: distance in logical units. Positive scrolls right and down. |
| `wait` | `ms` |

Each event has a `type`. Omitting `down` presses and releases. Absolute moves need the `view` returned by `capture`. Image pixel (x, y) maps to `left + (x + 0.5) * w / W`, `top + (y + 0.5) * h / H`. A `view` with an outdated `geometry` is rejected. GNOME can miss scale changes, leaving `geometry` unchanged even when a view is stale.

```js
const shot = await tools.computer({ method: 'capture', params: { size: [1280, 720] } });
image(shot);
await tools.computer({ method: 'input', params: { view: shot.view, events: [
  { type: 'move', x: 412, y: 230 }, { type: 'button', button: 272 }
] } });
```

The example uses the Linux code for the left button.

### Platform codes

`capabilities.platform` tells you which codes apply.

| | Linux | macOS |
| --- | --- | --- |
| `button` | evdev: 272 left, 273 right, 274 middle | 0 left, 1 right, 2 middle, up to 31 |
| `keycode` | evdev, for example 28 (Enter) or 29 (left Ctrl) | virtual key code from 0 to 127, for example 36 (Return) or 55 (Command) |

### Delivery

The helper checks the whole batch before sending the first event. `submitted` counts events passed to the operating system. It doesn’t tell you whether the application reacted. On a partial failure, the error includes `submitted` and `uncertain`. If `uncertain` is true, the next event may have gone through too.

Buttons and keys left down belong to the connection. They stay down across batches. When the connection closes or a batch fails, the helper tries to release them.

Both platforms reject a batch before sending it if another connection holds the same button or keycode. On macOS this includes the keycodes used for text (36 for Return, 48 for Tab and 0 for other characters). Each typed character taps its key, releasing it if the typing connection held it. Linux also checks for the same keysym. Keycodes and keysyms are separate: different codes can still operate the same physical key. On Plasma 6.8.4, typing a character outside the current keyboard layout also releases held keys. Closing the connection cancels undelivered events where possible. Nothing is replayed.

Pi uses one connection for input and another for everything else. If an input call times out or is cancelled, Pi closes the input connection. Other input calls waiting on it fail and may have been partly delivered.

## Accessibility on Linux

The [`atspi`](atspi) directory defines the interfaces you can call, with members, signatures and documentation. `Event.xml` lists the events for `atspi.subscribe`. Other AT-SPI interfaces, such as `Registry` and `DeviceEventController`, aren’t available.

Objects are referenced as `[busName, objectPath]`. Omitting `ref` selects the desktop root.

| Method | Parameters and result |
| --- | --- |
| `org.a11y.atspi.<Interface>.<Member>` | `{ ref?, args? }`. Calls a method defined in `atspi`, for example `org.a11y.atspi.Action.DoAction` with `args: [0]`. Returns its value, an array when there are several or `null` when there are none. |
| `org.freedesktop.DBus.Properties.Get`, `Set` | `{ ref?, args }`, for example `args: ["org.a11y.atspi.Accessible", "Name"]`. `Set` uses the property type declared in the XML. |
| `atspi.tree` | `{ ref?, depth?, get? }`. Returns the subtree as an array in preorder. If given, `depth` must be a nonnegative integer. |
| `atspi.subscribe` | `{ events, app? }`, for example `events: ["object:state-changed:focused"]`. `app` is a bus name. Returns `{ events }`. |

Each tree node is `{ ref, parent, name, role, states, interfaces, childCount, errors? }`. `parent` is a reference or `null`. `errors` maps a failed member to its message, and the matching field is missing. A `depth` of 0 returns only the starting node; omitting it returns the whole subtree. `get` adds the results of native `Get*` members to nodes that implement them:

```js
{ get: { extents: ["org.a11y.atspi.Component.GetExtents", 1], text: ["org.a11y.atspi.Text.GetText", 0, 2147483647] } }
```

`GetExtents` with coordinate type 1 is relative to the window. On Wayland, type 0 doesn’t give a usable screen position, and capture pixels have their own coordinate space. The end offset 2147483647 reads all text; GTK 4 returns an empty string for -1.

If `capabilities.accessibility.IsEnabled` is false, KDE and Qt apps may be missing. The user can choose **Enable accessibility** in Bitter Computer. This desktop-wide setting is independent of the sharing session.

An error with `timedOut: true` means the application didn’t answer within 25 seconds. An action may still have run. If all basic reads of one object time out, the tree marks remaining objects from that application as not read under `errors["atspi.tree"]`. A single slow field doesn’t suppress other reads.

Events arrive as `{ method: "atspi.event", params: { event, ref, detail1, detail2, data, properties? } }` until the connection closes. An event can arrive before the subscription reply. Overlapping subscriptions each send a copy.

If registration stops on an error, check the reply before subscribing again:

- `events` lists confirmed registrations.
- `unconfirmed` names the event being registered when the error occurred. If `handlerInstalled` is true, its local signal handler can still receive events.
- `notAttempted` lists the remaining events.

## Accessibility on macOS

[`ax.md`](ax.md) describes the AXUIElement functions, `ax.applications`, `ax.tree`, `ax.subscribe`, values and errors.

## Events in Pi

`atspi.subscribe` and `ax.subscribe` also return the `path` to a live JSONL file shared by all subscriptions. Subscription errors include the event log path while it’s available. A timeout doesn’t rule out later events. If the connection breaks or closes for an automatic retry, Pi records `{"method":"disconnect"}`. Reconnecting doesn’t restore subscriptions.
