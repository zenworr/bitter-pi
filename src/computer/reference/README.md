# Computer references

- [Socket protocol](protocol.md): check what’s available, take a screenshot, send input or inspect a Linux application.
- [macOS accessibility](ax.md): find controls, read and change their values, perform actions and subscribe to notifications.
- [Linux accessibility interfaces](atspi/): look up AT-SPI methods, properties and events. The Linux helper reads method and property signatures directly from these files.

## Updating the Linux interfaces

The XML files are unchanged copies from `xml/` in [at-spi2-core 2.56.2](https://gitlab.gnome.org/GNOME/at-spi2-core/-/tree/2.56.2/xml) ([LGPL-2.1-or-later](../../../licenses/at-spi2-core.txt)).

When updating, copy the same files from the new tag. Leave out `DeviceEventController.xml`, `DeviceEventListener.xml`, `Registry.xml` and `Socket.xml`: the helper doesn’t offer those interfaces. Copy `COPYING` to the linked license path and update the version above.
