import * as chai from 'chai';
import sinon from 'sinon';
import { capSuggestedTip } from '../../../src/services/rpc/tip-cap.js';
import { rpcService } from '../../../src/services/rpc.service.js';
import { CONFIG } from '../../../src/config/index.js';
import { healthMonitor, HEALTH_STATES } from '../../../src/services/rpc/healthMonitor.js';

const { expect } = chai;

const GPLANCK = 1_000_000_000n;
const CAP = 10n * GPLANCK;
const hex = (value) => `0x${value.toString(16)}`;
const answer = (result) => ({ jsonrpc: '2.0', id: 7, result });

describe('Suggested tip cap', () => {
  it('lowers a suggestion above the cap and keeps the rest of the envelope', () => {
    const original = answer(hex(100n * GPLANCK));
    const { response, cappedFrom } = capSuggestedTip(original, CAP);
    expect(response).to.deep.equal(answer(hex(CAP)));
    expect(cappedFrom).to.equal(100n * GPLANCK);
    expect(original.result).to.equal(hex(100n * GPLANCK));
  });

  const untouched = {
    'a suggestion below the cap': answer(hex(2_500_000_000n)),
    'a suggestion exactly at the cap': answer(hex(CAP)),
    'a zero suggestion': answer('0x0'),
    'a JSON-RPC error': { jsonrpc: '2.0', id: 7, error: { code: -32000, message: 'busy' } },
    'an empty quantity': answer('0x'),
    'a decimal string': answer('100000000000'),
    'a number': answer(100_000_000_000),
    'a quantity over 256 bits': answer(`0x${'f'.repeat(65)}`),
    'a null result': answer(null),
    'a null response': null,
    'a string response': 'nope',
  };
  for (const [name, response] of Object.entries(untouched)) {
    it(`passes on ${name} as the same value`, () => {
      const outcome = capSuggestedTip(response, CAP);
      expect(outcome.response).to.equal(response);
      expect(outcome.cappedFrom).to.equal(null);
    });
  }

  it('passes everything on without a cap', () => {
    const response = answer(hex(100n * GPLANCK));
    expect(capSuggestedTip(response, null).response).to.equal(response);
  });

  describe('in the proxy', () => {
    let originalCaps;

    beforeEach(() => {
      originalCaps = CONFIG.RPC_MAX_SUGGESTED_TIP;
      CONFIG.RPC_MAX_SUGGESTED_TIP = { ...originalCaps, testnet: CAP };
      healthMonitor.__setEndpointsForTesting('testnet', CONFIG.RPC_ENDPOINTS.testnet);
      for (const endpoint of healthMonitor.networks.get('testnet')) {
        Object.assign(endpoint, {
          state: HEALTH_STATES.STATE_UP,
          lastHeight: 100,
          syncing: false,
          headTimestamp: Date.now(),
          lastVerifiedPollAt: Date.now(),
        });
      }
      sinon.stub(rpcService, 'makeRPCCall').resolves(answer(hex(100n * GPLANCK)));
    });

    afterEach(() => {
      CONFIG.RPC_MAX_SUGGESTED_TIP = originalCaps;
      sinon.restore();
      healthMonitor.__resetForTesting();
    });

    it('caps qrl_maxPriorityFeePerGas on a network with a cap', async () => {
      const result = await rpcService.executeRPC('testnet', 'qrl_maxPriorityFeePerGas', [], 7);
      expect(result).to.deep.equal(answer(hex(CAP)));
    });

    it('leaves the same number alone for every other method', async () => {
      for (const method of ['qrl_getBalance', 'qrl_gasPrice', 'qrl_estimateGas']) {
        const result = await rpcService.executeRPC('testnet', method, [], 7);
        expect(result).to.deep.equal(answer(hex(100n * GPLANCK)));
      }
    });

    it('leaves the suggestion alone on a network without a cap', async () => {
      CONFIG.RPC_MAX_SUGGESTED_TIP = { ...originalCaps, testnet: null };
      const result = await rpcService.executeRPC('testnet', 'qrl_maxPriorityFeePerGas', [], 7);
      expect(result).to.deep.equal(answer(hex(100n * GPLANCK)));
    });
  });
});
