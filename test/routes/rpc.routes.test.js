import * as chai from 'chai';
import { createServer, request as httpRequest } from 'node:http';
import { gzipSync } from 'node:zlib';
import { default as chaiHttp, request } from 'chai-http';
import sinon from 'sinon';
import { app } from '../../src/app.js';
import { CONFIG } from '../../src/config/index.js';
import { rpcService } from '../../src/services/rpc.service.js';
import { healthMonitor, HEALTH_STATES } from '../../src/services/rpc/healthMonitor.js';
import { cache } from '../../src/utils/cache.js';
import { HttpError } from '../../src/utils/guards.js';

chai.use(chaiHttp);
const { expect } = chai;

describe('RPC Routes', () => {
  const qip55Address = `Q${'a'.repeat(128)}`;
  const secondQip55Address = `Q${'B'.repeat(128)}`;

  let rpcServiceStub;
  let originalRateLimits;

  beforeEach(() => {
    originalRateLimits = {
      RPC_RATE_LIMIT_PER_MINUTE: CONFIG.RPC_RATE_LIMIT_PER_MINUTE,
      RPC_WRITE_RATE_LIMIT_PER_MINUTE: CONFIG.RPC_WRITE_RATE_LIMIT_PER_MINUTE,
    };
    rpcServiceStub = sinon.stub(rpcService, 'executeRPC');
  });

  afterEach(() => {
    Object.assign(CONFIG, originalRateLimits);
    rpcServiceStub.restore();
  });

  it('should return result for valid RPC call', async () => {
    const mockResult = { jsonrpc: '2.0', id: 1, result: '0x1234' };
    rpcServiceStub.resolves(mockResult);

    const res = await request
      .execute(app)
      .post('/api/qrl-rpc/dev')
      .send({ method: 'qrl_blockNumber', params: [] });

    expect(res).to.have.status(200);
    expect(res.body).to.deep.equal(mockResult);
  });

  it('forwards the client JSON-RPC id to the service', async () => {
    rpcServiceStub.resolves({ jsonrpc: '2.0', id: 'abc-1', result: '0x1' });

    await request
      .execute(app)
      .post('/api/qrl-rpc/dev')
      .send({ jsonrpc: '2.0', method: 'qrl_blockNumber', params: [], id: 'abc-1' });

    expect(rpcServiceStub.firstCall.args[3]).to.equal('abc-1');
  });

  it('degrades an invalid (non string/number) id to null', async () => {
    rpcServiceStub.resolves({ jsonrpc: '2.0', id: null, result: '0x1' });

    await request
      .execute(app)
      .post('/api/qrl-rpc/dev')
      .send({ jsonrpc: '2.0', method: 'qrl_blockNumber', params: [], id: { weird: true } });

    expect(rpcServiceStub.firstCall.args[3]).to.equal(null);
  });

  describe('qrl_getTransactionByHash', () => {
    const method = 'qrl_getTransactionByHash';
    const hash = `0x${'ab'.repeat(32)}`;
    // Keccak-512 networks: 64-byte transaction hashes.
    const wideHash = `0x${'cd'.repeat(64)}`;

    for (const [name, txHash, id] of [
      ['lowercase', hash, 'tx-lookup'],
      ['uppercase digits', `0x${'AB'.repeat(32)}`, 42],
      ['mixed-case digits', `0x${'aB'.repeat(32)}`, null],
      ['lowercase 64-byte', wideHash, 'wide-lookup'],
      ['uppercase 64-byte', `0x${'CD'.repeat(64)}`, 43],
      ['mixed-case 64-byte', `0x${'cD'.repeat(64)}`, null],
    ]) {
      it(`forwards a ${name} hash and the caller id unchanged`, async () => {
        const result = { hash: txHash, value: '0x64', blockNumber: '0x10' };
        const envelope = { jsonrpc: '2.0', id, result };
        rpcServiceStub.resolves(envelope);

        const res = await request
          .execute(app)
          .post('/api/qrl-rpc/dev')
          .send({ jsonrpc: '2.0', id, method, params: [txHash] });

        expect(res).to.have.status(200);
        expect(res.body).to.deep.equal(envelope);
        expect(rpcServiceStub.calledOnce).to.equal(true);
        expect(rpcServiceStub.firstCall.args.slice(0, 4)).to.deep.equal([
          'dev',
          method,
          [txHash],
          id,
        ]);
      });
    }

    it('preserves a null result for an unknown transaction', async () => {
      const envelope = { jsonrpc: '2.0', id: 'unknown-tx', result: null };
      rpcServiceStub.resolves(envelope);

      const res = await request
        .execute(app)
        .post('/api/qrl-rpc/dev')
        .send({ jsonrpc: '2.0', id: envelope.id, method, params: [hash] });

      expect(res).to.have.status(200);
      expect(res.body).to.deep.equal(envelope);
      expect(rpcServiceStub.calledOnce).to.equal(true);
    });

    for (const [name, params] of [
      ['missing params', undefined],
      ['null params', null],
      ['empty params', []],
      ['extra params', [hash, true]],
      ['string params', hash],
      ['object params', { hash }],
      ['null hash', [null]],
      ['numeric hash', [1]],
      ['object hash', [{ hash }]],
      ['nested hash', [[hash]]],
      ['empty hash', ['']],
      ['missing prefix', ['ab'.repeat(32)]],
      ['uppercase prefix', [`0X${'ab'.repeat(32)}`]],
      ['short hash', [`0x${'a'.repeat(63)}`]],
      ['long hash', [`0x${'a'.repeat(65)}`]],
      ['non-hex hash', [`0x${'g'.repeat(64)}`]],
      ['QRL address', [qip55Address]],
      ['48-byte value', [`0x${'a'.repeat(96)}`]],
      ['short 64-byte hash', [`0x${'a'.repeat(127)}`]],
      ['long 64-byte hash', [`0x${'a'.repeat(129)}`]],
      ['65-byte value', [`0x${'a'.repeat(130)}`]],
      ['non-hex 64-byte hash', [`0x${'g'.repeat(128)}`]],
      ['64-byte hash without prefix', ['cd'.repeat(64)]],
      ['padded hash', [` ${hash}`]],
      ['trailing newline', [`${hash}\n`]],
      ['padded 64-byte hash', [`${wideHash} `]],
    ]) {
      it(`rejects ${name} before forwarding`, async () => {
        const res = await request
          .execute(app)
          .post('/api/qrl-rpc/dev')
          .send({ jsonrpc: '2.0', id: 'invalid-lookup', method, params });

        expect(res).to.have.status(400);
        expect(res.body.jsonrpc).to.equal('2.0');
        expect(res.body.id).to.equal('invalid-lookup');
        expect(res.body.error.code).to.equal(-32602);
        expect(rpcServiceStub.called).to.equal(false);
      });
    }

    it('rejects batched transaction lookups before forwarding', async () => {
      const res = await request
        .execute(app)
        .post('/api/qrl-rpc/dev')
        .send([{ jsonrpc: '2.0', id: 'batch-lookup', method, params: [hash] }]);

      expect(res).to.have.status(400);
      expect(res.body.error.code).to.equal(-32600);
      expect(rpcServiceStub.called).to.equal(false);
    });

    it('lists the lookup in public method documentation', async () => {
      const res = await request.execute(app).get('/api/qrl-rpc/dev');

      expect(res).to.have.status(200);
      expect(res.body.allowed_methods).to.include(method);
      expect(res.body.allowed_methods).not.to.include('qrl_getBlockReceipts');
    });

    it('charges valid and malformed lookups to the general admission limit', async () => {
      CONFIG.RPC_RATE_LIMIT_PER_MINUTE = 2;
      const originalTrustedProxies = [...CONFIG.TRUSTED_PROXY_CIDRS];
      CONFIG.TRUSTED_PROXY_CIDRS = ['loopback'];
      rpcServiceStub.resolves({ jsonrpc: '2.0', id: 1, result: null });

      try {
        const lookup = (params, id) =>
          request
            .execute(app)
            .post('/api/qrl-rpc/dev')
            .set('X-Forwarded-For', '198.51.100.243')
            .send({ jsonrpc: '2.0', id, method, params });

        expect(await lookup([hash], 1)).to.have.status(200);
        expect(await lookup([], 2)).to.have.status(400);
        const limited = await lookup([hash], 3);
        expect(limited).to.have.status(429);
        // Admission runs before JSON parsing, so the caller id is unavailable here.
        expect(limited.body.id).to.equal(null);
        expect(limited.body.error.code).to.equal(-32005);
        expect(rpcServiceStub.calledOnce).to.equal(true);
      } finally {
        CONFIG.TRUSTED_PROXY_CIDRS = originalTrustedProxies;
      }
    });
  });

  describe('qrl_getTransactionReceipt', () => {
    const method = 'qrl_getTransactionReceipt';

    for (const [name, txHash] of [
      ['32-byte', `0x${'ab'.repeat(32)}`],
      ['64-byte', `0x${'cd'.repeat(64)}`],
    ]) {
      it(`forwards a ${name} transaction hash`, async () => {
        rpcServiceStub.resolves({ jsonrpc: '2.0', id: 7, result: null });

        const res = await request
          .execute(app)
          .post('/api/qrl-rpc/testnet512')
          .send({ jsonrpc: '2.0', id: 7, method, params: [txHash] });

        expect(res).to.have.status(200);
        expect(rpcServiceStub.firstCall.args.slice(0, 3)).to.deep.equal([
          'testnet512',
          method,
          [txHash],
        ]);
      });
    }

    for (const [name, txHash] of [
      ['48-byte', `0x${'a'.repeat(96)}`],
      ['odd 64-byte', `0x${'a'.repeat(127)}`],
      ['65-byte', `0x${'a'.repeat(130)}`],
      ['non-hex 64-byte', `0x${'z'.repeat(128)}`],
    ]) {
      it(`rejects a ${name} value before forwarding`, async () => {
        const res = await request
          .execute(app)
          .post('/api/qrl-rpc/testnet')
          .send({ jsonrpc: '2.0', id: 8, method, params: [txHash] });

        expect(res).to.have.status(400);
        expect(res.body.error.message).to.equal('Invalid params: invalid transaction hash format');
        expect(rpcServiceStub.called).to.equal(false);
      });
    }
  });

  describe('qrl_getLogs blockHash', () => {
    const post = (filter) =>
      request
        .execute(app)
        .post('/api/qrl-rpc/dev')
        .send({ jsonrpc: '2.0', id: 1, method: 'qrl_getLogs', params: [filter] });

    for (const [name, blockHash] of [
      ['32-byte', `0x${'ab'.repeat(32)}`],
      ['64-byte', `0x${'cd'.repeat(64)}`],
      ['uppercase 64-byte', `0x${'CD'.repeat(64)}`],
    ]) {
      it(`forwards a ${name} block hash filter`, async () => {
        rpcServiceStub.resolves({ jsonrpc: '2.0', id: 1, result: [] });

        const res = await post({ blockHash, address: qip55Address });

        expect(res).to.have.status(200);
        expect(rpcServiceStub.firstCall.args[2]).to.deep.equal([
          { blockHash, address: qip55Address },
        ]);
      });
    }

    for (const [name, filter] of [
      ['48-byte', { blockHash: `0x${'a'.repeat(96)}` }],
      ['odd 64-byte', { blockHash: `0x${'a'.repeat(129)}` }],
      ['65-byte', { blockHash: `0x${'a'.repeat(130)}` }],
      ['numeric', { blockHash: 7 }],
      ['64-byte with a range', { blockHash: `0x${'cd'.repeat(64)}`, fromBlock: '0x1' }],
    ]) {
      it(`rejects a ${name} block hash filter`, async () => {
        const res = await post(filter);

        expect(res).to.have.status(400);
        expect(res.body.error.message).to.equal(
          'Invalid params: blockHash must be a 32-byte or 64-byte hash and cannot be combined with a range'
        );
        expect(rpcServiceStub.called).to.equal(false);
      });
    }
  });

  describe('qrl_maxPriorityFeePerGas', () => {
    const method = 'qrl_maxPriorityFeePerGas';

    for (const [name, params] of [
      ['empty params', []],
      ['missing params', undefined],
      ['null params', null],
    ]) {
      it(`forwards a suggested-tip request with ${name}`, async () => {
        const envelope = { jsonrpc: '2.0', id: 'tip', result: '0x3b9aca00' };
        rpcServiceStub.resolves(envelope);

        const res = await request
          .execute(app)
          .post('/api/qrl-rpc/dev')
          .send({ jsonrpc: '2.0', id: 'tip', method, params });

        expect(res).to.have.status(200);
        expect(res.body).to.deep.equal(envelope);
        expect(rpcServiceStub.calledOnce).to.equal(true);
        expect(rpcServiceStub.firstCall.args[1]).to.equal(method);
      });
    }

    for (const [name, params] of [
      ['a block tag', ['latest']],
      ['an object', [{}]],
      ['string params', 'latest'],
    ]) {
      it(`rejects ${name} before forwarding`, async () => {
        const res = await request
          .execute(app)
          .post('/api/qrl-rpc/dev')
          .send({ jsonrpc: '2.0', id: 'bad-tip', method, params });

        expect(res).to.have.status(400);
        expect(res.body.id).to.equal('bad-tip');
        expect(res.body.error.code).to.equal(-32602);
        expect(rpcServiceStub.called).to.equal(false);
      });
    }

    it('lists the method in public method documentation', async () => {
      const res = await request.execute(app).get('/api/qrl-rpc/dev');

      expect(res).to.have.status(200);
      expect(res.body.allowed_methods).to.include(method);
      expect(res.body.allowed_methods).not.to.include('qrl_feeHistory');
    });
  });

  for (const method of [
    'qrl_getBlockReceipts',
    'qrl_getTransactionByBlockHashAndIndex',
    'debug_traceTransaction',
    'admin_peers',
    'txpool_content',
    'eth_getTransactionByHash',
  ]) {
    it(`keeps ${method} blocked`, async () => {
      const res = await request
        .execute(app)
        .post('/api/qrl-rpc/dev')
        .send({ jsonrpc: '2.0', id: 'blocked-method', method, params: [`0x${'a'.repeat(64)}`] });

      expect(res).to.have.status(403);
      expect(res.body.id).to.equal('blocked-method');
      expect(res.body.error.code).to.equal(-32601);
      expect(rpcServiceStub.called).to.equal(false);
    });
  }

  it('should handle errors from RPC service', async () => {
    rpcServiceStub.rejects(new Error('RPC Error'));

    const res = await request
      .execute(app)
      .post('/api/qrl-rpc/dev')
      .send({ method: 'qrl_blockNumber', params: [] });

    expect(res).to.have.status(500);
    expect(res.body.error.message).to.equal('Internal Server Error');
  });

  it('preserves deterministic upstream and admission error statuses', async () => {
    for (const status of [502, 503]) {
      rpcServiceStub.rejects(new HttpError(status, status === 502 ? 'upstream failed' : 'busy'));
      const res = await request
        .execute(app)
        .post(`/api/qrl-rpc/status-${status}`)
        .send({ method: 'qrl_blockNumber', params: [] });
      expect(res).to.have.status(status);
      rpcServiceStub.resetBehavior();
    }
  });

  it('should reject disallowed RPC methods', async () => {
    const res = await request
      .execute(app)
      .post('/api/qrl-rpc/dev')
      .send({ method: 'debug_traceTransaction', params: [] });

    expect(res).to.have.status(403);
    expect(res.body.error.code).to.equal(-32601);
    expect(res.body.error.message).to.include('Method not allowed');
  });

  it('does not expose unsigned qrl_sendTransaction', async () => {
    const res = await request
      .execute(app)
      .post('/api/qrl-rpc/dev')
      .send({ method: 'qrl_sendTransaction', params: [{ from: qip55Address }] });

    expect(res).to.have.status(403);
    expect(res.body.error.code).to.equal(-32601);
    expect(rpcServiceStub.called).to.equal(false);
  });

  it('rejects numeric-to-dynamic qrl_getLogs scans', async () => {
    for (const filter of [
      { fromBlock: '0x1', toBlock: 'latest' },
      { fromBlock: '0x1', toBlock: 'pending' },
      { fromBlock: '0x1' },
    ]) {
      const res = await request
        .execute(app)
        .post('/api/qrl-rpc/dev')
        .send({ method: 'qrl_getLogs', params: [filter] });
      expect(res).to.have.status(400);
      expect(res.body.error.message).to.include('numeric toBlock');
    }
    expect(rpcServiceStub.called).to.equal(false);
  });

  it('allows a bounded numeric qrl_getLogs range', async () => {
    rpcServiceStub.resolves({ jsonrpc: '2.0', id: 1, result: [] });
    const res = await request
      .execute(app)
      .post('/api/qrl-rpc/dev')
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'qrl_getLogs',
        params: [{ fromBlock: '0x100', toBlock: '0x200' }],
      });

    expect(res).to.have.status(200);
    expect(rpcServiceStub.calledOnce).to.equal(true);
  });

  it('accepts QIP-55 addresses for account RPC methods', async () => {
    for (const method of ['qrl_getBalance', 'qrl_getTransactionCount', 'qrl_getCode']) {
      rpcServiceStub.resolves({ jsonrpc: '2.0', id: 1, result: '0x0' });
      const res = await request
        .execute(app)
        .post('/api/qrl-rpc/dev')
        .send({ id: 1, method, params: [qip55Address, 'latest'] });

      expect(res).to.have.status(200);
      rpcServiceStub.resetHistory();
    }
  });

  it('rejects legacy 20-byte addresses for account RPC methods', async () => {
    for (const method of ['qrl_getBalance', 'qrl_getTransactionCount', 'qrl_getCode']) {
      const res = await request
        .execute(app)
        .post('/api/qrl-rpc/dev')
        .send({ id: 1, method, params: [`Q${'a'.repeat(40)}`, 'latest'] });

      expect(res).to.have.status(400);
      expect(res.body.error.code).to.equal(-32602);
    }
    expect(rpcServiceStub.called).to.equal(false);
  });

  it('accepts scalar and array QIP-55 qrl_getLogs address filters', async () => {
    for (const address of [qip55Address, [qip55Address, secondQip55Address]]) {
      rpcServiceStub.resolves({ jsonrpc: '2.0', id: 1, result: [] });
      const res = await request
        .execute(app)
        .post('/api/qrl-rpc/dev')
        .send({
          id: 1,
          method: 'qrl_getLogs',
          params: [{ fromBlock: '0x100', toBlock: '0x200', address }],
        });

      expect(res).to.have.status(200);
      rpcServiceStub.resetHistory();
    }
  });

  it('rejects legacy 20-byte qrl_getLogs address filters', async () => {
    const res = await request
      .execute(app)
      .post('/api/qrl-rpc/dev')
      .send({
        id: 1,
        method: 'qrl_getLogs',
        params: [{ fromBlock: '0x100', toBlock: '0x200', address: `Q${'a'.repeat(40)}` }],
      });

    expect(res).to.have.status(400);
    expect(res.body.error.message).to.include('Q + 128 hex chars');
    expect(rpcServiceStub.called).to.equal(false);
  });

  it('accepts a null qrl_getLogs topics filter like the node does', async () => {
    rpcServiceStub.resolves({ jsonrpc: '2.0', id: 1, result: [] });

    const res = await request
      .execute(app)
      .post('/api/qrl-rpc/dev')
      .send({
        id: 1,
        method: 'qrl_getLogs',
        params: [{ fromBlock: '0x100', toBlock: '0x200', topics: null }],
      });

    expect(res).to.have.status(200);
    expect(rpcServiceStub.calledOnce).to.equal(true);
  });

  it('accepts exact-width QIP-55 qrl_getLogs topics', async () => {
    const topic = `0x${'a'.repeat(128)}`;
    rpcServiceStub.resolves({ jsonrpc: '2.0', id: 1, result: [] });

    const res = await request
      .execute(app)
      .post('/api/qrl-rpc/dev')
      .send({
        id: 1,
        method: 'qrl_getLogs',
        params: [
          {
            fromBlock: '0x100',
            toBlock: '0x200',
            topics: [topic, null, [topic, null]],
          },
        ],
      });

    expect(res).to.have.status(200);
    expect(rpcServiceStub.calledOnce).to.equal(true);
  });

  it('rejects shortened event hashes in qrl_getLogs topics', async () => {
    const res = await request
      .execute(app)
      .post('/api/qrl-rpc/dev')
      .send({
        id: 1,
        method: 'qrl_getLogs',
        params: [
          {
            fromBlock: '0x100',
            toBlock: '0x200',
            topics: [`0x${'a'.repeat(64)}`],
          },
        ],
      });

    expect(res).to.have.status(400);
    expect(res.body.error.message).to.include('64-byte values');
    expect(rpcServiceStub.called).to.equal(false);
  });

  it('enforces the 50KB JSON limit for chunked bodies without Content-Length', async () => {
    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      const body = JSON.stringify({
        method: 'qrl_call',
        params: [{ to: qip55Address, data: 'x'.repeat(60 * 1024) }],
      });
      const status = await new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: address.port,
            path: '/api/qrl-rpc/dev',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Transfer-Encoding': 'chunked',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          }
        );
        req.on('error', reject);
        const midpoint = Math.floor(body.length / 2);
        req.write(body.slice(0, midpoint));
        req.end(body.slice(midpoint));
      });

      expect(status).to.equal(413);
      expect(rpcServiceStub.called).to.equal(false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  for (const trailingBytes of [false, true]) {
    it(`rejects gzip JSON${trailingBytes ? ' with trailing bytes' : ''} and keeps serving plain JSON`, async () => {
      const body = JSON.stringify({
        jsonrpc: '2.0',
        method: 'qrl_blockNumber',
        params: [],
        id: 'plain-json',
      });
      const compressed = gzipSync(body);
      const payload = trailingBytes
        ? Buffer.concat([compressed, Buffer.from('trailing-bytes')])
        : compressed;
      const result = { jsonrpc: '2.0', id: 'plain-json', result: '0x1234' };
      rpcServiceStub.resolves(result);

      const server = createServer(app);
      await new Promise((resolve) => server.listen(0, 'localhost', resolve));
      try {
        const url = `http://localhost:${server.address().port}/api/qrl-rpc/dev`;
        const rejected = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
          body: payload,
          signal: AbortSignal.timeout(1000),
        });

        expect(rejected.status).to.equal(415);
        expect(await rejected.json()).to.deep.equal({
          error: { message: 'Invalid request body' },
        });
        expect(rpcServiceStub.called).to.equal(false);

        const accepted = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: AbortSignal.timeout(1000),
        });

        expect(accepted.status).to.equal(200);
        expect(await accepted.json()).to.deep.equal(result);
        expect(rpcServiceStub.calledOnce).to.equal(true);
        expect(rpcServiceStub.firstCall.args.slice(0, 4)).to.deep.equal([
          'dev',
          'qrl_blockNumber',
          [],
          'plain-json',
        ]);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  }

  it('does not let spoofed forwarding headers evade write rate limits', async () => {
    const originalTrustedProxies = [...CONFIG.TRUSTED_PROXY_CIDRS];
    CONFIG.TRUSTED_PROXY_CIDRS = [];
    rpcServiceStub.resolves({ jsonrpc: '2.0', id: 1, result: '0x1' });
    try {
      let lastResponse;
      for (let i = 0; i < 11; i++) {
        lastResponse = await request
          .execute(app)
          .post('/api/qrl-rpc/mainnet')
          .set('X-Forwarded-For', `198.51.100.${i + 1}`)
          .send({ id: i, method: 'qrl_sendRawTransaction', params: ['0x01'] });
      }
      expect(lastResponse).to.have.status(429);
      expect(rpcServiceStub.callCount).to.equal(10);
    } finally {
      CONFIG.TRUSTED_PROXY_CIDRS = originalTrustedProxies;
    }
  });

  it('charges invalid and batch requests to the general admission limit', async () => {
    CONFIG.RPC_RATE_LIMIT_PER_MINUTE = 3;
    const originalTrustedProxies = [...CONFIG.TRUSTED_PROXY_CIDRS];
    CONFIG.TRUSTED_PROXY_CIDRS = ['loopback'];
    const clientIp = '198.51.100.244';

    try {
      const malformed = await request
        .execute(app)
        .post('/api/qrl-rpc/invalid-a')
        .set('X-Forwarded-For', clientIp)
        .set('Content-Type', 'application/json')
        .send('{');
      expect(malformed).to.have.status(400);

      const invalid = await request
        .execute(app)
        .post('/api/qrl-rpc/invalid-b')
        .set('X-Forwarded-For', clientIp)
        .send({ method: 'not_allowed', params: [] });
      expect(invalid).to.have.status(403);

      const batch = await request
        .execute(app)
        .post('/api/qrl-rpc/invalid-c')
        .set('X-Forwarded-For', clientIp)
        .send([{ method: 'qrl_blockNumber', params: [] }]);
      expect(batch).to.have.status(400);

      const limited = await request
        .execute(app)
        .post('/api/qrl-rpc/invalid-d')
        .set('X-Forwarded-For', clientIp)
        .send({ method: 'still_not_allowed', params: [] });
      expect(limited).to.have.status(429);
      expect(limited.body.error.code).to.equal(-32005);
      expect(rpcServiceStub.called).to.equal(false);
    } finally {
      CONFIG.TRUSTED_PROXY_CIDRS = originalTrustedProxies;
    }
  });

  it('should reject batch requests', async () => {
    const res = await request
      .execute(app)
      .post('/api/qrl-rpc/dev')
      .send([
        { method: 'qrl_blockNumber', params: [] },
        { method: 'qrl_gasPrice', params: [] },
      ]);

    expect(res).to.have.status(400);
    expect(res.body.error.message).to.include('Batch requests are not supported');
  });

  it('should validate address format', async () => {
    const res = await request
      .execute(app)
      .post('/api/qrl-rpc/dev')
      .send({ method: 'qrl_getBalance', params: ['invalid-address', 'latest'] });

    expect(res).to.have.status(400);
    expect(res.body.error.code).to.equal(-32602);
  });

  describe('qrl_getLogs filter canonicalization', () => {
    const post = (filter, extraParams = []) =>
      request
        .execute(app)
        .post('/api/qrl-rpc/dev')
        .send({ jsonrpc: '2.0', id: 1, method: 'qrl_getLogs', params: [filter, ...extraParams] });

    it('rejects case-variant block keys that the node would still honour', async () => {
      const res = await post({ FromBlock: '0x1', TOBLOCK: 'latest' });
      expect(res).to.have.status(400);
      expect(res.body.error.code).to.equal(-32602);
      expect(rpcServiceStub.called).to.equal(false);
    });

    it('rejects a case-variant key next to a valid canonical range', async () => {
      const res = await post({ fromBlock: '0x10', toBlock: '0x20', ToBlock: 'latest' });
      expect(res).to.have.status(400);
      expect(rpcServiceStub.called).to.equal(false);
    });

    it('rejects a case-variant address key and unknown keys', async () => {
      expect(
        (await post({ fromBlock: '0x10', toBlock: '0x20', Address: ['Qbad'] })).status
      ).to.equal(400);
      expect((await post({ fromBlock: '0x10', toBlock: '0x20', extra: 1 })).status).to.equal(400);
      expect(rpcServiceStub.called).to.equal(false);
    });

    it('rejects extra positional params', async () => {
      const res = await post({ fromBlock: '0x10', toBlock: '0x20' }, ['latest']);
      expect(res).to.have.status(400);
    });

    it('forwards a filter rebuilt from the validated fields', async () => {
      rpcServiceStub.resolves({ jsonrpc: '2.0', id: 1, result: [] });
      const res = await post({ fromBlock: '0x10', toBlock: '0x20', address: null, topics: null });
      expect(res).to.have.status(200);
      expect(rpcServiceStub.firstCall.args[2]).to.deep.equal([
        { fromBlock: '0x10', toBlock: '0x20' },
      ]);
    });
  });

  it('answers an unknown network with 404 and no error-level log', async () => {
    rpcServiceStub.restore();
    const res = await request
      .execute(app)
      .post('/api/qrl-rpc/nope')
      .send({ jsonrpc: '2.0', id: 1, method: 'qrl_blockNumber', params: [] });
    expect(res).to.have.status(404);
    expect(res.body.error.message).to.equal('Unknown network');
    rpcServiceStub = sinon.stub(rpcService, 'executeRPC');
  });

  describe('network documentation and state', () => {
    const MAINNET_URL = 'http://mainnet.test:8545';
    const mainnetPin = { chainId: '0x17', genesisHash: `0x${'ef'.repeat(32)}` };
    let originalEndpoints;
    let originalIdentities;

    beforeEach(() => {
      originalEndpoints = { ...CONFIG.RPC_ENDPOINTS };
      originalIdentities = { ...CONFIG.RPC_EXPECTED_IDENTITIES };
      healthMonitor.__resetForTesting();
    });

    afterEach(() => {
      CONFIG.RPC_ENDPOINTS = originalEndpoints;
      CONFIG.RPC_EXPECTED_IDENTITIES = originalIdentities;
      healthMonitor.__resetForTesting();
      cache.flushAll();
    });

    function markReady(network, identity) {
      for (const endpoint of healthMonitor.networks.get(network)) {
        Object.assign(endpoint, {
          state: HEALTH_STATES.STATE_UP,
          lastHeight: 100,
          syncing: false,
          headTimestamp: Date.now(),
          lastVerifiedPollAt: Date.now(),
          verifiedIdentity: identity === undefined ? null : { ...identity },
        });
      }
    }

    function expectDocumentation(body, network) {
      expect(body).to.include({
        name: 'QRL RPC Proxy',
        network,
        max_payload:
          '51200 bytes (270000 bytes for qrl_sendRawTransaction, qrl_call and qrl_estimateGas)',
      });
      expect(body.description).to.be.a('string');
      expect(body.usage).to.deep.equal({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { jsonrpc: '2.0', method: 'qrl_blockNumber', params: [], id: 1 },
      });
      expect(body.allowed_methods).to.include('qrl_blockNumber');
      expect(body.rate_limits).to.have.keys('admission', 'write', 'large_body');
    }

    it('reports a dormant mainnet as unconfigured and not ready', async () => {
      CONFIG.RPC_ENDPOINTS = { ...CONFIG.RPC_ENDPOINTS, mainnet: [] };

      const res = await request.execute(app).get('/api/qrl-rpc/mainnet');

      expect(res).to.have.status(200);
      expectDocumentation(res.body, 'mainnet');
      expect(res.body).to.include({ configured: false, ready: false });
    });

    it('reports a configured mainnet as not ready until a pinned endpoint verifies', async () => {
      CONFIG.RPC_ENDPOINTS = { ...CONFIG.RPC_ENDPOINTS, mainnet: [MAINNET_URL] };
      CONFIG.RPC_EXPECTED_IDENTITIES = { ...CONFIG.RPC_EXPECTED_IDENTITIES, mainnet: mainnetPin };

      const unpolled = await request.execute(app).get('/api/qrl-rpc/mainnet');
      expect(unpolled.body).to.include({ configured: true, ready: false });

      markReady('mainnet', { ...mainnetPin, chainId: '0x18' });
      const mismatched = await request.execute(app).get('/api/qrl-rpc/mainnet');
      expect(mismatched.body).to.include({ configured: true, ready: false });

      markReady('mainnet', mainnetPin);
      const verified = await request.execute(app).get('/api/qrl-rpc/mainnet');
      expect(verified).to.have.status(200);
      expectDocumentation(verified.body, 'mainnet');
      expect(verified.body).to.include({ configured: true, ready: true });
    });

    it('reports a dormant testnet512 as unconfigured and answers its POST with 503', async () => {
      CONFIG.RPC_ENDPOINTS = { ...CONFIG.RPC_ENDPOINTS, testnet512: [] };

      const res = await request.execute(app).get('/api/qrl-rpc/testnet512');
      expect(res).to.have.status(200);
      expectDocumentation(res.body, 'testnet512');
      expect(res.body).to.include({ configured: false, ready: false });

      rpcServiceStub.restore();
      const fetchStub = sinon.stub(globalThis, 'fetch').rejects(new Error('unexpected fetch'));
      try {
        const post = await request
          .execute(app)
          .post('/api/qrl-rpc/testnet512')
          .send({ jsonrpc: '2.0', id: 1, method: 'qrl_chainId', params: [] });
        expect(post).to.have.status(503);
        expect(fetchStub.called).to.equal(false);
        expect(healthMonitor.networks.has('testnet512')).to.equal(false);
      } finally {
        fetchStub.restore();
        rpcServiceStub = sinon.stub(rpcService, 'executeRPC');
      }
    });

    it('reports a configured testnet512 as ready only with its own verified pins', async () => {
      const testnet512Pin = { chainId: '0x301826', genesisHash: `0x${'12'.repeat(64)}` };
      CONFIG.RPC_ENDPOINTS = { ...CONFIG.RPC_ENDPOINTS, testnet512: ['http://wide.test:38545'] };
      CONFIG.RPC_EXPECTED_IDENTITIES = {
        ...CONFIG.RPC_EXPECTED_IDENTITIES,
        testnet512: testnet512Pin,
      };

      healthMonitor.init();
      markReady('testnet512', { chainId: '0x301825', genesisHash: `0x${'34'.repeat(32)}` });
      const mismatched = await request.execute(app).get('/api/qrl-rpc/testnet512');
      expect(mismatched.body).to.include({ configured: true, ready: false });

      markReady('testnet512', testnet512Pin);
      const verified = await request.execute(app).get('/api/qrl-rpc/testnet512');
      expect(verified).to.have.status(200);
      expectDocumentation(verified.body, 'testnet512');
      expect(verified.body).to.include({ configured: true, ready: true });
    });

    it('keeps the testnet documentation and adds its state', async () => {
      CONFIG.RPC_ENDPOINTS = { ...CONFIG.RPC_ENDPOINTS, testnet: ['http://testnet.test:8545'] };

      const before = await request.execute(app).get('/api/qrl-rpc/testnet');
      expect(before).to.have.status(200);
      expectDocumentation(before.body, 'testnet');
      expect(before.body).to.include({ configured: true, ready: false });

      healthMonitor.init();
      markReady('testnet');
      const after = await request.execute(app).get('/api/qrl-rpc/testnet');
      expect(after.body).to.include({ configured: true, ready: true });
    });

    for (const network of ['nope', 'Mainnet', 'custom']) {
      it(`answers GET for the unknown network ${network} with 404`, async () => {
        const res = await request.execute(app).get(`/api/qrl-rpc/${network}`);

        expect(res).to.have.status(404);
        expect(res.body.error.message).to.equal('Unknown network');
        expect(res.body).not.to.have.property('allowed_methods');
      });
    }

    it('answers POST to a dormant mainnet with 503 and no upstream fetch', async () => {
      CONFIG.RPC_ENDPOINTS = { ...CONFIG.RPC_ENDPOINTS, mainnet: [] };
      // A fresh client address keeps earlier write-limit tests out of this bucket.
      const originalTrustedProxies = [...CONFIG.TRUSTED_PROXY_CIDRS];
      CONFIG.TRUSTED_PROXY_CIDRS = ['loopback'];
      rpcServiceStub.restore();
      const fetchStub = sinon.stub(globalThis, 'fetch').rejects(new Error('unexpected fetch'));
      try {
        for (const [method, params] of [
          ['qrl_blockNumber', []],
          ['qrl_chainId', []],
          ['qrl_sendRawTransaction', ['0x01']],
        ]) {
          const res = await request
            .execute(app)
            .post('/api/qrl-rpc/mainnet')
            .set('X-Forwarded-For', '198.51.100.250')
            .send({ jsonrpc: '2.0', id: 1, method, params });
          expect(res, method).to.have.status(503);
        }
        expect(fetchStub.called).to.equal(false);
        expect(healthMonitor.networks.has('mainnet')).to.equal(false);
      } finally {
        CONFIG.TRUSTED_PROXY_CIDRS = originalTrustedProxies;
        fetchStub.restore();
        rpcServiceStub = sinon.stub(rpcService, 'executeRPC');
      }
    });
  });
});
