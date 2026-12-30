# macOS accessibility (AX)

When `capabilities.accessibility.api` is `"ax"`, use `ax.applications` to find an app, `ax.tree` to inspect its controls and `ax.subscribe` to follow changes. For individual controls, call the [AXUIElement functions](https://developer.apple.com/documentation/applicationservices/axuielement_h) below by name.

Each element has a `ref` that works only on the connection that returned it. Pass the string back unchanged. Another agent needs its own reference, as do you after Pi closes the connection at the end of a run.

## Native functions

Pass `{ ref, args }` in `params`. Put the arguments after the element in `args`, in the order Apple documents them. Omit `args` if there are none. The result is the function’s output parameter, or `null` if it has none.

You can omit `ref` on a few calls:

- `AXUIElementCopyAttributeValue` reads `AXFocusedApplication` or `AXFocusedUIElement` from the frontmost app, or `AXRole` and `AXRoleDescription` from the system-wide element.
- `AXUIElementCopyElementAtPosition` asks the app that owns the frontmost window at that point. A panel can be on top without taking focus.
- `AXUIElementCopyAttributeNames`, `AXUIElementCopyActionNames` and `AXUIElementGetPid` also accept calls without a reference.

All other calls, including bulk reads, require a `ref`.

Bitter Computer lists itself and can identify its own refs by PID, but refuses to query or control its own interface through AX. macOS can deadlock on those calls.

| Method | `args` | Result |
| --- | --- | --- |
| `AXUIElementCopyAttributeNames` | | names |
| `AXUIElementCopyAttributeValue` | `[attribute]` | value |
| `AXUIElementCopyAttributeValues` | `[attribute, index, maxValues]` | part of an array attribute |
| `AXUIElementGetAttributeValueCount` | `[attribute]` | length of an array attribute |
| `AXUIElementCopyMultipleAttributeValues` | `[[attribute, ...]]` | values in the same order. A failed one is `{ "AXError": code }` or `null`. |
| `AXUIElementIsAttributeSettable` | `[attribute]` | boolean |
| `AXUIElementSetAttributeValue` | `[attribute, value]` | `null` |
| `AXUIElementCopyParameterizedAttributeNames` | | names |
| `AXUIElementCopyParameterizedAttributeValue` | `[attribute, parameter]` | value |
| `AXUIElementCopyActionNames` | | names |
| `AXUIElementCopyActionDescription` | `[action]` | localized text |
| `AXUIElementPerformAction` | `[action]` | `null` |
| `AXUIElementCopyElementAtPosition` | `[x, y]` | element. Pass an application ref or omit it. |
| `AXUIElementGetPid` | | process ID |

Read related attributes together. For example, given the intended field’s `ref`, check its selection before replacing it:

```js
const ax = (method, ...args) => tools.computer({ method, params: { ref, args } });
if (!await ax('AXUIElementIsAttributeSettable', 'AXSelectedText')) throw Error('Selection is read-only');
const [focused, selected] = await ax('AXUIElementCopyMultipleAttributeValues', ['AXFocused', 'AXSelectedText']);
if (focused !== true || selected !== expected) throw Error('Unexpected focus or selection');
await ax('AXUIElementSetAttributeValue', 'AXSelectedText', replacement);
const value = await ax('AXUIElementCopyAttributeValue', 'AXValue');
```

Where supported, setting `AXSelectedText` replaces the selection or inserts at the cursor. It targets the field directly and can be faster than typing. The check and edit aren’t atomic: verify the result. Typed input goes to whatever has focus and may be autocorrected after the call returns.

## Values

Strings, numbers, booleans, arrays and `null` are plain JSON. Other values are an object with one key, in results and in `args`:

| Value | JSON |
| --- | --- |
| Element | `{ "AXUIElement": ref }` |
| Geometry, in points | `{ "CGPoint": [x, y] }`, `{ "CGSize": [w, h] }`, `{ "CGRect": [x, y, w, h] }` |
| Text range, in UTF-16 units | `{ "CFRange": [location, length] }` |
| Styled text | `{ "CFAttributedString": [{ "string", "attributes" }] }` |
| Dictionary | `{ "CFDictionary": { ... } }` |
| URL, data, date | `{ "CFURL": string }`, `{ "CFData": base64 }`, `{ "CFDate": Unix seconds }` |
| Anything else, such as a text marker | `{ "<type name>": ref }`, which can be passed back |

`AXPosition`, `AXFrame` and `AXUIElementCopyElementAtPosition` use screen points from the top left of the main display. `capture` views and `input` moves are relative to a capture source instead.

## Applications, trees and events

`ax.applications` returns `[{ ref, pid, name, bundleIdentifier, active, hidden, policy }]`. `policy` is `regular`, `accessory` (no Dock icon) or `prohibited` (no interface).

`ax.tree` takes `{ ref, depth?, attributes?, actions? }` and returns the subtree as an array in preorder:

```ts
{ ref: string, parent: string | null, childCount?: number, attributes?: { [name]: value },
  actions?: string[], errors?: { [name]: message } }
```

- `depth: 0` returns only the starting element. Omitting it returns the whole subtree.
- `attributes` replaces the default list: `AXRole`, `AXSubrole`, `AXTitle`, `AXDescription`, `AXEnabled` and `AXFocused`. Attributes an element lacks are left out.
- `actions: true` adds the names of its actions.
- An element that appears again is listed without its children.

`ax.subscribe` takes `{ ref, notifications }`, for example `notifications: ["AXFocusedUIElementChanged"]`. Use a reference to one app or one of its elements. There’s no desktop-wide subscription.

- The reply `{ notifications, errors? }` lists registered notifications and any failures.
- If none succeeded or a native deadline interrupted registration, the error includes `notifications`, `errors`, `unconfirmed` and `notAttempted`. A name in `unconfirmed` may still be registered: macOS returned `kAXErrorCannotComplete` before confirming it.
- Events arrive as `{ method: "ax.event", params: { notification, ref, info? } }` until the connection closes. In Pi, the result includes the `path` to the live JSONL file.

## Errors

Errors from macOS are `{ message, code, name }`, for example `-25204` and `kAXErrorCannotComplete`.

- `kAXErrorCannotComplete`: the application didn’t answer. Bitter Computer waits 5 seconds per call. With `uncertain: true`, an action or change may still have happened; an action that opens a dialog can cause this. During launch, a read may succeed on a later attempt. Check the effect before repeating any action.
- `kAXErrorAPIDisabled`: Bitter Computer has no accessibility permission. This applies to every method on this page.
- `kAXErrorInvalidUIElement`: the element no longer exists.

Calls to one application run one at a time. A `kAXErrorCannotComplete` that reaches the native five-second deadline ends the tree read or subscription request with that error. Earlier registrations may still deliver events. Faster failures apply only to the call that failed.

## Common names

Applications define their own names.

- Attributes: `AXRole`, `AXSubrole`, `AXTitle`, `AXDescription`, `AXHelp`, `AXIdentifier`, `AXValue`, `AXPlaceholderValue`, `AXSelectedText`, `AXSelectedTextRange`, `AXNumberOfCharacters`, `AXEnabled`, `AXFocused`, `AXSelected`, `AXPosition`, `AXSize`, `AXParent`, `AXChildren`, `AXWindow`, `AXWindows`, `AXMainWindow`, `AXFocusedWindow`, `AXFocusedUIElement`, `AXMenuBar`, `AXMinimized`, `AXRows`, `AXSelectedRows`, `AXURL`
- Parameterized attributes: `AXStringForRange`, `AXAttributedStringForRange`, `AXBoundsForRange`, `AXRangeForPosition`, `AXLineForIndex`, `AXRangeForLine`
- Actions: `AXPress`, `AXShowMenu`, `AXConfirm`, `AXCancel`, `AXIncrement`, `AXDecrement`, `AXRaise`, `AXPick`
- Notifications: `AXFocusedUIElementChanged`, `AXFocusedWindowChanged`, `AXMainWindowChanged`, `AXWindowCreated`, `AXWindowMoved`, `AXWindowResized`, `AXWindowMiniaturized`, `AXValueChanged`, `AXTitleChanged`, `AXSelectedTextChanged`, `AXSelectedChildrenChanged`, `AXSelectedRowsChanged`, `AXUIElementDestroyed`, `AXMenuOpened`, `AXMenuClosed`, `AXApplicationActivated`

Apple documents these as [attributes](https://developer.apple.com/documentation/applicationservices/axattributeconstants_h), [actions](https://developer.apple.com/documentation/applicationservices/axactionconstants_h) and [notifications](https://developer.apple.com/documentation/applicationservices/axnotificationconstants_h).
