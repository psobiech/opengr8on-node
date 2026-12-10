// Characterisation tests (TODO.md 2.1): pin the UDP behaviour of today's `Server` end to end, before
// the refactor moves the code. They describe what the Java-port vCLU does now, not what the
// firmware does; where the two differ the comment says so, and section 3.1 changes the assertion.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '../../dist/Client.js';
import { CipherKey } from '../../dist/CipherKey.js';
import { DiscoverCLUsCommand, hash as discoveryHash } from '../../dist/commands/DiscoverCLUsCommand.js';
import { LuaScriptCommand } from '../../dist/commands/LuaScriptCommand.js';
import { ResetCommand } from '../../dist/commands/ResetCommand.js';
import { ErrorCommand } from '../../dist/commands/ErrorCommand.js';
import {
  startTestServer, bindUdpSocket, LOCAL_ADDRESS, SERIAL_NUMBER, SERIAL_NUMBER_HEX, MAC_ADDRESS, PIN,
} from './helpers/testServer.js';

// The server binds the command socket to LOCAL_ADDRESS and the "broadcast" socket to 0.0.0.0 on
// the same port. A datagram to another loopback address reaches only the wildcard socket, so it
// is handled as a broadcast. Linux routes all of 127/8 to lo; other systems need an alias.
const BROADCAST_STAND_IN_ADDRESS = '127.0.0.2';
const LOOPBACK_ALIAS_SKIP = process.platform !== 'linux' && 'needs 127.0.0.2 on loopback (Linux only)';
const NEGATIVE_ANSWER_WAIT_MS = 1000;
const REPORT_SESSION_ID = 777;

const MAIN_LUA = `
CLU = OBJECT:new(0, 0x7F000001, "CLU")

function checkAlive()
    return "${SERIAL_NUMBER_HEX}"
end

SYSTEM.Init()

repeat
    SYSTEM.Loop()
until 1 == 2
`;

describe('Server UDP end to end (characterisation)', { timeout: 120_000 }, () => {
  let testServer;
  let serverPort;
  let projectKey;
  let temporaryKey;

  before(async () => {
    testServer = await startTestServer({ 'MAIN.LUA': MAIN_LUA });
    serverPort = testServer.port;
    projectKey = testServer.projectKey;
  }, { timeout: 60_000 });

  after(() => testServer?.close());

  it('runs req: scripts under the project key and answers resp:<ip>:<session>:<result>', async () => {
    const projectKeyClient = createCluClient(projectKey);
    try {
      assert.equal(await projectKeyClient.checkAlive(), true);
      assert.equal(await projectKeyClient.execute('1 + 1'), '2');
      assert.equal(await projectKeyClient.execute('nil'), 'nil');
      // OBJECT:new(0, …) from MAIN.LUA binds CLU to the local CLU object; feature 0 = Uptime.
      assert.match(await projectKeyClient.execute('CLU:get(0)'), /^\d+$/);
    } finally {
      projectKeyClient.close();
    }
  });

  it('answers an unknown command with resp:ERROR', async () => {
    const decryptedAnswer = await requestRaw({
      requestKey: projectKey,
      responseKey: projectKey,
      payload: Buffer.from('req_unknown_command'),
      address: LOCAL_ADDRESS,
      port: serverPort,
    });
    assert.ok(decryptedAnswer, 'no answer');
    assert.ok(ErrorCommand.responseMatches(decryptedAnswer), `got ${decryptedAnswer}`);
  });

  it('answers req_start_ftp and req_tftp_stop with resp:OK', async () => {
    // The server binds TFTP to port 69; without the privilege that fails, is only logged, and the
    // answer is still resp:OK (current behaviour, see 3.6).
    const projectKeyClient = createCluClient(projectKey);
    try {
      assert.equal(await projectKeyClient.startTFTPdServer(), true);
      assert.equal(await projectKeyClient.stopTFTPdServer(), true);
    } finally {
      projectKeyClient.close();
    }
  });

  it('clientRegister answers with the values and then pushes clientReport periodically', async () => {
    const reportSocket = await bindUdpSocket(LOCAL_ADDRESS);
    const reportPort = reportSocket.address().port;
    const projectKeyClient = createCluClient(projectKey);
    try {
      const registerAnswer = await projectKeyClient.execute(
        `SYSTEM:clientRegister("${LOCAL_ADDRESS}", ${reportPort}, ${REPORT_SESSION_ID}, {{CLU, 0}})`,
      );
      assert.match(registerAnswer, new RegExp(`^clientReport:${REPORT_SESSION_ID}:\\{\\d+\\}$`));

      const encryptedReport = await receiveOne(reportSocket, 3000);
      assert.ok(encryptedReport, 'no clientReport within 3 s');
      const decryptedReport = projectKey.decrypt(encryptedReport);
      assert.ok(decryptedReport, 'report is not encrypted with the project key');
      const reportResponse = LuaScriptCommand.responseFromBuffer(decryptedReport);
      // As the firmware (udp_server_send_report) and docs/COMMUNICATION.md: resp:0.0.0.0:00000000:…
      assert.ok(reportResponse, `report is not a resp: frame: ${decryptedReport}`);
      assert.equal(reportResponse.ipAddress, '0.0.0.0');
      assert.equal(reportResponse.sessionId, 0);
      assert.match(reportResponse.returnValue, new RegExp(`^clientReport:${REPORT_SESSION_ID}:\\{\\d+\\}$`));

      const destroyAnswer = await projectKeyClient.execute(
        `SYSTEM:clientDestroy("${LOCAL_ADDRESS}", ${reportPort}, ${REPORT_SESSION_ID})`,
      );
      assert.equal(destroyAnswer, String(REPORT_SESSION_ID));
      await receiveAll(reportSocket, 200); // drop a report that was already in flight
      assert.equal(await receiveOne(reportSocket, 1500), null, 'reports stop after clientDestroy');
    } finally {
      projectKeyClient.close();
      reportSocket.close();
    }
  });

  it('answers discovery with serial, MAC and a temporary IV', { skip: LOOPBACK_ALIAS_SKIP }, async () => {
    const discoveryClient = new Client(LOCAL_ADDRESS, BROADCAST_STAND_IN_ADDRESS, serverPort);
    try {
      const devices = await discoveryClient.discover(projectKey, { [SERIAL_NUMBER]: PIN }, 2000, 1, 0);
      assert.equal(devices.length, 1);
      const [device] = devices;
      assert.equal(device.serialNumber, SERIAL_NUMBER);
      assert.equal(device.macAddress, MAC_ADDRESS);
      assert.equal(device.address, LOCAL_ADDRESS);
      assert.equal(device.iv.length, 16);
      assert.ok(!device.iv.equals(projectKey.getIV()), 'temporary IV differs from the project IV');
      // Firmware on_discovery: hash under default_key(PIN) + temporary IV, which OM reports as a
      // known CLU (CipherType.PROJECT).
      assert.equal(device.cipherType, 'PROJECT');
      temporaryKey = device.getCipherKey();
    } finally {
      discoveryClient.close();
    }
  });

  it('discovery reply carries hash(random) under the temporary key; the temporary IV is stable', { skip: LOOPBACK_ALIAS_SKIP }, async () => {
    const randomChallenge = randomBytes(30);
    const discoveryRequest = DiscoverCLUsCommand.request(
      projectKey.encrypt(randomChallenge),
      projectKey.getIV(),
      LOCAL_ADDRESS,
    );
    const decryptedAnswer = await requestRaw({
      requestKey: CipherKey.DEFAULT_BROADCAST,
      responseKey: CipherKey.DEFAULT_BROADCAST.withIV(projectKey.getIV()),
      payload: discoveryRequest.toBuffer(),
      address: BROADCAST_STAND_IN_ADDRESS,
      port: serverPort,
    });
    const discoveryResponse = DiscoverCLUsCommand.responseFromBuffer(decryptedAnswer);
    assert.ok(discoveryResponse, `not a discovery response: ${decryptedAnswer}`);
    assert.ok(discoveryResponse.iv.equals(temporaryKey.getIV()), 'second discovery reuses the temporary IV');
    assert.ok(discoveryResponse.encrypted.equals(temporaryKey.encrypt(discoveryHash(randomChallenge))));
  });

  it('runs req:checkAlive() under the temporary key', { skip: LOOPBACK_ALIAS_SKIP }, async () => {
    const temporaryKeyClient = createCluClient(temporaryKey);
    try {
      assert.equal(await temporaryKeyClient.execute('checkAlive()'), SERIAL_NUMBER_HEX);
    } finally {
      temporaryKeyClient.close();
    }
  });

  // Regression: the temporary key used to be the project key with another IV and was tried first;
  // CBC then garbles block 1 only, the padding passed and the req: header was corrupted.
  it('still runs req: under the project key after discovery', { skip: LOOPBACK_ALIAS_SKIP }, async () => {
    const projectKeyClient = createCluClient(projectKey);
    try {
      assert.equal(await projectKeyClient.execute('checkAlive()'), SERIAL_NUMBER_HEX);
    } finally {
      projectKeyClient.close();
    }
  });

  it('req_set_key re-keys, answers under the NEW key, and drops the old keys', async () => {
    const newProjectKey = CipherKey.random();
    const rekeyClient = createCluClient(projectKey);
    try {
      assert.equal(await rekeyClient.updateCipherKey(newProjectKey), true);
      assert.equal(await rekeyClient.execute('checkAlive()'), SERIAL_NUMBER_HEX);
    } finally {
      rekeyClient.close();
    }

    for (const [keyDescription, oldKey] of [['old project key', projectKey], ['temporary key', temporaryKey]]) {
      if (oldKey == null) continue; // temporary key is unknown when discovery was skipped
      const decryptedAnswer = await requestRaw({
        requestKey: oldKey,
        responseKey: oldKey,
        payload: LuaScriptCommand.request(LOCAL_ADDRESS, 1, 'checkAlive()').toBuffer(),
        address: LOCAL_ADDRESS,
        port: serverPort,
        timeoutMs: NEGATIVE_ANSWER_WAIT_MS,
      });
      assert.equal(decryptedAnswer, null, `${keyDescription} still accepted`);
    }
    projectKey = newProjectKey;
  });

  it('req_reset answers resp_reset:<ip> and Lua runs again after the restart', async () => {
    const decryptedAnswer = await requestRaw({
      requestKey: projectKey,
      responseKey: projectKey,
      payload: ResetCommand.request(LOCAL_ADDRESS).toBuffer(),
      address: LOCAL_ADDRESS,
      port: serverPort,
    });
    assert.ok(decryptedAnswer, 'no answer to req_reset');
    assert.deepEqual(ResetCommand.responseFromBuffer(decryptedAnswer), { ipAddress: LOCAL_ADDRESS });

    // Calls sent while the VM reloads wait for the new VM; "1 + 1" = "2" proves it runs.
    const projectKeyClient = createCluClient(projectKey);
    try {
      const deadline = Date.now() + 30_000;
      let scriptResult = null;
      while (Date.now() < deadline && scriptResult !== '2') {
        scriptResult = await projectKeyClient.execute('1 + 1');
        if (scriptResult !== '2') await delay(250);
      }
      assert.equal(scriptResult, '2');
    } finally {
      projectKeyClient.close();
    }
  });

  function createCluClient(cipherKey) {
    return testServer.createCluClient(cipherKey);
  }
});

describe('Server virtual clock state (runtime/state/clock.json)', { timeout: 60_000 }, () => {
  const DAY_MILLISECONDS = 24 * 3600 * 1000;

  it('starts from the stored offset and stores the offset SetDateTime sets', async () => {
    const testServer = await startTestServer({ 'MAIN.LUA': MAIN_LUA }, {
      stateFiles: { clock: { offsetMilliseconds: -DAY_MILLISECONDS } },
    });
    try {
      const storedSeconds = Number(await testServer.execute('os.time()'));
      assert.ok(Math.abs(storedSeconds - (Date.now() - DAY_MILLISECONDS) / 1000) < 5, `os.time() = ${storedSeconds}`);

      const targetSeconds = Math.floor(Date.now() / 1000) + 3600;
      await testServer.execute(`CLU:execute(2, ${targetSeconds})`);
      const clockFile = join(testServer.stateDirectory, 'clock.json');
      const deadline = Date.now() + 5000;
      let offsetMilliseconds;
      while (Date.now() < deadline) {
        offsetMilliseconds = JSON.parse(readFileSync(clockFile, 'utf8')).offsetMilliseconds;
        if (offsetMilliseconds > 0) break;
        await delay(50);
      }
      assert.ok(Math.abs(offsetMilliseconds - 3600 * 1000) < 5000, `stored offset ${offsetMilliseconds}`);
    } finally {
      await testServer.close();
    }
  });
});

/**
 * Sends one encrypted datagram from a fresh socket and returns the first answer that decrypts
 * under responseKey, or null after timeoutMs.
 */
async function requestRaw({ requestKey, responseKey, payload, address, port, timeoutMs = 4000 }) {
  const requestSocket = await bindUdpSocket(LOCAL_ADDRESS);
  try {
    const answerPromise = receiveDecryptable(requestSocket, responseKey, timeoutMs);
    requestSocket.send(requestKey.encrypt(payload), port, address);
    return await answerPromise;
  } finally {
    requestSocket.close();
  }
}

function receiveDecryptable(socket, responseKey, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(null), timeoutMs);
    const onMessage = (message) => {
      const decrypted = responseKey.decrypt(message);
      if (decrypted != null) finish(decrypted);
    };
    function finish(result) {
      clearTimeout(timer);
      socket.removeListener('message', onMessage);
      resolve(result);
    }
    socket.on('message', onMessage);
  });
}

function receiveOne(socket, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.removeListener('message', onMessage);
      resolve(null);
    }, timeoutMs);
    const onMessage = (message) => {
      clearTimeout(timer);
      resolve(message);
    };
    socket.once('message', onMessage);
  });
}

async function receiveAll(socket, quietPeriodMs) {
  const messages = [];
  let message;
  while ((message = await receiveOne(socket, quietPeriodMs)) != null) messages.push(message);
  return messages;
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
