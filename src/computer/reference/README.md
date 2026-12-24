# Computer references

- [`protocol.md`](protocol.md) describes the Bitter Computer socket.
- [`ax.md`](ax.md) describes native accessibility on macOS.
- `atspi/` contains unchanged copies of the interface files from `xml/` in [at-spi2-core 2.56.2](https://gitlab.gnome.org/GNOME/at-spi2-core/-/tree/2.56.2/xml) ([LGPL-2.1-or-later](../../../licenses/at-spi2-core.txt)).

It leaves out `DeviceEventController.xml`, `DeviceEventListener.xml`, `Registry.xml` and `Socket.xml`, which the helper doesn’t offer.

To refresh, replace the files in `atspi/` with the same ones from a newer tag and copy `COPYING` to the linked license path. Update the version here. The Linux helper reads method and property signatures directly from these files.
