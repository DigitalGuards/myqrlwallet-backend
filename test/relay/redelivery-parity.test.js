/**
 * Parity guard: behaviour of the relay with no client asking for redelivery.
 * Uses only the ChannelManager API that exists on origin/dev, so it must pass
 * there as well as on this branch.
 */

import * as chai from 'chai';
import { CONFIG } from '../../src/config/index.js';
import { ChannelManager } from '../../src/relay/channelManager.js';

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
});
