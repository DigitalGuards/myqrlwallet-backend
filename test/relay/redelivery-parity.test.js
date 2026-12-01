/**
 * Parity guard: behaviour of the relay with no client asking for redelivery.
 * Uses only the ChannelManager API that exists on origin/dev, so it must pass
 * there as well as on this branch.
 */

import * as chai from 'chai';
import { createServer } from 'http';
import { io as ioc } from 'socket.io-client';
import { CONFIG } from '../../src/config/index.js';
import { ChannelManager } from '../../src/relay/channelManager.js';
import { createRelayServer } from '../../src/relay/relayServer.js';

const { expect } = chai;

const PK = 'dGVzdC1kYXBwLXB1YmxpYy1rZXk=';

describe('Relay parity with no redelivery', () => {
  it('accepts a message near the channel budget once the channel holds 50 entries in total', () => {
    const originals = {
      perChannel: CONFIG.RELAY_MAX_BUFFERED_BYTES_PER_CHANNEL,
      perIp: CONFIG.RELAY_MAX_BUFFERED_BYTES_PER_IP,
      global: CONFIG.RELAY_MAX_BUFFERED_BYTES_GLOBAL,
    };
    const toWallet = { id: 'parity', clientType: 'dapp', message: 'x'.repeat(40) };
    const toDapp = { id: 'parity', clientType: 'wallet', message: 'x'.repeat(40) };
    const budget =
      30 * Buffer.byteLength(JSON.stringify(toWallet)) +
      20 * Buffer.byteLength(JSON.stringify(toDapp));
    CONFIG.RELAY_MAX_BUFFERED_BYTES_PER_CHANNEL = budget;
    CONFIG.RELAY_MAX_BUFFERED_BYTES_PER_IP = budget * 10;
    CONFIG.RELAY_MAX_BUFFERED_BYTES_GLOBAL = budget * 10;
    // Both participants are present but cannot take a write, so everything buffers.
    const cm = new ChannelManager({ canSocketReceive: () => false });
    try {
      cm.join('parity', 'd', 'dapp', PK);
      cm.join('parity', 'w', 'wallet');
      for (let i = 0; i < 30; i += 1) {
        expect(cm.routeMessage('parity', 'd', toWallet, 'a').buffered).to.equal(true);
      }
      for (let i = 0; i < 20; i += 1) {
        expect(cm.routeMessage('parity', 'w', toDapp, 'a').buffered).to.equal(true);
      }
      expect(cm.getStats().totalBufferedMessages).to.equal(50);
      expect(cm.getStats().totalBufferedBytes).to.equal(budget);

      // One more: the oldest entry of the channel is evicted and its bytes count as freed.
      const result = cm.routeMessage('parity', 'd', toWallet, 'a');
      expect(result.error).to.equal(undefined);
      expect(result.buffered).to.equal(true);
      expect(cm.getStats().totalBufferedMessages).to.equal(50);
      expect(cm.getStats().totalBufferedBytes).to.equal(budget);
    } finally {
      cm.destroy();
      CONFIG.RELAY_MAX_BUFFERED_BYTES_PER_CHANNEL = originals.perChannel;
      CONFIG.RELAY_MAX_BUFFERED_BYTES_PER_IP = originals.perIp;
      CONFIG.RELAY_MAX_BUFFERED_BYTES_GLOBAL = originals.global;
    }
  });

  it('leaves the previous room before it acknowledges a channel switch', async () => {
    const httpServer = createServer();
    const { io, destroy } = createRelayServer(httpServer);
    await new Promise((resolve) => httpServer.listen(0, resolve));
    const url = `http://127.0.0.1:${httpServer.address().port}`;
    const open = () =>
      new Promise((resolve, reject) => {
        const socket = ioc(url, {
          path: '/relay',
          transports: ['websocket'],
          forceNew: true,
          reconnection: false,
        });
        socket.on('connect', () => resolve(socket));
        socket.on('connect_error', reject);
      });
    const join = (socket, channelId) =>
      new Promise((resolve) => {
        socket.emit('join_channel', { channelId, clientType: 'wallet' }, resolve);
      });
    const wallet = await open();
    try {
      expect((await join(wallet, 'parity-room-a')).success).to.equal(true);
      const serverSocket = io.sockets.sockets.get(wallet.id);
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
          if (typeof packet.data === 'string' && packet.data.includes('bufferedMessages')) {
            events.push('ack');
          }
        }
        return originalSend(packets);
      };

      expect((await join(wallet, 'parity-room-b')).success).to.equal(true);
      expect(events).to.deep.equal(['leave:parity-room-a', 'ack']);
      expect(io.sockets.adapter.rooms.get('parity-room-a')?.has(serverSocket.id) ?? false).to.equal(
        false
      );
    } finally {
      wallet.disconnect();
      destroy();
      await new Promise((resolve) => {
        io.close(() => resolve());
      });
    }
  });
});
