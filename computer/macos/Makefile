.PHONY: check app verify zip smoke setup

OUT = $(abspath ../../.cache/macos)
APP = $(OUT)/Bitter Computer.app
ID = io.github.zenworr.BitterComputer
EXTENSION = ../../src/browser/extension
ICONS = $(EXTENSION)/icons
# Building for one architecture needs only the Command Line Tools.
ARCHS = --arch arm64 --arch x86_64
# Identifies the sources of an installed copy.
SOURCE =
BUILD = swift build -c release $(ARCHS) --scratch-path "$(OUT)/release"

# Offline. No macOS permissions, desktop access or window.
check:
	swift test --scratch-path "$(OUT)/test"

app:
	$(BUILD) --product BitterComputer
	rm -rf "$(APP)" "$(OUT)/icon.iconset"
	mkdir -p "$(APP)/Contents/MacOS" "$(APP)/Contents/Resources" "$(OUT)/icon.iconset"
	cp "$$($(BUILD) --show-bin-path)/BitterComputer" "$(APP)/Contents/MacOS/"
	install -m 0644 Info.plist "$(APP)/Contents/Info.plist"
	version=$$(plutil -extract version raw -o - ../../package.json); \
	  plutil -replace CFBundleShortVersionString -string "$$version" "$(APP)/Contents/Info.plist"; \
	  plutil -replace CFBundleVersion -string "$$version" "$(APP)/Contents/Info.plist"
	cp $(ICONS)/16.png "$(OUT)/icon.iconset/icon_16x16.png"
	cp $(ICONS)/32.png "$(OUT)/icon.iconset/icon_16x16@2x.png"
	cp $(ICONS)/32.png "$(OUT)/icon.iconset/icon_32x32.png"
	cp $(ICONS)/128.png "$(OUT)/icon.iconset/icon_128x128.png"
	iconutil -c icns -o "$(APP)/Contents/Resources/BitterComputer.icns" "$(OUT)/icon.iconset"
	cp $(EXTENSION)/bitter-pi.svg "$(APP)/Contents/Resources/"
	for state in on off; do \
	  cp $(ICONS)/$$state-16.png "$(APP)/Contents/Resources/$$state.png"; \
	  cp $(ICONS)/$$state-32.png "$(APP)/Contents/Resources/$$state@2x.png"; done
	cp ../../LICENSE "$(APP)/Contents/Resources/"
	printf %s "$(SOURCE)" > "$(APP)/Contents/Resources/bitter-pi-source"
	codesign --force --options runtime --identifier $(ID) --sign - "$(APP)"

# Check the installed native app, or both slices of the unpacked ZIP.
VERIFY_ARCHS = $(shell uname -m)
verify:
	codesign --verify --strict --verbose=2 "$(APP)"
	codesign -d --verbose=2 "$(APP)" 2>&1 | grep -qx 'Identifier=$(ID)'
	plutil -lint "$(APP)/Contents/Info.plist"
	cd "$(APP)/Contents/Resources" && swift -e 'import AppKit; let image = NSImage(contentsOfFile: "bitter-pi.svg")!; precondition(image.isValid && abs(image.size.height / image.size.width - 0.3) < 0.001)'
	lipo "$(APP)/Contents/MacOS/BitterComputer" -verify_arch $(VERIFY_ARCHS)

# Verify the archive, not the build directory. Only smoke opens it (disposable accounts only).
zip smoke: app
	rm -f "$(OUT)/BitterComputer.zip"
	ditto -c -k --keepParent "$(APP)" "$(OUT)/BitterComputer.zip"
	cd "$(OUT)" && shasum -a 256 BitterComputer.zip > BitterComputer.zip.sha256 && shasum -a 256 -c BitterComputer.zip.sha256
	set -e; dir=$$(mktemp -d); trap 'rm -rf "$$dir"' EXIT; \
	  ditto -x -k "$(OUT)/BitterComputer.zip" "$$dir"; app="$$dir/Bitter Computer.app"; \
	  make verify APP="$$app" VERIFY_ARCHS="arm64 x86_64"; \
	  if [ "$@" = smoke ]; then sh smoke.sh "$$app"; fi

# Installs, updates and removes a native build in a temporary home. Doesn't open the app.
setup:
	node ../../test/computer/setup-macos-live.mjs
