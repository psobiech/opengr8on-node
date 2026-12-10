#!/usr/bin/env node
/**
 * vCLU entry point.
 *
 * Runtime layout (under --runtime-dir, default ./runtime):
 *   state/identity.json — serial number, PIN, project key (made on the first run)
 *   state/             — other runtime state (virtual clock offset, requested IP, …)
 *   root/              — TFTP root, serves files to CLU clients
 *   root/a/CONFIG.JSON — device config, rewritten at every start
 *   root/a/config.txt  — device config in hex text format
 *   root/a/MAIN.LUA    — main Lua script (uploaded by OM; without it the Lua VM idles)
 *   root/a/EMERGNCY.LUA — runs when MAIN.LUA fails (kept as BAD_M.LUA)
 *
 * Exit codes: 0 stopped by SIGINT / SIGTERM, 1 failed at run time, 2 bad command line.
 * SIGUSR1 reopens the setup window (the CLU's setup button).
 */

import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';

import { parseExtraModules } from '../dist/vclu/config/ConfigFiles.js';
import { getLocalIPv4Interfaces, getInterfaceByName, getInterfaceByAddress } from '../dist/util/networkInterfaces.js';
import { Server } from '../dist/vclu/Server.js';
import { LogLevel } from '../dist/vclu/log/Logger.js';

const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;
const DEFAULT_SETUP_WINDOW_SECONDS = 60;
const USAGE = `Usage: vclu [options] [interface]

  -i, --interface <name|ip>  the vCLU's own interface: MAC, default address (default: the first
                             local IPv4 one)
      --bind-interface       listen on that interface only (default: on every interface)
      --setup-window <s>     discovery, re-keying, IP change and TFTP only this many seconds after
                             the start or a SIGUSR1; 0 = always (default: ${DEFAULT_SETUP_WINDOW_SECONDS})
      --extra-modules <list> modules to list in CONFIG.JSON without a bus, for trying OM:
                             "sn:hwType:fwType:fwApiVer ..." (hex)
      --runtime-dir <dir>    identity, state and drives (default: ./runtime)
      --log-level <level>    error | warning | info | debug (default: info)
  -h, --help                 show this help
`;

const commandLine = parseCommandLine();
const runtimeDirectory = resolve(commandLine.runtimeDirectory);
const rootDirectory = join(runtimeDirectory, 'root');
const networkInterface = findNetworkInterface(commandLine.interfaceNameOrAddress);
console.info(`[vclu] Interface: ${networkInterface.name} (${networkInterface.address})`);

const server = new Server({
  rootDirectory,
  stateDirectory: join(runtimeDirectory, 'state'),
  localAddress: networkInterface.address,
  listenAddress: commandLine.bindInterface ? networkInterface.address : undefined,
  macAddress: networkInterface.mac,
  setupWindowSeconds: commandLine.setupWindowSeconds,
  extraModules: commandLine.extraModules,
});
server.logger.level = commandLine.logLevel;
// The PIN goes to the console only: never to the log history, telnet, MQTT or MCP.
console.info(`[vclu] Serial number: ${server.identity.serialNumber.toString(16).padStart(8, '0')}`);
console.info(`[vclu] PIN: ${server.identity.pin}`);

let shuttingDown = false;
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGUSR1', () => server.reopenSetupWindow());

try {
  await server.start();
} catch (error) {
  console.error(`[vclu] Cannot start: ${error instanceof Error ? error.message : String(error)}`);
  await server.close().catch(() => {});
  process.exit(EXIT_FAILURE);
}
console.info('[vclu] Running. Press Ctrl+C to stop.');

function parseCommandLine() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        interface: { type: 'string', short: 'i' },
        'bind-interface': { type: 'boolean', default: false },
        'setup-window': { type: 'string', default: String(DEFAULT_SETUP_WINDOW_SECONDS) },
        'extra-modules': { type: 'string', default: '' },
        'runtime-dir': { type: 'string', default: 'runtime' },
        'log-level': { type: 'string', default: 'info' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    exitWithUsageError(error.message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (positionals.length > 1 || (positionals.length === 1 && values.interface !== undefined)) {
    exitWithUsageError('give the interface once');
  }
  if (!Object.hasOwn(LogLevel, values['log-level'])) {
    exitWithUsageError(`unknown --log-level: ${values['log-level']}`);
  }
  const setupWindowSeconds = Number(values['setup-window']);
  if (!/^\d+$/.test(values['setup-window']) || setupWindowSeconds > 86400) {
    exitWithUsageError(`--setup-window must be 0..86400 seconds: ${values['setup-window']}`);
  }
  const extraModules = parseExtraModules(values['extra-modules'], (entry) => {
    exitWithUsageError(`bad --extra-modules entry: ${entry}`);
  });
  return {
    interfaceNameOrAddress: values.interface ?? positionals[0],
    setupWindowSeconds,
    extraModules,
    bindInterface: values['bind-interface'],
    runtimeDirectory: values['runtime-dir'],
    logLevel: LogLevel[values['log-level']],
  };
}

function exitWithUsageError(message) {
  process.stderr.write(`vclu: ${message}\n\n${USAGE}`);
  process.exit(EXIT_USAGE);
}

function findNetworkInterface(interfaceNameOrAddress) {
  if (interfaceNameOrAddress !== undefined) {
    const namedInterface = getInterfaceByName(interfaceNameOrAddress) ?? getInterfaceByAddress(interfaceNameOrAddress);
    if (!namedInterface) exitWithUsageError(`cannot find interface: ${interfaceNameOrAddress}`);
    return namedInterface;
  }
  const localInterfaces = getLocalIPv4Interfaces();
  if (localInterfaces.length === 0) {
    console.error('[vclu] No network interfaces found');
    process.exit(EXIT_FAILURE);
  }
  return localInterfaces[0];
}

/** Halt Lua (close hooks flush STORAGE.DAT), close the sockets; a second signal forces the exit. */
async function shutdown() {
  if (shuttingDown) {
    console.error('[vclu] Forced exit');
    process.exit(EXIT_FAILURE);
  }
  shuttingDown = true;
  console.info('[vclu] Shutting down...');
  try {
    await server.close();
    process.exit(0);
  } catch (error) {
    console.error(`[vclu] Shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(EXIT_FAILURE);
  }
}
