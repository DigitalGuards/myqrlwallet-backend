/**
 * Answers produced before corsMiddleware runs (rate limiters, body parser
 * errors) must carry CORS headers for an allowed Origin so a browser page can
 * read them, and must carry none for a disallowed Origin or without Origin.
 */
import * as chai from 'chai';
import { default as chaiHttp, request } from 'chai-http';
import sinon from 'sinon';
import { app } from '../../src/app.js';
import { CONFIG } from '../../src/config/index.js';
import { rpcService } from '../../src/services/rpc.service.js';
import { RPC_LARGE_BODY_LIMIT_BYTES } from '../../src/middleware/rpc-body.js';

chai.use(chaiHttp);
const { expect } = chai;

const ALLOWED = 'https://cors-early.example';
const DISALLOWED = 'https://evil.example';
const PATH = '/api/qrl-rpc/dev';

describe('RPC early answers and CORS', () => {
  let stub;
  let saved;
  let ipCounter = 0;
  // Invariant: this file owns the 203.0.113.x documentation range in its
  // process and every case uses a fresh address, so rate-limit buckets never
  // carry over between cases.
  const nextIp = () => {
    ipCounter += 1;
    if (ipCounter > 254) throw new Error('test address range exhausted');
    return `203.0.113.${ipCounter}`;
  };

  const post = (body, { ip = nextIp(), origin } = {}) => {
    const req = request
      .execute(app)
      .post(PATH)
      .set('X-Forwarded-For', ip)
      .set('Content-Type', 'application/json');
    if (origin) req.set('Origin', origin);
    return req.send(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const blockNumber = { jsonrpc: '2.0', id: 1, method: 'qrl_blockNumber', params: [] };
  const sendRaw = (bytes) => ({
    jsonrpc: '2.0',
    id: 7,
    method: 'qrl_sendRawTransaction',
    params: [`0x${'ab'.repeat(bytes)}`],
  });

  const expectCors = (res) => {
    expect(res.headers['access-control-allow-origin']).to.equal(ALLOWED);
    expect(
      res.headers.vary.split(/,\s*/).filter((v) => v.toLowerCase() === 'origin')
    ).to.have.length(1);
    expect(res.headers['access-control-expose-headers']).to.include('Retry-After');
    expect(res.headers['access-control-expose-headers']).to.include('RateLimit-Reset');
    expect(res.headers['access-control-expose-headers'].split(', ')).to.include('Date');
    expect(Date.parse(res.headers.date)).to.be.a('number').and.not.NaN;
  };
  const expectVaryOrigin = (res) => {
    expect(
      res.headers.vary.split(/,\s*/).filter((v) => v.toLowerCase() === 'origin')
    ).to.have.length(1);
  };
  const countRaw = (res, name) =>
    res.res.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === name).length;
  const expectNoCors = (res) => {
    expectVaryOrigin(res);
    for (const name of Object.keys(res.headers)) {
      expect(name, name).to.not.match(/^access-control-/);
    }
  };

  beforeEach(() => {
    saved = {
      proxies: [...CONFIG.TRUSTED_PROXY_CIDRS],
      origins: [...CONFIG.ALLOWED_ORIGINS],
      general: CONFIG.RPC_RATE_LIMIT_PER_MINUTE,
      large: CONFIG.RPC_LARGE_BODY_RATE_LIMIT_PER_MINUTE,
    };
    CONFIG.TRUSTED_PROXY_CIDRS = ['loopback'];
    CONFIG.ALLOWED_ORIGINS.push(ALLOWED);
    CONFIG.RPC_RATE_LIMIT_PER_MINUTE = 1000;
    CONFIG.RPC_LARGE_BODY_RATE_LIMIT_PER_MINUTE = 1000;
    stub = sinon.stub(rpcService, 'executeRPC').resolves({ jsonrpc: '2.0', id: 1, result: '0x1' });
  });

  afterEach(() => {
    CONFIG.TRUSTED_PROXY_CIDRS = saved.proxies;
    CONFIG.ALLOWED_ORIGINS.splice(0, CONFIG.ALLOWED_ORIGINS.length, ...saved.origins);
    CONFIG.RPC_RATE_LIMIT_PER_MINUTE = saved.general;
    CONFIG.RPC_LARGE_BODY_RATE_LIMIT_PER_MINUTE = saved.large;
    stub.restore();
  });

  it('a general-limiter 429 is readable from an allowed origin', async () => {
    CONFIG.RPC_RATE_LIMIT_PER_MINUTE = 1;
    const ip = nextIp();
    expect(await post(blockNumber, { ip, origin: ALLOWED })).to.have.status(200);
    const res = await post(blockNumber, { ip, origin: ALLOWED });
    expect(res).to.have.status(429);
    expectCors(res);
    expect(res.headers['retry-after']).to.match(/^\d+$/);
    expect(res.body.error.code).to.equal(-32005);
  });

  it('a large-body 429 is readable from an allowed origin', async () => {
    CONFIG.RPC_LARGE_BODY_RATE_LIMIT_PER_MINUTE = 1;
    const ip = nextIp();
    expect(await post(sendRaw(60_000), { ip, origin: ALLOWED })).to.have.status(200);
    const res = await post(sendRaw(60_000), { ip, origin: ALLOWED });
    expect(res).to.have.status(429);
    expectCors(res);
    expect(res.headers['retry-after']).to.match(/^\d+$/);
  });

  it('a 413 for an oversized body is readable from an allowed origin', async () => {
    const res = await post(sendRaw(RPC_LARGE_BODY_LIMIT_BYTES), { origin: ALLOWED });
    expect(res).to.have.status(413);
    expectCors(res);
  });

  it('a 400 for malformed JSON is readable from an allowed origin', async () => {
    const res = await post('{not json', { origin: ALLOWED });
    expect(res).to.have.status(400);
    expectCors(res);
  });

  it('a disallowed origin gets no CORS header on any early answer and is still counted', async () => {
    CONFIG.RPC_RATE_LIMIT_PER_MINUTE = 2;
    const ip = nextIp();
    const first = await post(blockNumber, { ip, origin: DISALLOWED });
    expect(first).to.have.status(403);
    expectNoCors(first);
    const second = await post(blockNumber, { ip, origin: DISALLOWED });
    expect(second).to.have.status(403);
    const limited = await post(blockNumber, { ip, origin: DISALLOWED });
    expect(limited).to.have.status(429);
    expectNoCors(limited);

    const malformed = await post('{not json', { origin: DISALLOWED });
    expect(malformed).to.have.status(400);
    expectNoCors(malformed);
    const big = await post(sendRaw(RPC_LARGE_BODY_LIMIT_BYTES), { origin: DISALLOWED });
    expect(big).to.have.status(413);
    expectNoCors(big);
  });

  for (const [label, origin, reflected] of [
    ['an extension origin', 'chrome-extension://abc', 'chrome-extension://abc'],
    ['the desktop origin in another letter case', 'APP://WALLET', 'APP://WALLET'],
    ['an empty Origin header', '', undefined],
  ]) {
    it(`a 429 for ${label} reflects ${reflected ?? 'nothing'}`, async () => {
      CONFIG.RPC_RATE_LIMIT_PER_MINUTE = 1;
      const ip = nextIp();
      const send = () =>
        request
          .execute(app)
          .post(PATH)
          .set('X-Forwarded-For', ip)
          .set('Origin', origin)
          .set('Content-Type', 'application/json')
          .send(JSON.stringify(blockNumber));
      expect(await send()).to.have.status(200);
      const res = await send();
      expect(res).to.have.status(429);
      expect(res.headers['access-control-allow-origin']).to.equal(reflected);
      expectVaryOrigin(res);
      if (reflected === undefined) {
        expect(res.headers['access-control-expose-headers']).to.equal(undefined);
      } else {
        expect(res.headers['access-control-expose-headers']).to.include('Retry-After');
      }
    });
  }

  it('a request without Origin gets no CORS header', async () => {
    CONFIG.RPC_RATE_LIMIT_PER_MINUTE = 1;
    const ip = nextIp();
    const ok = await post(blockNumber, { ip });
    expect(ok).to.have.status(200);
    expectNoCors(ok);
    const limited = await post(blockNumber, { ip });
    expect(limited).to.have.status(429);
    expectNoCors(limited);
  });

  it('a normal 200 carries exactly one Allow-Origin and one Origin in Vary', async () => {
    const res = await post(blockNumber, { origin: ALLOWED });
    expect(res).to.have.status(200);
    expect(res.headers['access-control-allow-origin']).to.equal(ALLOWED);
    expect(countRaw(res, 'access-control-allow-origin')).to.equal(1);
    expect(countRaw(res, 'access-control-expose-headers')).to.equal(1);
    expectCors(res);
  });

  it('answers an allowed preflight with 204 and a max age, uncounted by the limiter', async () => {
    CONFIG.RPC_RATE_LIMIT_PER_MINUTE = 1;
    const ip = nextIp();
    for (let i = 0; i < 3; i += 1) {
      const res = await request
        .execute(app)
        .options(PATH)
        .set('X-Forwarded-For', ip)
        .set('Origin', ALLOWED)
        .set('Access-Control-Request-Method', 'POST');
      expect(res).to.have.status(204);
      expect(res.headers['access-control-allow-origin']).to.equal(ALLOWED);
      expect(res.headers['access-control-max-age']).to.equal('600');
    }
    expect(await post(blockNumber, { ip, origin: ALLOWED })).to.have.status(200);
  });

  it('refuses a disallowed preflight without CORS headers', async () => {
    const res = await request
      .execute(app)
      .options(PATH)
      .set('X-Forwarded-For', nextIp())
      .set('Origin', DISALLOWED)
      .set('Access-Control-Request-Method', 'POST');
    expect(res).to.have.status(403);
    expectNoCors(res);
  });
});
