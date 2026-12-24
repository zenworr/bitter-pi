.PHONY: check appimage

OUT = $(abspath ../../.cache/kde)
ARCHIVE = $(OUT)/BitterComputer.AppDir.tgz
IMAGE = BitterComputer-x86_64.AppImage
TESTS = access input capture atspi portal window
export SOURCE_DATE_EPOCH = $(shell git log -1 --format=%ct -- AppDir ../../package.json ../../src/browser/extension/icons ../../src/browser/extension/bitter-pi.svg ../../src/computer/reference/atspi ../../licenses/at-spi2-core.txt)

# Release builds use these exact files. Update a version and its checksum together.
TOOL_URL = https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage
TOOL_SHA256 = ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0
RUNTIME_URL = https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64
RUNTIME_SHA256 = 2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d

# The archive follows links to the shared artwork and interface files, so it stands alone.
check:
	mkdir -p $(OUT)
	python3 -I -c 'import json; print(json.load(open("../../package.json"))["version"])' > $(OUT)/VERSION
	tar chf - --sort=name --hard-dereference --owner=0 --group=0 --numeric-owner --mode=u+rw,go+r,go-w \
	  --mtime=@$(SOURCE_DATE_EPOCH) --exclude=__pycache__ AppDir \
	  -C $(OUT) --transform='s,^VERSION$$,AppDir/VERSION,' VERSION | gzip -n > $(ARCHIVE)
	set -e; dir=$$(mktemp -d); trap 'rm -rf "$$dir"' EXIT; \
	  tar xzf $(ARCHIVE) -C "$$dir"; \
	  test -x "$$dir/AppDir/AppRun"; \
	  cmp ../../licenses/at-spi2-core.txt "$$dir/AppDir/COPYING.at-spi2-core"; \
	  test -z "$$(find "$$dir" -type l -o -name '__pycache__')"; \
	  for name in $(TESTS); do echo "$$name"; python3 -I $${name}_test.py "$$dir/AppDir"; done

$(OUT)/tools/appimagetool $(OUT)/tools/runtime &:
	mkdir -p $(OUT)/tools
	curl --retry 3 -fsSL $(TOOL_URL) -o $(OUT)/tools/appimagetool.new
	curl --retry 3 -fsSL $(RUNTIME_URL) -o $(OUT)/tools/runtime.new
	cd $(OUT)/tools; printf '%s  %s\n' $(TOOL_SHA256) appimagetool.new $(RUNTIME_SHA256) runtime.new | sha256sum -c -
	chmod +x $(OUT)/tools/appimagetool.new
	cd $(OUT)/tools; mv appimagetool.new appimagetool; mv runtime.new runtime

# Extracting appimagetool avoids needing FUSE on the build host.
appimage: check $(OUT)/tools/appimagetool $(OUT)/tools/runtime
	set -e; dir=$$(mktemp -d); trap 'rm -rf "$$dir"' EXIT; \
	  tar xzf $(ARCHIVE) -C "$$dir"; \
	  cd $(OUT); \
	  APPIMAGE_EXTRACT_AND_RUN=1 ARCH=x86_64 tools/appimagetool --no-appstream --runtime-file tools/runtime "$$dir/AppDir" $(IMAGE); \
	  (cd "$$dir"; $(OUT)/$(IMAGE) --appimage-extract > /dev/null); \
	  diff -r --exclude=.DirIcon "$$dir/AppDir" "$$dir/squashfs-root"; \
	  sha256sum $(IMAGE) > $(IMAGE).sha256; cat $(IMAGE).sha256
