import { isRecord } from '../../utils/guards.js';

const HEX_QUANTITY = /^0x[0-9a-f]{1,64}$/i;

/**
 * Lower a node's suggested tip (`qrl_maxPriorityFeePerGas`) to `cap`.
 *
 * The suggestion follows what recent blocks paid, so on a quiet network a few
 * senders with a fixed high tip can move it far above what inclusion needs.
 *
 * The value only ever goes down. Every other answer (an error, a shape this
 * does not recognise, a suggestion at or below the cap) comes back as the same
 * object: an error here would push clients onto their gas-price fallback.
 */
export function capSuggestedTip(
  response: unknown,
  cap: bigint | null
): { response: unknown; cappedFrom: bigint | null } {
  if (cap === null || !isRecord(response)) return { response, cappedFrom: null };
  const { result } = response;
  if (typeof result !== 'string' || !HEX_QUANTITY.test(result)) {
    return { response, cappedFrom: null };
  }
  const suggested = BigInt(result);
  if (suggested <= cap) return { response, cappedFrom: null };
  return {
    response: { ...response, result: `0x${cap.toString(16)}` },
    cappedFrom: suggested,
  };
}
