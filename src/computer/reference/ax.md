# macOS accessibility (AX)

Used when `capabilities.accessibility.api` is `"ax"`. Methods are functions from [AXUIElement.h](https://developer.apple.com/documentation/applicationservices/axuielement_h), plus three that start with `ax.`.

An element is a `ref`: an opaque string that works only on the connection that returned it. Pi closes its connections when a run ends, and each agent has its own.

## Native functions

`params` is `{ ref?, args? }`. `args` holds the input parameters after the element, in C order. The result is the function’s output parameter, or `null` if it has none. Omitting `ref` selects the system-wide element, which has attributes such as `AXFocusedApplication` and `AXFocusedUIElement`.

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
| `AXUIElementCopyElementAtPosition` | `[x, y]` | element. `ref` is an application or the system-wide element. |
| `AXUIElementGetPid` | | process ID |

```js
const apps = await tools.computer({ method: 'ax.applications' });
const { ref } = apps.find(app => app.bundleIdentifier === 'com.apple.TextEdit');
const focused = await tools.computer({ method: 'AXUIElementCopyAttributeValue', params: { ref, args: ['AXFocusedUIElement'] } });
await tools.computer({ method: 'AXUIElementSetAttributeValue', params: {
  ref: focused.AXUIElement, args: ['AXSelectedTextRange', { CFRange: [0, 5] }] } });
```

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

`ax.subscribe` takes `{ ref, notifications }`, for example `notifications: ["AXFocusedUIElementChanged"]`. `ref` is an application or one of its elements; there is no desktop-wide subscription. It returns `{ notifications, errors? }` with those registered and any that failed, or an error if none could be registered. Events arrive as `{ method: "ax.event", params: { notification, ref, info? } }` until the connection closes. In Pi, the result includes the `path` to the live JSONL file.

## Errors

Errors from macOS are `{ message, code, name }`, for example `-25204` and `kAXErrorCannotComplete`.

- `kAXErrorCannotComplete`: the application didn’t answer. Bitter Computer waits 5 seconds per call. With `uncertain: true`, an action or change may still have happened; an action that opens a dialog can cause this.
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
