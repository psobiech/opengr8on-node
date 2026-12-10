// `Server` end to end over real UDP sockets on 127.0.0.1 (TODO.md 2.1, 3.1). The command dispatch
// itself is tested without sockets in udp/CommandServer.test.js.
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

describe('Server UDP end to end', { timeout: 120_000 }, () => {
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
    // The test server serves TFTP on a free port (tftpPort 0). The firmware answers resp:OK
    // whether or not TFTP could start.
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

  // The prelude sends reports to the registered address and to the request's source (__req_from),
  // e.g. when OM behind NAT registers an address the CLU cannot reach.
  it('clientRegister reports also reach the address the request came from', async () => {
    const reportSocket = await bindUdpSocket(LOCAL_ADDRESS);
    const reportPort = reportSocket.address().port;
    const unreachableRegisteredAddress = '127.0.0.9';
    const projectKeyClient = createCluClient(projectKey);
    try {
      await projectKeyClient.execute(
        `SYSTEM:clientRegister("${unreachableRegisteredAddress}", ${reportPort}, ${REPORT_SESSION_ID}, {{CLU, 0}})`,
      );
      const encryptedReport = await receiveOne(reportSocket, 3000);
      assert.ok(encryptedReport, 'no clientReport at the source address within 3 s');
      const reportResponse = LuaScriptCommand.responseFromBuffer(projectKey.decrypt(encryptedReport));
      assert.match(reportResponse.returnValue, new RegExp(`^clientReport:${REPORT_SESSION_ID}:`));
      await projectKeyClient.execute(
        `SYSTEM:clientDestroy("${unreachableRegisteredAddress}", ${reportPort}, ${REPORT_SESSION_ID})`,
      );
    } finally {
      projectKeyClient.close();
      reportSocket.close();
    }
  });

  it('answers discovery with serial, MAC and a temporary IV', async () => {
    const discoveryClient = new Client(LOCAL_ADDRESS, LOCAL_ADDRESS, serverPort);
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

  it('discovery reply carries hash(random) under the temporary key; the temporary IV is stable', async () => {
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
      address: LOCAL_ADDRESS,
      port: serverPort,
    });
    const discoveryResponse = DiscoverCLUsCommand.responseFromBuffer(decryptedAnswer);
    assert.ok(discoveryResponse, `not a discovery response: ${decryptedAnswer}`);
    assert.ok(discoveryResponse.iv.equals(temporaryKey.getIV()), 'second discovery reuses the temporary IV');
    assert.ok(discoveryResponse.encrypted.equals(temporaryKey.encrypt(discoveryHash(randomChallenge))));
  });

  it('runs req:checkAlive() under the temporary key', async () => {
    const temporaryKeyClient = createCluClient(temporaryKey);
    try {
      assert.equal(await temporaryKeyClient.execute('checkAlive()'), SERIAL_NUMBER_HEX);
    } finally {
      temporaryKeyClient.close();
    }
  });

  // Regression: the temporary key used to be the project key with another IV and was tried first;
  // CBC then garbles block 1 only, the padding passed and the req: header was corrupted.
  it('still runs req: under the project key after discovery', async () => {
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

describe('Server time zone state (runtime/state/time.json)', { timeout: 60_000 }, () => {
  it('starts in the stored zone and stores the zone OM.LUA sets', async () => {
    const testServer = await startTestServer({ 'MAIN.LUA': MAIN_LUA }, { stateFiles: { time: { timeZoneIndex: 22 } } });
    try {
      assert.equal(await testServer.execute('os.date("%Z")'), 'UTC');
      await testServer.execute('CLU:set(23, 1)');
      const timeFile = join(testServer.stateDirectory, 'time.json');
      const deadline = Date.now() + 5000;
      let timeState;
      while (Date.now() < deadline) {
        timeState = JSON.parse(readFileSync(timeFile, 'utf8'));
        if (timeState.timeZoneIndex === 1) break;
        await delay(50);
      }
      assert.deepEqual(timeState, { timeZoneIndex: 1 });
    } finally {
      await testServer.close();
    }
  });
});

describe('Server commands with files and state', { timeout: 60_000 }, () => {
  let testServer;

  before(async () => {
    testServer = await startTestServer({ 'MAIN.LUA': MAIN_LUA });
  }, { timeout: 60_000 });

  after(() => testServer?.close());

  it('req_set_clu_ip confirms our address and stores the request in runtime/state/network.json', async () => {
    const answer = await projectKeyRequest(`req_set_clu_ip:${SERIAL_NUMBER_HEX}:${LOCAL_ADDRESS}:127.0.0.254`);
    assert.equal(answer, `resp_set_clu_ip:${SERIAL_NUMBER_HEX}:${LOCAL_ADDRESS}`);
    const storedRequest = JSON.parse(readFileSync(join(testServer.stateDirectory, 'network.json'), 'utf8'));
    assert.deepEqual(storedRequest, { ipAddress: LOCAL_ADDRESS, gatewayAddress: '127.0.0.254' });
  });

  it('req_diagnostic_refresh writes m:\\DIAGNOSTIC_PACK.JSON with our address', async () => {
    const answer = await projectKeyRequest(`req_diagnostic_refresh:${LOCAL_ADDRESS}:0000beef`);
    assert.equal(answer, 'resp_diagnostic_refresh:0000beef:OK');
    const diagnosticPackPath = join(testServer.runtimeDirectory, 'root', 'm', 'DIAGNOSTIC_PACK.JSON');
    const diagnosticPack = JSON.parse(readFileSync(diagnosticPackPath, 'utf8'));
    assert.equal(diagnosticPack.sn, SERIAL_NUMBER);
    assert.equal(diagnosticPack.ipAddress, LOCAL_ADDRESS);
    assert.deepEqual(diagnosticPack.tfbusDiagnostic, []);
  });

  it('req_refresh_modules rewrites a:\\CONFIG.JSON (no bus) and answers resp_refresh_modules:<ip>', async () => {
    const answer = await projectKeyRequest(`req_refresh_modules:${LOCAL_ADDRESS}`);
    assert.equal(answer, `resp_refresh_modules:${LOCAL_ADDRESS}`);
    const deviceConfig = JSON.parse(readFileSync(join(testServer.aDriveDirectory, 'CONFIG.JSON'), 'utf8'));
    assert.equal(deviceConfig.sn, SERIAL_NUMBER);
    assert.deepEqual(deviceConfig.tfbusDevices, []);
  });

  async function projectKeyRequest(text) {
    const decryptedAnswer = await requestRaw({
      requestKey: testServer.projectKey,
      responseKey: testServer.projectKey,
      payload: Buffer.from(text),
      address: LOCAL_ADDRESS,
      port: testServer.port,
    });
    return decryptedAnswer?.toString('utf8') ?? null;
  }
});

describe('Server remote CLU calls', { timeout: 60_000 }, () => {
  // Class 1 objects proxy to other CLUs; SELF is this vCLU, nobody listens on 127.0.0.3.
  const REMOTE_MAIN_LUA = `
CLU = OBJECT:new(0, 0x7F000001, "CLU")
SELF = OBJECT:new(1, 0x7F000001, "SELF")
NOBODY = OBJECT:new(1, 0x7F000003, "NOBODY")
SYSTEM.Init()
repeat
    SYSTEM.Loop()
until 1 == 2
`;
  let testServer;

  before(async () => {
    testServer = await startTestServer({ 'MAIN.LUA': REMOTE_MAIN_LUA });
  }, { timeout: 60_000 });

  after(() => testServer?.close());

  it('a Lua thread waits for the remote result (here: a call to itself)', async () => {
    await testServer.execute('__spawn("test", function() RESULT = SELF:execute(0, "20 + 22") end)');
    assert.equal(await pollUntil(() => testServer.execute('RESULT'), '42'), '42');
  });

  it('a call without an answer ends as "error"', async () => {
    await testServer.execute('__spawn("test", function() FAILED = NOBODY:execute(0, "1") end)');
    assert.equal(await pollUntil(() => testServer.execute('FAILED'), 'error'), 'error');
  });

  async function pollUntil(read, expected) {
    const deadline = Date.now() + 10_000;
    let value = await read();
    while (value !== expected && Date.now() < deadline) {
      await delay(100);
      value = await read();
    }
    return value;
  }
});

describe('Server listening on one interface', { timeout: 60_000 }, () => {
  // 127/8 on lo: its broadcast address 127.255.255.255 is local on Linux.
  const LOOPBACK_BROADCAST_ADDRESS = '127.255.255.255';
  const LINUX_ONLY = process.platform !== 'linux' && 'loopback broadcast address (Linux only)';

  it('answers on the interface address and receives discovery on its broadcast address', { skip: LINUX_ONLY }, async () => {
    const testServer = await startTestServer({ 'MAIN.LUA': MAIN_LUA }, { serverOptions: { listenAddress: LOCAL_ADDRESS } });
    try {
      assert.equal(await testServer.execute('1 + 1'), '2');
      const discoveryClient = new Client(LOCAL_ADDRESS, LOOPBACK_BROADCAST_ADDRESS, testServer.port);
      try {
        const devices = await discoveryClient.discover(testServer.projectKey, { [SERIAL_NUMBER]: PIN }, 2000, 1, 0);
        assert.equal(devices.length, 1);
        assert.equal(devices[0].address, LOCAL_ADDRESS);
      } finally {
        discoveryClient.close();
      }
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
