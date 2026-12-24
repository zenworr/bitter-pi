.PHONY: check appimage

OUT = $(abspath ../../.cache/kde)
ARCH ?= x86_64
ARCHIVE = $(OUT)/BitterComputer.AppDir.tgz
TESTS = access input capture atspi portal window

# The archive follows links to the shared artwork, so it stands alone.
check:
	mkdir -p $(OUT)
	tar czhf $(ARCHIVE) --exclude=__pycache__ --owner=0 --group=0 AppDir
	set -e; dir=$$(mktemp -d); trap 'rm -rf "$$dir"' EXIT; \
	  tar xzf $(ARCHIVE) -C "$$dir"; \
	  test -x "$$dir/AppDir/AppRun"; \
	  test -z "$$(find "$$dir" -type l -o -name '__pycache__')"; \
	  for name in $(TESTS); do echo "$$name"; python3 -I $${name}_test.py "$$dir/AppDir"; done

appimage: check
	test -f "$(RUNTIME)"
	set -e; dir=$$(mktemp -d); trap 'rm -rf "$$dir"' EXIT; \
	  tar xzf $(ARCHIVE) -C "$$dir"; \
	  ARCH=$(ARCH) appimagetool --runtime-file "$(RUNTIME)" "$$dir/AppDir" $(OUT)/BitterComputer-$(ARCH).AppImage; \
	  cd $(OUT); sha256sum BitterComputer-$(ARCH).AppImage > BitterComputer-$(ARCH).AppImage.sha256
