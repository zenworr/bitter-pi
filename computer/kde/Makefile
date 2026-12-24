.PHONY: check appimage

OUT = ../../.cache/kde
ARCH ?= x86_64

check:
	mkdir -p $(OUT)
	tar czf $(OUT)/BitterComputer.AppDir.tgz AppDir
	set -e; dir=$$(mktemp -d); trap 'rm -rf "$$dir"' EXIT; \
	  tar xzf $(OUT)/BitterComputer.AppDir.tgz -C "$$dir"; \
	  test -x "$$dir/AppDir/AppRun"; \
	  python3 -I test.py "$$dir/AppDir/AppRun"; \
	  python3 -I portal_test.py "$$dir/AppDir/AppRun"

appimage: check
	test -f "$(RUNTIME)"
	ARCH=$(ARCH) appimagetool --runtime-file "$(RUNTIME)" AppDir $(OUT)/BitterComputer-$(ARCH).AppImage
