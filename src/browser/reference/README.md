# Browser references

These files are unchanged copies from two npm packages:

- `devtools-protocol@0.0.1778591`: `json/browser_protocol.json` and `json/js_protocol.json` ([BSD-3-Clause](../../../licenses/devtools-protocol.txt)).
- `chrome-types@0.1.470`: `no-browser.d.ts`, renamed to `chrome.d.ts` ([Apache-2.0](../../../licenses/chrome-types.txt)).

To refresh, run `npm pack <name>@<version>` then `tar -xzf <archive>` in a separate temporary directory for each package. Copy the listed files from `package/` into this directory and `package/LICENSE` to the linked license path. Update the versions here.
