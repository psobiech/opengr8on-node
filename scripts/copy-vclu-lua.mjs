#!/usr/bin/env node
// build:vclu step, after tsc:
// 1. the committed Lua wasm engine (src/vclu/runtime/lua-wasm, native/lua-wasm/build.sh) next to
//    the compiled LuaVm.js; needs no submodule;
// 2. the firmware Lua the vCLU runs unchanged, from the external/clu-esp32 submodule, into
//    dist/vclu/lua/. The MQTT parts are joined in lua/parts.txt order into mqtt.lua, as the
//    firmware build does (components/clu_mqtt/join_lua.cmake).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPOSITORY_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIRMWARE_COMPONENTS = join(REPOSITORY_ROOT, 'external', 'clu-esp32', 'components');
const OUTPUT_DIRECTORY = join(REPOSITORY_ROOT, 'dist', 'vclu', 'lua');
const ENGINE_SOURCE_DIRECTORY = join(REPOSITORY_ROOT, 'src', 'vclu', 'runtime', 'lua-wasm');
const ENGINE_OUTPUT_DIRECTORY = join(REPOSITORY_ROOT, 'dist', 'vclu', 'runtime', 'lua-wasm');
const ENGINE_FILES = ['lua53.mjs', 'lua53.wasm', 'lua53.sha256'];

// satel.lua joins this list with the submodule bump that brings it (TODO.md 3.11).
const COPIED_FILES = [
  'clu_lua/prelude.lua',
  'clu_lua/objects.lua',
  'clu_http/http.lua',
  'clu_mysensors/mysensors.lua',
];
const MQTT_PARTS_DIRECTORY = 'clu_mqtt/lua';
const MQTT_OUTPUT_FILE = 'mqtt.lua';

mkdirSync(ENGINE_OUTPUT_DIRECTORY, { recursive: true });
for (const fileName of ENGINE_FILES) {
  copyFileSync(join(ENGINE_SOURCE_DIRECTORY, fileName), join(ENGINE_OUTPUT_DIRECTORY, fileName));
}

if (!existsSync(FIRMWARE_COMPONENTS)) {
  console.error(`[copy-vclu-lua] ${FIRMWARE_COMPONENTS} not found; run: git submodule update --init`);
  process.exit(1);
}

rmSync(OUTPUT_DIRECTORY, { recursive: true, force: true });
mkdirSync(OUTPUT_DIRECTORY, { recursive: true });
for (const relativePath of COPIED_FILES) {
  copyFileSync(requireFirmwareFile(relativePath), join(OUTPUT_DIRECTORY, basename(relativePath)));
}
writeFileSync(join(OUTPUT_DIRECTORY, MQTT_OUTPUT_FILE), joinMqttParts());
console.info(`[copy-vclu-lua] ${ENGINE_FILES.length} engine files → ${ENGINE_OUTPUT_DIRECTORY}`);
console.info(`[copy-vclu-lua] ${COPIED_FILES.length + 1} Lua files → ${OUTPUT_DIRECTORY}`);

function joinMqttParts() {
  const partsListPath = requireFirmwareFile(join(MQTT_PARTS_DIRECTORY, 'parts.txt'));
  const partNames = readFileSync(partsListPath, 'utf8').split(/\r?\n/).filter((partName) => partName !== '');
  return Buffer.concat(partNames.map((partName) => readFileSync(requireFirmwareFile(join(MQTT_PARTS_DIRECTORY, partName)))));
}

function requireFirmwareFile(relativePath) {
  const absolutePath = join(FIRMWARE_COMPONENTS, relativePath);
  if (!existsSync(absolutePath)) {
    console.error(`[copy-vclu-lua] firmware file missing: ${absolutePath}`);
    process.exit(1);
  }
  return absolutePath;
}
