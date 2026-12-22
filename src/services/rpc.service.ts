import { CONFIG, isNetworkName } from '../config/index.js';
import { cache } from '../utils/cache.js';
import { HttpError, isRecord, toError } from '../utils/guards.js';
import { BoundedJsonError, readBoundedJsonResponse } from '../utils/bounded-json.js';
import { logger } from '../utils/logger.js';
import { healthMonitor } from './rpc/healthMonitor.js';
import { capSuggestedTip } from './rpc/tip-cap.js';

/**
 * RPC methods whose result is invariant for a given network and therefore safe
 * to cache. Everything else (balances, nonces, block numbers, contract state,
 * gas estimates, receipts, logs, writes) is state-dependent and MUST NOT be
 * cached, because caching state-dependent responses produces stale reads after
 * a transaction confirms (tx-state race condition).
 *
 * See: src/services/rpc.service.ts history for the bug that motivated this
 * whitelist. Do not add state-dependent methods here without a write-through
 * invalidation strategy.
 */
const CACHEABLE_METHODS = new Set(['qrl_chainId', 'net_version']);

/**
 * Methods that must only run against a node we operate. Foundation public RPC
 * doesn't expose `txpool` (and may not expose `debug_*`), so for these we
 * never fail over; we let the request error out rather than route to a node
 * that will reply "method not found".
 */
const PRIMARY_ONLY_PREFIXES = ['txpool_', 'debug_', 'admin_'];

function isPrimaryOnlyMethod(method: string): boolean {
  return PRIMARY_ONLY_PREFIXES.some((p) => method.startsWith(p));
}

/** JSON-RPC 2.0 request id as the spec allows it: string, number, or null. */
export type RpcId = string | number | null;

/**
 * Normalize an untrusted `id` from a client request body. Invalid types (and
 * absurdly long strings, which would otherwise be echoed and cached) degrade
 * to null rather than erroring; the spec treats null as a valid id.
 */
export function normalizeRpcId(raw: unknown): RpcId {
  if (typeof raw === 'string' && raw.length <= 256) return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  return null;
}

/** Wallets ask for the tip on every fee quote, so a capped one is logged at most this often. */
const TIP_CAP_LOG_INTERVAL_MS = 10 * 60 * 1000;
const tipCapLoggedAt = new Map<string, number>();

function logCappedTip(network: string, suggested: bigint, cap: bigint | null): void {
  const now = Date.now();
  const last = tipCapLoggedAt.get(network);
  if (last !== undefined && now - last < TIP_CAP_LOG_INTERVAL_MS) return;
  tipCapLoggedAt.set(network, now);
  logger.warn(
    { network, suggested: suggested.toString(), cap: cap?.toString() },
    '[rpc] suggested tip above the configured cap, passing on the cap'
  );
}

let activeRpcCalls = 0;
let reservedRpcResponseBytes = 0;
const activeRpcCallsByClient = new Map<string, number>();

/** Thrown when a single client already holds its share of upstream slots. */
const CLIENT_BUSY_MESSAGE = 'Too many concurrent RPC requests from this client';

/**
 * Reserve the full per-response allowance before starting an upstream call.
 * This keeps worst-case concurrent response buffering within a deterministic
 * process-wide budget even when every upstream omits Content-Length.
 */
function acquireRpcCallSlot(clientKey: string | undefined): (() => void) | null {
  const reservation = CONFIG.RPC_MAX_RESPONSE_BYTES;
  if (
    clientKey !== undefined &&
    (activeRpcCallsByClient.get(clientKey) ?? 0) >= CONFIG.RPC_MAX_CONCURRENT_PER_CLIENT
  ) {
    throw new HttpError(429, CLIENT_BUSY_MESSAGE);
  }
  if (
    activeRpcCalls >= CONFIG.RPC_MAX_CONCURRENT ||
    reservedRpcResponseBytes + reservation > CONFIG.RPC_MAX_INFLIGHT_BYTES
  ) {
    return null;
  }

  activeRpcCalls += 1;
  reservedRpcResponseBytes += reservation;
  if (clientKey !== undefined) {
    activeRpcCallsByClient.set(clientKey, (activeRpcCallsByClient.get(clientKey) ?? 0) + 1);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeRpcCalls -= 1;
    reservedRpcResponseBytes -= reservation;
    if (clientKey !== undefined) {
      const remaining = (activeRpcCallsByClient.get(clientKey) ?? 1) - 1;
      if (remaining <= 0) activeRpcCallsByClient.delete(clientKey);
      else activeRpcCallsByClient.set(clientKey, remaining);
    }
  };
}

async function readBoundedRpcJson(
  response: Response,
  controller: AbortController
): Promise<unknown> {
  try {
    return await readBoundedJsonResponse(response, controller, CONFIG.RPC_MAX_RESPONSE_BYTES);
  } catch (error) {
    if (!(error instanceof BoundedJsonError)) throw error;
    if (error.failure === 'too-large') {
      throw new HttpError(502, 'RPC upstream response too large');
    }
    if (error.failure === 'empty') {
      throw new HttpError(502, 'RPC upstream returned an empty response body');
    }
    if (error.failure === 'non-binary') {
      throw new HttpError(502, 'RPC upstream returned a non-binary response chunk');
    }
    if (error.failure === 'invalid-json') {
      throw new HttpError(502, 'RPC upstream returned invalid JSON');
    }
    throw new HttpError(502, 'RPC upstream returned an invalid response body');
  }
}

class RPCService {
  async makeRPCCall(
    endpoint: string,
    method: string,
    params: unknown,
    id: RpcId = null,
    clientKey?: string
  ): Promise<unknown> {
    const releaseRpcCallSlot = acquireRpcCallSlot(clientKey);
    if (!releaseRpcCallSlot) {
      throw new HttpError(503, 'RPC proxy busy');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, CONFIG.RPC_HEALTH.REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        // The client's own id is forwarded so the upstream response envelope
        // already carries the id the client expects; the proxy never has to
        // rewrite it. (Previously this sent Date.now(), which broke JSON-RPC
        // id semantics for any client that validates the echo.)
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          params,
        }),
        signal: controller.signal,
        redirect: 'error',
      });

      if (!response.ok) {
        controller.abort();
        throw new HttpError(502, `RPC upstream HTTP ${response.status}`);
      }

      return await readBoundedRpcJson(response, controller);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (isRecord(err) && err.name === 'AbortError') {
        throw new HttpError(502, 'RPC upstream timeout');
      }
      throw new HttpError(502, 'RPC upstream unavailable');
    } finally {
      clearTimeout(timer);
      releaseRpcCallSlot();
    }
  }

  async executeRPC(
    network: string,
    method: string,
    params: unknown,
    id: RpcId = null,
    clientKey?: string
  ): Promise<unknown> {
    if (!isNetworkName(network)) {
      throw new HttpError(404, 'Unknown network');
    }

    // Even invariant cached responses require a currently ready endpoint with
    // any configured identity verified. An old chain ID cannot mask a failed poll.
    const attemptOrder = healthMonitor.readyEndpointsForAttempt(network);
    if (attemptOrder.length === 0) {
      throw new HttpError(503, 'No ready RPC endpoint for this network');
    }

    const isCacheable = CACHEABLE_METHODS.has(method);
    const identity = CONFIG.RPC_EXPECTED_IDENTITIES[network];
    const identityKey = identity === null ? '' : `${identity.chainId}-${identity.genesisHash}-`;
    const cacheKey = isCacheable
      ? `${network}-${identityKey}${method}-${JSON.stringify(params)}`
      : '';

    if (isCacheable) {
      // Only the upstream `result` value is cached, never the envelope:
      // an envelope would replay the original requester's id (and, worse,
      // a transient upstream error) to every later caller within the TTL.
      const cachedResult = cache.get<unknown>(cacheKey);
      if (cachedResult !== undefined) {
        return { jsonrpc: '2.0', id, result: cachedResult };
      }
    }

    const order = isPrimaryOnlyMethod(method)
      ? attemptOrder.filter((url) => url === CONFIG.RPC_ENDPOINTS[network][0])
      : attemptOrder.slice(0, 2);
    if (order.length === 0) throw new HttpError(503, 'Primary RPC endpoint is not ready');

    let lastError: Error | undefined;
    let result: unknown;
    let chosenUrl: string | undefined;
    for (const url of order) {
      try {
        result = await this.makeRPCCall(url, method, params, id, clientKey);
        chosenUrl = url;
        break;
      } catch (err) {
        // Admission is process-wide, so retrying another endpoint cannot help
        // and would only add work while the proxy is saturated.
        if (err instanceof HttpError && (err.status === 503 || err.status === 429)) throw err;
        lastError = toError(err);
      }
    }

    if (chosenUrl === undefined) {
      // Defensive: in current code paths `order` is always non-empty (we
      // throw earlier if `attemptOrder` is empty), so the loop runs at least
      // once and either sets `chosenUrl` or `lastError`. The fallback Error
      // is belt-and-braces for future refactors that might widen this path;
      // never throw undefined.
      throw lastError ?? new Error('No endpoints attempted');
    }

    if (isCacheable && isRecord(result) && result.error === undefined && 'result' in result) {
      cache.set(cacheKey, result.result);
    }
    if (method === 'qrl_maxPriorityFeePerGas') {
      const cap = CONFIG.RPC_MAX_SUGGESTED_TIP[network];
      const { response, cappedFrom } = capSuggestedTip(result, cap);
      if (cappedFrom !== null) logCappedTip(network, cappedFrom, cap);
      return response;
    }
    return result;
  }
}

export const rpcService = new RPCService();
