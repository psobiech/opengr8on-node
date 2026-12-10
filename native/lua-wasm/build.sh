#!/usr/bin/env bash
# Builds the vCLU Lua engine: Lua 5.3.6 exactly as the firmware builds it (from the
# external/clu-esp32 submodule) plus clu_shim.c / clu_tz.c, as an ES module + wasm, into
# src/vclu/runtime/lua-wasm/ (committed, with lua53.sha256). See TODO.md 2.4.
#
# Toolchain: $EMCC, else emcc on PATH, else /usr/lib/emscripten/emcc (Arch package), else Docker
# (emscripten/emsdk). The committed SHA-256 guards against stale or edited binaries; it is not a
# reproducibility claim across toolchains.
set -euo pipefail

SCRIPT_DIRECTORY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPOSITORY_ROOT="$(cd "$SCRIPT_DIRECTORY/../.." && pwd)"
LUA_SOURCE_DIRECTORY="external/clu-esp32/components/lua/src-5.3"
OUTPUT_DIRECTORY="src/vclu/runtime/lua-wasm"
DOCKER_IMAGE="emscripten/emsdk:4.0.10"

cd "$REPOSITORY_ROOT"
if [ ! -f "$LUA_SOURCE_DIRECTORY/lua.h" ]; then
  echo "build.sh: $LUA_SOURCE_DIRECTORY missing; run: git submodule update --init" >&2
  exit 1
fi

if [ -n "${EMCC:-}" ]; then
  EMCC_COMMAND=("$EMCC")
elif command -v emcc >/dev/null 2>&1; then
  EMCC_COMMAND=(emcc)
elif [ -x /usr/lib/emscripten/emcc ]; then
  EMCC_COMMAND=(/usr/lib/emscripten/emcc)
else
  EMCC_COMMAND=(docker run --rm -u "$(id -u):$(id -g)" -v "$REPOSITORY_ROOT:/src" -w /src "$DOCKER_IMAGE" emcc)
fi
echo "build.sh: $("${EMCC_COMMAND[@]}" --version | head -n 1)"

# Same defines as the firmware (components/lua/CMakeLists.txt, CLU_LUA_FLOAT default y).
LUA_DEFINES=(-DLUA_COMPAT_5_2 -DLUA_FLOAT_TYPE=LUA_FLOAT_FLOAT -DLUAI_MAXCCALLS=120 -DMAXCCALLS=120)
COMPILE_FLAGS=(-O2 -sSUPPORT_LONGJMP=wasm -I"$LUA_SOURCE_DIRECTORY" -Inative/lua-wasm "${LUA_DEFINES[@]}")

OBJECT_DIRECTORY="$(mktemp -d)"
trap 'rm -rf "$OBJECT_DIRECTORY"' EXIT
OBJECT_FILES=()
for SOURCE in "$LUA_SOURCE_DIRECTORY"/*.c native/lua-wasm/clu_shim.c native/lua-wasm/clu_tz.c; do
  EXTRA_FLAGS=(-Wno-deprecated-declarations)
  # os.time / os.date: virtual clock and CLU time zone (clu_os_time.h, clu_tz.c).
  if [ "$(basename "$SOURCE")" = "loslib.c" ]; then
    EXTRA_FLAGS+=(-include native/lua-wasm/clu_os_time.h)
  fi
  OBJECT_FILE="$OBJECT_DIRECTORY/$(basename "$SOURCE" .c).o"
  "${EMCC_COMMAND[@]}" "${COMPILE_FLAGS[@]}" "${EXTRA_FLAGS[@]}" -c "$SOURCE" -o "$OBJECT_FILE"
  OBJECT_FILES+=("$OBJECT_FILE")
done

mkdir -p "$OUTPUT_DIRECTORY"
# Not NODERAWFS: it would expose the whole host filesystem. LuaVm.ts mounts only a:\ (NODEFS).
"${EMCC_COMMAND[@]}" -O2 -sSUPPORT_LONGJMP=wasm "${OBJECT_FILES[@]}" \
  -o "$OUTPUT_DIRECTORY/lua53.mjs" \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=node,worker \
  -sALLOW_MEMORY_GROWTH=1 -sEXIT_RUNTIME=0 -sFORCE_FILESYSTEM=1 -lnodefs.js \
  -sSTACK_SIZE=1048576 \
  -sEXPORTED_FUNCTIONS=_malloc,_free \
  -sEXPORTED_RUNTIME_METHODS=FS,NODEFS,UTF8ToString,stringToUTF8,lengthBytesUTF8,HEAPU8 \
  --js-library native/lua-wasm/host.js

(cd "$OUTPUT_DIRECTORY" && sha256sum lua53.mjs lua53.wasm > lua53.sha256)
echo "build.sh: wrote $OUTPUT_DIRECTORY/lua53.{mjs,wasm,sha256}"
