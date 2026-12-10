// RemoteCallClient (TODO.md 3.1 remote CLU calls): port of test_remote in the firmware's
// test/host/test_udp.c, against a fake peer CLU on a loopback socket.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { CipherKey } from '../../../dist/CipherKey.js';
import { RemoteCallClient } from '../../../dist/vclu/udp/RemoteCallClient.js';
import { Logger } from '../../../dist/vclu/log/Logger.js';
import { createSeededRandom } from '../helpers/seededRandom.js';

const PEER_ADDRESS = '127.0.0.1';
const OUR_ADDRESS = '192.168.1.20';
const SHORT_TIMEOUT_MS = 300;
const LINUX_ONLY = process.platform !== 'linux' && 'needs 127.0.0.2 on loopback (Linux only)';

describe('RemoteCallClient', () => {
  const projectKey = CipherKey.random();
  let peerSocket;
  let client;
  /** Requests the fake peer got: { text, address, port }. */
  let peerRequests;
  /** How the fake peer answers a request (default: no answer). */
  let answerRequest;

  before(async () => {
    peerSocket = await bindSocket(PEER_ADDRESS);
    peerSocket.on('message', (datagram, remoteInfo) => {
      const request = { text: projectKey.decrypt(datagram)?.toString('utf8') ?? null, ...remoteInfo };
      peerRequests.push(request);
      answerRequest?.(request);
    });
    client = new RemoteCallClient({
      projectKey: () => projectKey,
      localAddressTowards: () => OUR_ADDRESS,
      peerPort: peerSocket.address().port,
      timeoutMs: SHORT_TIMEOUT_MS,
      log: new Logger({ sinks: [] }).tagged('udp'),
    });
    await client.start();
  });

  after(() => {
    client.close();
    peerSocket.close();
  });

  it('sends req:<our ip>:<session>:<script> under the project key and returns the matching result', async () => {
    resetPeer((request) => {
      const session = sessionOf(request);
      answer(request, Buffer.from('garbage')); // undecryptable
      answer(request, projectKey.encrypt(Buffer.from(`nope:${session}:1`))); // not a resp
      answer(request, projectKey.encrypt(Buffer.from(`resp:${PEER_ADDRESS}:ffffffff:1`))); // other session
      answer(request, projectKey.encrypt(Buffer.from(`resp:${PEER_ADDRESS}:${session}:17`)));
    });
    assert.equal(await client.call(PEER_ADDRESS, 'DOU1:get(0)'), '17');
    assert.equal(peerRequests.length, 1);
    assert.match(peerRequests[0].text, new RegExp(`^req:${OUR_ADDRESS}:[0-9a-f]{8}:DOU1:get\\(0\\)$`));
  });

  it('ignores an answer from another host', { skip: LINUX_ONLY }, async () => {
    const otherHostSocket = await bindSocket('127.0.0.2');
    try {
      resetPeer((request) => {
        const answerText = `resp:${PEER_ADDRESS}:${sessionOf(request)}:1`;
        otherHostSocket.send(projectKey.encrypt(Buffer.from(answerText)), request.port, PEER_ADDRESS);
      });
      assert.equal(await client.call(PEER_ADDRESS, 'x()'), null);
    } finally {
      otherHostSocket.close();
    }
  });

  it('returns null when no answer comes in time', async () => {
    resetPeer(null);
    const startMs = Date.now();
    assert.equal(await client.call(PEER_ADDRESS, 'y()'), null);
    assert.ok(Date.now() - startMs >= SHORT_TIMEOUT_MS - 20);
  });

  it('returns null without sending a script too long for one datagram', async () => {
    resetPeer(null);
    assert.equal(await client.call(PEER_ADDRESS, 'a'.repeat(1500)), null);
    await delay(50);
    assert.equal(peerRequests.length, 0);
  });

  it('runs queued calls one at a time, in order', async () => {
    resetPeer((request) => {
      const script = request.text.split(':').slice(3).join(':');
      answer(request, projectKey.encrypt(Buffer.from(`resp:${PEER_ADDRESS}:${sessionOf(request)}:${script}`)));
    });
    const results = await Promise.all([client.call(PEER_ADDRESS, 'first'), client.call(PEER_ADDRESS, 'second')]);
    assert.deepEqual(results, ['first', 'second']);
    assert.deepEqual(peerRequests.map((request) => request.text.split(':')[3]), ['first', 'second']);
  });

  it('property: accepts a result only for its own session', async () => {
    const random = createSeededRandom();
    const quickClient = new RemoteCallClient({
      projectKey: () => projectKey,
      localAddressTowards: () => OUR_ADDRESS,
      peerPort: peerSocket.address().port,
      timeoutMs: 80,
      log: new Logger({ sinks: [] }).tagged('udp'),
    });
    await quickClient.start();
    try {
      for (let i = 0; i < 15; i++) {
        resetPeer((request) => {
          const session = sessionOf(request);
          for (let j = 0; j < 8; j++) answer(request, projectKey.encrypt(Buffer.from(wrongAnswer(random, session))));
        });
        assert.equal(await quickClient.call(PEER_ADDRESS, 'x()'), null, `seed ${random.seed}: accepted another session`);
      }
    } finally {
      quickClient.close();
    }
  });

  it('returns null once closed', async () => {
    const closedClient = new RemoteCallClient({
      projectKey: () => projectKey,
      localAddressTowards: () => OUR_ADDRESS,
      peerPort: peerSocket.address().port,
      log: new Logger({ sinks: [] }).tagged('udp'),
    });
    await closedClient.start();
    closedClient.close();
    assert.equal(await closedClient.call(PEER_ADDRESS, 'z()'), null);
  });

  function resetPeer(answerFunction) {
    peerRequests = [];
    answerRequest = answerFunction;
  }

  function answer(request, datagram) {
    peerSocket.send(datagram, request.port, request.address);
  }
});

function sessionOf(request) {
  return request.text.split(':')[2];
}

/** A reply that must not count: another session, our session in the wrong place, or not a resp:. */
function wrongAnswer(random, session) {
  let otherSession = random.bytes(4).toString('hex');
  if (otherSession === session) otherSession = (Number.parseInt(session, 16) ^ 1).toString(16).padStart(8, '0');
  return random.pick([
    `resp:${PEER_ADDRESS}:${otherSession}:1`,
    `resp:${PEER_ADDRESS}:${session.slice(0, 7)}:1`,
    `resp:${PEER_ADDRESS}:${session}1:1`,
    `resp:${session}:1`,
    `req:${PEER_ADDRESS}:${session}:1`,
    `resp_reset:${PEER_ADDRESS}:${session}:1`,
  ]);
}

function bindSocket(address) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.bind({ address, port: 0 }, () => {
      socket.removeListener('error', reject);
      resolve(socket);
    });
  });
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
