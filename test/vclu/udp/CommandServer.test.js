// CommandServer (TODO.md 3.1): port of the firmware's test/host/test_udp.c, without sockets.
// Datagrams go in through handleDatagram; answers are collected from the `send` dependency.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CipherKey } from '../../../dist/CipherKey.js';
import { DiscoverCLUsCommand, hash as discoveryHash } from '../../../dist/commands/DiscoverCLUsCommand.js';
import { SetKeyCommand } from '../../../dist/commands/SetKeyCommand.js';
import { CommandServer, LUA_CALL_TIMEOUT_MS } from '../../../dist/vclu/udp/CommandServer.js';
import { KeyRing } from '../../../dist/vclu/udp/KeyRing.js';
import { SetupWindow } from '../../../dist/vclu/udp/SetupWindow.js';
import { Logger, LogLevel } from '../../../dist/vclu/log/Logger.js';
import { createSeededRandom } from '../helpers/seededRandom.js';

const SERIAL_NUMBER = 0x0c0ffee1;
const MAC_ADDRESS = 'A1B2C3D4E5F6';
const PIN = Buffer.from('PIN12345', 'ascii');
const PROJECT_KEY = new CipherKey(
  Buffer.from(Array.from({ length: 16 }, (_, i) => 0x80 + i)),
  Buffer.from(Array.from({ length: 16 }, (_, i) => 0x20 + i)),
);
const OM_IV = Buffer.from(Array.from({ length: 16 }, (_, i) => 0xa0 + i));
const RANDOM_CHALLENGE = Buffer.from(Array.from({ length: 30 }, (_, i) => 0x30 + i));
const ETHERNET_ADDRESS = '192.168.1.20';
const WIFI_ADDRESS = '10.0.0.20';
const OM_ADDRESS = '192.168.1.50';
const SETUP_WINDOW_SECONDS = 60;
const DISCOVERY_COPIES_WAIT_MS = 2000;

describe('CommandServer discovery', () => {
  it('answers three identical copies under the broadcast key with OM\'s IV', async () => {
    const harness = createHarness();
    await harness.receive(CipherKey.DEFAULT_BROADCAST, discoveryRequest(PROJECT_KEY), OM_ADDRESS);
    await harness.waitForSent(3);

    const replyKey = CipherKey.DEFAULT_BROADCAST.withIV(OM_IV);
    const reply = DiscoverCLUsCommand.responseFromBuffer(harness.sentPlaintext(0, replyKey));
    assert.ok(reply, 'not a discovery reply');
    assert.equal(reply.serialNumber, SERIAL_NUMBER);
    assert.equal(reply.macAddress, MAC_ADDRESS);
    assert.deepEqual(harness.sent.map(({ address }) => address), [OM_ADDRESS, OM_ADDRESS, OM_ADDRESS]);
    assert.ok(harness.sent[1].datagram.equals(harness.sent[0].datagram));
    assert.ok(harness.sent[2].datagram.equals(harness.sent[0].datagram));
    // enc(hash(random)) under default_key(PIN) + the temporary IV: proves we know the project key
    const temporaryKey = CipherKey.getInitialCipherKey(reply.iv, PIN);
    assert.ok(reply.encrypted.equals(temporaryKey.encrypt(discoveryHash(RANDOM_CHALLENGE))));
    assert.ok(harness.keyRing.temporaryKey.getIV().equals(reply.iv));
  });

  it('keeps the temporary IV across discoveries', async () => {
    const harness = createHarness();
    await harness.receive(CipherKey.DEFAULT_BROADCAST, discoveryRequest(PROJECT_KEY), OM_ADDRESS);
    const firstIV = harness.keyRing.temporaryKey.getIV();
    await harness.receive(CipherKey.DEFAULT_BROADCAST, discoveryRequest(PROJECT_KEY), OM_ADDRESS);
    await harness.waitForSent(6);
    assert.ok(harness.keyRing.temporaryKey.getIV().equals(firstIV));
  });

  it('answers a discovery under a foreign project key too (OM then asks for the PIN)', async () => {
    const harness = createHarness();
    const foreignKey = new CipherKey(Buffer.alloc(16, 9), Buffer.alloc(16));
    await harness.receive(CipherKey.DEFAULT_BROADCAST, discoveryRequest(foreignKey), '192.168.1.51');
    await harness.waitForSent(3);
    assert.ok(DiscoverCLUsCommand.responseFromBuffer(harness.sentPlaintext(0, CipherKey.DEFAULT_BROADCAST.withIV(OM_IV))));
    assert.ok(harness.warnings().some((text) => text.includes('not under our project key')));
  });

  it('drops discoveries while 8 replies are queued', async () => {
    const harness = createHarness();
    const datagram = CipherKey.DEFAULT_BROADCAST.encrypt(discoveryRequest(PROJECT_KEY));
    await Promise.all(Array.from({ length: 10 }, () => harness.commandServer.handleDatagram(datagram, OM_ADDRESS, 1234)));
    assert.equal(harness.warnings().filter((text) => text.includes('dropped (queue full)')).length, 2);
    harness.commandServer.close(); // the queued copies are not sent any more
  });
});

describe('CommandServer req_set_clu_ip', () => {
  const ownAddressRequest = `req_set_clu_ip:${hex8(SERIAL_NUMBER)}:${ETHERNET_ADDRESS}:192.168.1.1`;

  it('ignores another CLU\'s request and other commands under the broadcast key', async () => {
    const harness = createHarness();
    await harness.receive(CipherKey.DEFAULT_BROADCAST, 'req_set_clu_ip:deadbeef:192.168.1.77:192.168.1.1', OM_ADDRESS);
    await harness.receive(CipherKey.DEFAULT_BROADCAST, 'req_set_clu_ip', OM_ADDRESS);
    await harness.receive(CipherKey.DEFAULT_BROADCAST, 'req:1.2.3.4:00000001:checkAlive()', OM_ADDRESS);
    assert.equal(harness.sent.length, 0);
    assert.equal(harness.luaCalls.length, 0);
  });

  it('answers resp:ERROR under the temporary key for another serial number or a malformed request', async () => {
    const harness = createHarness();
    const temporaryKey = harness.keyRing.issueTemporaryKey();
    await harness.receive(temporaryKey, 'req_set_clu_ip:deadbeef:192.168.1.77:192.168.1.1', OM_ADDRESS);
    await harness.receive(temporaryKey, 'req_set_clu_ip:zz', OM_ADDRESS);
    assert.deepEqual(harness.sentTexts(temporaryKey), ['resp:ERROR', 'resp:ERROR']);
  });

  it('confirms our current address under the used key and stores the request', async () => {
    const harness = createHarness();
    await harness.receive(CipherKey.DEFAULT_BROADCAST, ownAddressRequest, OM_ADDRESS);
    assert.deepEqual(harness.sentTexts(CipherKey.DEFAULT_BROADCAST), [`resp_set_clu_ip:${hex8(SERIAL_NUMBER)}:${ETHERNET_ADDRESS}`]);
    assert.deepEqual(harness.storedAddresses, [{ ipAddress: ETHERNET_ADDRESS, gatewayAddress: '192.168.1.1' }]);
  });

  it('compares with our address on the requester\'s interface', async () => {
    const harness = createHarness();
    const temporaryKey = harness.keyRing.issueTemporaryKey();
    await harness.receive(temporaryKey, `req_set_clu_ip:${hex8(SERIAL_NUMBER)}:${WIFI_ADDRESS}:10.0.0.1`, '10.0.0.50');
    assert.deepEqual(harness.sentTexts(temporaryKey), [`resp_set_clu_ip:${hex8(SERIAL_NUMBER)}:${WIFI_ADDRESS}`]);
  });

  it('deviation: refuses another address (a vCLU cannot re-address its host) but stores it', async () => {
    const harness = createHarness();
    const temporaryKey = harness.keyRing.issueTemporaryKey();
    await harness.receive(temporaryKey, `req_set_clu_ip:${hex8(SERIAL_NUMBER)}:192.168.1.77:192.168.1.1`, OM_ADDRESS);
    assert.deepEqual(harness.sentTexts(temporaryKey), ['resp:ERROR']);
    assert.deepEqual(harness.storedAddresses, [{ ipAddress: '192.168.1.77', gatewayAddress: '192.168.1.1' }]);
    assert.ok(harness.warnings().some((text) => text.includes('cannot re-address')));
  });

  it('answers resp:ERROR when the request cannot be stored', async () => {
    const harness = createHarness({ storeSucceeds: false });
    await harness.receive(PROJECT_KEY, ownAddressRequest, OM_ADDRESS);
    assert.deepEqual(harness.sentTexts(PROJECT_KEY), ['resp:ERROR']);
  });
});

describe('CommandServer req_set_key', () => {
  const newKey = new CipherKey(
    Buffer.from('102132435465768798a9bacbdcedfe0f', 'hex'),
    Buffer.from('f0e1d2c3b4a5968778695a4b3c2d1e0f', 'hex'),
  );

  it('answers resp:ERROR under the used key for a short key and keeps the project key', async () => {
    const harness = createHarness();
    const temporaryKey = harness.keyRing.issueTemporaryKey();
    await harness.receive(temporaryKey, setKeyRequest(newKey.getSecretKey().subarray(0, 8), newKey.getIV()), OM_ADDRESS);
    assert.deepEqual(harness.sentTexts(temporaryKey), ['resp:ERROR']);
    assert.equal(harness.savedKeys.length, 0);
    assert.equal(harness.keyRing.projectKey, PROJECT_KEY);
  });

  it('stores the new key + IV, drops the temporary key and answers resp:OK under the NEW key', async () => {
    const harness = createHarness();
    const temporaryKey = harness.keyRing.issueTemporaryKey();
    await harness.receive(temporaryKey, setKeyRequest(newKey.getSecretKey(), newKey.getIV()), OM_ADDRESS);
    assert.equal(harness.savedKeys.length, 1);
    assert.ok(harness.keyRing.projectKey.getSecretKey().equals(newKey.getSecretKey()));
    assert.ok(harness.keyRing.projectKey.getIV().equals(newKey.getIV()));
    assert.equal(harness.keyRing.temporaryKey, null);
    assert.deepEqual(harness.sentTexts(newKey), ['resp:OK']);
  });
});

describe('CommandServer req:', () => {
  it('runs the script (CR/LF stripped) with the caller\'s address and answers resp:<our ip>:<session>:<value>', async () => {
    const harness = createHarness();
    await harness.receive(PROJECT_KEY, 'req:192.168.1.20:00abcdef:SYSTEM:get(1)\r\n', OM_ADDRESS);
    assert.deepEqual(harness.luaCalls, [{ expression: 'SYSTEM:get(1)', fromAddress: OM_ADDRESS, timeoutMs: LUA_CALL_TIMEOUT_MS }]);
    assert.deepEqual(harness.sentTexts(PROJECT_KEY), ['resp:192.168.1.20:00abcdef:42']);
  });

  it('answers with our address on the requester\'s interface', async () => {
    const harness = createHarness();
    await harness.receive(PROJECT_KEY, 'req:10.0.0.20:00abcdf0:SYSTEM:get(1)', '10.0.0.50');
    assert.deepEqual(harness.sentTexts(PROJECT_KEY), ['resp:10.0.0.20:00abcdf0:42']);
  });

  it('answers nil when Lua does not answer in time, false for checkAlive()', async () => {
    const harness = createHarness({ luaAnswers: false });
    await harness.receive(PROJECT_KEY, 'req:192.168.1.20:00000002:slow()', OM_ADDRESS);
    await harness.receive(PROJECT_KEY, 'req:192.168.1.20:00000003:checkAlive()', OM_ADDRESS);
    assert.deepEqual(harness.sentTexts(PROJECT_KEY), ['resp:192.168.1.20:00000002:nil', 'resp:192.168.1.20:00000003:false']);
  });

  it('ignores a request without session or script', async () => {
    const harness = createHarness();
    await harness.receive(PROJECT_KEY, 'req:no-colon', OM_ADDRESS);
    await harness.receive(PROJECT_KEY, 'req:', OM_ADDRESS);
    assert.equal(harness.luaCalls.length, 0);
    assert.equal(harness.sent.length, 0);
  });

  it('runs scripts under the temporary key', async () => {
    const harness = createHarness();
    const temporaryKey = harness.keyRing.issueTemporaryKey();
    await harness.receive(temporaryKey, 'req:192.168.1.20:00000004:x = 1', OM_ADDRESS);
    assert.deepEqual(harness.sentTexts(temporaryKey), ['resp:192.168.1.20:00000004:42']);
  });
});

describe('CommandServer project-key commands', () => {
  it('req_start_ftp opens TFTP for the requester only, req_tftp_stop closes it', async () => {
    const harness = createHarness();
    await harness.receive(PROJECT_KEY, 'req_start_ftp', OM_ADDRESS);
    assert.equal(harness.tftpPeer, OM_ADDRESS);
    await harness.receive(PROJECT_KEY, 'req_tftp_stop', OM_ADDRESS);
    assert.equal(harness.tftpPeer, null);
    assert.deepEqual(harness.sentTexts(PROJECT_KEY), ['resp:OK', 'resp:OK']);
  });

  it('refuses them under the temporary key', async () => {
    const harness = createHarness();
    const temporaryKey = harness.keyRing.issueTemporaryKey();
    await harness.receive(temporaryKey, 'req_start_ftp', OM_ADDRESS);
    await harness.receive(temporaryKey, 'req_refresh_modules', OM_ADDRESS);
    assert.deepEqual(harness.sentTexts(temporaryKey), ['resp:ERROR', 'resp:ERROR']);
    assert.equal(harness.tftpPeer, null);
    assert.equal(harness.moduleRefreshes, 0);
  });

  it('req_diagnostic_refresh writes the pack with our address and opens TFTP for the requester', async () => {
    const harness = createHarness();
    await harness.receive(PROJECT_KEY, 'req_diagnostic_refresh:192.168.1.20:0000beef\r\n', OM_ADDRESS);
    assert.deepEqual(harness.sentTexts(PROJECT_KEY), ['resp_diagnostic_refresh:0000beef:OK']);
    assert.deepEqual(harness.diagnosticPackAddresses, [ETHERNET_ADDRESS]);
    assert.equal(harness.tftpPeer, OM_ADDRESS);
  });

  it('req_diagnostic_refresh: a write error is ERROR:<code>, TFTP stays closed; an overlong session is ignored', async () => {
    const harness = createHarness({ diagnosticPackError: 5 });
    await harness.receive(PROJECT_KEY, 'req_diagnostic_refresh:192.168.1.20:0000beef', OM_ADDRESS);
    await harness.receive(PROJECT_KEY, 'req_diagnostic_refresh:192.168.1.20:0123456789abcdef0', OM_ADDRESS);
    assert.deepEqual(harness.sentTexts(PROJECT_KEY), ['resp_diagnostic_refresh:0000beef:ERROR:5']);
    assert.equal(harness.tftpPeer, null);
  });

  it('req_refresh_modules refreshes and answers resp_refresh_modules:<our ip>', async () => {
    const harness = createHarness();
    await harness.receive(PROJECT_KEY, 'req_refresh_modules:192.168.1.20', OM_ADDRESS);
    await harness.receive(PROJECT_KEY, 'req_refresh_modules', OM_ADDRESS);
    assert.equal(harness.moduleRefreshes, 2);
    assert.deepEqual(harness.sentTexts(PROJECT_KEY), ['resp_refresh_modules:192.168.1.20', 'resp_refresh_modules:192.168.1.20']);
  });

  it('answers an unknown req… with resp:ERROR, other plaintext and undecryptable data with silence', async () => {
    const harness = createHarness();
    await harness.receive(PROJECT_KEY, 'req_foo', OM_ADDRESS);
    // Not in the firmware: the Java vCLU's req_gen_measurements is an unknown command now.
    await harness.receive(PROJECT_KEY, 'req_gen_measurements:192.168.1.20:00000001:x\r\n', OM_ADDRESS);
    await harness.receive(PROJECT_KEY, 'hello', OM_ADDRESS);
    await harness.commandServer.handleDatagram(Buffer.from('0123456789abcdef!'), OM_ADDRESS, 1234);
    assert.deepEqual(harness.sentTexts(PROJECT_KEY), ['resp:ERROR', 'resp:ERROR']);
  });

  it('drops a datagram longer than the firmware\'s 1500-byte buffer', async () => {
    const harness = createHarness();
    await harness.receive(PROJECT_KEY, `req:192.168.1.20:00000001:${'x'.repeat(1500)}`, OM_ADDRESS);
    assert.equal(harness.luaCalls.length, 0);
    assert.equal(harness.sent.length, 0);
  });
});

describe('CommandServer req_reset and reports', () => {
  it('req_reset answers resp_reset:<our ip> under the project key, then reloads Lua', async () => {
    const harness = createHarness();
    await harness.receive(PROJECT_KEY, 'req_reset:192.168.1.20', OM_ADDRESS);
    assert.deepEqual(harness.sentTexts(PROJECT_KEY), ['resp_reset:192.168.1.20']);
    assert.equal(harness.reloads, 1);
  });

  it('sendReport sends resp:0.0.0.0:00000000:<body> under the project key', () => {
    const harness = createHarness();
    harness.commandServer.sendReport('192.168.1.99', 6000, '{"x":1}');
    assert.equal(harness.sent[0].address, '192.168.1.99');
    assert.equal(harness.sent[0].port, 6000);
    assert.deepEqual(harness.sentTexts(PROJECT_KEY), ['resp:0.0.0.0:00000000:{"x":1}']);
  });
});

describe('CommandServer setup window', () => {
  it('is open, not counting, until armed; arming twice does not re-arm', () => {
    const harness = createHarness({ setupWindowSeconds: SETUP_WINDOW_SECONDS, armed: false });
    harness.nowMilliseconds = 3600_000;
    assert.equal(harness.setupWindow.isOpen(), true);
    harness.nowMilliseconds = 0;
    harness.setupWindow.arm();
    harness.nowMilliseconds = 5000;
    harness.setupWindow.arm(); // e.g. a reconnect
    harness.nowMilliseconds = SETUP_WINDOW_SECONDS * 1000 - 1;
    assert.equal(harness.setupWindow.isOpen(), true);
    harness.nowMilliseconds = SETUP_WINDOW_SECONDS * 1000;
    assert.equal(harness.setupWindow.isOpen(), false);
  });

  it('a discovery just before the end latches it open until req_reset', async () => {
    const harness = createHarness({ setupWindowSeconds: SETUP_WINDOW_SECONDS });
    harness.nowMilliseconds = SETUP_WINDOW_SECONDS * 1000 - 1;
    await harness.receive(CipherKey.DEFAULT_BROADCAST, discoveryRequest(PROJECT_KEY), OM_ADDRESS);
    harness.nowMilliseconds = 24 * 3600_000;
    assert.equal(harness.setupWindow.isOpen(), true);
    await harness.receive(PROJECT_KEY, 'req_reset:192.168.1.20', OM_ADDRESS);
    assert.equal(harness.setupWindow.isOpen(), false);
    harness.commandServer.close();
  });

  it('closed: no discovery or broadcast set_ip, the temporary key decrypts nothing', async () => {
    const harness = createHarness({ setupWindowSeconds: SETUP_WINDOW_SECONDS });
    const temporaryKey = harness.keyRing.issueTemporaryKey();
    harness.nowMilliseconds = SETUP_WINDOW_SECONDS * 1000;
    await harness.receive(CipherKey.DEFAULT_BROADCAST, discoveryRequest(PROJECT_KEY), OM_ADDRESS);
    await harness.receive(CipherKey.DEFAULT_BROADCAST, `req_set_clu_ip:${hex8(SERIAL_NUMBER)}:${ETHERNET_ADDRESS}:192.168.1.1`, OM_ADDRESS);
    await harness.receive(temporaryKey, setKeyRequest(Buffer.alloc(16, 0x55), Buffer.alloc(16)), OM_ADDRESS);
    await harness.receive(temporaryKey, 'req:1.2.3.4:00000001:x=1', OM_ADDRESS);
    await delay(200); // a discovery reply would be out by now
    assert.equal(harness.sent.length, 0);
    assert.equal(harness.savedKeys.length, 0);
    assert.equal(harness.luaCalls.length, 0);
    assert.equal(harness.storedAddresses.length, 0);
  });

  it('closed: set_key, set_ip, start_ftp and diagnostic_refresh refused under the project key; tftp_stop and req: served', async () => {
    const harness = createHarness({ setupWindowSeconds: SETUP_WINDOW_SECONDS });
    harness.nowMilliseconds = SETUP_WINDOW_SECONDS * 1000;
    await harness.receive(PROJECT_KEY, setKeyRequest(Buffer.alloc(16, 0x55), Buffer.alloc(16)), OM_ADDRESS);
    await harness.receive(PROJECT_KEY, `req_set_clu_ip:${hex8(SERIAL_NUMBER)}:${ETHERNET_ADDRESS}:192.168.1.1`, OM_ADDRESS);
    await harness.receive(PROJECT_KEY, 'req_start_ftp', OM_ADDRESS);
    await harness.receive(PROJECT_KEY, 'req_diagnostic_refresh:192.168.1.20:0000beef', OM_ADDRESS);
    assert.deepEqual(harness.sentTexts(PROJECT_KEY), ['resp:ERROR', 'resp:ERROR', 'resp:ERROR', 'resp:ERROR']);
    assert.equal(harness.savedKeys.length, 0);
    assert.equal(harness.tftpPeer, null);
    assert.equal(harness.diagnosticPackAddresses.length, 0);

    harness.sent.length = 0;
    await harness.receive(PROJECT_KEY, 'req_tftp_stop', OM_ADDRESS);
    await harness.receive(PROJECT_KEY, 'req:1.2.3.4:00000002:checkAlive()', OM_ADDRESS);
    assert.deepEqual(harness.sentTexts(PROJECT_KEY), ['resp:OK', 'resp:192.168.1.20:00000002:42']);
  });

  it('reopen() opens it again for its duration (the setup button); 0 seconds: nothing to reopen', () => {
    const harness = createHarness({ setupWindowSeconds: SETUP_WINDOW_SECONDS });
    harness.nowMilliseconds = 1000 * 1000;
    assert.equal(harness.setupWindow.isOpen(), false);
    harness.setupWindow.reopen();
    harness.nowMilliseconds += SETUP_WINDOW_SECONDS * 1000 - 1;
    assert.equal(harness.setupWindow.isOpen(), true);
    harness.nowMilliseconds += 1;
    assert.equal(harness.setupWindow.isOpen(), false);
    assert.ok(harness.warnings().some((text) => text.startsWith('setup window closed')));
  });

  it('stays open while the Lua runtime is in emergency mode', () => {
    const harness = createHarness({ setupWindowSeconds: SETUP_WINDOW_SECONDS });
    harness.nowMilliseconds = 100 * 24 * 3600_000;
    assert.equal(harness.setupWindow.isOpen(), false);
    harness.emergency = true;
    assert.equal(harness.setupWindow.isOpen(), true);
    harness.emergency = false;
    assert.equal(harness.setupWindow.isOpen(), false);
  });

  it('0 seconds: always open', () => {
    const harness = createHarness({ setupWindowSeconds: 0 });
    harness.nowMilliseconds = 100 * 24 * 3600_000;
    assert.equal(harness.setupWindow.isOpen(), true);
  });
});

// Security invariants (firmware README "Bezpieczeństwo") over seeded random frames; a failure
// names the seed, rerun with PROPERTY_SEED=<seed>.
describe('CommandServer security properties', () => {
  const FRAME_COUNT = 400;

  it('answers random frames only with resp… or a discovery reply', async () => {
    const random = createSeededRandom();
    const harness = createHarness();
    const requestIVs = [];
    for (let i = 0; i < FRAME_COUNT; i++) {
      await harness.commandServer.handleDatagram(randomDatagram(random, harness, requestIVs), OM_ADDRESS, 1234);
    }
    await delay(DISCOVERY_COPIES_WAIT_MS); // queued discovery copies
    const answerKeys = [
      CipherKey.DEFAULT_BROADCAST, // broadcast req_set_clu_ip
      PROJECT_KEY,
      ...harness.savedKeys,
      ...harness.temporaryKeysSeen,
      ...requestIVs.map((iv) => CipherKey.DEFAULT_BROADCAST.withIV(iv)),
    ];
    for (const { datagram } of harness.sent) {
      const allowed = answerKeys.some((key) => isAllowedAnswer(key.decrypt(datagram)));
      assert.ok(allowed, `seed ${random.seed}: an answer that is not resp… or a discovery reply`);
    }
    assert.ok(harness.sent.length > 0, `seed ${random.seed}: no frame got an answer`);
    harness.commandServer.close();
  });

  it('outside the setup window: no re-key, IP change, TFTP or discovery; the temporary key decrypts nothing', async () => {
    const random = createSeededRandom();
    const harness = createHarness({ setupWindowSeconds: SETUP_WINDOW_SECONDS });
    const temporaryKey = harness.keyRing.issueTemporaryKey();
    harness.nowMilliseconds = SETUP_WINDOW_SECONDS * 1000;
    for (let i = 0; i < FRAME_COUNT; i++) {
      const sentBefore = harness.sent.length;
      const luaCallsBefore = harness.luaCalls.length;
      const plaintext = randomPlaintext(random, []);
      await harness.commandServer.handleDatagram(temporaryKey.encrypt(plaintext), OM_ADDRESS, 1234);
      assert.equal(harness.sent.length, sentBefore, `seed ${random.seed}: answered under the temporary key: ${plaintext}`);
      assert.equal(harness.luaCalls.length, luaCallsBefore, `seed ${random.seed}: ran a script under the temporary key`);
      const otherKey = random.pick([CipherKey.DEFAULT_BROADCAST, PROJECT_KEY]);
      await harness.commandServer.handleDatagram(otherKey.encrypt(randomPlaintext(random, [])), OM_ADDRESS, 1234);
    }
    await delay(200); // a discovery reply would be out by now
    assert.deepEqual(harness.savedKeys, [], `seed ${random.seed}: re-keyed`);
    assert.deepEqual(harness.storedAddresses, [], `seed ${random.seed}: IP change stored`);
    assert.equal(harness.tftpPeer, null, `seed ${random.seed}: TFTP opened`);
    assert.deepEqual(harness.diagnosticPackAddresses, [], `seed ${random.seed}: diagnostic pack written`);
    assert.ok(!harness.sent.some(({ datagram }) => isDiscoveryReply(CipherKey.DEFAULT_BROADCAST.decrypt(datagram))));
  });

  it('the broadcast key never resets, re-keys, runs scripts or opens TFTP', async () => {
    const random = createSeededRandom();
    const harness = createHarness();
    for (let i = 0; i < FRAME_COUNT; i++) {
      await harness.commandServer.handleDatagram(CipherKey.DEFAULT_BROADCAST.encrypt(randomPlaintext(random, [])), OM_ADDRESS, 1234);
    }
    assert.equal(harness.reloads, 0, `seed ${random.seed}: reset`);
    assert.deepEqual(harness.savedKeys, [], `seed ${random.seed}: re-keyed`);
    assert.deepEqual(harness.luaCalls, [], `seed ${random.seed}: ran a script`);
    assert.equal(harness.tftpPeer, null, `seed ${random.seed}: TFTP opened`);
    assert.equal(harness.moduleRefreshes, 0, `seed ${random.seed}: modules refreshed`);
    harness.commandServer.close();
  });
});

const TEXT_COMMANDS = [
  'req', 'req_reset', 'req_set_clu_ip', 'req_start_ftp', 'req_tftp_stop', 'req_diagnostic_refresh',
  'req_refresh_modules', 'req_gen_measurements', 'req_foo', 'resp', 'resp_reset', 'hello', '',
];
const KEYED_COMMANDS = ['req_discovery_clu', 'req_set_key', 'resp_discovery_clu', 'req_other'];
const TEXT_CHARACTERS = 'abcf0129:.\r\n ()"x';

/** A random datagram: a random plaintext under a random known key, or raw random bytes. */
function randomDatagram(random, harness, requestIVs) {
  if (random.nextInt(8) === 0) return random.bytes(random.nextInt(64));
  const keys = [CipherKey.DEFAULT_BROADCAST, harness.keyRing.projectKey, harness.keyRing.issueTemporaryKey()];
  harness.temporaryKeysSeen.push(harness.keyRing.temporaryKey);
  return random.pick(keys).encrypt(randomPlaintext(random, requestIVs));
}

/** A mutated command frame: text (`command:random text`) or keyed (`enc:iv:command:tail`). */
function randomPlaintext(random, requestIVs) {
  if (random.nextInt(3) === 0) {
    const iv = random.bytes(16);
    requestIVs.push(iv);
    const tail = random.bytes(random.nextInt(24));
    return Buffer.concat([random.bytes(32), Buffer.from(':'), iv, Buffer.from(`:${random.pick(KEYED_COMMANDS)}:`), tail]);
  }
  const command = random.pick(TEXT_COMMANDS);
  const separator = random.nextInt(4) === 0 ? '' : ':';
  const serialNumberField = random.nextInt(3) === 0 ? `${hex8(SERIAL_NUMBER)}:` : '';
  const randomText = Array.from({ length: random.nextInt(40) }, () => random.pick(TEXT_CHARACTERS)).join('');
  return Buffer.from(`${command}${separator}${serialNumberField}${randomText}`);
}

function isAllowedAnswer(plaintext) {
  return plaintext !== null && (plaintext.subarray(0, 4).toString('latin1') === 'resp' || isDiscoveryReply(plaintext));
}

function isDiscoveryReply(plaintext) {
  return plaintext !== null && plaintext.subarray(50, 68).toString('latin1') === 'resp_discovery_clu';
}

/**
 * A CommandServer with recording fakes. Peers on 10/8 are reached through "WiFi"
 * (WIFI_ADDRESS), everything else through "Ethernet" (ETHERNET_ADDRESS).
 */
function createHarness({
  setupWindowSeconds = 0,
  armed = true,
  luaAnswers = true,
  storeSucceeds = true,
  diagnosticPackError = 0,
} = {}) {
  const logEntries = [];
  const logger = new Logger({ level: LogLevel.debug, sinks: [(entry) => logEntries.push(entry)] });
  const harness = {
    nowMilliseconds: 0,
    emergency: false,
    sent: [],
    luaCalls: [],
    reloads: 0,
    savedKeys: [],
    storedAddresses: [],
    diagnosticPackAddresses: [],
    moduleRefreshes: 0,
    tftpPeer: null,
    /** Temporary keys handed out (property tests: a set_key drops one, a discovery makes the next). */
    temporaryKeysSeen: [],
    /** Encrypt @p plaintext under @p key and hand it to the server as from address:1234. */
    async receive(key, plaintext, fromAddress) {
      const plaintextBuffer = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext);
      await harness.commandServer.handleDatagram(key.encrypt(plaintextBuffer), fromAddress, 1234);
    },
    sentPlaintext(index, key) {
      return key.decrypt(harness.sent[index].datagram);
    },
    sentTexts(key) {
      return harness.sent.map(({ datagram }) => key.decrypt(datagram)?.toString('utf8') ?? null);
    },
    async waitForSent(count) {
      const deadline = Date.now() + DISCOVERY_COPIES_WAIT_MS;
      while (harness.sent.length < count && Date.now() < deadline) await delay(10);
      assert.equal(harness.sent.length, count);
    },
    warnings() {
      return logEntries.filter((entry) => entry.level === LogLevel.warning).map((entry) => entry.text);
    },
  };
  harness.keyRing = new KeyRing(PROJECT_KEY, PIN, (projectKey) => harness.savedKeys.push(projectKey));
  harness.setupWindow = new SetupWindow({
    durationSeconds: setupWindowSeconds,
    monotonicMilliseconds: () => harness.nowMilliseconds,
    isEmergency: () => harness.emergency,
    log: logger.tagged('udp'),
  });
  if (armed) harness.setupWindow.arm();
  harness.commandServer = new CommandServer({
    serialNumber: SERIAL_NUMBER,
    macAddress: MAC_ADDRESS,
    keyRing: harness.keyRing,
    setupWindow: harness.setupWindow,
    lua: {
      call(expression, fromAddress, timeoutMs) {
        harness.luaCalls.push({ expression, fromAddress, timeoutMs });
        return luaAnswers ? Promise.resolve('42') : Promise.reject(new Error('timed out'));
      },
      reload() {
        harness.reloads++;
      },
    },
    tftp: {
      async enable(peerAddress) {
        harness.tftpPeer = peerAddress;
      },
      disable() {
        harness.tftpPeer = null;
      },
    },
    localAddressTowards: (peerAddress) => (peerAddress.startsWith('10.') ? WIFI_ADDRESS : ETHERNET_ADDRESS),
    storeRequestedAddress(ipAddress, gatewayAddress) {
      if (!storeSucceeds) return false;
      harness.storedAddresses.push({ ipAddress, gatewayAddress });
      return true;
    },
    writeDiagnosticPack(localAddress) {
      if (diagnosticPackError === 0) harness.diagnosticPackAddresses.push(localAddress);
      return diagnosticPackError;
    },
    refreshModules() {
      harness.moduleRefreshes++;
    },
    send(datagram, address, port) {
      harness.sent.push({ datagram, address, port });
    },
    log: logger.tagged('udp'),
  });
  return harness;
}

/** OM's discovery: its random under @p projectKey, OM_IV for the answer. */
function discoveryRequest(projectKey) {
  return DiscoverCLUsCommand.request(projectKey.encrypt(RANDOM_CHALLENGE), OM_IV, OM_ADDRESS).toBuffer();
}

function setKeyRequest(newSecretKey, newIV) {
  return SetKeyCommand.request(Buffer.alloc(32, 0x11), newSecretKey, newIV).toBuffer();
}

function hex8(value) {
  return value.toString(16).padStart(8, '0');
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
