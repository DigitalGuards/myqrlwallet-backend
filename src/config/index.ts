import dotenv from 'dotenv';
import { isIP } from 'node:net';
import { CHAIN_HASH_PATTERN } from '../utils/chain-hash.js';

// Load environment variables from .env file
dotenv.config({ quiet: true });

/**
 * `testnet512` is the QRL 2.0 test network with Keccak-512 (64-byte) block and
 * transaction hashes, chain 3151910, served at `/api/qrl-rpc/testnet512` next
 * to the previous test network on `/api/qrl-rpc/testnet` (chain 3151909) while
 * installed apps still use that one. It stays dormant until its endpoints and
 * both identity pins are configured (`RPC_ENDPOINTS_TESTNET512`,
 * `RPC_EXPECTED_CHAIN_ID_TESTNET512`, `RPC_EXPECTED_GENESIS_HASH_TESTNET512`).
 *
 * Cleanup when the previous test network is removed: point the `TESTNET` keys
 * at this network, move the clients back to `/testnet`, and unset the
 * `TESTNET512` keys once no client calls `/testnet512` (the route then answers
 * 503). The name itself goes with the code cleanup after that.
 *
 * `rc1` is the QRL Foundation's QRL v2.0 RC1 Testnet, chain 32382, served at
 * `/api/qrl-rpc/rc1` beside both of the above while the installed apps still
 * use them. Like `testnet512` it stays dormant until its endpoints and both
 * identity pins are configured (`RPC_ENDPOINTS_RC1`, `RPC_EXPECTED_CHAIN_ID_RC1`,
 * `RPC_EXPECTED_GENESIS_HASH_RC1`).
 */
export type NetworkName = 'dev' | 'testnet' | 'testnet512' | 'rc1' | 'mainnet';

export function isNetworkName(value: string): value is NetworkName {
  return (
    value === 'dev' ||
    value === 'testnet' ||
    value === 'testnet512' ||
    value === 'rc1' ||
    value === 'mainnet'
  );
}

/** Test networks that run beside another test network, so each route must be
 * bound to its own chain by both identity pins. */
export type PinnedTestnet = 'testnet512' | 'rc1';
export const PINNED_TESTNETS: readonly PinnedTestnet[] = ['testnet512', 'rc1'];
const PINNED_TESTNET_LABELS: Record<PinnedTestnet, string> = {
  testnet512: 'Testnet512',
  rc1: 'RC1',
};

/**
 * Resolve the configured RPC endpoint list for a given network. Prefers the
 * comma-separated `RPC_ENDPOINTS_<NETWORK>` env var; falls back to the legacy
 * single-URL `RPC_ENDPOINT_<NETWORK>` env var; falls back to the supplied
 * default. Order matters: list[0] is the primary, list[1+] are failovers.
 */
function parseEndpointList(networkKey: string, fallback: string[] = []): string[] {
  const listVar = process.env[`RPC_ENDPOINTS_${networkKey}`];
  if (listVar) {
    const list = listVar
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (list.length > 0) return list;
  }
  const singleVar = process.env[`RPC_ENDPOINT_${networkKey}`];
  if (singleVar) return [singleVar];
  return fallback;
}

/**
 * Resolve the endpoint list for a network that stays dormant until an operator
 * configures it (mainnet and dev). With both variables unset the list is empty,
 * so the health monitor polls nothing and the proxy answers 503 without an
 * upstream call. A set variable is authoritative: a blank value disables the
 * network, and `RPC_ENDPOINTS_<NETWORK>` wins over the legacy single URL
 * whenever it is set.
 */
export function parseDormantEndpointList(
  listVar: string | undefined,
  singleVar: string | undefined
): string[] {
  const value = listVar ?? singleVar;
  if (value === undefined) return [];
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Parse a positive-integer env var, falling back when unset, non-numeric,
 * zero, or negative. Caps, intervals, and timeouts fed to Socket.IO,
 * node-cache, and the health poller must never be NaN or <= 0; NaN
 * comparisons are always false, which silently disables the limit.
 */
export function parsePositiveInt(value: string | undefined, fallback: number): number {
  const n = parseInt(value ?? '', 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * Like parsePositiveInt but permits an explicit 0 (node-cache: 0 = no TTL).
 */
export function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  const n = parseInt(value ?? '', 10);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** Gateway configuration is validated before the application can listen. */
export function parseIpfsGateways(list: unknown, legacy: unknown): string[] {
  if (list === undefined && legacy === undefined) {
    // ipfs.io and dweb.link retired HTTP serving in September 2026. Filebase
    // leads after fast responses with correct content types in gateway probes.
    // Pinata is a slow late fallback and returns a Cloudflare JS challenge under
    // load. A self-hosted gateway configured through IPFS_GATEWAYS is the durable option.
    return ['https://ipfs.filebase.io/ipfs/', 'https://gateway.pinata.cloud/ipfs/'];
  }

  const name = list === undefined ? 'IPFS_GATEWAY' : 'IPFS_GATEWAYS';
  const value = list === undefined ? legacy : list;
  if (typeof value !== 'string') throw new Error(`${name} must contain HTTPS gateway URLs`);
  const entries = list === undefined ? [value] : value.split(',');
  return Array.from(
    new Set(
      entries.map((entry, index) => {
        const input = entry.trim();
        try {
          const url = new URL(input);
          const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
          url.pathname = url.pathname.replace(/\/+$/, '') + '/';
          if (
            !/^https:\/\/[^/]/i.test(input) ||
            /[\\\s@?#,]/.test(input) ||
            url.protocol !== 'https:' ||
            url.hostname.length === 0 ||
            isIP(hostname) !== 0 ||
            url.port === '0' ||
            url.pathname !== '/ipfs/' ||
            url.username ||
            url.password
          ) {
            throw new Error('invalid gateway');
          }
          return url.href;
        } catch {
          throw new Error(
            `${name} entry ${index + 1} must be an absolute HTTPS URL with a DNS hostname, a nonzero port, and base path /ipfs/ without credentials, query, or fragment`
          );
        }
      })
    )
  );
}

function loadIpfsGateways(): string[] {
  try {
    return parseIpfsGateways(process.env.IPFS_GATEWAYS, process.env.IPFS_GATEWAY);
  } catch (error) {
    // Configuration initializes before the structured logger is available.
    console.error(
      'Invalid IPFS gateway configuration:',
      error instanceof Error ? error.message : 'invalid value'
    );
    throw error;
  }
}

export interface RpcHealthConfig {
  POLL_INTERVAL_MS: number;
  POLL_TIMEOUT_MS: number;
  REQUEST_TIMEOUT_MS: number;
  DOWN_AFTER_FAILURES: number;
  UP_AFTER_SUCCESSES: number;
  STALL_AFTER_MS: number;
  MAX_HEAD_AGE_MS: number;
  MAX_HEAD_FUTURE_MS: number;
  MAX_LAG_BLOCKS: number;
}

export interface RpcIdentity {
  chainId: string;
  genesisHash: string;
}

/**
 * Both pins are optional together. Partial or malformed identity configuration
 * is fatal. The genesis hash is 32 bytes on the previous test network and 64
 * bytes on the Keccak-512 networks.
 */
export function parseRpcIdentity(
  chainId: string | undefined,
  genesisHash: string | undefined
): RpcIdentity | null {
  if (chainId === undefined && genesisHash === undefined) return null;
  if (
    chainId === undefined ||
    genesisHash === undefined ||
    !/^[1-9][0-9]{0,77}$/.test(chainId) ||
    !CHAIN_HASH_PATTERN.test(genesisHash) ||
    BigInt(chainId) >= 1n << 256n
  ) {
    throw new Error(
      'RPC expected identity requires both a positive decimal uint256 chain ID and a 32-byte or 64-byte genesis hash'
    );
  }
  return { chainId: `0x${BigInt(chainId).toString(16)}`, genesisHash: genesisHash.toLowerCase() };
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '0.0.0.0', '[::1]', '[::]']);

/**
 * Comparison key for an RPC endpoint URL. Scheme case, host case, default
 * ports, credentials, query, fragment and trailing slashes do not change the
 * key, and every loopback spelling maps to one host, so two spellings of the
 * same upstream socket compare equal. Unparseable values compare as trimmed
 * lower-case text.
 */
export function rpcEndpointKey(endpoint: string): string {
  const input = endpoint.trim();
  try {
    const url = new URL(input);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      // A trailing dot names the same host; IPv4-mapped IPv6 loopback
      // ([::ffff:127.x.y.z]) arrives from URL as [::ffff:7fxx:xxxx].
      const hostname = url.hostname.replace(/\.$/, '');
      const loopback =
        LOOPBACK_HOSTNAMES.has(hostname) ||
        (isIP(hostname) === 4 && hostname.startsWith('127.')) ||
        /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(hostname);
      const host = loopback ? 'loopback' : hostname;
      const port = url.port || (url.protocol === 'https:' ? '443' : '80');
      return `${host}:${port}${url.pathname.replace(/\/+$/, '')}`;
    }
  } catch {
    // Fall through to the textual comparison below.
  }
  return input.toLowerCase();
}

/**
 * Mainnet separation check. Mainnet endpoints need both identity pins, may not
 * share an upstream with either testnet or dev, and the mainnet pins must
 * differ from both testnet pins in chain ID and genesis hash. Pins without endpoints
 * stay valid (a pinned, dormant mainnet). This is defense in depth behind the
 * identity pins: two different DNS names for one node cannot be detected here.
 * Messages name list positions only, because endpoint URLs can carry
 * credentials. Returns the first problem found, or null.
 */
export function mainnetSeparationProblem(
  endpoints: Record<NetworkName, readonly string[]>,
  identities: Record<NetworkName, RpcIdentity | null>
): string | null {
  const mainnetIdentity = identities.mainnet;
  if (endpoints.mainnet.length > 0 && mainnetIdentity === null) {
    return 'Mainnet RPC endpoints require RPC_EXPECTED_CHAIN_ID_MAINNET and RPC_EXPECTED_GENESIS_HASH_MAINNET; leave the mainnet endpoint variables unset or blank to keep mainnet dormant';
  }

  const otherKeys = new Set(
    [...endpoints.testnet, ...endpoints.testnet512, ...endpoints.rc1, ...endpoints.dev].map(
      rpcEndpointKey
    )
  );
  const overlap = endpoints.mainnet.findIndex((endpoint) =>
    otherKeys.has(rpcEndpointKey(endpoint))
  );
  if (overlap >= 0) {
    return `Mainnet RPC endpoint ${String(overlap + 1)} must differ from every testnet and dev RPC endpoint`;
  }

  if (
    mainnetIdentity !== null &&
    [identities.testnet, identities.testnet512, identities.rc1].some(
      (testnetIdentity) =>
        testnetIdentity !== null &&
        (mainnetIdentity.chainId === testnetIdentity.chainId ||
          mainnetIdentity.genesisHash === testnetIdentity.genesisHash)
    )
  ) {
    return 'Mainnet chain ID and genesis hash pins must both differ from the testnet pins';
  }
  return null;
}

/**
 * A pinned test network runs beside another test network, so a route that is
 * not bound to its chain could serve the wrong one without any error. Its
 * endpoints therefore need both identity pins, as mainnet does.
 * Returns the problem, or null.
 */
export function pinnedTestnetIdentityProblem(
  network: PinnedTestnet,
  endpoints: Record<NetworkName, readonly string[]>,
  identities: Record<NetworkName, RpcIdentity | null>
): string | null {
  if (endpoints[network].length > 0 && identities[network] === null) {
    const key = network.toUpperCase();
    return `${PINNED_TESTNET_LABELS[network]} RPC endpoints require RPC_EXPECTED_CHAIN_ID_${key} and RPC_EXPECTED_GENESIS_HASH_${key}; leave the ${network} endpoint variables unset or blank to keep it dormant`;
  }
  return null;
}

/**
 * Two pinned test networks never serve one chain. A pinned network whose
 * chain ID or genesis hash equals the pin of a pinned network listed before it
 * stays dormant, and the earlier route keeps serving the installed apps. (The
 * plain `testnet` route may share a chain with a pinned one during a cleanup,
 * as described at the top of this file.) Returns the problem, or null.
 */
export function pinnedTestnetOverlapProblem(
  network: PinnedTestnet,
  endpoints: Record<NetworkName, readonly string[]>,
  identities: Record<NetworkName, RpcIdentity | null>
): string | null {
  const identity = identities[network];
  if (endpoints[network].length === 0 || identity === null) return null;
  const clash = PINNED_TESTNETS.slice(0, PINNED_TESTNETS.indexOf(network)).find((other) => {
    const pin = identities[other];
    return (
      pin !== null && (pin.chainId === identity.chainId || pin.genesisHash === identity.genesisHash)
    );
  });
  return clash === undefined
    ? null
    : `${PINNED_TESTNET_LABELS[network]} chain ID and genesis hash pins must both differ from the ${clash} pins`;
}

/** {@link pinnedTestnetIdentityProblem} for the Keccak-512 test network. */
export function testnet512IdentityProblem(
  endpoints: Record<NetworkName, readonly string[]>,
  identities: Record<NetworkName, RpcIdentity | null>
): string | null {
  return pinnedTestnetIdentityProblem('testnet512', endpoints, identities);
}

/** Throwing form of {@link mainnetSeparationProblem}. */
export function assertMainnetSeparation(
  endpoints: Record<NetworkName, readonly string[]>,
  identities: Record<NetworkName, RpcIdentity | null>
): void {
  const problem = mainnetSeparationProblem(endpoints, identities);
  if (problem !== null) throw new Error(problem);
}

export interface AppConfig {
  PORT: number;
  LISTEN_HOST: string;
  NODE_ENV: string;
  LOG_LEVEL: string;
  CACHE_TTL: number;
  RELAY_STATS_TOKEN: string;
  RELAY_MAX_ACTIVE_SOCKETS: number;
  RELAY_MAX_SOCKETS_PER_IP: number;
  RELAY_MAX_ACTIVE_CHANNELS: number;
  RELAY_MAX_CHANNELS_PER_IP: number;
  RELAY_MAX_BUFFERED_BYTES_PER_CHANNEL: number;
  RELAY_MAX_BUFFERED_BYTES_PER_IP: number;
  RELAY_MAX_BUFFERED_BYTES_GLOBAL: number;
  RELAY_PING_INTERVAL_MS: number;
  RELAY_PING_TIMEOUT_MS: number;
  /** Relay redelivery with receiver acknowledgement. Off unless set to the string `true`. */
  RELAY_REDELIVERY_ENABLED: boolean;
  TRUSTED_PROXY_CIDRS: string[];
  ALLOWED_ORIGINS: string[];
  RPC_ENDPOINTS: Record<NetworkName, string[]>;
  RPC_EXPECTED_IDENTITIES: Record<NetworkName, RpcIdentity | null>;
  /** Highest tip suggestion passed on per network, in planck. Null passes it on unchanged. */
  RPC_MAX_SUGGESTED_TIP: Record<NetworkName, bigint | null>;
  TX_HISTORY_ORIGINS: Record<NetworkName, string | null>;
  RPC_REQUIRED_NETWORKS: NetworkName[];
  RPC_HEALTH: RpcHealthConfig;
  RPC_RATE_LIMIT_PER_MINUTE: number;
  RPC_WRITE_RATE_LIMIT_PER_MINUTE: number;
  RPC_LARGE_BODY_RATE_LIMIT_PER_MINUTE: number;
  RPC_MAX_RESPONSE_BYTES: number;
  RPC_MAX_CONCURRENT: number;
  RPC_MAX_CONCURRENT_PER_CLIENT: number;
  RPC_MAX_INFLIGHT_BYTES: number;
  IPFS_GATEWAYS: string[];
  IPFS_FETCH_TIMEOUT_MS: number;
  IPFS_FALLBACK_RESERVE_MS: number;
  IPFS_MAX_COOLDOWN_MS: number;
  IPFS_SERVER_ERROR_MIN_CIDS: number;
  IPFS_SERVER_ERROR_WINDOW_MS: number;
  IPFS_MAX_SIZE_BYTES: number;
  IPFS_MAX_CONCURRENT: number;
  IPFS_MAX_INFLIGHT_BYTES: number;
}

export function resolveListenHost(value: string | undefined): string {
  const host = value?.trim();
  if (host === undefined || host.length === 0) return '127.0.0.1';
  return host;
}

/** Block producers on default settings skip a lower tip, so no cap may go below it. */
const MIN_SUGGESTED_TIP_CAP = 1_000_000_000n;

/**
 * Parse an optional cap on the suggested tip, in planck. Unset or blank means
 * no cap. Anything else must be a decimal integer of at least 1 Gplanck: a
 * mistyped cap stops startup, because a missing or tiny one is hard to notice.
 */
export function parseSuggestedTipCap(value: string | undefined): bigint | null {
  const input = value?.trim() ?? '';
  if (input.length === 0) return null;
  if (!/^[1-9][0-9]{0,30}$/.test(input) || BigInt(input) < MIN_SUGGESTED_TIP_CAP) {
    throw new Error(
      'RPC_MAX_SUGGESTED_TIP_<NETWORK> must be a whole number of planck, at least 1000000000'
    );
  }
  return BigInt(input);
}

/** History destinations are configured by the server and contain only an origin. */
export function parseHistoryOrigin(
  value: string | undefined,
  fallback: string | null
): string | null {
  if (value === undefined) return fallback;
  const input = value.trim();
  if (input.length === 0) return null;
  const url = new URL(input);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Transaction-history origin must be credential-free HTTPS or loopback HTTP');
  }
  return url.origin;
}

function parseRequiredNetworks(value: string | undefined): NetworkName[] {
  const requested = (value ?? 'testnet')
    .split(',')
    .map((network) => network.trim().toLowerCase())
    .filter(isNetworkName);
  return Array.from(new Set(requested));
}

const rpcMaxConcurrent = parsePositiveInt(process.env.RPC_MAX_CONCURRENT, 16);
const rpcMaxResponseBytes = parsePositiveInt(process.env.RPC_MAX_RESPONSE_BYTES, 8 * 1024 * 1024);

export const CONFIG: AppConfig = {
  PORT: parsePositiveInt(process.env.PORT, 3000),
  // Binding to loopback is the safe default for the PM2 + local-nginx
  // deployment. Containers that deliberately listen on their pod network
  // must opt in with LISTEN_HOST=0.0.0.0.
  LISTEN_HOST: resolveListenHost(process.env.LISTEN_HOST),
  NODE_ENV: process.env.NODE_ENV ?? 'development',
  LOG_LEVEL: process.env.LOG_LEVEL ?? '',
  CACHE_TTL: parseNonNegativeInt(process.env.CACHE_TTL, 10),
  RELAY_STATS_TOKEN: process.env.RELAY_STATS_TOKEN ?? '',
  RELAY_MAX_ACTIVE_SOCKETS: parsePositiveInt(process.env.RELAY_MAX_ACTIVE_SOCKETS, 5000),
  RELAY_MAX_SOCKETS_PER_IP: parsePositiveInt(process.env.RELAY_MAX_SOCKETS_PER_IP, 25),
  RELAY_MAX_ACTIVE_CHANNELS: parsePositiveInt(process.env.RELAY_MAX_ACTIVE_CHANNELS, 20000),
  RELAY_MAX_CHANNELS_PER_IP: parsePositiveInt(process.env.RELAY_MAX_CHANNELS_PER_IP, 25),
  RELAY_MAX_BUFFERED_BYTES_PER_CHANNEL: parsePositiveInt(
    process.env.RELAY_MAX_BUFFERED_BYTES_PER_CHANNEL,
    2 * 1024 * 1024
  ),
  RELAY_MAX_BUFFERED_BYTES_PER_IP: parsePositiveInt(
    process.env.RELAY_MAX_BUFFERED_BYTES_PER_IP,
    8 * 1024 * 1024
  ),
  RELAY_MAX_BUFFERED_BYTES_GLOBAL: parsePositiveInt(
    process.env.RELAY_MAX_BUFFERED_BYTES_GLOBAL,
    64 * 1024 * 1024
  ),
  RELAY_PING_INTERVAL_MS: parsePositiveInt(process.env.RELAY_PING_INTERVAL_MS, 25000),
  RELAY_PING_TIMEOUT_MS: parsePositiveInt(process.env.RELAY_PING_TIMEOUT_MS, 20000),
  RELAY_REDELIVERY_ENABLED: process.env.RELAY_REDELIVERY_ENABLED === 'true',

  // Forwarding headers are ignored unless the direct peer matches one of
  // these ranges. Production nginx runs on loopback; Cloudflare/other proxy
  // ranges must be opted in explicitly when they connect to Node directly.
  TRUSTED_PROXY_CIDRS: (
    process.env.TRUSTED_PROXY_CIDRS ??
    ((process.env.NODE_ENV ?? 'development') === 'production' ? 'loopback' : '')
  )
    .split(',')
    .map((cidr) => cidr.trim())
    .filter(Boolean),

  ALLOWED_ORIGINS: (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .filter((origin) => origin.length > 0),

  RPC_ENDPOINTS: {
    // Dev, testnet512, rc1 and mainnet stay dormant until configured. No
    // shipped client calls the dev network, and an unset mainnet, testnet512
    // or rc1 must never reach a local node that serves some other chain
    // under its name.
    dev: parseDormantEndpointList(process.env.RPC_ENDPOINTS_DEV, process.env.RPC_ENDPOINT_DEV),
    testnet: parseEndpointList('TESTNET', ['http://localhost:8545']),
    testnet512: parseDormantEndpointList(
      process.env.RPC_ENDPOINTS_TESTNET512,
      process.env.RPC_ENDPOINT_TESTNET512
    ),
    rc1: parseDormantEndpointList(process.env.RPC_ENDPOINTS_RC1, process.env.RPC_ENDPOINT_RC1),
    mainnet: parseDormantEndpointList(
      process.env.RPC_ENDPOINTS_MAINNET,
      process.env.RPC_ENDPOINT_MAINNET
    ),
  },

  RPC_EXPECTED_IDENTITIES: {
    dev: parseRpcIdentity(
      process.env.RPC_EXPECTED_CHAIN_ID_DEV,
      process.env.RPC_EXPECTED_GENESIS_HASH_DEV
    ),
    testnet: parseRpcIdentity(
      process.env.RPC_EXPECTED_CHAIN_ID_TESTNET,
      process.env.RPC_EXPECTED_GENESIS_HASH_TESTNET
    ),
    testnet512: parseRpcIdentity(
      process.env.RPC_EXPECTED_CHAIN_ID_TESTNET512,
      process.env.RPC_EXPECTED_GENESIS_HASH_TESTNET512
    ),
    rc1: parseRpcIdentity(
      process.env.RPC_EXPECTED_CHAIN_ID_RC1,
      process.env.RPC_EXPECTED_GENESIS_HASH_RC1
    ),
    mainnet: parseRpcIdentity(
      process.env.RPC_EXPECTED_CHAIN_ID_MAINNET,
      process.env.RPC_EXPECTED_GENESIS_HASH_MAINNET
    ),
  },

  RPC_MAX_SUGGESTED_TIP: {
    dev: parseSuggestedTipCap(process.env.RPC_MAX_SUGGESTED_TIP_DEV),
    testnet: parseSuggestedTipCap(process.env.RPC_MAX_SUGGESTED_TIP_TESTNET),
    testnet512: parseSuggestedTipCap(process.env.RPC_MAX_SUGGESTED_TIP_TESTNET512),
    rc1: parseSuggestedTipCap(process.env.RPC_MAX_SUGGESTED_TIP_RC1),
    mainnet: parseSuggestedTipCap(process.env.RPC_MAX_SUGGESTED_TIP_MAINNET),
  },

  TX_HISTORY_ORIGINS: {
    dev: parseHistoryOrigin(process.env.TX_HISTORY_ORIGIN_DEV, null),
    testnet: parseHistoryOrigin(process.env.TX_HISTORY_ORIGIN_TESTNET, 'https://shorscan.com'),
    testnet512: parseHistoryOrigin(process.env.TX_HISTORY_ORIGIN_TESTNET512, null),
    rc1: parseHistoryOrigin(process.env.TX_HISTORY_ORIGIN_RC1, null),
    mainnet: parseHistoryOrigin(process.env.TX_HISTORY_ORIGIN_MAINNET, null),
  },

  RPC_REQUIRED_NETWORKS: parseRequiredNetworks(process.env.RPC_REQUIRED_NETWORKS),

  RPC_HEALTH: {
    POLL_INTERVAL_MS: parsePositiveInt(process.env.RPC_HEALTH_POLL_INTERVAL_MS, 10000),
    POLL_TIMEOUT_MS: parsePositiveInt(process.env.RPC_HEALTH_POLL_TIMEOUT_MS, 5000),
    REQUEST_TIMEOUT_MS: parsePositiveInt(process.env.RPC_REQUEST_TIMEOUT_MS, 8000),
    DOWN_AFTER_FAILURES: parsePositiveInt(process.env.RPC_DOWN_AFTER_FAILURES, 3),
    UP_AFTER_SUCCESSES: parsePositiveInt(process.env.RPC_UP_AFTER_SUCCESSES, 3),
    STALL_AFTER_MS: parsePositiveInt(process.env.RPC_STALL_AFTER_MS, 300000), // 5 min
    MAX_HEAD_AGE_MS: parsePositiveInt(process.env.RPC_MAX_HEAD_AGE_MS, 300000),
    MAX_HEAD_FUTURE_MS: parsePositiveInt(process.env.RPC_MAX_HEAD_FUTURE_MS, 60000),
    MAX_LAG_BLOCKS: parseNonNegativeInt(process.env.RPC_MAX_LAG_BLOCKS, 8),
  },

  RPC_RATE_LIMIT_PER_MINUTE: parsePositiveInt(process.env.RPC_RATE_LIMIT_PER_MINUTE, 1000),
  RPC_WRITE_RATE_LIMIT_PER_MINUTE: parsePositiveInt(
    process.env.RPC_WRITE_RATE_LIMIT_PER_MINUTE,
    10
  ),
  RPC_LARGE_BODY_RATE_LIMIT_PER_MINUTE: parsePositiveInt(
    process.env.RPC_LARGE_BODY_RATE_LIMIT_PER_MINUTE,
    30
  ),
  RPC_MAX_RESPONSE_BYTES: rpcMaxResponseBytes,
  RPC_MAX_CONCURRENT: rpcMaxConcurrent,
  RPC_MAX_CONCURRENT_PER_CLIENT: parsePositiveInt(process.env.RPC_MAX_CONCURRENT_PER_CLIENT, 4),
  // Defaults to CONCURRENT x RESPONSE so RPC_MAX_CONCURRENT is the binding
  // limit; an explicit smaller value lowers the effective concurrency.
  RPC_MAX_INFLIGHT_BYTES: parsePositiveInt(
    process.env.RPC_MAX_INFLIGHT_BYTES,
    rpcMaxConcurrent * rpcMaxResponseBytes
  ),

  IPFS_GATEWAYS: loadIpfsGateways(),
  IPFS_FETCH_TIMEOUT_MS: parsePositiveInt(process.env.IPFS_FETCH_TIMEOUT_MS, 8000),
  IPFS_FALLBACK_RESERVE_MS: Math.max(
    250,
    parsePositiveInt(process.env.IPFS_FALLBACK_RESERVE_MS, 1000)
  ),
  IPFS_MAX_COOLDOWN_MS: Math.max(
    900_000,
    parsePositiveInt(process.env.IPFS_MAX_COOLDOWN_MS, 900_000)
  ),
  IPFS_SERVER_ERROR_MIN_CIDS: Math.max(
    3,
    parsePositiveInt(process.env.IPFS_SERVER_ERROR_MIN_CIDS, 3)
  ),
  IPFS_SERVER_ERROR_WINDOW_MS: parsePositiveInt(process.env.IPFS_SERVER_ERROR_WINDOW_MS, 60_000),
  IPFS_MAX_SIZE_BYTES: parsePositiveInt(process.env.IPFS_MAX_SIZE_BYTES, 10 * 1024 * 1024),
  IPFS_MAX_CONCURRENT: parsePositiveInt(process.env.IPFS_MAX_CONCURRENT, 8),
  IPFS_MAX_INFLIGHT_BYTES: parsePositiveInt(process.env.IPFS_MAX_INFLIGHT_BYTES, 40 * 1024 * 1024),
};

// An unpinned testnet512 or rc1 stays dormant the same way.
for (const network of PINNED_TESTNETS) {
  const problem =
    pinnedTestnetIdentityProblem(network, CONFIG.RPC_ENDPOINTS, CONFIG.RPC_EXPECTED_IDENTITIES) ??
    pinnedTestnetOverlapProblem(network, CONFIG.RPC_ENDPOINTS, CONFIG.RPC_EXPECTED_IDENTITIES);
  if (problem !== null) {
    // Configuration initializes before the structured logger is available.
    console.error(`[config] ${PINNED_TESTNET_LABELS[network]} stays dormant: ${problem}`);
    CONFIG.RPC_ENDPOINTS[network] = [];
  }
}
// Pinned test network history needs a live, pinned route and an explorer of
// its own: an origin shared with another network answers for that chain. The
// comparison uses the configured origins, so two pinned networks that name
// the same origin both stay off whatever order they are checked in.
const configuredHistoryOrigins = { ...CONFIG.TX_HISTORY_ORIGINS };
for (const network of PINNED_TESTNETS) {
  const history = configuredHistoryOrigins[network];
  const shared = (['dev', 'testnet', ...PINNED_TESTNETS] as const).some(
    (other) => other !== network && configuredHistoryOrigins[other] === history
  );
  if (
    history !== null &&
    (CONFIG.RPC_ENDPOINTS[network].length === 0 ||
      CONFIG.RPC_EXPECTED_IDENTITIES[network] === null ||
      shared)
  ) {
    console.error(
      `[config] ${PINNED_TESTNET_LABELS[network]} transaction history stays off: it needs pinned ${network} RPC endpoints and an origin of its own`
    );
    CONFIG.TX_HISTORY_ORIGINS[network] = null;
  }
}

// An unpinned or overlapping mainnet stays dormant: the rest of the backend
// (testnet RPC, the dApp relay, history) keeps serving, and the reason is
// logged at startup. Mainnet history needs a separated, pinned mainnet and an
// origin of its own.
const mainnetProblem = mainnetSeparationProblem(
  CONFIG.RPC_ENDPOINTS,
  CONFIG.RPC_EXPECTED_IDENTITIES
);
if (mainnetProblem !== null) {
  // Configuration initializes before the structured logger is available.
  console.error(`[config] Mainnet stays dormant: ${mainnetProblem}`);
  CONFIG.RPC_ENDPOINTS.mainnet = [];
}
const mainnetHistory = CONFIG.TX_HISTORY_ORIGINS.mainnet;
if (
  mainnetHistory !== null &&
  (mainnetProblem !== null ||
    CONFIG.RPC_EXPECTED_IDENTITIES.mainnet === null ||
    mainnetHistory === CONFIG.TX_HISTORY_ORIGINS.testnet ||
    mainnetHistory === CONFIG.TX_HISTORY_ORIGINS.testnet512 ||
    mainnetHistory === CONFIG.TX_HISTORY_ORIGINS.rc1 ||
    mainnetHistory === CONFIG.TX_HISTORY_ORIGINS.dev)
) {
  console.error(
    '[config] Mainnet transaction history stays off: it needs both mainnet identity pins and an origin of its own'
  );
  CONFIG.TX_HISTORY_ORIGINS.mainnet = null;
}
