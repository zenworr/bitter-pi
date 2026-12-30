# Browser references

To look up a Chromium command, find its domain and method in [browser_protocol.json](browser_protocol.json) or [js_protocol.json](js_protocol.json). For `tabs` and `windows`, see [chrome.d.ts](chrome.d.ts). The [Browser guide](../../../docs/browser.md) shows how to pass arguments to each API.

## Updating the references

The files come from two npm packages. Keep their contents unchanged.

| Package | Files to copy | License |
| --- | --- | --- |
| `devtools-protocol@0.0.1778591` | `json/browser_protocol.json` and `json/js_protocol.json` | [BSD-3-Clause](../../../licenses/devtools-protocol.txt) |
| `chrome-types@0.1.470` | `no-browser.d.ts` as `chrome.d.ts` | [Apache-2.0](../../../licenses/chrome-types.txt) |

For each package, run `npm pack <name>@<version>` and `tar -xzf <archive>` in a separate temporary directory. Copy the files from `package/` here and `package/LICENSE` to the linked license path. Update the version in the table.
