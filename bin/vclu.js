#!/usr/bin/env node
/**
 * VCLU startup entrypoint — equivalent to Java Main.java
 *
 * Usage: vclu [interfaceNameOrIpAddress]
 *
 * Runtime layout (relative to CWD):
 *   runtime/keys.json          — cipher keys (auto-generated on first run)
 *   runtime/state/             — runtime state (virtual clock offset, …)
 *   runtime/root/              — TFTP root, serves files to CLU clients
 *   runtime/root/a/CONFIG.JSON — device config (auto-generated on first run)
 *   runtime/root/a/config.txt  — device config in hex text format
 *   runtime/root/a/MAIN.LUA   — main Lua script (uploaded by OM; without it the Lua VM idles)
 *   runtime/root/a/EMERGNCY.LUA — runs when MAIN.LUA fails (kept as BAD_M.LUA)
 */

import { resolve, join } from 'node:path';
import { mkdirSync } from 'node:fs';

import { readOrGenerateKeys, readOrGenerateDeviceConfig } from '../dist/vclu/Config.js';
import { getLocalIPv4Interfaces, getInterfaceByName, getInterfaceByAddress } from '../dist/util/networkInterfaces.js';
import { Server } from '../dist/vclu/Server.js';

const runtimeDirectory = resolve(process.cwd(), 'runtime');
const rootDirectory    = join(runtimeDirectory, 'root');
const aDriveDirectory  = join(rootDirectory, 'a');

mkdirSync(aDriveDirectory, { recursive: true });

// ── Keys ─────────────────────────────────────────────────────────────────────
const keys = readOrGenerateKeys(runtimeDirectory);
console.info(`[vclu] PIN: ${keys.pin.toString('ascii')}`);

// ── Network interface ─────────────────────────────────────────────────────────
let networkInterface = null;
const arg = process.argv[2];
if (arg) {
  networkInterface = getInterfaceByName(arg) ?? getInterfaceByAddress(arg);
  if (!networkInterface) {
    console.error(`[vclu] Cannot find interface: ${arg}`);
    process.exit(1);
  }
} else {
  const localInterfaces = getLocalIPv4Interfaces();
  if (localInterfaces.length === 0) {
    console.error('[vclu] No network interfaces found');
    process.exit(1);
  }
  networkInterface = localInterfaces[0];
}
console.info(`[vclu] Interface: ${networkInterface.name} (${networkInterface.address})`);

// ── Device config ─────────────────────────────────────────────────────────────
const deviceConfig = readOrGenerateDeviceConfig(aDriveDirectory, networkInterface.mac);
console.info(`[vclu] Serial number: ${deviceConfig.sn.toString(16).padStart(8, '0')}`);

// ── Start server ──────────────────────────────────────────────────────────────
const server = new Server({
  rootDirectory:    rootDirectory,
  stateDirectory:   join(runtimeDirectory, 'state'),
  localAddress:     networkInterface.address,
  serialNumber:     deviceConfig.sn,
  macAddress:       deviceConfig.mac,
  projectKey:       keys.key,
  projectIV:        keys.iv,
  deviceIV:         keys.defaultIV,
  pin:              keys.pin,
});

await server.start();

process.on('SIGINT',  shutdown);
process.on('SIGTERM', shutdown);

console.info('[vclu] Running. Press Ctrl+C to stop.');

async function shutdown() {
  console.info('[vclu] Shutting down...');
  await server.close(); // halts Lua: the close hooks flush STORAGE.DAT
  process.exit(0);
}
