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
/** As the discovery answer carries it (DeviceIdentity: 12 upper-case hex digits). */
export const MAC_ADDRESS = '0A1B2C3D4E5F';
export const PIN = Buffer.from('A1B2C3D4', 'ascii');

/**
 * @param {Record<string, string | Buffer>} aDriveFiles file name on a:\ → content
 * @param {{ stateFiles?: Record<string, unknown>, serverOptions?: object }} [options]
 *   stateFiles: runtime/state/<name>.json → value; serverOptions: overrides of the ServerOptions
 * @returns test server handle; `projectKey` is mutable so a test can follow a re-key
 */
export async function startTestServer(aDriveFiles, { stateFiles = {}, serverOptions = {} } = {}) {
  const runtimeDirectory = mkdtempSync(join(tmpdir(), 'vclu-server-'));
  const rootDirectory = join(runtimeDirectory, 'root');
  const aDriveDirectory = join(rootDirectory, 'a');
  mkdirSync(aDriveDirectory, { recursive: true });
  for (const [fileName, content] of Object.entries(aDriveFiles)) {
    writeFileSync(join(aDriveDirectory, fileName), content);
  }
  const projectKey = CipherKey.random();
  const stateDirectory = join(runtimeDirectory, 'state');
  mkdirSync(stateDirectory);
  // runtime/state/identity.json: the known serial, PIN and project key of the test vCLU
  const identityState = {
    serialNumber: SERIAL_NUMBER,
    pin: PIN.toString('ascii'),
    projectKey: projectKey.getSecretKey().toString('base64'),
    projectIV: projectKey.getIV().toString('base64'),
  };
  for (const [stateName, value] of Object.entries({ identity: identityState, ...stateFiles })) {
    writeFileSync(join(stateDirectory, `${stateName}.json`), JSON.stringify(value));
  }

  const port = await findFreeUdpPort();
  const server = new Server({
    rootDirectory,
    stateDirectory,
    localAddress: LOCAL_ADDRESS,
    port,
    tftpPort: 0, // port 69 needs the privilege to bind it
    macAddress: MAC_ADDRESS,
    ...serverOptions,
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
