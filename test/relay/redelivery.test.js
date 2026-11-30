/**
 * Relay redelivery tests: a receiver that sends the `redelivery` join field gets
 * numbered messages that the relay keeps until the receiver confirms them with
 * `delivery_ack`. A client that sends no such field must see today's relay.
 *
 * Socket tests start a real relay on an ephemeral port. Unit tests drive the
 * ChannelManager directly.
 */

import * as chai from 'chai';
import sinon from 'sinon';
import { createServer } from 'http';
import { io as ioc } from 'socket.io-client';
import { CONFIG } from '../../src/config/index.js';
import { createRelayServer } from '../../src/relay/relayServer.js';
import { ChannelManager, parseRedeliveryClaim } from '../../src/relay/channelManager.js';
import * as metrics from '../../src/relay/metrics.js';

const { expect } = chai;

// ---------------------------------------------------------------------------
// Helpers (the existing relay test file does not export its own)
// ---------------------------------------------------------------------------

const TEST_DAPP_PK = 'dGVzdC1kYXBwLXB1YmxpYy1rZXk=';
const EPOCH_FORMAT = /^[0-9a-f]{32}$/;

/** Start a relay with optional CONFIG overrides and relay options. */
function startRelay(configOverrides = {}, relayOptions = { redeliveryEnabled: true }) {
  const originals = {};
  for (const [key, value] of Object.entries(configOverrides)) {
    originals[key] = CONFIG[key];
    CONFIG[key] = value;
  }

  const httpServer = createServer();
  const { io, channelManager, destroy } = createRelayServer(httpServer, relayOptions);

  return new Promise((resolve) => {
    httpServer.listen(0, () => {
      resolve({
        io,
        channelManager,
        httpServer,
        port: httpServer.address().port,
        cleanup: () => {
          destroy();
          httpServer.close();
          for (const [key, value] of Object.entries(originals)) {
            CONFIG[key] = value;
          }
        },
      });
    });
  });
}

function connect(port) {
  return new Promise((resolve, reject) => {
    const socket = ioc(`http://127.0.0.1:${port}`, {
      path: '/relay',
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      timeout: 2000,
    });
    socket.on('connect', () => {
      socket.relayId = socket.id;
      resolve(socket);
    });
    socket.on('connect_error', (err) => reject(err));
  });
}

/** Join a channel. `redelivery` is sent as given when it is not undefined. */
function joinChannel(socket, channelId, clientType, redelivery) {
  return new Promise((resolve) => {
    const payload = { channelId, clientType };
    if (clientType === 'dapp') payload.publicKey = TEST_DAPP_PK;
    if (redelivery !== undefined) payload.redelivery = redelivery;
    socket.emit('join_channel', payload, (resp) => resolve(resp));
  });
}

function sendMessage(socket, channelId, message, clientType = 'dapp') {
  return new Promise((resolve) => {
    socket.emit('message', { id: channelId, clientType, message }, (resp) => resolve(resp));
  });
}

function deliveryAck(socket, payload) {
  return new Promise((resolve) => {
    socket.emit('delivery_ack', payload, (resp) => resolve(resp));
  });
}

function closeChannel(socket, channelId) {
  return new Promise((resolve) => {
    socket.emit('close_channel', { channelId }, (resp) => resolve(resp));
  });
}

function waitForEvent(socket, event, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${event}`)), timeoutMs);
    socket.once(event, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

function disconnect(socket) {
  return new Promise((resolve) => {
    if (!socket.connected) {
      resolve();
      return;
    }
    socket.on('disconnect', () => resolve());
    socket.disconnect();
  });
}

/** Wait until the relay no longer lists a socket as connected. */
async function waitForRelayToDrop(relay, clientSocket) {
  const id = clientSocket.relayId;
  expect(id).to.be.a('string');
  for (let i = 0; i < 100 && relay.io.sockets.sockets.has(id); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(relay.io.sockets.sockets.has(id)).to.equal(false);
}

const tick = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));

/** Record every `message` event a client receives. */
function record(socket) {
  const received = [];
  socket.on('message', (payload) => received.push(payload));
  return received;
}

async function gauge(g) {
  return (await g.get()).values[0].value;
}

/** Make the relay's writes to one socket vanish: nothing is sent and no drain follows. */
function blackhole(relay, clientSocket) {
  const target = relay.io.sockets.sockets.get(clientSocket.id);
  const transport = target.conn.transport;
  const originalSend = transport.send;
  transport.send = function () {};
  return {
    transport,
    restore() {
      transport.send = originalSend;
    },
  };
}

function payloadOf(id, message, clientType = 'dapp') {
  return { id, clientType, message };
}

function withBudgets(budgets, fn) {
  const originals = {};
  for (const key of Object.keys(budgets)) originals[key] = CONFIG[key];
  Object.assign(CONFIG, budgets);
  try {
    fn();
  } finally {
    Object.assign(CONFIG, originals);
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Relay redelivery', function () {
  this.timeout(10000);

  describe('negotiation', () => {
    it('answers a valid claim with the relay capability and a fresh epoch', async () => {
      const relay = await startRelay();
      const wallet = await connect(relay.port);
      try {
        const ack = await joinChannel(wallet, 'neg-valid', 'wallet', {
          v: 1,
          epoch: null,
          last: 0,
        });
        expect(ack.success).to.equal(true);
        expect(ack.redelivery.v).to.equal(1);
        expect(ack.redelivery.epoch).to.match(EPOCH_FORMAT);
        expect(ack.redelivery.through).to.equal(0);
        expect(ack.bufferedMessages).to.deep.equal([]);
      } finally {
        await disconnect(wallet);
        relay.cleanup();
      }
    });

    it('gives a join without the field today ack: no redelivery key at all', async () => {
      const relay = await startRelay();
      const wallet = await connect(relay.port);
      try {
        const ack = await joinChannel(wallet, 'neg-absent', 'wallet');
        expect(ack.success).to.equal(true);
        expect(Object.keys(ack).sort()).to.deep.equal([
          'bufferedMessages',
          'channelPublicKey',
          'participants',
          'success',
          'terminated',
        ]);
      } finally {
        await disconnect(wallet);
        relay.cleanup();
      }
    });

    it('treats an invalid claim as a legacy join', async () => {
      const relay = await startRelay();
      const invalid = [
        { v: 2, epoch: null, last: 0 },
        { v: 1, epoch: 'not valid!', last: 0 },
        { v: 1, epoch: 'a'.repeat(65), last: 0 },
        { v: 1, epoch: 7, last: 0 },
        { v: 1, epoch: null, last: -1 },
        { v: 1, epoch: null, last: 1.5 },
        { v: 1, epoch: null, last: '3' },
        { v: 1, epoch: null, last: 2 ** 48 + 1 },
        { v: 1, epoch: null },
        'redelivery',
        null,
        [],
      ];
      try {
        for (const [index, claim] of invalid.entries()) {
          const wallet = await connect(relay.port);
          try {
            const ack = await joinChannel(wallet, `neg-invalid-${index}`, 'wallet', claim);
            expect(ack.success, JSON.stringify(claim)).to.equal(true);
            expect('redelivery' in ack, JSON.stringify(claim)).to.equal(false);
          } finally {
            await disconnect(wallet);
          }
        }
      } finally {
        relay.cleanup();
      }
    });

    it('with the switch off, answers a valid claim like a legacy join and ignores delivery_ack', async () => {
      const relay = await startRelay({}, { redeliveryEnabled: false });
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      try {
        await joinChannel(dapp, 'neg-off', 'dapp');
        const ack = await joinChannel(wallet, 'neg-off', 'wallet', { v: 1, epoch: null, last: 0 });
        expect('redelivery' in ack).to.equal(false);

        const received = waitForEvent(wallet, 'message');
        await sendMessage(dapp, 'neg-off', 'ciphertext');
        expect(await received).to.deep.equal(payloadOf('neg-off', 'ciphertext'));

        // With the switch off the event gets no reply at all, as on a relay without the handler.
        let replied = false;
        wallet.emit('delivery_ack', { channelId: 'neg-off', epoch: 'x', through: 1 }, () => {
          replied = true;
        });
        await tick(200);
        expect(replied).to.equal(false);
        expect(relay.channelManager.getStats().totalHandedEntries).to.equal(0);
      } finally {
        await disconnect(dapp);
        await disconnect(wallet);
        relay.cleanup();
      }
    });

    it('parses claims through one guard', () => {
      expect(parseRedeliveryClaim({ v: 1, epoch: 'abc_-9', last: 3, extra: true })).to.deep.equal({
        epoch: 'abc_-9',
        last: 3,
      });
      expect(parseRedeliveryClaim({ v: 1, epoch: null, last: 0 })).to.deep.equal({
        epoch: null,
        last: 0,
      });
      expect(parseRedeliveryClaim(undefined)).to.equal(null);
    });
  });

  describe('numbering', () => {
    it('numbers each direction on its own and stamps only a capable receiver', async () => {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      try {
        // The dApp is a legacy receiver, the wallet is capable.
        await joinChannel(dapp, 'num-dir', 'dapp');
        const walletAck = await joinChannel(wallet, 'num-dir', 'wallet', {
          v: 1,
          epoch: null,
          last: 0,
        });
        const epoch = walletAck.redelivery.epoch;
        const atWallet = record(wallet);
        const atDapp = record(dapp);

        await sendMessage(dapp, 'num-dir', 'd1');
        await sendMessage(dapp, 'num-dir', 'd2');
        await sendMessage(wallet, 'num-dir', 'w1', 'wallet');
        await tick();

        expect(atWallet).to.deep.equal([
          { ...payloadOf('num-dir', 'd1'), deliveryEpoch: epoch, deliveryNumber: 1 },
          { ...payloadOf('num-dir', 'd2'), deliveryEpoch: epoch, deliveryNumber: 2 },
        ]);
        // Legacy receiver: today's exact envelope, no new fields.
        expect(atDapp).to.deep.equal([payloadOf('num-dir', 'w1', 'wallet')]);
        expect(Object.keys(atWallet[0])).to.deep.equal([
          'id',
          'clientType',
          'message',
          'deliveryEpoch',
          'deliveryNumber',
        ]);
      } finally {
        await disconnect(dapp);
        await disconnect(wallet);
        relay.cleanup();
      }
    });

    it('gives a refused message no number', () => {
      const small = payloadOf('num-refuse', 'x'.repeat(8));
      const bytes = Buffer.byteLength(JSON.stringify(small));
      withBudgets(
        {
          RELAY_MAX_BUFFERED_BYTES_PER_CHANNEL: bytes,
          RELAY_MAX_BUFFERED_BYTES_PER_IP: bytes * 10,
          RELAY_MAX_BUFFERED_BYTES_GLOBAL: bytes * 10,
        },
        () => {
          const cm = new ChannelManager();
          try {
            cm.join('num-refuse', 'w', 'wallet', undefined, undefined, { epoch: null, last: 0 });
            cm.leave('w', 'num-refuse');
            cm.join('num-refuse', 'd', 'dapp', TEST_DAPP_PK);
            expect(cm.routeMessage('num-refuse', 'd', small, 'a').buffered).to.equal(true);
            expect(cm.routeMessage('num-refuse', 'd', small, 'a').error).to.include('Channel');
            expect(cm.routeMessage('num-refuse', 'd', small, 'a').error).to.include('Channel');
            // Confirm one entry, free the budget, and the next number follows 1 directly.
            const claim = { epoch: cm.channels.get('num-refuse').epoch, last: 1 };
            const join = cm.join('num-refuse', 'w2', 'wallet', undefined, undefined, claim);
            expect(join.redelivery.through).to.equal(1);
            expect(join.bufferedMessages).to.deep.equal([]);
            cm.leave('w2', 'num-refuse');
            expect(cm.routeMessage('num-refuse', 'd', small, 'a').buffered).to.equal(true);
            const again = cm.join('num-refuse', 'w3', 'wallet', undefined, undefined, {
              epoch: claim.epoch,
              last: 1,
            });
            expect(again.bufferedMessages.map((m) => m.deliveryNumber)).to.deep.equal([2]);
          } finally {
            cm.destroy();
          }
        }
      );
    });
  });

  describe('retention until delivery_ack', () => {
    it('keeps handed entries until confirmed and returns every gauge to zero', async () => {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      try {
        await joinChannel(dapp, 'retain', 'dapp');
        const ack = await joinChannel(wallet, 'retain', 'wallet', { v: 1, epoch: null, last: 0 });
        const epoch = ack.redelivery.epoch;
        const atWallet = record(wallet);

        await sendMessage(dapp, 'retain', 'one');
        await sendMessage(dapp, 'retain', 'two');
        await sendMessage(dapp, 'retain', 'three');
        await tick();
        expect(atWallet.map((m) => m.deliveryNumber)).to.deep.equal([1, 2, 3]);

        let stats = relay.channelManager.getStats();
        expect(stats.totalHandedEntries).to.equal(3);
        expect(stats.totalBufferedMessages).to.equal(0);
        // Buffered stats count pending entries only; handed bytes have their own field.
        expect(stats.totalBufferedBytes).to.equal(0);
        expect(stats.totalHandedBytes).to.be.greaterThan(0);
        expect(await gauge(metrics.handedEntries)).to.equal(3);
        expect(await gauge(metrics.handedBytes)).to.equal(stats.totalHandedBytes);

        expect(await deliveryAck(wallet, { channelId: 'retain', epoch, through: 2 })).to.deep.equal(
          { success: true }
        );
        stats = relay.channelManager.getStats();
        expect(stats.totalHandedEntries).to.equal(1);

        // A callback is optional.
        wallet.emit('delivery_ack', { channelId: 'retain', epoch, through: 3 });
        await tick();
        stats = relay.channelManager.getStats();
        expect(stats.totalHandedEntries).to.equal(0);
        expect(stats.totalHandedBytes).to.equal(0);
        expect(stats.totalBufferedBytes).to.equal(0);
        expect(stats.totalDirectInflightBytes).to.equal(0);
        expect(await gauge(metrics.handedEntries)).to.equal(0);
        expect(await gauge(metrics.handedBytes)).to.equal(0);
      } finally {
        await disconnect(dapp);
        await disconnect(wallet);
        relay.cleanup();
      }
    });

    it('releases a legacy receiver entry at hand-over and never sends it twice', async () => {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      try {
        await joinChannel(dapp, 'legacy-once', 'dapp');
        await joinChannel(wallet, 'legacy-once', 'wallet');
        const atWallet = record(wallet);
        await sendMessage(dapp, 'legacy-once', 'one');
        await sendMessage(dapp, 'legacy-once', 'two');
        await tick();
        expect(atWallet).to.deep.equal([
          payloadOf('legacy-once', 'one'),
          payloadOf('legacy-once', 'two'),
        ]);
        const stats = relay.channelManager.getStats();
        expect(stats.totalHandedEntries).to.equal(0);
        expect(stats.totalBufferedBytes).to.equal(0);
        expect(stats.totalDirectInflightBytes).to.equal(0);
      } finally {
        await disconnect(dapp);
        await disconnect(wallet);
        relay.cleanup();
      }
    });
  });

  describe('redelivery after lost writes', () => {
    it('lists lost entries in order when the receiver rejoins on a new socket', async () => {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      const replacement = await connect(relay.port);
      try {
        await joinChannel(dapp, 'lost-writes', 'dapp');
        const first = await joinChannel(wallet, 'lost-writes', 'wallet', {
          v: 1,
          epoch: null,
          last: 0,
        });
        const epoch = first.redelivery.epoch;
        await tick();

        blackhole(relay, wallet);
        // Frame 1 is handed to the dead socket, 2 and 3 wait behind it.
        for (const text of ['one', 'two', 'three']) {
          expect((await sendMessage(dapp, 'lost-writes', text)).success).to.equal(true);
        }
        await disconnect(wallet);
        await waitForRelayToDrop(relay, wallet);

        const rejoin = await joinChannel(replacement, 'lost-writes', 'wallet', {
          v: 1,
          epoch,
          last: 0,
        });
        expect(rejoin.redelivery).to.deep.equal({ v: 1, epoch, through: 0 });
        expect(rejoin.bufferedMessages).to.deep.equal([
          { ...payloadOf('lost-writes', 'one'), deliveryEpoch: epoch, deliveryNumber: 1 },
          { ...payloadOf('lost-writes', 'two'), deliveryEpoch: epoch, deliveryNumber: 2 },
          { ...payloadOf('lost-writes', 'three'), deliveryEpoch: epoch, deliveryNumber: 3 },
        ]);

        // Numbers continue after the list and nothing listed is sent again.
        const atReplacement = record(replacement);
        await sendMessage(dapp, 'lost-writes', 'four');
        await tick();
        expect(atReplacement.map((m) => m.deliveryNumber)).to.deep.equal([4]);
        expect(
          await deliveryAck(replacement, { channelId: 'lost-writes', epoch, through: 4 })
        ).to.deep.equal({ success: true });
        expect(relay.channelManager.getStats().totalHandedEntries).to.equal(0);
      } finally {
        await disconnect(dapp);
        await disconnect(replacement);
        relay.cleanup();
      }
    });

    it('applies the rejoin claim: confirmed entries are not listed again', async () => {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      const replacement = await connect(relay.port);
      try {
        await joinChannel(dapp, 'claim-last', 'dapp');
        const first = await joinChannel(wallet, 'claim-last', 'wallet', {
          v: 1,
          epoch: null,
          last: 0,
        });
        const epoch = first.redelivery.epoch;
        const atWallet = record(wallet);
        await sendMessage(dapp, 'claim-last', 'one');
        await sendMessage(dapp, 'claim-last', 'two');
        await tick();
        expect(atWallet).to.have.length(2);
        await disconnect(wallet);
        await waitForRelayToDrop(relay, wallet);

        // The confirmation was lost; the claim says 1 was processed.
        const rejoin = await joinChannel(replacement, 'claim-last', 'wallet', {
          v: 1,
          epoch,
          last: 1,
        });
        expect(rejoin.redelivery.through).to.equal(1);
        expect(rejoin.bufferedMessages.map((m) => m.deliveryNumber)).to.deep.equal([2]);
      } finally {
        await disconnect(dapp);
        await disconnect(replacement);
        relay.cleanup();
      }
    });

    it('lists a frame in flight again on a same-socket rejoin and sends nothing more', async () => {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      try {
        await joinChannel(dapp, 'same-socket', 'dapp');
        const first = await joinChannel(wallet, 'same-socket', 'wallet', {
          v: 1,
          epoch: null,
          last: 0,
        });
        const epoch = first.redelivery.epoch;
        await tick();

        const hole = blackhole(relay, wallet);
        const atWallet = record(wallet);
        await sendMessage(dapp, 'same-socket', 'one'); // in flight, never arrives
        await sendMessage(dapp, 'same-socket', 'two'); // pending behind it

        // The transport recovers just before the rejoin, so its acknowledgement
        // is written and the drain that follows must find nothing pending.
        hole.restore();
        const rejoin = await joinChannel(wallet, 'same-socket', 'wallet', {
          v: 1,
          epoch,
          last: 0,
        });
        expect(rejoin.bufferedMessages.map((m) => m.deliveryNumber)).to.deep.equal([1, 2]);
        hole.transport.emit('drain');
        hole.transport.emit('ready');
        await tick();
        expect(atWallet).to.deep.equal([]);
        expect(relay.channelManager.getStats().totalHandedEntries).to.equal(2);
        expect(relay.channelManager.getStats().totalBufferedMessages).to.equal(0);
      } finally {
        await disconnect(dapp);
        await disconnect(wallet);
        relay.cleanup();
      }
    });
  });

  describe('epoch and claims', () => {
    it('gives a new record a new epoch after expiry and a new manager its own epoch', () => {
      const first = new ChannelManager();
      const second = new ChannelManager();
      const clock = sinon.useFakeTimers({ toFake: ['Date'] });
      try {
        const claim = { epoch: null, last: 0 };
        const a = first.join('epoch-expiry', 'w1', 'wallet', undefined, undefined, claim);
        expect(a.redelivery.epoch).to.match(EPOCH_FORMAT);
        // Same record keeps its epoch across joins.
        first.leave('w1', 'epoch-expiry');
        const same = first.join('epoch-expiry', 'w2', 'wallet', undefined, undefined, claim);
        expect(same.redelivery.epoch).to.equal(a.redelivery.epoch);

        first.leave('w2', 'epoch-expiry');
        clock.tick(31 * 60 * 1000);
        first.cleanup();
        expect(first.channels.has('epoch-expiry')).to.equal(false);
        const b = first.join('epoch-expiry', 'w3', 'wallet', undefined, undefined, claim);
        expect(b.redelivery.epoch).to.not.equal(a.redelivery.epoch);

        const c = second.join('epoch-expiry', 'w4', 'wallet', undefined, undefined, claim);
        expect(c.redelivery.epoch).to.not.equal(a.redelivery.epoch);
      } finally {
        clock.restore();
        first.destroy();
        second.destroy();
      }
    });

    it('ignores the claimed position when the epoch differs', () => {
      const cm = new ChannelManager();
      try {
        const join = cm.join('epoch-other', 'w', 'wallet', undefined, undefined, {
          epoch: '0'.repeat(32),
          last: 9,
        });
        expect(join.redelivery.through).to.equal(0);
        cm.leave('w', 'epoch-other');
        cm.join('epoch-other', 'd', 'dapp', TEST_DAPP_PK);
        cm.routeMessage('epoch-other', 'd', payloadOf('epoch-other', 'x'), 'a');
        const next = cm.join('epoch-other', 'w2', 'wallet', undefined, undefined, {
          epoch: null,
          last: 9,
        });
        expect(next.bufferedMessages.map((m) => m.deliveryNumber)).to.deep.equal([1]);
      } finally {
        cm.destroy();
      }
    });

    it('treats a claim ahead of the relay as invalid: a legacy join, next unchanged', () => {
      const cm = new ChannelManager();
      try {
        const first = cm.join('epoch-ahead', 'w', 'wallet', undefined, undefined, {
          epoch: null,
          last: 0,
        });
        const epoch = first.redelivery.epoch;
        cm.leave('w', 'epoch-ahead');
        cm.join('epoch-ahead', 'd', 'dapp', TEST_DAPP_PK);
        cm.routeMessage('epoch-ahead', 'd', payloadOf('epoch-ahead', 'old'), 'a');
        const direction = cm.channels.get('epoch-ahead').directions.wallet;
        expect(direction.next).to.equal(2);

        for (const last of [2, 7, 2 ** 48]) {
          const ahead = cm.join('epoch-ahead', 'w2', 'wallet', undefined, undefined, {
            epoch,
            last,
          });
          expect('redelivery' in ahead, `last ${last}`).to.equal(false);
          expect(direction.next).to.equal(2);
          expect(direction.capable).to.equal(false);
          cm.leave('w2', 'epoch-ahead');
          if (last === 2) {
            // The legacy join returned the pending entry in plain form.
            expect(ahead.bufferedMessages).to.deep.equal([payloadOf('epoch-ahead', 'old')]);
          }
        }

        // The next honest join is capable again and numbering continues.
        const honest = cm.join('epoch-ahead', 'w3', 'wallet', undefined, undefined, {
          epoch,
          last: 1,
        });
        expect(honest.redelivery).to.deep.equal({ v: 1, epoch, through: 1 });
        cm.leave('w3', 'epoch-ahead');
        cm.routeMessage('epoch-ahead', 'd', payloadOf('epoch-ahead', 'new'), 'a');
        const after = cm.join('epoch-ahead', 'w4', 'wallet', undefined, undefined, {
          epoch,
          last: 1,
        });
        expect(after.bufferedMessages.map((m) => m.deliveryNumber)).to.deep.equal([2]);
      } finally {
        cm.destroy();
      }
    });
  });

  describe('delivery_ack', () => {
    async function setup(name) {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      await joinChannel(dapp, name, 'dapp');
      const ack = await joinChannel(wallet, name, 'wallet', { v: 1, epoch: null, last: 0 });
      const epoch = ack.redelivery.epoch;
      for (const text of ['one', 'two', 'three']) await sendMessage(dapp, name, text);
      await tick();
      return { relay, dapp, wallet, epoch };
    }

    it('ignores confirmations that fail a check and counts only a valid one', async () => {
      const { relay, dapp, wallet, epoch } = await setup('ack-valid');
      try {
        const handed = () => relay.channelManager.getStats().totalHandedEntries;
        const bad = [
          { channelId: 'ack-valid', epoch: 'f'.repeat(32), through: 1 },
          { channelId: 'ack-valid', epoch, through: 4 },
          { channelId: 'ack-valid', epoch, through: 0 },
          { channelId: 'ack-valid', epoch, through: -1 },
          { channelId: 'ack-valid', epoch, through: 1.5 },
          { channelId: 'ack-valid', epoch, through: '1' },
          { channelId: 'ack-valid', epoch: 5, through: 1 },
          { channelId: 'ack-valid', epoch: 'bad epoch', through: 1 },
          { channelId: 'ack-valid', through: 1 },
          { epoch, through: 1 },
          { channelId: 'no-such-channel', epoch, through: 1 },
          'ack',
          null,
        ];
        for (const payload of bad) {
          expect(await deliveryAck(wallet, payload), JSON.stringify(payload)).to.deep.equal({
            success: false,
          });
          expect(handed()).to.equal(3);
        }
        // From the wrong role: the dApp does not hold the receiving side of this direction.
        expect(
          await deliveryAck(dapp, { channelId: 'ack-valid', epoch, through: 1 })
        ).to.deep.equal({ success: false });
        expect(handed()).to.equal(3);

        expect(
          await deliveryAck(wallet, { channelId: 'ack-valid', epoch, through: 2 })
        ).to.deep.equal({ success: true });
        expect(handed()).to.equal(1);
        // Not above `acked`: ignored.
        expect(
          await deliveryAck(wallet, { channelId: 'ack-valid', epoch, through: 2 })
        ).to.deep.equal({ success: false });
        expect(
          await deliveryAck(wallet, { channelId: 'ack-valid', epoch, through: 1 })
        ).to.deep.equal({ success: false });
        expect(handed()).to.equal(1);
      } finally {
        await disconnect(dapp);
        await disconnect(wallet);
        relay.cleanup();
      }
    });

    it('ignores a confirmation from a socket whose join was legacy', async () => {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      try {
        await joinChannel(dapp, 'ack-legacy', 'dapp');
        await joinChannel(wallet, 'ack-legacy', 'wallet');
        await sendMessage(dapp, 'ack-legacy', 'one');
        await tick();
        const epoch = relay.channelManager.channels.get('ack-legacy').epoch;
        expect(
          await deliveryAck(wallet, { channelId: 'ack-legacy', epoch, through: 1 })
        ).to.deep.equal({ success: false });
      } finally {
        await disconnect(dapp);
        await disconnect(wallet);
        relay.cleanup();
      }
    });

    it('rate limits delivery_ack on its own bucket', async () => {
      const { relay, dapp, wallet, epoch } = await setup('ack-rate');
      try {
        const replies = [];
        for (let i = 0; i < 300; i += 1) {
          replies.push(deliveryAck(wallet, { channelId: 'ack-rate', epoch, through: 99 }));
        }
        await Promise.all(replies);
        // The 301st would have been valid, and is ignored.
        expect(
          await deliveryAck(wallet, { channelId: 'ack-rate', epoch, through: 3 })
        ).to.deep.equal({ success: false });
        expect(relay.channelManager.getStats().totalHandedEntries).to.equal(3);
        // The other buckets are untouched: control events still work.
        const pong = await new Promise((resolve) => wallet.emit('ping', resolve));
        expect(pong.type).to.equal('pong');
      } finally {
        await disconnect(dapp);
        await disconnect(wallet);
        relay.cleanup();
      }
    });
  });

  describe('a legacy join after a capable one', () => {
    it('returns the pending entries in plain form and drops the handed ones', async () => {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      const legacy = await connect(relay.port);
      const later = await connect(relay.port);
      try {
        await joinChannel(dapp, 'legacy-after', 'dapp');
        const first = await joinChannel(wallet, 'legacy-after', 'wallet', {
          v: 1,
          epoch: null,
          last: 0,
        });
        const epoch = first.redelivery.epoch;
        await tick();
        blackhole(relay, wallet);
        await sendMessage(dapp, 'legacy-after', 'one'); // handed to the dead socket
        await sendMessage(dapp, 'legacy-after', 'two'); // pending
        await disconnect(wallet);
        await waitForRelayToDrop(relay, wallet);

        const ack = await joinChannel(legacy, 'legacy-after', 'wallet');
        expect('redelivery' in ack).to.equal(false);
        expect(ack.bufferedMessages).to.deep.equal([payloadOf('legacy-after', 'two')]);
        const stats = relay.channelManager.getStats();
        expect(stats.totalHandedEntries).to.equal(0);
        expect(stats.totalBufferedBytes).to.equal(0);

        // Returning to redelivery starts after what the legacy join consumed.
        await disconnect(legacy);
        await waitForRelayToDrop(relay, legacy);
        const rejoin = await joinChannel(later, 'legacy-after', 'wallet', {
          v: 1,
          epoch,
          last: 0,
        });
        expect(rejoin.redelivery.through).to.equal(2);
        expect(rejoin.bufferedMessages).to.deep.equal([]);
      } finally {
        await disconnect(dapp);
        await disconnect(later);
        relay.cleanup();
      }
    });
  });

  describe('bounds', () => {
    const claim = { epoch: null, last: 0 };

    function capableAbsentWallet(cm, channelId) {
      const join = cm.join(channelId, 'w0', 'wallet', undefined, undefined, claim);
      cm.leave('w0', channelId);
      cm.join(channelId, 'd0', 'dapp', TEST_DAPP_PK);
      return join.redelivery.epoch;
    }

    it('evicts the lowest number on the 51st entry, per direction', () => {
      const cm = new ChannelManager();
      try {
        capableAbsentWallet(cm, 'bound-count');
        for (let i = 1; i <= 51; i += 1) {
          cm.routeMessage('bound-count', 'd0', payloadOf('bound-count', `m${i}`), 'a');
        }
        // The other direction has its own 50.
        cm.join('bound-count', 'w1', 'wallet', undefined, undefined, claim);
        cm.leave('d0', 'bound-count');
        for (let i = 1; i <= 50; i += 1) {
          cm.routeMessage('bound-count', 'w1', payloadOf('bound-count', `r${i}`, 'wallet'), 'b');
        }
        const dappSide = cm.channels.get('bound-count').messageBuffer;
        expect(dappSide.filter((m) => m.targetClientType === 'dapp')).to.have.length(50);
        expect(dappSide.filter((m) => m.targetClientType === 'wallet')).to.have.length(50);

        cm.leave('w1', 'bound-count');
        const list = cm.join('bound-count', 'w2', 'wallet', undefined, undefined, claim);
        expect(list.bufferedMessages).to.have.length(50);
        expect(list.bufferedMessages[0].deliveryNumber).to.equal(2);
        expect(list.bufferedMessages[49].deliveryNumber).to.equal(51);
      } finally {
        cm.destroy();
      }
    });

    it('drops entries older than five minutes, handed or pending', () => {
      const cm = new ChannelManager({ canSocketReceive: () => true });
      const clock = sinon.useFakeTimers({ toFake: ['Date'] });
      try {
        const epoch = capableAbsentWallet(cm, 'bound-age');
        cm.routeMessage('bound-age', 'd0', payloadOf('bound-age', 'old'), 'a');
        // Hand it out, then keep it unconfirmed.
        cm.join('bound-age', 'w1', 'wallet', undefined, undefined, { epoch, last: 0 });
        expect(cm.getStats().totalHandedEntries).to.equal(1);
        clock.tick(4 * 60 * 1000);
        cm.routeMessage('bound-age', 'd0', payloadOf('bound-age', 'young'), 'a');
        expect(cm.getStats().totalHandedEntries).to.equal(2);
        clock.tick(61 * 1000);
        cm.cleanup();
        let stats = cm.getStats();
        // Only the old entry (5 minutes and 1 second) is gone.
        expect(stats.totalHandedEntries).to.equal(1);
        expect(cm.channels.get('bound-age').messageBuffer).to.have.length(1);
        clock.tick(5 * 60 * 1000);
        cm.cleanup();
        stats = cm.getStats();
        expect(stats.totalHandedEntries).to.equal(0);
        expect(stats.totalHandedBytes).to.equal(0);
        expect(stats.totalBufferedBytes).to.equal(0);
      } finally {
        clock.restore();
        cm.destroy();
      }
    });

    const size = Buffer.byteLength(JSON.stringify(payloadOf('bound-budget', 'x'.repeat(40))));
    const two = size * 2;
    const roomy = size * 100;
    const msg = payloadOf('bound-budget', 'x'.repeat(40));

    function scenario(name, budgets, refusal) {
      it(`releases handed entries before refusing: ${name} budget`, () => {
        withBudgets(budgets, () => {
          const cm = new ChannelManager({ canSocketReceive: () => true });
          try {
            const id = `bound-${name}`;
            cm.join(id, 'w', 'wallet', undefined, undefined, claim);
            cm.join(id, 'd', 'dapp', TEST_DAPP_PK);
            // 1 is handed and drained; 2 is handed and in flight. The budget (two messages) is full.
            expect(cm.routeMessage(id, 'd', msg, 'a').delivery.number).to.equal(1);
            cm.releaseDirectDelivery('w');
            expect(cm.routeMessage(id, 'd', msg, 'a').delivery.number).to.equal(2);
            expect(cm.getStats().totalHandedEntries).to.equal(2);
            // 3 waits behind the reservation. Entry 1 (confirmed by nobody, not in
            // flight) is released to make room; entry 2 stays.
            const third = cm.routeMessage(id, 'd', msg, 'a');
            expect(third.error).to.equal(undefined);
            expect(third.buffered).to.equal(true);
            expect(cm.getStats().totalHandedEntries).to.equal(1);
            expect(cm.getStats().totalBufferedMessages).to.equal(1);
            // The only handed entry left is in flight, so 4 is refused with today's text.
            const fourth = cm.routeMessage(id, 'd', msg, 'a');
            expect(fourth.error).to.equal(refusal);
            expect(cm.getStats().totalHandedEntries).to.equal(1);
            // Entries 2 and 3 survive and are listed in order.
            cm.leave('w', id);
            const list = cm.join(id, 'w2', 'wallet', undefined, undefined, claim);
            expect(list.bufferedMessages.map((m) => m.deliveryNumber)).to.deep.equal([2, 3]);
          } finally {
            cm.destroy();
          }
        });
      });
    }

    scenario(
      'channel',
      {
        RELAY_MAX_BUFFERED_BYTES_PER_CHANNEL: two,
        RELAY_MAX_BUFFERED_BYTES_PER_IP: roomy,
        RELAY_MAX_BUFFERED_BYTES_GLOBAL: roomy,
      },
      'Channel buffered-byte capacity exceeded'
    );
    scenario(
      'ip',
      {
        RELAY_MAX_BUFFERED_BYTES_PER_CHANNEL: roomy,
        RELAY_MAX_BUFFERED_BYTES_PER_IP: two,
        RELAY_MAX_BUFFERED_BYTES_GLOBAL: roomy,
      },
      'Per-IP buffered-byte capacity exceeded'
    );
    scenario(
      'global',
      {
        RELAY_MAX_BUFFERED_BYTES_PER_CHANNEL: roomy,
        RELAY_MAX_BUFFERED_BYTES_PER_IP: roomy,
        RELAY_MAX_BUFFERED_BYTES_GLOBAL: two,
      },
      'Global buffered-byte capacity exceeded'
    );

    it('releases a handed entry before the direct-path check, keeping the direct write', () => {
      withBudgets(
        {
          RELAY_MAX_BUFFERED_BYTES_PER_CHANNEL: two,
          RELAY_MAX_BUFFERED_BYTES_PER_IP: two,
          RELAY_MAX_BUFFERED_BYTES_GLOBAL: two,
        },
        () => {
          const cm = new ChannelManager({ canSocketReceive: () => true });
          try {
            cm.join('bound-direct', 'w', 'wallet', undefined, undefined, claim);
            cm.join('bound-direct', 'd', 'dapp', TEST_DAPP_PK);
            expect(cm.routeMessage('bound-direct', 'd', msg, 'a').delivery.number).to.equal(1);
            cm.releaseDirectDelivery('w'); // drained and ready
            expect(cm.routeMessage('bound-direct', 'd', msg, 'a').delivery.number).to.equal(2);
            cm.releaseDirectDelivery('w');
            // The budget holds entries 1 and 2. The third frame still goes out
            // directly, after entry 1 is released.
            const third = cm.routeMessage('bound-direct', 'd', msg, 'a');
            expect(third.targetSocketId).to.equal('w');
            expect(third.delivery.number).to.equal(3);
            expect(third.buffered).to.equal(false);
            expect(cm.getStats().totalHandedEntries).to.equal(2);
          } finally {
            cm.destroy();
          }
        }
      );
    });

    it('never releases the entry of a frame that is still in flight', () => {
      withBudgets(
        {
          RELAY_MAX_BUFFERED_BYTES_PER_CHANNEL: size,
          RELAY_MAX_BUFFERED_BYTES_PER_IP: roomy,
          RELAY_MAX_BUFFERED_BYTES_GLOBAL: roomy,
        },
        () => {
          const cm = new ChannelManager({ canSocketReceive: () => true });
          try {
            cm.join('bound-inflight', 'w', 'wallet', undefined, undefined, claim);
            cm.join('bound-inflight', 'd', 'dapp', TEST_DAPP_PK);
            expect(cm.routeMessage('bound-inflight', 'd', msg, 'a').delivery.number).to.equal(1);
            // The first frame is in flight and fills the budget: today's refusal.
            const refused = cm.routeMessage('bound-inflight', 'd', msg, 'a');
            expect(refused.error).to.equal('Channel buffered-byte capacity exceeded');
            expect(cm.getStats().totalHandedEntries).to.equal(1);
            // Once the transport drains, the entry is releasable.
            cm.releaseDirectDelivery('w');
            expect(cm.routeMessage('bound-inflight', 'd', msg, 'a').delivery.number).to.equal(2);
            expect(cm.getStats().totalHandedEntries).to.equal(1);
          } finally {
            cm.destroy();
          }
        }
      );
    });

    it('does not release another address handed entries when one address is short', () => {
      withBudgets(
        {
          RELAY_MAX_BUFFERED_BYTES_PER_CHANNEL: roomy,
          RELAY_MAX_BUFFERED_BYTES_PER_IP: two,
          RELAY_MAX_BUFFERED_BYTES_GLOBAL: roomy,
        },
        () => {
          const cm = new ChannelManager({ canSocketReceive: () => true });
          try {
            cm.join('bound-scope', 'w', 'wallet', undefined, undefined, claim);
            cm.join('bound-scope', 'd', 'dapp', TEST_DAPP_PK);
            expect(cm.routeMessage('bound-scope', 'd', msg, 'b').delivery.number).to.equal(1);
            cm.releaseDirectDelivery('w');
            // Address a: 2 in flight (handed), 3 pending. Its budget is full.
            expect(cm.routeMessage('bound-scope', 'd', msg, 'a').delivery.number).to.equal(2);
            expect(cm.routeMessage('bound-scope', 'd', msg, 'a').buffered).to.equal(true);
            const refused = cm.routeMessage('bound-scope', 'd', msg, 'a');
            expect(refused.error).to.equal('Per-IP buffered-byte capacity exceeded');
            // Address b's handed entry 1 is outside the short budget's scope.
            expect(cm.getStats().totalHandedEntries).to.equal(2);
          } finally {
            cm.destroy();
          }
        }
      );
    });
  });

  describe('failed hand-off (R9)', () => {
    async function stalled(name, redelivery) {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      await joinChannel(dapp, name, 'dapp');
      const ack = await joinChannel(wallet, name, 'wallet', redelivery);
      await tick();
      // The relay believes the socket can take a write, but arming the drain fails.
      relay.channelManager.canSocketReceive = () => true;
      relay.io.sockets.sockets.get(wallet.id).conn.transport.writable = false;
      return { relay, dapp, wallet, ack };
    }

    it('answers a sender buffered and keeps the entry for a capable receiver', async () => {
      const { relay, dapp, wallet, ack } = await stalled('r9-capable', {
        v: 1,
        epoch: null,
        last: 0,
      });
      const replacement = await connect(relay.port);
      try {
        const epoch = ack.redelivery.epoch;
        const reply = await sendMessage(dapp, 'r9-capable', 'one');
        expect(reply).to.deep.equal({ success: true, buffered: true });
        await waitForRelayToDrop(relay, wallet);

        const rejoin = await joinChannel(replacement, 'r9-capable', 'wallet', {
          v: 1,
          epoch,
          last: 0,
        });
        expect(rejoin.bufferedMessages).to.deep.equal([
          { ...payloadOf('r9-capable', 'one'), deliveryEpoch: epoch, deliveryNumber: 1 },
        ]);
      } finally {
        await disconnect(dapp);
        await disconnect(replacement);
        relay.cleanup();
      }
    });

    it('still fails the sender for a legacy receiver, with today text', async () => {
      const { relay, dapp, wallet } = await stalled('r9-legacy');
      try {
        const reply = await sendMessage(dapp, 'r9-legacy', 'one');
        expect(reply).to.deep.equal({
          success: false,
          error: 'Counterparty transport unavailable',
        });
        await waitForRelayToDrop(relay, wallet);
        expect(relay.channelManager.getStats().totalHandedEntries).to.equal(0);
      } finally {
        await disconnect(dapp);
        relay.cleanup();
      }
    });
  });

  describe('channel lifecycle', () => {
    it('close_channel releases entries and direction state, and the tombstone ack is plain', async () => {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      const late = await connect(relay.port);
      try {
        await joinChannel(dapp, 'tomb', 'dapp');
        await joinChannel(wallet, 'tomb', 'wallet', { v: 1, epoch: null, last: 0 });
        await tick();
        blackhole(relay, wallet);
        await sendMessage(dapp, 'tomb', 'one'); // handed
        await sendMessage(dapp, 'tomb', 'two'); // pending
        expect(relay.channelManager.getStats().totalHandedEntries).to.equal(1);

        expect((await closeChannel(dapp, 'tomb')).success).to.equal(true);
        const stats = relay.channelManager.getStats();
        expect(stats.totalHandedEntries).to.equal(0);
        expect(stats.totalHandedBytes).to.equal(0);
        expect(stats.totalBufferedBytes).to.equal(0);
        expect(await gauge(metrics.handedEntries)).to.equal(0);
        const record_ = relay.channelManager.channels.get('tomb');
        expect(record_.messageBuffer).to.have.length(0);
        expect(record_.directions.wallet).to.deep.equal({
          next: 1,
          handed: 0,
          acked: 0,
          capable: false,
        });

        const ack = await joinChannel(late, 'tomb', 'wallet', { v: 1, epoch: null, last: 0 });
        expect(ack).to.deep.equal({
          success: true,
          terminated: true,
          participants: [],
          channelPublicKey: null,
          bufferedMessages: [],
        });
      } finally {
        await disconnect(dapp);
        await disconnect(wallet);
        await disconnect(late);
        relay.cleanup();
      }
    });

    it('keeps the conflict rule and text for a capable second joiner', async () => {
      const relay = await startRelay();
      const first = await connect(relay.port);
      const second = await connect(relay.port);
      try {
        await joinChannel(first, 'conflict', 'wallet', { v: 1, epoch: null, last: 0 });
        const refused = await joinChannel(second, 'conflict', 'wallet', {
          v: 1,
          epoch: null,
          last: 0,
        });
        expect(refused).to.deep.equal({
          success: false,
          error: 'A wallet participant is already connected',
        });
      } finally {
        await disconnect(first);
        await disconnect(second);
        relay.cleanup();
      }
    });

    it('answers a capable join that switches channels with the field and leaves the old one', async () => {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      try {
        await joinChannel(dapp, 'switch-b', 'dapp');
        await joinChannel(wallet, 'switch-a', 'wallet', { v: 1, epoch: null, last: 0 });
        await sendMessage(dapp, 'switch-b', 'waiting', 'dapp');
        const ack = await joinChannel(wallet, 'switch-b', 'wallet', {
          v: 1,
          epoch: null,
          last: 0,
        });
        expect(ack.redelivery.through).to.equal(0);
        expect(ack.bufferedMessages).to.have.length(1);
        expect(ack.bufferedMessages[0].deliveryNumber).to.equal(1);
        expect(relay.channelManager.findChannelBySocket(wallet.id)).to.equal('switch-b');
      } finally {
        await disconnect(dapp);
        await disconnect(wallet);
        relay.cleanup();
      }
    });
  });

  // ── Review round ─────────────────────────────────────────────────────

  describe('review fixes', () => {
    const claim = { epoch: null, last: 0 };
    const wireClaim = { v: 1, epoch: null, last: 0 };
    const size = Buffer.byteLength(JSON.stringify(payloadOf('review', 'x'.repeat(40))));
    const msg = payloadOf('review', 'x'.repeat(40));

    /** Every per-address map and counter is empty. */
    function expectClean(cm, label) {
      expect(cm.bufferedBytesByIp.size, `${label}: bufferedBytesByIp`).to.equal(0);
      expect(cm.handedByIp.size, `${label}: handedByIp`).to.equal(0);
      expect(cm.handedGlobal.size, `${label}: handedGlobal`).to.equal(0);
      expect(cm.directDeliveries.size, `${label}: reservations`).to.equal(0);
      expect(cm.totalBufferedBytes, `${label}: total bytes`).to.equal(0);
      const stats = cm.getStats();
      expect(stats.totalHandedEntries, label).to.equal(0);
      expect(stats.totalHandedBytes, label).to.equal(0);
      expect(stats.totalBufferedMessages, label).to.equal(0);
      expect(stats.totalBufferedBytes, label).to.equal(0);
      expect(stats.totalDirectInflightBytes, label).to.equal(0);
    }

    it('keeps a frame of the new channel behind nothing after a channel switch', async () => {
      const relay = await startRelay();
      const dappX = await connect(relay.port);
      const dappY = await connect(relay.port);
      const wallet = await connect(relay.port);
      try {
        await joinChannel(dappX, 'sw-x', 'dapp');
        await joinChannel(dappY, 'sw-y', 'dapp');
        await joinChannel(wallet, 'sw-x', 'wallet', wireClaim);
        await tick();
        const hole = blackhole(relay, wallet);
        await sendMessage(dappX, 'sw-x', 'lost in x'); // in flight to the old channel's reservation
        hole.restore();
        // The old frame stays in flight: the first drain after the switch (the one
        // the join acknowledgement causes) never reaches the relay's listener.
        let swallowed = false;
        const emit = hole.transport.emit;
        hole.transport.emit = function (event, ...args) {
          if (event === 'drain' && !swallowed) {
            swallowed = true;
            return false;
          }
          return emit.call(this, event, ...args);
        };

        const ack = await joinChannel(wallet, 'sw-y', 'wallet', wireClaim);
        const epoch = ack.redelivery.epoch;
        const atWallet = record(wallet);
        await sendMessage(dappY, 'sw-y', 'first', 'dapp');
        await sendMessage(dappY, 'sw-y', 'second', 'dapp');
        await tick(250);
        expect(atWallet.map((m) => [m.message, m.deliveryNumber])).to.deep.equal([
          ['first', 1],
          ['second', 2],
        ]);
        expect(await deliveryAck(wallet, { channelId: 'sw-y', epoch, through: 2 })).to.deep.equal({
          success: true,
        });
        expect(relay.channelManager.channels.get('sw-y').messageBuffer).to.have.length(0);
      } finally {
        await disconnect(dappX);
        await disconnect(dappY);
        await disconnect(wallet);
        relay.cleanup();
      }
    });

    it('never takes the direct path past a pending entry', () => {
      let allow = false;
      const cm = new ChannelManager({ canSocketReceive: () => allow });
      try {
        cm.join('overtake', 'w', 'wallet', undefined, undefined, claim);
        cm.join('overtake', 'd', 'dapp', TEST_DAPP_PK);
        expect(cm.routeMessage('overtake', 'd', msg, 'a').buffered).to.equal(true); // pending 1
        allow = true;
        const second = cm.routeMessage('overtake', 'd', msg, 'a');
        expect(second.targetSocketId).to.equal(undefined);
        expect(second.buffered).to.equal(true);
        expect(cm.getStats().totalBufferedMessages).to.equal(2);
      } finally {
        cm.destroy();
      }
    });

    it('releases only handed entries on a confirmation and reports the pending one kept', async () => {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      try {
        await joinChannel(dapp, 'conf-pending', 'dapp');
        const ack = await joinChannel(wallet, 'conf-pending', 'wallet', wireClaim);
        const epoch = ack.redelivery.epoch;
        const cm = relay.channelManager;
        // Route through the manager so the socket handler's backpressure rule stays out of it.
        cm.canSocketReceive = () => false;
        cm.routeMessage('conf-pending', dapp.relayId, msg, 'a');
        cm.routeMessage('conf-pending', dapp.relayId, msg, 'a');
        // Entry 2 is handed (as a direct write would), entry 1 stays pending.
        const channel = cm.channels.get('conf-pending');
        cm.markHanded(channel.messageBuffer[1]);
        channel.directions.wallet.handed = 2;
        const kept = async () =>
          (await metrics.deliveryAcks.get()).values.find((x) => x.labels.result === 'pending_kept')
            ?.value ?? 0;
        const before = await kept();

        expect(
          await deliveryAck(wallet, { channelId: 'conf-pending', epoch, through: 2 })
        ).to.deep.equal({ success: true });
        expect(channel.messageBuffer.map((m) => m.number)).to.deep.equal([1]);
        expect(await kept()).to.equal(before + 1);

        // Entry 1 is still delivered at the next join.
        cm.leave(wallet.relayId, 'conf-pending');
        const again = cm.join('conf-pending', 'w-later', 'wallet', undefined, undefined, {
          epoch,
          last: 0,
        });
        expect(again.bufferedMessages.map((m) => m.deliveryNumber)).to.deep.equal([1]);
      } finally {
        await disconnect(dapp);
        await disconnect(wallet);
        relay.cleanup();
      }
    });

    it('writes only the acknowledgement to a capable socket that switches channels, then leaves the old room', async () => {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      try {
        await joinChannel(dapp, 'order-b', 'dapp');
        await joinChannel(wallet, 'order-a', 'wallet', wireClaim);
        await sendMessage(dapp, 'order-b', 'waiting'); // pending for the wallet's next channel
        const serverSocket = relay.io.sockets.sockets.get(wallet.id);
        const events = [];
        const originalLeave = serverSocket.leave.bind(serverSocket);
        serverSocket.leave = (room) => {
          events.push(`leave:${room}`);
          return originalLeave(room);
        };
        const transport = serverSocket.conn.transport;
        const originalSend = transport.send.bind(transport);
        transport.send = (packets) => {
          for (const packet of Array.isArray(packets) ? packets : [packets]) {
            if (typeof packet.data !== 'string') continue;
            events.push(packet.data.includes('bufferedMessages') ? 'ack' : 'other');
          }
          return originalSend(packets);
        };

        const ack = await joinChannel(wallet, 'order-b', 'wallet', wireClaim);
        expect(ack.bufferedMessages.map((m) => m.deliveryNumber)).to.deep.equal([1]);
        await tick();
        // Nothing is written between the list and the acknowledgement; the room leave follows it.
        expect(events).to.deep.equal(['ack', 'leave:order-a']);
      } finally {
        await disconnect(dapp);
        await disconnect(wallet);
        relay.cleanup();
      }
    });

    it('disconnects a capable socket and counts it when the old room cannot be left', async () => {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      try {
        await joinChannel(dapp, 'leave-b', 'dapp');
        await joinChannel(wallet, 'leave-a', 'wallet');
        relay.io.sockets.sockets.get(wallet.id).leave = () => Promise.reject(new Error('boom'));
        const count = async () => (await metrics.roomLeaveFailures.get()).values[0].value;
        const before = await count();
        const gone = waitForEvent(wallet, 'disconnect');
        const ack = await joinChannel(wallet, 'leave-b', 'wallet', wireClaim);
        expect(ack.success).to.equal(true);
        await gone;
        expect(await count()).to.equal(before + 1);
      } finally {
        await disconnect(dapp);
        relay.cleanup();
      }
    });

    it('fails a legacy channel switch when the old room cannot be left, as before', async () => {
      const relay = await startRelay();
      const dapp = await connect(relay.port);
      const wallet = await connect(relay.port);
      try {
        await joinChannel(dapp, 'leave-lb', 'dapp');
        await joinChannel(wallet, 'leave-la', 'wallet');
        relay.io.sockets.sockets.get(wallet.id).leave = () => Promise.reject(new Error('boom'));
        const ack = await joinChannel(wallet, 'leave-lb', 'wallet');
        expect(ack).to.deep.equal({ success: false, error: 'Unable to join channel' });
        expect(wallet.connected).to.equal(true);
      } finally {
        await disconnect(dapp);
        await disconnect(wallet);
        relay.cleanup();
      }
    });

    describe('accounting is empty after every release path', () => {
      function capableWithTarget(cm, id, allow = true) {
        const join = cm.join(id, 'w', 'wallet', undefined, undefined, claim);
        cm.join(id, 'd', 'dapp', TEST_DAPP_PK);
        return { epoch: join.redelivery.epoch, allow };
      }

      it('confirmation', async () => {
        const relay = await startRelay();
        const dapp = await connect(relay.port);
        const wallet = await connect(relay.port);
        try {
          await joinChannel(dapp, 'clean-ack', 'dapp');
          const ack = await joinChannel(wallet, 'clean-ack', 'wallet', wireClaim);
          await sendMessage(dapp, 'clean-ack', 'one');
          await sendMessage(dapp, 'clean-ack', 'two');
          await tick();
          expect(relay.channelManager.handedByIp.size).to.equal(1);
          await deliveryAck(wallet, {
            channelId: 'clean-ack',
            epoch: ack.redelivery.epoch,
            through: 2,
          });
          expectClean(relay.channelManager, 'confirmation');
        } finally {
          await disconnect(dapp);
          await disconnect(wallet);
          relay.cleanup();
        }
      });

      it('count eviction and a claim that confirms the rest', () => {
        const cm = new ChannelManager();
        try {
          const { epoch } = capableWithTarget(cm, 'clean-count');
          cm.leave('w', 'clean-count');
          for (let i = 0; i < 51; i += 1) cm.routeMessage('clean-count', 'd', msg, 'a');
          // The evicted entry released its bytes: exactly 50 are accounted.
          expect(cm.bufferedBytesByIp.get('a')).to.equal(50 * size);
          expect(cm.getStats().totalBufferedMessages).to.equal(50);
          cm.join('clean-count', 'w2', 'wallet', undefined, undefined, { epoch, last: 51 });
          expectClean(cm, 'count eviction');
        } finally {
          cm.destroy();
        }
      });

      it('expiry', () => {
        const cm = new ChannelManager({ canSocketReceive: () => true });
        const clock = sinon.useFakeTimers({ toFake: ['Date'] });
        try {
          capableWithTarget(cm, 'clean-expiry');
          cm.routeMessage('clean-expiry', 'd', msg, 'a'); // handed, in flight
          cm.releaseDirectDelivery('w');
          clock.tick(5 * 60 * 1000 + 1);
          cm.cleanup();
          expectClean(cm, 'expiry');
        } finally {
          clock.restore();
          cm.destroy();
        }
      });

      it('legacy join after a capable one', () => {
        const cm = new ChannelManager({ canSocketReceive: () => true });
        try {
          capableWithTarget(cm, 'clean-legacy');
          cm.routeMessage('clean-legacy', 'd', msg, 'a'); // handed
          cm.routeMessage('clean-legacy', 'd', msg, 'a'); // pending behind it
          cm.leave('w', 'clean-legacy');
          cm.releaseDirectDelivery('w');
          const legacy = cm.join('clean-legacy', 'w2', 'wallet');
          expect(legacy.bufferedMessages).to.have.length(1);
          expectClean(cm, 'legacy join');
        } finally {
          cm.destroy();
        }
      });

      it('close_channel', () => {
        const cm = new ChannelManager({ canSocketReceive: () => true });
        try {
          capableWithTarget(cm, 'clean-close');
          cm.routeMessage('clean-close', 'd', msg, 'a');
          cm.routeMessage('clean-close', 'd', msg, 'a');
          cm.releaseDirectDelivery('w');
          cm.close('clean-close');
          expectClean(cm, 'close');
        } finally {
          clearInterval(cm.cleanupTimer);
          cm.destroy();
        }
      });

      it('budget release', () => {
        withBudgets(
          {
            RELAY_MAX_BUFFERED_BYTES_PER_CHANNEL: size * 2,
            RELAY_MAX_BUFFERED_BYTES_PER_IP: size * 2,
            RELAY_MAX_BUFFERED_BYTES_GLOBAL: size * 2,
          },
          () => {
            const cm = new ChannelManager({ canSocketReceive: () => true });
            try {
              capableWithTarget(cm, 'clean-budget');
              cm.routeMessage('clean-budget', 'd', msg, 'a');
              cm.releaseDirectDelivery('w');
              cm.routeMessage('clean-budget', 'd', msg, 'a'); // handed, in flight
              cm.routeMessage('clean-budget', 'd', msg, 'a'); // releases entry 1
              expect(cm.bufferedBytesByIp.get('a')).to.equal(2 * size);
              expect(cm.handedByIp.get('a').size).to.equal(1);
              cm.close('clean-budget');
              cm.releaseDirectDelivery('w');
              expectClean(cm, 'budget release');
            } finally {
              clearInterval(cm.cleanupTimer);
              cm.destroy();
            }
          }
        );
      });

      it('disconnect of a socket with a frame in flight', async () => {
        const relay = await startRelay();
        const dapp = await connect(relay.port);
        const wallet = await connect(relay.port);
        const legacy = await connect(relay.port);
        try {
          await joinChannel(dapp, 'clean-drop', 'dapp');
          await joinChannel(wallet, 'clean-drop', 'wallet', wireClaim);
          await tick();
          blackhole(relay, wallet);
          await sendMessage(dapp, 'clean-drop', 'lost');
          await disconnect(wallet);
          await waitForRelayToDrop(relay, wallet);
          const cm = relay.channelManager;
          // The reservation is gone; the retained entry is still accounted exactly once.
          expect(cm.directDeliveries.size).to.equal(0);
          expect(cm.totalDirectInflightBytes).to.equal(0);
          expect(cm.handedGlobal.size).to.equal(1);
          expect(cm.bufferedBytesByIp.size).to.equal(1);
          await joinChannel(legacy, 'clean-drop', 'wallet');
          expectClean(cm, 'disconnect');
        } finally {
          await disconnect(dapp);
          await disconnect(legacy);
          relay.cleanup();
        }
      });
    });
  });
});
