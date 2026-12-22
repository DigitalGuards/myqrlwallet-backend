import * as chai from 'chai';
import { spawnSync } from 'node:child_process';
import {
  assertMainnetSeparation,
  parseDormantEndpointList,
  parseHistoryOrigin,
  parseIpfsGateways,
  parseRpcIdentity,
  parseSuggestedTipCap,
  resolveListenHost,
  rpcEndpointKey,
  pinnedTestnetIdentityProblem,
  pinnedTestnetOverlapProblem,
  testnet512IdentityProblem,
} from '../src/config/index.js';
import { normalizeClientIpForLimits } from '../src/utils/client-ip.js';

const { expect } = chai;

describe('IPFS gateway configuration', () => {
  it('defaults to the ordered public gateway list', () => {
    expect(parseIpfsGateways(undefined, undefined)).to.deep.equal([
      'https://ipfs.filebase.io/ipfs/',
      'https://gateway.pinata.cloud/ipfs/',
    ]);
  });

  it('trims, normalizes, and deduplicates an ordered list ahead of the legacy value', () => {
    expect(
      parseIpfsGateways(
        ' https://first.example/ipfs, https://second.example/ipfs///, https://first.example/ipfs/ ',
        'invalid legacy value'
      )
    ).to.deep.equal(['https://first.example/ipfs/', 'https://second.example/ipfs/']);
  });

  it('preserves a single legacy HTTPS gateway when the list is absent', () => {
    expect(parseIpfsGateways(undefined, ' https://legacy.example/ipfs ')).to.deep.equal([
      'https://legacy.example/ipfs/',
    ]);
  });

  it('accepts a DNS hostname with a normalized IPFS base path and valid port', () => {
    expect(parseIpfsGateways('HTTPS://GATEWAY.EXAMPLE:443/a/../ipfs///', undefined)).to.deep.equal([
      'https://gateway.example/ipfs/',
    ]);
    expect(parseIpfsGateways('https://gateway.example:8443/ipfs', undefined)).to.deep.equal([
      'https://gateway.example:8443/ipfs/',
    ]);
  });

  const loopbackV4 = [127, 0, 0, 1].join('.');
  const invalidGateways = [
    ...[
      { label: 'IPv4 loopback', host: loopbackV4 },
      { label: 'IPv4 link-local', host: [169, 254, 169, 254].join('.') },
      { label: 'IPv4 documentation address', host: [192, 0, 2, 1].join('.') },
      { label: 'short IPv4', host: [127, 1].join('.') },
      { label: 'decimal IPv4', host: String(0x7f000001) },
      { label: 'hexadecimal IPv4', host: `0x${(0x7f000001).toString(16)}` },
      { label: 'octal IPv4', host: [127, 0, 0, 1].map((part) => `0${part.toString(8)}`).join('.') },
      { label: 'encoded IPv4', host: loopbackV4.replaceAll('.', '%2e') },
      { label: 'IPv4 with a trailing dot', host: `${loopbackV4}.` },
      { label: 'IPv6 loopback', host: `[${['', '', '1'].join(':')}]` },
      { label: 'IPv6 link-local', host: `[${['fe80', '', '1'].join(':')}]` },
      { label: 'IPv6 documentation address', host: `[${['2001', 'db8', '', '1'].join(':')}]` },
      { label: 'IPv6 mapped IPv4', host: `[${['', '', 'ffff', loopbackV4].join(':')}]` },
    ].map(({ label, host }) => ({ label, value: `https://${host}/ipfs/` })),
    { label: 'port zero', value: 'https://gateway.example:0/ipfs/' },
    { label: 'zero-padded port zero', value: 'https://gateway.example:000/ipfs/' },
    { label: 'empty userinfo', value: 'https://@gateway.example/ipfs/' },
    ...[
      '',
      '/',
      '/a/../../',
      '/%2e%2e/',
      '/ipfs/../',
      '/ipfs/%2e%2e/',
      '/x',
      '/api/ipfs/',
      '/ipfs/child/',
      '/IPFS/',
      '/%69pfs/',
      '/ipfs%2f',
    ].map((path) => ({
      label: `base path ${JSON.stringify(path)}`,
      value: `https://gateway.example${path}`,
    })),
  ];

  for (const { label, value } of invalidGateways) {
    it(`rejects ${label} through both configuration variables`, () => {
      expect(() => parseIpfsGateways(value, undefined)).to.throw('IPFS_GATEWAYS entry 1');
      expect(() => parseIpfsGateways(undefined, value)).to.throw('IPFS_GATEWAY entry 1');
    });

    it(`fails startup for ${label} with a sanitized configuration error`, () => {
      const child = importConfig({ IPFS_GATEWAYS: value });
      expect(child.status, child.stderr).to.equal(1);
      expect(child.stderr).to.include('Invalid IPFS gateway configuration: IPFS_GATEWAYS');
      expect(child.stderr).not.to.include(value);
    });
  }

  it('rejects malformed, blank, unsafe, and non-string entries without disclosing their values', () => {
    for (const value of [
      '',
      ' ',
      'https://valid.example/ipfs,',
      ',https://valid.example/ipfs',
      'https://valid.example/ipfs,,https://other.example/ipfs',
      'http://gateway.example/ipfs',
      '//gateway.example/ipfs',
      '/ipfs/',
      'gateway.example/ipfs',
      'https:gateway.example/ipfs',
      'https:///gateway.example/ipfs',
      'https://gateway.example/white space',
      'https://gateway.example/line\nbreak',
      'https://gateway.example\\ipfs',
      'https://gateway.example:invalid/ipfs',
      'https://secret-user:secret-password@gateway.example/ipfs',
      'https://gateway.example/ipfs?token=secret-token',
      'https://gateway.example/ipfs#secret-fragment',
      'https://gateway.example/ipfs?',
      null,
      42,
      ['https://gateway.example/ipfs'],
    ]) {
      expect(() => parseIpfsGateways(value, 'https://legacy.example/ipfs')).to.throw(
        'IPFS_GATEWAYS'
      );
    }
    expect(() => parseIpfsGateways(undefined, 'http://legacy.example/ipfs')).to.throw(
      'IPFS_GATEWAY entry 1'
    );
    expect(() =>
      parseIpfsGateways(undefined, 'https://first.example,https://second.example')
    ).to.throw('IPFS_GATEWAY entry 1');
  });

  function importConfig(env, expression = 'CONFIG.IPFS_GATEWAYS') {
    return spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        `import { CONFIG } from './src/config/index.ts'; console.log(JSON.stringify(${expression}));`,
      ],
      { encoding: 'utf8', timeout: 5000, env: { ...process.env, ...env } }
    );
  }

  for (const { label, reserve, cooldown, expected } of [
    { label: 'defaults', reserve: undefined, cooldown: undefined, expected: [1000, 900_000] },
    {
      label: 'configured values',
      reserve: '2000',
      cooldown: '1800000',
      expected: [2000, 1_800_000],
    },
    { label: 'minimum values', reserve: '1', cooldown: '1', expected: [250, 900_000] },
    ...['0', '-1', 'invalid'].map((value) => ({
      label: `invalid value ${value}`,
      reserve: value,
      cooldown: value,
      expected: [1000, 900_000],
    })),
  ]) {
    it(`loads bounded fallback and cooldown settings with ${label}`, () => {
      const child = importConfig(
        {
          IPFS_FALLBACK_RESERVE_MS: reserve,
          IPFS_MAX_COOLDOWN_MS: cooldown,
        },
        '[CONFIG.IPFS_FALLBACK_RESERVE_MS, CONFIG.IPFS_MAX_COOLDOWN_MS]'
      );
      expect(child.status, child.stderr).to.equal(0);
      expect(JSON.parse(child.stdout.trim())).to.deep.equal(expected);
    });
  }

  for (const { label, minCids, windowMs, expected } of [
    { label: 'defaults', minCids: undefined, windowMs: undefined, expected: [3, 60_000] },
    { label: 'configured values', minCids: '5', windowMs: '120000', expected: [5, 120_000] },
    { label: 'minimum CID count', minCids: '1', windowMs: '1000', expected: [3, 1000] },
    ...['0', '-1', 'invalid'].map((value) => ({
      label: `invalid value ${value}`,
      minCids: value,
      windowMs: value,
      expected: [3, 60_000],
    })),
  ]) {
    it(`loads server error tracking settings with ${label}`, () => {
      const child = importConfig(
        {
          IPFS_SERVER_ERROR_MIN_CIDS: minCids,
          IPFS_SERVER_ERROR_WINDOW_MS: windowMs,
        },
        '[CONFIG.IPFS_SERVER_ERROR_MIN_CIDS, CONFIG.IPFS_SERVER_ERROR_WINDOW_MS]'
      );
      expect(child.status, child.stderr).to.equal(0);
      expect(JSON.parse(child.stdout.trim())).to.deep.equal(expected);
    });
  }

  it('loads the list from the environment ahead of the legacy single gateway', () => {
    const child = importConfig({
      IPFS_GATEWAYS: ' https://first.example/ipfs, https://second.example/ipfs ',
      IPFS_GATEWAY: 'https://legacy.example/ipfs',
    });
    expect(child.status, child.stderr).to.equal(0);
    expect(JSON.parse(child.stdout.trim())).to.deep.equal([
      'https://first.example/ipfs/',
      'https://second.example/ipfs/',
    ]);
  });

  it('loads the legacy single gateway from the environment', () => {
    const child = importConfig({
      IPFS_GATEWAYS: undefined,
      IPFS_GATEWAY: 'https://legacy.example/ipfs',
    });
    expect(child.status, child.stderr).to.equal(0);
    expect(JSON.parse(child.stdout.trim())).to.deep.equal(['https://legacy.example/ipfs/']);
  });

  it('fails startup with a clear sanitized log for an invalid list or legacy value', () => {
    for (const env of [
      { IPFS_GATEWAYS: 'https://valid.example/ipfs,http://invalid.example/private-token' },
      { IPFS_GATEWAYS: undefined, IPFS_GATEWAY: 'http://invalid.example/private-token' },
    ]) {
      const child = importConfig(env);
      expect(child.status).to.equal(1);
      expect(child.stderr).to.include('Invalid IPFS gateway configuration: IPFS_GATEWAY');
      expect(child.stderr).to.include('must be an absolute HTTPS URL');
      expect(child.stderr).not.to.include('private-token');
    }
  });
});

describe('suggested tip cap configuration', () => {
  it('has no cap when unset or blank', () => {
    expect(parseSuggestedTipCap(undefined)).to.equal(null);
    expect(parseSuggestedTipCap('  ')).to.equal(null);
  });

  it('reads a whole number of planck from 1 Gplanck up', () => {
    expect(parseSuggestedTipCap(' 10000000000 ')).to.equal(10_000_000_000n);
    expect(parseSuggestedTipCap('1000000000')).to.equal(1_000_000_000n);
  });

  for (const value of [
    '0',
    '-1',
    '1.5',
    '1e10',
    '0x10',
    '10 gwei',
    '010000000000',
    '10',
    '999999999',
  ]) {
    it(`refuses ${JSON.stringify(value)}`, () => {
      expect(() => parseSuggestedTipCap(value)).to.throw('whole number of planck');
    });
  }
});

describe('server configuration', () => {
  it('leaves RPC identity binding optional only when both pins are absent', () => {
    expect(parseRpcIdentity(undefined, undefined)).to.equal(null);
  });

  it('normalizes complete RPC identity pins without losing chain ID precision', () => {
    const genesis = `0x${'AB'.repeat(32)}`;
    expect(parseRpcIdentity('17', genesis)).to.deep.equal({
      chainId: '0x11',
      genesisHash: genesis.toLowerCase(),
    });
    // The Keccak-512 networks pin a 64-byte genesis hash.
    const wideGenesis = `0x${'Cd'.repeat(64)}`;
    expect(parseRpcIdentity('3151910', wideGenesis)).to.deep.equal({
      chainId: '0x301826',
      genesisHash: wideGenesis.toLowerCase(),
    });
    expect(parseRpcIdentity(((1n << 256n) - 1n).toString(), genesis).chainId).to.equal(
      `0x${'f'.repeat(64)}`
    );
  });

  it('fails closed on partial, blank, malformed or overflowing RPC identity pins', () => {
    const genesis = `0x${'ab'.repeat(32)}`;
    const invalidPairs = [
      [undefined, genesis],
      ['17', undefined],
      ['', ''],
      ['', genesis],
      ['17', ''],
      ['0', genesis],
      ['-1', genesis],
      ['1.5', genesis],
      ['1e3', genesis],
      ['017', genesis],
      ['0x11', genesis],
      ['17junk', genesis],
      [' 17 ', genesis],
      [(1n << 256n).toString(), genesis],
      ['1'.repeat(79), genesis],
      ['17', `0x${'a'.repeat(63)}`],
      ['17', `0x${'a'.repeat(65)}`],
      ['17', `0x${'g'.repeat(64)}`],
      ['17', `${'a'.repeat(64)}`],
      // Only the two hash widths: no range between or beyond them.
      ['17', `0x${'a'.repeat(96)}`],
      ['17', `0x${'a'.repeat(127)}`],
      ['17', `0x${'a'.repeat(129)}`],
      ['17', `0x${'a'.repeat(130)}`],
      ['17', `0x${'a'.repeat(256)}`],
      ['17', `0x${'g'.repeat(128)}`],
      ['17', `${'a'.repeat(128)}`],
    ];
    for (const [chainId, genesisHash] of invalidPairs) {
      expect(() => parseRpcIdentity(chainId, genesisHash)).to.throw(
        'RPC expected identity requires both'
      );
    }
  });

  it('loads each deployment identity from its own canonical network environment pair', () => {
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        "import { CONFIG } from './src/config/index.ts'; console.log(JSON.stringify(CONFIG.RPC_EXPECTED_IDENTITIES));",
      ],
      {
        encoding: 'utf8',
        timeout: 5000,
        env: {
          ...process.env,
          RPC_EXPECTED_CHAIN_ID_DEV: '17',
          RPC_EXPECTED_GENESIS_HASH_DEV: `0x${'ab'.repeat(32)}`,
          RPC_EXPECTED_CHAIN_ID_TESTNET: '19',
          RPC_EXPECTED_GENESIS_HASH_TESTNET: `0x${'cd'.repeat(32)}`,
          RPC_EXPECTED_CHAIN_ID_TESTNET512: '3151910',
          RPC_EXPECTED_GENESIS_HASH_TESTNET512: `0x${'12'.repeat(64)}`,
          RPC_EXPECTED_CHAIN_ID_MAINNET: '23',
          RPC_EXPECTED_GENESIS_HASH_MAINNET: `0x${'ef'.repeat(32)}`,
        },
      }
    );
    expect(child.status).to.equal(0);
    expect(JSON.parse(child.stdout.trim())).to.deep.equal({
      dev: { chainId: '0x11', genesisHash: `0x${'ab'.repeat(32)}` },
      testnet: { chainId: '0x13', genesisHash: `0x${'cd'.repeat(32)}` },
      testnet512: { chainId: '0x301826', genesisHash: `0x${'12'.repeat(64)}` },
      rc1: null,
      mainnet: { chainId: '0x17', genesisHash: `0x${'ef'.repeat(32)}` },
    });
  });

  it('refuses to initialize the application with a partial deployment identity', () => {
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '--eval', "await import('./src/app.ts');"],
      {
        encoding: 'utf8',
        timeout: 5000,
        env: {
          ...process.env,
          RPC_EXPECTED_CHAIN_ID_TESTNET: '17',
          RPC_EXPECTED_GENESIS_HASH_TESTNET: '',
        },
      }
    );
    expect(child.status).to.equal(1);
    expect(child.stderr).to.include('RPC expected identity requires both');
  });

  it('validates history origins and permits explicit disabling', () => {
    expect(parseHistoryOrigin(undefined, 'https://explorer.example')).to.equal(
      'https://explorer.example'
    );
    expect(parseHistoryOrigin('', 'https://explorer.example')).to.equal(null);
    expect(parseHistoryOrigin('https://explorer.example/', null)).to.equal(
      'https://explorer.example'
    );
    expect(parseHistoryOrigin('http://127.0.0.1:8080', null)).to.equal('http://127.0.0.1:8080');
    for (const value of [
      'file:///tmp/history',
      'http://explorer.example',
      'https://user:pass@explorer.example',
      'https://explorer.example/api',
      'https://explorer.example/?network=testnet',
    ]) {
      expect(() => parseHistoryOrigin(value, null)).to.throw();
    }
  });

  it('binds to loopback by default', () => {
    expect(resolveListenHost(undefined)).to.equal('127.0.0.1');
    expect(resolveListenHost('  ')).to.equal('127.0.0.1');
  });

  it('allows an explicit container bind address', () => {
    expect(resolveListenHost('0.0.0.0')).to.equal('0.0.0.0');
  });

  it('groups IPv6 privacy addresses by delegated prefix for admission limits', () => {
    const first = normalizeClientIpForLimits('2001:db8:1234:5601::1');
    const rotated = normalizeClientIpForLimits('2001:db8:1234:56ff::2');
    const otherPrefix = normalizeClientIpForLimits('2001:db8:1234:5701::1');

    expect(first).to.equal(rotated);
    expect(first).not.to.equal(otherPrefix);
    expect(normalizeClientIpForLimits('198.51.100.7')).to.equal('198.51.100.7');
  });
});

describe('Dormant mainnet configuration', () => {
  const TESTNET_GENESIS = `0x${'cd'.repeat(32)}`;
  const MAINNET_GENESIS = `0x${'ef'.repeat(32)}`;
  const testnetPin = { chainId: '0x13', genesisHash: TESTNET_GENESIS };
  const mainnetPin = { chainId: '0x17', genesisHash: MAINNET_GENESIS };
  const none = { dev: null, testnet: null, testnet512: null, rc1: null, mainnet: null };

  // Every RPC endpoint and pin variable is removed from the inherited
  // environment, so each child sees exactly the variables a test names.
  const RPC_VARIABLE =
    /^RPC_(ENDPOINTS?|EXPECTED_CHAIN_ID|EXPECTED_GENESIS_HASH)_(DEV|TESTNET|TESTNET512|RC1|MAINNET)$/;

  function rpcEnv(env) {
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !RPC_VARIABLE.test(key))
    );
    return { ...inherited, ...env };
  }

  function loadEndpoints(env) {
    return spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        "import { CONFIG } from './src/config/index.ts'; console.log(JSON.stringify(CONFIG.RPC_ENDPOINTS));",
      ],
      { encoding: 'utf8', timeout: 5000, env: rpcEnv(env) }
    );
  }

  function startApp(env) {
    return spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '--eval', "await import('./src/app.ts');"],
      { encoding: 'utf8', timeout: 5000, env: rpcEnv(env) }
    );
  }

  const mainnetPinEnv = {
    RPC_EXPECTED_CHAIN_ID_MAINNET: '23',
    RPC_EXPECTED_GENESIS_HASH_MAINNET: MAINNET_GENESIS,
  };

  describe('parseDormantEndpointList', () => {
    it('returns an empty list when both variables are unset', () => {
      expect(parseDormantEndpointList(undefined, undefined)).to.deep.equal([]);
    });

    it('treats a blank list or legacy value as disabled', () => {
      for (const [list, single] of [
        ['', undefined],
        ['   ', undefined],
        [' , ,, ', undefined],
        [undefined, ''],
        [undefined, '  '],
        ['', 'http://mainnet.example:8545'],
        [' , ', 'http://mainnet.example:8545'],
      ]) {
        expect(
          parseDormantEndpointList(list, single),
          JSON.stringify([list, single])
        ).to.deep.equal([]);
      }
    });

    it('prefers the ordered list and trims each entry', () => {
      expect(
        parseDormantEndpointList(
          ' http://a.example:8545 ,, http://b.example:8545 ',
          'http://legacy.example:8545'
        )
      ).to.deep.equal(['http://a.example:8545', 'http://b.example:8545']);
      expect(parseDormantEndpointList(undefined, ' http://legacy.example:8545 ')).to.deep.equal([
        'http://legacy.example:8545',
      ]);
    });
  });

  describe('rpcEndpointKey', () => {
    it('compares spellings of one upstream as equal', () => {
      const key = rpcEndpointKey('http://node.example:8545');
      for (const spelling of [
        'http://node.example:8545/',
        ' HTTP://NODE.EXAMPLE:8545// ',
        'http://user:secret@node.example:8545',
        'http://node.example:8545/?key=1#frag',
      ]) {
        expect(rpcEndpointKey(spelling), spelling).to.equal(key);
      }
      expect(rpcEndpointKey('https://node.example')).to.equal(
        rpcEndpointKey('https://node.example:443/')
      );
    });

    it('maps every loopback spelling to one host', () => {
      const key = rpcEndpointKey('http://localhost:8545');
      for (const spelling of [
        'http://127.0.0.1:8545',
        'http://127.1.2.3:8545/',
        'http://[::1]:8545',
        'http://0.0.0.0:8545',
        'http://LOCALHOST:8545',
        'http://localhost.:8545',
        'http://[::ffff:127.0.0.1]:8545',
      ]) {
        expect(rpcEndpointKey(spelling), spelling).to.equal(key);
      }
    });

    it('keeps distinct ports, hosts and paths apart', () => {
      const key = rpcEndpointKey('http://localhost:8545');
      for (const other of [
        'http://localhost:8546',
        'http://node.example:8545',
        'http://localhost:8545/mainnet',
      ]) {
        expect(rpcEndpointKey(other), other).not.to.equal(key);
      }
    });
  });

  describe('assertMainnetSeparation', () => {
    const endpoints = (
      mainnet,
      testnet = ['http://testnet.example:8545'],
      dev = [],
      testnet512 = [],
      rc1 = []
    ) => ({
      dev,
      testnet,
      testnet512,
      rc1,
      mainnet,
    });

    it('accepts a dormant mainnet with or without pins', () => {
      expect(() => assertMainnetSeparation(endpoints([]), none)).not.to.throw();
      expect(() =>
        assertMainnetSeparation(endpoints([]), {
          ...none,
          testnet: testnetPin,
          mainnet: mainnetPin,
        })
      ).not.to.throw();
    });

    it('accepts pinned mainnet endpoints that differ from testnet and dev', () => {
      expect(() =>
        assertMainnetSeparation(
          endpoints(['http://mainnet.example:8545', 'http://mainnet-b.example:8545'], undefined, [
            'http://localhost:8545',
          ]),
          { ...none, testnet: testnetPin, mainnet: mainnetPin }
        )
      ).not.to.throw();
    });

    it('refuses mainnet endpoints without both mainnet pins', () => {
      expect(() =>
        assertMainnetSeparation(endpoints(['http://mainnet.example:8545']), {
          ...none,
          testnet: testnetPin,
        })
      ).to.throw(
        'Mainnet RPC endpoints require RPC_EXPECTED_CHAIN_ID_MAINNET and RPC_EXPECTED_GENESIS_HASH_MAINNET'
      );
    });

    it('refuses a mainnet endpoint that matches a testnet or dev endpoint', () => {
      const cases = [
        { mainnet: ['http://testnet.example:8545'], dev: [] },
        { mainnet: ['http://mainnet.example:8545', 'HTTP://TESTNET.example:8545/'], dev: [] },
        { mainnet: ['http://127.0.0.1:8545'], dev: ['http://localhost:8545'] },
      ];
      for (const { mainnet, dev } of cases) {
        expect(
          () =>
            assertMainnetSeparation(endpoints(mainnet, undefined, dev), {
              ...none,
              mainnet: mainnetPin,
            }),
          JSON.stringify(mainnet)
        ).to.throw('must differ from every testnet and dev RPC endpoint');
      }
    });

    it('names the list position and never the endpoint URL', () => {
      const secret = 'hunter2-credential';
      try {
        assertMainnetSeparation(
          endpoints(
            ['http://mainnet.example:8545', `http://ops:${secret}@testnet.example:8545`],
            [`http://ops:${secret}@testnet.example:8545`]
          ),
          { ...none, mainnet: mainnetPin }
        );
        expect.fail('Expected the overlap to be refused');
      } catch (error) {
        expect(error.message).to.equal(
          'Mainnet RPC endpoint 2 must differ from every testnet and dev RPC endpoint'
        );
        expect(error.message).not.to.include(secret);
      }
    });

    it('refuses a mainnet chain ID or genesis hash equal to the testnet pin', () => {
      for (const pin of [
        { chainId: testnetPin.chainId, genesisHash: MAINNET_GENESIS },
        { chainId: mainnetPin.chainId, genesisHash: TESTNET_GENESIS },
        { ...testnetPin },
      ]) {
        expect(
          () =>
            assertMainnetSeparation(endpoints([]), { ...none, testnet: testnetPin, mainnet: pin }),
          JSON.stringify(pin)
        ).to.throw('Mainnet chain ID and genesis hash pins must both differ from the testnet pins');
      }
    });

    it('keeps mainnet apart from the testnet512 endpoints and pins too', () => {
      const testnet512Pin = { chainId: '0x301826', genesisHash: `0x${'12'.repeat(64)}` };
      expect(() =>
        assertMainnetSeparation(
          endpoints(['http://wide.example:8545'], undefined, [], ['HTTP://Wide.example:8545/']),
          { ...none, mainnet: mainnetPin, testnet512: testnet512Pin }
        )
      ).to.throw('Mainnet RPC endpoint 1 must differ from every testnet and dev RPC endpoint');
      for (const pin of [
        { chainId: testnet512Pin.chainId, genesisHash: MAINNET_GENESIS },
        { chainId: mainnetPin.chainId, genesisHash: testnet512Pin.genesisHash },
      ]) {
        expect(
          () =>
            assertMainnetSeparation(endpoints([]), {
              ...none,
              testnet: testnetPin,
              testnet512: testnet512Pin,
              mainnet: pin,
            }),
          JSON.stringify(pin)
        ).to.throw('Mainnet chain ID and genesis hash pins must both differ from the testnet pins');
      }
      expect(() =>
        assertMainnetSeparation(
          endpoints(['http://mainnet.example:8545'], undefined, [], ['http://wide.example:8545']),
          { ...none, testnet: testnetPin, testnet512: testnet512Pin, mainnet: mainnetPin }
        )
      ).not.to.throw();
    });
  });

  describe('testnet512IdentityProblem', () => {
    const testnet512Pin = { chainId: '0x301826', genesisHash: `0x${'12'.repeat(64)}` };
    const endpoints = (testnet512, rc1 = []) => ({
      dev: [],
      testnet: ['http://testnet.example:8545'],
      testnet512,
      rc1,
      mainnet: [],
    });

    it('accepts a dormant testnet512 with or without pins', () => {
      expect(testnet512IdentityProblem(endpoints([]), none)).to.equal(null);
      expect(
        testnet512IdentityProblem(endpoints([]), { ...none, testnet512: testnet512Pin })
      ).to.equal(null);
    });

    it('requires both pins for testnet512 endpoints', () => {
      expect(
        testnet512IdentityProblem(endpoints(['http://wide.example:8545']), {
          ...none,
          testnet: testnetPin,
        })
      ).to.include(
        'Testnet512 RPC endpoints require RPC_EXPECTED_CHAIN_ID_TESTNET512 and RPC_EXPECTED_GENESIS_HASH_TESTNET512'
      );
      expect(
        testnet512IdentityProblem(endpoints(['http://wide.example:8545']), {
          ...none,
          testnet512: testnet512Pin,
        })
      ).to.equal(null);
    });

    it('lets both testnet routes share one node and one identity', () => {
      // The cleanup when the previous test network is removed points both
      // routes at the same node for a while.
      expect(
        testnet512IdentityProblem(
          {
            ...endpoints(['http://wide.example:8545']),
            testnet: ['http://wide.example:8545'],
          },
          { ...none, testnet: testnet512Pin, testnet512: testnet512Pin }
        )
      ).to.equal(null);
    });
  });

  describe('pinnedTestnetIdentityProblem for rc1', () => {
    const rc1Pin = { chainId: '0x7e7e', genesisHash: `0x${'88'.repeat(64)}` };
    const endpoints = (rc1) => ({
      dev: [],
      testnet: ['http://testnet.example:8545'],
      testnet512: ['http://wide.example:8545'],
      rc1,
      mainnet: [],
    });

    it('accepts a dormant rc1 with or without pins', () => {
      expect(pinnedTestnetIdentityProblem('rc1', endpoints([]), none)).to.equal(null);
      expect(pinnedTestnetIdentityProblem('rc1', endpoints([]), { ...none, rc1: rc1Pin })).to.equal(
        null
      );
    });

    it('requires both rc1 pins for rc1 endpoints, whatever the other routes carry', () => {
      const testnet512Pin = { chainId: '0x301826', genesisHash: `0x${'12'.repeat(64)}` };
      expect(
        pinnedTestnetIdentityProblem('rc1', endpoints(['http://rc1.example:8545']), {
          ...none,
          testnet512: testnet512Pin,
        })
      ).to.equal(
        'RC1 RPC endpoints require RPC_EXPECTED_CHAIN_ID_RC1 and RPC_EXPECTED_GENESIS_HASH_RC1; leave the rc1 endpoint variables unset or blank to keep it dormant'
      );
      expect(
        pinnedTestnetIdentityProblem('rc1', endpoints(['http://rc1.example:8545']), {
          ...none,
          rc1: rc1Pin,
        })
      ).to.equal(null);
    });

    it('refuses rc1 pins that repeat the testnet512 chain ID or genesis hash', () => {
      const testnet512Pin = { chainId: '0x301826', genesisHash: `0x${'12'.repeat(64)}` };
      const rc1Endpoints = endpoints(['http://rc1.example:8545']);
      for (const pin of [
        { ...testnet512Pin },
        { chainId: testnet512Pin.chainId, genesisHash: rc1Pin.genesisHash },
        { chainId: rc1Pin.chainId, genesisHash: testnet512Pin.genesisHash },
      ]) {
        expect(
          pinnedTestnetOverlapProblem('rc1', rc1Endpoints, {
            ...none,
            testnet512: testnet512Pin,
            rc1: pin,
          }),
          JSON.stringify(pin)
        ).to.equal('RC1 chain ID and genesis hash pins must both differ from the testnet512 pins');
        // The earlier route keeps serving.
        expect(
          pinnedTestnetOverlapProblem('testnet512', rc1Endpoints, {
            ...none,
            testnet512: testnet512Pin,
            rc1: pin,
          })
        ).to.equal(null);
      }
      expect(
        pinnedTestnetOverlapProblem('rc1', rc1Endpoints, {
          ...none,
          testnet512: testnet512Pin,
          rc1: rc1Pin,
        })
      ).to.equal(null);
      // A dormant rc1 has nothing to refuse, and the plain testnet route may
      // share its chain during a cleanup.
      expect(
        pinnedTestnetOverlapProblem('rc1', endpoints([]), {
          ...none,
          testnet512: testnet512Pin,
          rc1: testnet512Pin,
        })
      ).to.equal(null);
      expect(
        pinnedTestnetOverlapProblem('rc1', rc1Endpoints, { ...none, testnet: rc1Pin, rc1: rc1Pin })
      ).to.equal(null);
    });

    it('keeps mainnet apart from the rc1 endpoints and pins too', () => {
      const mainnetSeparation = (rc1Endpoints, identities) =>
        assertMainnetSeparation(
          {
            ...endpoints(rc1Endpoints),
            testnet512: [],
            mainnet: ['http://mainnet.example:8545'],
          },
          identities
        );
      expect(() =>
        mainnetSeparation(['HTTP://Mainnet.example:8545/'], {
          ...none,
          rc1: rc1Pin,
          mainnet: mainnetPin,
        })
      ).to.throw('Mainnet RPC endpoint 1 must differ from every testnet and dev RPC endpoint');
      for (const pin of [
        { chainId: rc1Pin.chainId, genesisHash: MAINNET_GENESIS },
        { chainId: mainnetPin.chainId, genesisHash: rc1Pin.genesisHash },
      ]) {
        expect(
          () =>
            mainnetSeparation(['http://rc1.example:8545'], { ...none, rc1: rc1Pin, mainnet: pin }),
          JSON.stringify(pin)
        ).to.throw('Mainnet chain ID and genesis hash pins must both differ from the testnet pins');
      }
      expect(() =>
        mainnetSeparation(['http://rc1.example:8545'], {
          ...none,
          rc1: rc1Pin,
          mainnet: mainnetPin,
        })
      ).not.to.throw();
    });
  });

  describe('process configuration', () => {
    it('leaves mainnet, testnet512 and dev empty and keeps the testnet default when nothing is set', () => {
      const child = loadEndpoints({});
      expect(child.status, child.stderr).to.equal(0);
      expect(JSON.parse(child.stdout.trim())).to.deep.equal({
        dev: [],
        testnet: ['http://localhost:8545'],
        testnet512: [],
        rc1: [],
        mainnet: [],
      });
    });

    const testnet512PinEnv = {
      RPC_EXPECTED_CHAIN_ID_TESTNET512: '3151910',
      RPC_EXPECTED_GENESIS_HASH_TESTNET512: `0x${'12'.repeat(64)}`,
    };

    it('serves pinned testnet512 endpoints next to an unchanged testnet', () => {
      const child = loadEndpoints({
        ...testnet512PinEnv,
        RPC_ENDPOINTS_TESTNET512: ' http://wide.example:8545 , http://wide-b.example:8545 ',
        RPC_ENDPOINTS_TESTNET: 'http://testnet.example:8545',
        RPC_EXPECTED_CHAIN_ID_TESTNET: '3151909',
        RPC_EXPECTED_GENESIS_HASH_TESTNET: TESTNET_GENESIS,
      });
      expect(child.status, child.stderr).to.equal(0);
      expect(child.stderr).not.to.include('Testnet512 stays dormant');
      expect(JSON.parse(child.stdout.trim())).to.deep.equal({
        dev: [],
        testnet: ['http://testnet.example:8545'],
        testnet512: ['http://wide.example:8545', 'http://wide-b.example:8545'],
        rc1: [],
        mainnet: [],
      });
    });

    it('keeps testnet512 dormant and the rest running without both pins', () => {
      for (const env of [
        { RPC_ENDPOINTS_TESTNET512: 'http://wide.example:8545' },
        { RPC_ENDPOINT_TESTNET512: 'http://wide.example:8545' },
      ]) {
        const child = loadEndpoints(env);
        expect(child.status, child.stderr).to.equal(0);
        expect(child.stderr).to.include(
          'Testnet512 stays dormant: Testnet512 RPC endpoints require RPC_EXPECTED_CHAIN_ID_TESTNET512'
        );
        const parsed = JSON.parse(child.stdout.trim());
        expect(parsed.testnet512).to.deep.equal([]);
        expect(parsed.testnet).to.deep.equal(['http://localhost:8545']);
      }
    });

    it('treats explicitly blank testnet512 variables as disabled', () => {
      for (const env of [
        { RPC_ENDPOINTS_TESTNET512: '', ...testnet512PinEnv },
        { RPC_ENDPOINTS_TESTNET512: ' , ', RPC_ENDPOINT_TESTNET512: 'http://wide.example:8545' },
      ]) {
        const child = loadEndpoints(env);
        expect(child.status, `${JSON.stringify(env)} ${child.stderr}`).to.equal(0);
        expect(JSON.parse(child.stdout.trim()).testnet512).to.deep.equal([]);
      }
    });

    it('refuses to initialize the application with a partial testnet512 pin', () => {
      const child = startApp({
        RPC_ENDPOINTS_TESTNET512: 'http://wide.example:8545',
        RPC_EXPECTED_CHAIN_ID_TESTNET512: '3151910',
      });
      expect(child.status, child.stderr).to.equal(1);
      expect(child.stderr).to.include('RPC expected identity requires both');
    });

    const rc1PinEnv = {
      RPC_EXPECTED_CHAIN_ID_RC1: '32382',
      RPC_EXPECTED_GENESIS_HASH_RC1: `0x${'88'.repeat(64)}`,
    };

    it('serves pinned rc1 endpoints next to testnet and testnet512', () => {
      const child = loadEndpoints({
        ...testnet512PinEnv,
        ...rc1PinEnv,
        RPC_ENDPOINTS_TESTNET512: 'http://wide.example:8545',
        RPC_ENDPOINTS_RC1: ' http://rc1.example:8545 , https://rc1-b.example:8545 ',
      });
      expect(child.status, child.stderr).to.equal(0);
      expect(child.stderr).not.to.include('stays dormant');
      expect(JSON.parse(child.stdout.trim())).to.deep.equal({
        dev: [],
        testnet: ['http://localhost:8545'],
        testnet512: ['http://wide.example:8545'],
        rc1: ['http://rc1.example:8545', 'https://rc1-b.example:8545'],
        mainnet: [],
      });
    });

    it('keeps rc1 dormant and the rest running without both rc1 pins', () => {
      for (const env of [
        { RPC_ENDPOINTS_RC1: 'http://rc1.example:8545' },
        { RPC_ENDPOINT_RC1: 'http://rc1.example:8545', ...testnet512PinEnv },
      ]) {
        const child = loadEndpoints(env);
        expect(child.status, child.stderr).to.equal(0);
        expect(child.stderr).to.include(
          'RC1 stays dormant: RC1 RPC endpoints require RPC_EXPECTED_CHAIN_ID_RC1'
        );
        const parsed = JSON.parse(child.stdout.trim());
        expect(parsed.rc1).to.deep.equal([]);
        expect(parsed.testnet).to.deep.equal(['http://localhost:8545']);
      }
    });

    it('keeps rc1 dormant and testnet512 serving when rc1 repeats the testnet512 pins', () => {
      const child = loadEndpoints({
        ...testnet512PinEnv,
        RPC_ENDPOINTS_TESTNET512: 'http://wide.example:8545',
        RPC_ENDPOINTS_RC1: 'http://wide.example:8545',
        RPC_EXPECTED_CHAIN_ID_RC1: testnet512PinEnv.RPC_EXPECTED_CHAIN_ID_TESTNET512,
        RPC_EXPECTED_GENESIS_HASH_RC1: testnet512PinEnv.RPC_EXPECTED_GENESIS_HASH_TESTNET512,
      });
      expect(child.status, child.stderr).to.equal(0);
      expect(child.stderr).to.include(
        'RC1 stays dormant: RC1 chain ID and genesis hash pins must both differ from the testnet512 pins'
      );
      const parsed = JSON.parse(child.stdout.trim());
      expect(parsed.rc1).to.deep.equal([]);
      expect(parsed.testnet512).to.deep.equal(['http://wide.example:8545']);
    });

    it('refuses to initialize the application with a partial rc1 pin', () => {
      const child = startApp({
        RPC_ENDPOINTS_RC1: 'http://rc1.example:8545',
        RPC_EXPECTED_CHAIN_ID_RC1: '32382',
      });
      expect(child.status, child.stderr).to.equal(1);
      expect(child.stderr).to.include('RPC expected identity requires both');
    });

    it('treats explicitly blank mainnet and dev variables as disabled', () => {
      for (const env of [
        { RPC_ENDPOINTS_MAINNET: '', RPC_ENDPOINTS_DEV: '' },
        { RPC_ENDPOINTS_MAINNET: ' , ', RPC_ENDPOINT_DEV: '  ' },
        { RPC_ENDPOINT_MAINNET: '' },
        { RPC_ENDPOINTS_MAINNET: '', RPC_ENDPOINT_MAINNET: 'http://mainnet.example:8545' },
      ]) {
        const child = loadEndpoints(env);
        expect(child.status, `${JSON.stringify(env)} ${child.stderr}`).to.equal(0);
        const parsed = JSON.parse(child.stdout.trim());
        expect(parsed.mainnet, JSON.stringify(env)).to.deep.equal([]);
        expect(parsed.dev, JSON.stringify(env)).to.deep.equal([]);
      }
    });

    it('resolves testnet endpoints exactly as before', () => {
      for (const [env, expected] of [
        [{ RPC_ENDPOINTS_TESTNET: '' }, ['http://localhost:8545']],
        [{ RPC_ENDPOINTS_TESTNET: ' , ', RPC_ENDPOINT_TESTNET: '' }, ['http://localhost:8545']],
        [
          { RPC_ENDPOINTS_TESTNET: '', RPC_ENDPOINT_TESTNET: 'http://legacy.example:8545' },
          ['http://legacy.example:8545'],
        ],
        [
          {
            RPC_ENDPOINTS_TESTNET: ' http://a.example:8545 ,, http://b.example:8545 ',
            RPC_ENDPOINT_TESTNET: 'http://legacy.example:8545',
          },
          ['http://a.example:8545', 'http://b.example:8545'],
        ],
        // The legacy single value is passed through untouched, as it always was.
        [
          { RPC_ENDPOINT_TESTNET: ' http://legacy.example:8545 ' },
          [' http://legacy.example:8545 '],
        ],
      ]) {
        const child = loadEndpoints(env);
        expect(child.status, `${JSON.stringify(env)} ${child.stderr}`).to.equal(0);
        expect(JSON.parse(child.stdout.trim()).testnet, JSON.stringify(env)).to.deep.equal(
          expected
        );
      }
    });

    it('starts with pinned mainnet endpoints that differ from testnet and dev', () => {
      const child = loadEndpoints({
        ...mainnetPinEnv,
        RPC_ENDPOINTS_MAINNET: 'http://mainnet.example:8545,http://mainnet-b.example:8545',
        RPC_ENDPOINTS_TESTNET: 'http://testnet.example:8545',
        RPC_EXPECTED_CHAIN_ID_TESTNET: '3151909',
        RPC_EXPECTED_GENESIS_HASH_TESTNET: TESTNET_GENESIS,
      });
      expect(child.status, child.stderr).to.equal(0);
      expect(JSON.parse(child.stdout.trim()).mainnet).to.deep.equal([
        'http://mainnet.example:8545',
        'http://mainnet-b.example:8545',
      ]);
    });

    it('refuses to initialize the application with a partial mainnet pin', () => {
      const child = startApp({
        RPC_ENDPOINT_MAINNET: 'http://mainnet.example:8545',
        RPC_EXPECTED_CHAIN_ID_MAINNET: '23',
      });
      expect(child.status, child.stderr).to.equal(1);
      expect(child.stderr).to.include('RPC expected identity requires both');
    });

    for (const [label, env, message] of [
      [
        'mainnet endpoints without pins',
        { RPC_ENDPOINTS_MAINNET: 'http://mainnet.example:8545' },
        'Mainnet RPC endpoints require RPC_EXPECTED_CHAIN_ID_MAINNET',
      ],
      [
        // The dead-port value hosts used before mainnet could be dormant.
        'the legacy dead-port mainnet and dev values',
        {
          RPC_ENDPOINTS_MAINNET: 'http://127.0.0.1:9',
          RPC_ENDPOINT_MAINNET: 'http://127.0.0.1:9',
          RPC_ENDPOINTS_DEV: 'http://127.0.0.1:9',
        },
        'Mainnet RPC endpoints require RPC_EXPECTED_CHAIN_ID_MAINNET',
      ],
      [
        'a mainnet endpoint equal to a testnet endpoint',
        {
          ...mainnetPinEnv,
          RPC_ENDPOINTS_TESTNET: 'http://shared.example:8545',
          RPC_ENDPOINTS_MAINNET: 'http://mainnet.example:8545,HTTP://Shared.example:8545/',
        },
        'Mainnet RPC endpoint 2 must differ from every testnet and dev RPC endpoint',
      ],
      [
        'a mainnet endpoint equal to the testnet default',
        { ...mainnetPinEnv, RPC_ENDPOINT_MAINNET: 'http://127.0.0.1:8545' },
        'Mainnet RPC endpoint 1 must differ from every testnet and dev RPC endpoint',
      ],
      [
        'a mainnet endpoint equal to a dev endpoint',
        {
          ...mainnetPinEnv,
          RPC_ENDPOINTS_TESTNET: 'http://testnet.example:8545',
          RPC_ENDPOINT_DEV: 'http://dev.example:8545',
          RPC_ENDPOINTS_MAINNET: 'http://dev.example:8545',
        },
        'Mainnet RPC endpoint 1 must differ from every testnet and dev RPC endpoint',
      ],
      [
        'mainnet pins equal to the testnet pins',
        {
          ...mainnetPinEnv,
          RPC_ENDPOINTS_MAINNET: 'http://mainnet.example:8545',
          RPC_EXPECTED_CHAIN_ID_TESTNET: '23',
          RPC_EXPECTED_GENESIS_HASH_TESTNET: MAINNET_GENESIS,
        },
        'Mainnet chain ID and genesis hash pins must both differ from the testnet pins',
      ],
    ]) {
      it(`keeps mainnet dormant and the rest running with ${label}`, () => {
        const child = loadEndpoints(env);
        expect(child.status, child.stderr).to.equal(0);
        expect(child.stderr).to.include(`Mainnet stays dormant: ${message}`);
        const parsed = JSON.parse(child.stdout.trim());
        expect(parsed.mainnet).to.deep.equal([]);
        expect(parsed.testnet.length).to.be.greaterThan(0);
      });
    }

    function loadHistory(env) {
      return spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '--eval',
          "import { CONFIG } from './src/config/index.ts'; console.log(JSON.stringify(CONFIG.TX_HISTORY_ORIGINS));",
        ],
        { encoding: 'utf8', timeout: 5000, env: rpcEnv(env) }
      );
    }

    it('keeps mainnet history off without mainnet pins or with a shared origin', () => {
      for (const env of [
        { TX_HISTORY_ORIGIN_MAINNET: 'https://mainnet-explorer.example' },
        {
          ...mainnetPinEnv,
          RPC_ENDPOINTS_MAINNET: 'http://mainnet.example:8545',
          TX_HISTORY_ORIGIN_MAINNET: 'https://shorscan.com',
        },
      ]) {
        const child = loadHistory(env);
        expect(child.status, `${JSON.stringify(env)} ${child.stderr}`).to.equal(0);
        expect(JSON.parse(child.stdout.trim()).mainnet, JSON.stringify(env)).to.equal(null);
        expect(child.stderr).to.include('Mainnet transaction history stays off');
      }
    });

    const testnet512RouteEnv = {
      ...testnet512PinEnv,
      RPC_ENDPOINTS_TESTNET512: 'http://127.0.0.1:38545',
    };

    it('keeps testnet512 history off without its pinned route or with a shared origin', () => {
      for (const env of [
        { TX_HISTORY_ORIGIN_TESTNET512: 'https://explorer512.example' },
        {
          RPC_ENDPOINTS_TESTNET512: 'http://127.0.0.1:38545',
          TX_HISTORY_ORIGIN_TESTNET512: 'https://explorer512.example',
        },
        { ...testnet512RouteEnv, TX_HISTORY_ORIGIN_TESTNET512: 'https://shorscan.com' },
      ]) {
        const child = loadHistory(env);
        expect(child.status, `${JSON.stringify(env)} ${child.stderr}`).to.equal(0);
        expect(JSON.parse(child.stdout.trim()).testnet512, JSON.stringify(env)).to.equal(null);
        expect(child.stderr).to.include('Testnet512 transaction history stays off');
      }
    });

    it('serves testnet512 history from its own origin once its route is pinned', () => {
      const child = loadHistory({
        ...testnet512RouteEnv,
        TX_HISTORY_ORIGIN_TESTNET512: 'https://explorer512.example',
      });
      expect(child.status, child.stderr).to.equal(0);
      expect(JSON.parse(child.stdout.trim()).testnet512).to.equal('https://explorer512.example');
    });

    const rc1RouteEnv = {
      RPC_EXPECTED_CHAIN_ID_RC1: '32382',
      RPC_EXPECTED_GENESIS_HASH_RC1: `0x${'88'.repeat(64)}`,
      RPC_ENDPOINTS_RC1: 'http://rc1-node.example:8545',
    };

    it('keeps rc1 history off without its pinned route or with a shared origin', () => {
      for (const env of [
        { TX_HISTORY_ORIGIN_RC1: 'https://explorer-rc1.example' },
        {
          RPC_ENDPOINTS_RC1: 'http://rc1-node.example:8545',
          TX_HISTORY_ORIGIN_RC1: 'https://explorer-rc1.example',
        },
        { ...rc1RouteEnv, TX_HISTORY_ORIGIN_RC1: 'https://shorscan.com' },
        {
          ...rc1RouteEnv,
          ...testnet512RouteEnv,
          TX_HISTORY_ORIGIN_TESTNET: 'https://explorer-v3.example',
          TX_HISTORY_ORIGIN_TESTNET512: 'https://explorer-rc1.example',
          TX_HISTORY_ORIGIN_RC1: 'https://explorer-rc1.example',
        },
      ]) {
        const child = loadHistory(env);
        expect(child.status, `${JSON.stringify(env)} ${child.stderr}`).to.equal(0);
        expect(JSON.parse(child.stdout.trim()).rc1, JSON.stringify(env)).to.equal(null);
        expect(child.stderr).to.include('RC1 transaction history stays off');
      }
    });

    it('serves rc1 history from its own origin once its route is pinned', () => {
      const child = loadHistory({
        ...rc1RouteEnv,
        TX_HISTORY_ORIGIN_TESTNET: 'https://explorer-v3.example',
        TX_HISTORY_ORIGIN_RC1: 'https://shorscan.com',
      });
      expect(child.status, child.stderr).to.equal(0);
      const origins = JSON.parse(child.stdout.trim());
      expect(origins.rc1).to.equal('https://shorscan.com');
      expect(origins.testnet512).to.equal(null);
    });

    it('serves mainnet history from its own origin once mainnet is pinned', () => {
      const child = loadHistory({
        ...mainnetPinEnv,
        RPC_ENDPOINTS_MAINNET: 'http://mainnet.example:8545',
        TX_HISTORY_ORIGIN_MAINNET: 'https://mainnet-explorer.example',
      });
      expect(child.status, child.stderr).to.equal(0);
      expect(JSON.parse(child.stdout.trim()).mainnet).to.equal('https://mainnet-explorer.example');
    });
  });
});
