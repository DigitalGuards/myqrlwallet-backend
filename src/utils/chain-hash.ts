/**
 * Block and transaction hashes as the proxy accepts them: `0x` followed by
 * exactly 64 hex digits (32 bytes) or exactly 128 hex digits (64 bytes).
 *
 * The QRL 2.0 test network with Keccak-512 hashes (chain 3151910) uses the
 * 64-byte width for blocks and transactions. The previous test network
 * (chain 3151909) still uses 32 bytes and keeps its route until it is
 * removed; drop the 32-byte alternative in that same cleanup. Each node
 * rejects a hash of the other width on its own, so one shared pattern is
 * enough for every route.
 */
export const CHAIN_HASH_PATTERN = /^0x(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{128})$/;

export function isChainHash(value: unknown): value is string {
  return typeof value === 'string' && CHAIN_HASH_PATTERN.test(value);
}
