# Bitter Computer protocol

One JSON object per line over a Unix socket. The socket exists only while access is on.

- Linux: `$XDG_RUNTIME_DIR/bitter-computer/control.sock`, using `/run/user/<uid>` if the variable is unset or empty.
- macOS: `~/Library/Caches/bitter-computer/control.sock`

| Message | Shape |
| --- | --- |
| Request | `{ id, method, params? }`. `id` is a unique safe integer and `params` is an object. At most 1 MiB. |
| Reply | `{ id, result }` or `{ id, error: { message, ... } }`, possibly out of order. |
| Event | `{ method, params }`, without an `id`. |

A malformed request gets an error without an `id`, then the connection closes. Turning access off, expiry, locking and sleep also close every connection. Access can be enabled only at the desktop.

In Pi, call `computer({ method, params?, file?, timeoutMs? })`. `schema`, `file`, `timeoutMs` and result files are Pi features, not socket messages.

## General

`ping` returns `"connected"`.

`capabilities` returns:

```ts
{
  platform: "linux" | "macos", desktop?: string, version: string,
  capture: { available: boolean, reason?: string,
    sources: { source: number, size: [w, h], position?: [x, y] }[] },  // logical units
  input: { available: boolean, reason?: string, devices: ("pointer" | "keyboard")[] },
  accessibility: { available: boolean, reason?: string, api: "at-spi2" }
}
```

It doesn’t capture the screen or inspect applications.

## capture

```ts
{ source?: number,             // optional when only one is shared
  region?: [x, y, w, h],       // whole pixels in the full frame
  size?: [w, h],               // output pixels
  format?: "png" | "jpeg" }
```

Returns `{ data, mimeType, view }`, where `data` is base64. In Pi, the image arrives as an image block. With `file: true`, the result is `{ path, mimeType, view }` and `path` is the decoded image.

```ts
view = {
  source: number,
  geometry: string,            // changes when the sharing session changes
  logical: [left, top, w, h],  // captured area in logical units, relative to the source
  pixels: [W, H],              // returned image
  frame: [W, H]                // full frame, the coordinate space of region
}
```

Accessibility bounds may use a different coordinate system.

## input

`{ view?, events }` delivers `events` in order. Batches from all clients run one at a time.

| Event | Fields |
| --- | --- |
| `move` | `x`, `y`: pixels in the image described by `view`. Fractions are allowed, from 0 to `W - 1` and `H - 1`. Or `dx`, `dy`: relative logical units, without `view`. |
| `button` | `button`: Linux evdev code, for example 272 (left), 273 (right) or 274 (middle). `down?` |
| `key` | `keysym`: XKB name or number, or `keycode`: Linux evdev code. `down?` |
| `text` | `text` |
| `scroll` | `dx`, `dy`: smooth logical units. Or `steps: [x, y]`: whole wheel detents. |
| `wait` | `ms` |

Each event has a `type`. Omitting `down` presses and releases. Absolute moves need the `view` returned by `capture`. Image pixel (x, y) maps to `left + (x + 0.5) * w / W`, `top + (y + 0.5) * h / H`. A `view` from an earlier sharing session is rejected.

```js
const shot = await tools.computer({ method: 'capture', params: { size: [1280, 720] } });
image(shot);
await tools.computer({ method: 'input', params: { view: shot.view, events: [
  { type: 'move', x: 412, y: 230 }, { type: 'button', button: 272 }
] } });
```

These codes are for Linux. On macOS, `button` is 0 (left), 1 (right) or 2 (middle), `keycode` is a macOS virtual key code, `keysym` isn’t supported and `scroll` uses points for `dx` and `dy`. `capabilities.platform` tells you which applies.

The whole batch is validated before the first event. The result is `{ submitted }`, the number of events handed to the operating system. It doesn’t confirm that an application reacted. If a batch fails partway, the error includes `submitted` and `uncertain`.

Buttons and keys left down belong to the connection. They stay down across batches and are released when the connection closes or a batch fails. Closing the connection cancels undelivered events where possible. Nothing is replayed.

Pi uses one connection for input and another for everything else. If an input call times out or is cancelled, Pi closes the input connection. Other input calls waiting on it fail and may have been partly delivered.

## Accessibility on Linux

The [`atspi`](atspi) directory contains the AT-SPI interface definitions, with members, signatures and documentation.

Objects are referenced as `[busName, objectPath]`. Omitting `ref` selects the desktop root.

| Method | Parameters and result |
| --- | --- |
| `org.a11y.atspi.<Interface>.<Member>` | `{ ref?, args? }`. Calls the member, for example `org.a11y.atspi.Action.DoAction` with `args: [0]`. Returns its value, an array when there are several or `null` when there are none. |
| `org.freedesktop.DBus.Properties.Get`, `Set` | `{ ref?, args }`, for example `args: ["org.a11y.atspi.Accessible", "Name"]`. `Set` accepts a number, boolean or string. |
| `atspi.tree` | `{ ref?, depth?, get? }`. Returns the subtree as an array in preorder. |
| `atspi.subscribe` | `{ events, app? }`, for example `events: ["object:state-changed:focused"]`. `app` is a bus name. Returns `{ events }`. |

Each tree node is `{ ref, parent, name, role, states, interfaces, childCount, errors? }`. `parent` is a reference or `null`. `errors` maps a failed member to its message, and the matching field is missing. A `depth` of 0 returns only the starting node; omitting it returns the whole subtree. `get` adds the results of native `Get*` members to nodes that implement them:

```js
{ get: { extents: ["org.a11y.atspi.Component.GetExtents", 1], text: ["org.a11y.atspi.Text.GetText", 0, 2147483647] } }
```

`GetExtents` with coordinate type 1 is relative to the window. On Wayland, type 0 doesn’t give a usable screen position, so use a capture to find where to click. The end offset 2147483647 reads all text; GTK 4 returns an empty string for -1.

KDE and Qt applications are missing from the tree while the desktop’s `org.a11y.Status` property `IsEnabled` is false. The helper doesn’t change it.

An error with `timedOut: true` means the application didn’t answer within 25 seconds. An action may still have run. Reading one application’s subtree avoids waiting for others that don’t respond.

Subscribed events arrive as `{ method: "atspi.event", params: { event, ref, detail1, detail2, data, properties? } }` until the connection closes. They can precede the subscription’s reply. Overlapping subscriptions each send the event.

In Pi, `atspi.subscribe` also returns the `path` to a live JSONL file shared by all subscriptions. If the connection breaks, Pi records `{"method":"disconnect"}`. Reconnecting doesn’t restore subscriptions.
