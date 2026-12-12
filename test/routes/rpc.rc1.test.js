import * as chai from 'chai';
import { default as chaiHttp, request } from 'chai-http';
import sinon from 'sinon';
import { app } from '../../src/app.js';
import { CONFIG } from '../../src/config/index.js';
import { healthMonitor } from '../../src/services/rpc/healthMonitor.js';
import { cache } from '../../src/utils/cache.js';

chai.use(chaiHttp);
const { expect } = chai;

// The QRL v2.0 RC1 Testnet is served beside both earlier test networks, each
// route bound to its own chain.
const OLD_CHAIN = {
  url: 'http://old-chain.test:8545',
  chainId: '0x301825',
  genesis: '0xd15407991193e6c23b733dc6bf9c628deaff8f9b6e252aa0d60030952b3e3ea4',
  txHash: `0x${'ab'.repeat(32)}`,
};
const NEW_CHAIN = {
  url: 'http://new-chain.test:8545',
  chainId: '0x301826',
  genesis:
    '0xf0866f8b77f56b0cc5e179300fd361a97e066df706f131a57dbb062f6f8a05ad3ccb7c4b3373565e75a8e5efff0d7d3fe06c6f3484058945d885e18b71089d10',
  txHash: `0x${'cd'.repeat(64)}`,
};
const RC1_CHAIN = {
  url: 'http://rc1-chain.test:8545',
  chainId: '0x7e7e',
  genesis:
    '0x880e3f8219e3973925460db9301c8a7c5a749ba112bf53d2cf147753d9a95aab5b9daea6da1e87e9d55ec622db2e98bf71b6728e1b8a65585d7a59b93785b1e7',
  txHash: `0x${'ef'.repeat(64)}`,
};
const CHAINS = [OLD_CHAIN, NEW_CHAIN, RC1_CHAIN];

/** Answers like a node of the chain whose URL was called. */
function installChains() {
  return sinon.stub(globalThis, 'fetch').callsFake(async (url, options) => {
    const chain = CHAINS.find((candidate) => candidate.url === url);
    if (chain === undefined) throw new Error(`unexpected upstream ${String(url)}`);
    const body = JSON.parse(options.body);
    const head = 100;
    let result;
    switch (body.method) {
      case 'qrl_blockNumber':
        result = `0x${head.toString(16)}`;
        break;
      case 'qrl_chainId':
        result = chain.chainId;
        break;
      case 'qrl_syncing':
        result = false;
        break;
      case 'qrl_getBlockByNumber':
        result =
          body.params[0] === '0x0'
            ? { number: '0x0', hash: chain.genesis }
            : {
                number: body.params[0],
                timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`,
              };
        break;
      case 'qrl_getTransactionReceipt':
        // The node knows only hashes of its own width.
        result =
          body.params[0].length === chain.txHash.length
            ? { transactionHash: body.params[0], status: '0x1' }
            : null;
        break;
      default:
        result = null;
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  });
}

describe('RC1 beside both earlier test networks', () => {
  let saved;

  beforeEach(() => {
    saved = {
      endpoints: { ...CONFIG.RPC_ENDPOINTS },
      identities: { ...CONFIG.RPC_EXPECTED_IDENTITIES },
      required: [...CONFIG.RPC_REQUIRED_NETWORKS],
    };
    CONFIG.RPC_ENDPOINTS = {
      ...CONFIG.RPC_ENDPOINTS,
      testnet: [OLD_CHAIN.url],
      testnet512: [NEW_CHAIN.url],
      rc1: [RC1_CHAIN.url],
    };
    CONFIG.RPC_EXPECTED_IDENTITIES = {
      ...CONFIG.RPC_EXPECTED_IDENTITIES,
      testnet: { chainId: OLD_CHAIN.chainId, genesisHash: OLD_CHAIN.genesis },
      testnet512: { chainId: NEW_CHAIN.chainId, genesisHash: NEW_CHAIN.genesis },
      rc1: { chainId: RC1_CHAIN.chainId, genesisHash: RC1_CHAIN.genesis },
    };
    CONFIG.RPC_REQUIRED_NETWORKS = ['testnet', 'testnet512', 'rc1'];
    healthMonitor.__resetForTesting();
    cache.flushAll();
  });

  afterEach(() => {
    sinon.restore();
    CONFIG.RPC_ENDPOINTS = saved.endpoints;
    CONFIG.RPC_EXPECTED_IDENTITIES = saved.identities;
    CONFIG.RPC_REQUIRED_NETWORKS = saved.required;
    healthMonitor.__resetForTesting();
    cache.flushAll();
  });

  const post = (network, method, params = []) =>
    request
      .execute(app)
      .post(`/api/qrl-rpc/${network}`)
      .send({ jsonrpc: '2.0', id: `${network}-${method}`, method, params });

  it('verifies all three identities and routes each network to its own chain', async () => {
    const fetchStub = installChains();
    healthMonitor.init();
    await healthMonitor.pollAll();

    expect(healthMonitor.readyEndpointsForAttempt('rc1')).to.deep.equal([RC1_CHAIN.url]);
    const health = await request.execute(app).get('/health');
    expect(health).to.have.status(200);
    expect(health.body.endpoints.rc1[0].ready).to.equal(true);

    for (const [network, chain] of [
      ['testnet', OLD_CHAIN],
      ['testnet512', NEW_CHAIN],
      ['rc1', RC1_CHAIN],
    ]) {
      const chainId = await post(network, 'qrl_chainId');
      expect(chainId, network).to.have.status(200);
      expect(chainId.body.result, network).to.equal(chain.chainId);
      const receipt = await post(network, 'qrl_getTransactionReceipt', [chain.txHash]);
      expect(receipt.body.result, network).to.deep.equal({
        transactionHash: chain.txHash,
        status: '0x1',
      });
      const documentation = await request.execute(app).get(`/api/qrl-rpc/${network}`);
      expect(documentation.body, network).to.include({ configured: true, ready: true });
    }

    const clientCalls = fetchStub
      .getCalls()
      .map((call) => [call.args[0], JSON.parse(call.args[1].body)])
      .filter(([, body]) => String(body.id).startsWith('rc1-'));
    expect(clientCalls.map(([url]) => url)).to.deep.equal([RC1_CHAIN.url, RC1_CHAIN.url]);
  });

  it('keeps rc1 closed when it is wired to the 512-bit network', async () => {
    CONFIG.RPC_ENDPOINTS = { ...CONFIG.RPC_ENDPOINTS, rc1: [NEW_CHAIN.url] };
    const fetchStub = installChains();
    healthMonitor.init();
    await healthMonitor.pollAll();

    expect(healthMonitor.readyEndpointsForAttempt('rc1')).to.deep.equal([]);
    expect(healthMonitor.readyEndpointsForAttempt('testnet512')).to.deep.equal([NEW_CHAIN.url]);
    const pollCalls = fetchStub.callCount;
    expect(await post('rc1', 'qrl_chainId')).to.have.status(503);
    expect(fetchStub.callCount).to.equal(pollCalls);
    expect((await post('testnet512', 'qrl_chainId')).body.result).to.equal(NEW_CHAIN.chainId);
  });

  it('answers 503 on a dormant rc1 route and leaves the others serving', async () => {
    CONFIG.RPC_ENDPOINTS = { ...CONFIG.RPC_ENDPOINTS, rc1: [] };
    CONFIG.RPC_REQUIRED_NETWORKS = ['testnet', 'testnet512'];
    installChains();
    healthMonitor.init();
    await healthMonitor.pollAll();

    expect(await post('rc1', 'qrl_chainId')).to.have.status(503);
    expect((await post('testnet', 'qrl_chainId')).body.result).to.equal(OLD_CHAIN.chainId);
    expect((await post('testnet512', 'qrl_chainId')).body.result).to.equal(NEW_CHAIN.chainId);
  });
});
