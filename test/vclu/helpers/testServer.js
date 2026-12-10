// Shared harness for the vCLU end-to-end tests: a real `Server` on 127.0.0.1 with a temporary
// runtime directory and the given a:\ files.
import dgram from 'node:dgram';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Server } from '../../../dist/vclu/Server.js';
import { CLUClient } from '../../../dist/CLUClient.js';
import { CipherKey } from '../../../dist/CipherKey.js';
import { CLUDevice } from '../../../dist/device/CLUDevice.js';

export const LOCAL_ADDRESS = '127.0.0.1';
export const SERIAL_NUMBER = 0x12345678;
export const SERIAL_NUMBER_HEX = '12345678';
export const MAC_ADDRESS = '0a1b2c3d4e5f';
export const PIN = Buffer.from('A1B2C3D4', 'ascii');

/**
 * @param {Record<string, string | Buffer>} aDriveFiles file name on a:\ → content
 * @param {{ stateFiles?: Record<string, unknown> }} [options] runtime/state/<name>.json → value
 * @returns test server handle; `projectKey` is mutable so a test can follow a re-key
 */
export async function startTestServer(aDriveFiles, { stateFiles = {} } = {}) {
  const runtimeDirectory = mkdtempSync(join(tmpdir(), 'vclu-server-'));
  const rootDirectory = join(runtimeDirectory, 'root');
  const aDriveDirectory = join(rootDirectory, 'a');
  mkdirSync(aDriveDirectory, { recursive: true });
  for (const [fileName, content] of Object.entries(aDriveFiles)) {
    writeFileSync(join(aDriveDirectory, fileName), content);
  }
  const stateDirectory = join(runtimeDirectory, 'state');
  mkdirSync(stateDirectory);
  for (const [stateName, value] of Object.entries(stateFiles)) {
    writeFileSync(join(stateDirectory, `${stateName}.json`), JSON.stringify(value));
  }

  const projectKey = CipherKey.random();
  const port = await findFreeUdpPort();
  const server = new Server({
    rootDirectory,
    stateDirectory,
    localAddress: LOCAL_ADDRESS,
    port,
    serialNumber: SERIAL_NUMBER,
    macAddress: MAC_ADDRESS,
    projectKey: projectKey.getSecretKey(),
    projectIV: projectKey.getIV(),
    pin: PIN,
  });
  const testServer = {
    server,
    port,
    projectKey,
    runtimeDirectory,
    aDriveDirectory,
    stateDirectory,
    createCluClient(cipherKey = testServer.projectKey) {
      const device = new CLUDevice({ serialNumber: SERIAL_NUMBER, address: LOCAL_ADDRESS, port });
      return new CLUClient(LOCAL_ADDRESS, device, cipherKey);
    },
    /** Runs one req: script under the project key; returns the result text or null. */
    async execute(script) {
      const projectKeyClient = testServer.createCluClient();
      try {
        return await projectKeyClient.execute(script);
      } finally {
        projectKeyClient.close();
      }
    },
    async close() {
      await server.close();
      rmSync(runtimeDirectory, { recursive: true, force: true });
    },
  };
  try {
    await server.start();
  } catch (error) {
    await testServer.close();
    throw error;
  }
  return testServer;
}

export function bindUdpSocket(address) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.bind({ address, port: 0 }, () => {
      socket.removeListener('error', reject);
      resolve(socket);
    });
  });
}

async function findFreeUdpPort() {
  const probeSocket = await bindUdpSocket('0.0.0.0');
  const { port } = probeSocket.address();
  await new Promise((resolve) => probeSocket.close(resolve));
  return port;
}
