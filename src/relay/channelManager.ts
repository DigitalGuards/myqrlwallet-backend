/**
 * Channel Manager - Manages relay channel lifecycle, participant tracking,
 * message buffering, and TTL cleanup for the QRL Connect protocol.
 */

import { CONFIG } from '../config/index.js';
import { randomEpoch } from '../crypto/primitives.js';
import { isRecord } from '../utils/guards.js';
import * as metrics from './metrics.js';

const CHANNEL_TTL_MS = 30 * 60 * 1000; // 30 minutes inactivity
const MAX_PARTICIPANTS = 2;
const MAX_BUFFERED_MESSAGES = 50;
const BUFFER_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CLEANUP_INTERVAL_MS = 60 * 1000; // Run cleanup every minute
// How long an explicit "terminated" tombstone is retained after the channel
// empties. A dApp that re-joins within this window learns the session was
// torn down on purpose (so it drops its stored session immediately) instead
// of sitting on a liveness timeout. Kept generous but bounded so tombstones
// cannot grow without limit; a dApp re-joining after this simply finds no
// wallet present and falls back to QR via the normal liveness path.
const TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
// Hard cap on retained tombstones. Terminated channels are excluded from the
// active-channel admission count, so without this an attacker could create +
// immediately close channels in a loop and accumulate unbounded tombstones
// (each held for TOMBSTONE_TTL_MS) until the relay exhausts memory. When the
// cap is exceeded the oldest tombstone is evicted; a dApp re-joining an evicted
// channel simply finds no wallet and falls back to QR via the liveness path.
const MAX_TOMBSTONES = 20000;
// ML-KEM-768 public key is 1184 bytes → ~1580 chars base64. Cap at 2048
// raw bytes (~2730 chars) so a future KEM doesn't require a protocol
// change on the relay, but tightly enough that a malicious client can't
// bloat channel state.
const MAX_PUBLIC_KEY_BYTES = 2048;

export type ClientType = 'dapp' | 'wallet';

export function isClientType(value: unknown): value is ClientType {
  return value === 'dapp' || value === 'wallet';
}

export interface Participant {
  clientType: ClientType;
  joinedAt: number;
}

/** Exact message shape retained or relayed after wire validation. */
export interface RelayPayload {
  id: string;
  clientType: ClientType;
  message: unknown;
  seq?: number;
}

/** Largest receiver claim the relay accepts (numbers stay far below 2^53). */
export const MAX_CLAIM_NUMBER = 2 ** 48;
const EPOCH_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidEpoch(value: unknown): value is string {
  return typeof value === 'string' && EPOCH_PATTERN.test(value);
}

/** Redelivery state a receiver sends with its join (`redelivery` field, v1). */
export interface RedeliveryClaim {
  epoch: string | null;
  last: number;
}

/** Epoch and number the relay stamps on an envelope for a capable receiver. */
export interface DeliveryStamp {
  epoch: string;
  number: number;
}

/** Join acknowledgement field that tells a receiver redelivery is active. */
export interface RedeliveryAck {
  v: 1;
  epoch: string;
  through: number;
}

export type DeliveryEnvelope = RelayPayload & { deliveryEpoch: string; deliveryNumber: number };

/**
 * Narrow the untrusted `redelivery` join field. Returns null for anything
 * that is not a valid v1 claim, which the relay then treats as a legacy join.
 */
export function parseRedeliveryClaim(value: unknown): RedeliveryClaim | null {
  if (!isRecord(value) || value.v !== 1) return null;
  const { epoch, last } = value;
  if (epoch !== null && !isValidEpoch(epoch)) return null;
  if (typeof last !== 'number' || !Number.isSafeInteger(last) || last < 0) return null;
  if (last > MAX_CLAIM_NUMBER) return null;
  return { epoch, last };
}

/** Build the numbered envelope for a capable receiver without touching the stored payload. */
export function toDeliveryEnvelope(data: RelayPayload, stamp: DeliveryStamp): DeliveryEnvelope {
  return { ...data, deliveryEpoch: stamp.epoch, deliveryNumber: stamp.number };
}

/** One accepted message kept by the relay (pending, or handed and awaiting confirmation). */
interface BufferedMessage {
  data: RelayPayload;
  targetClientType: ClientType;
  timestamp: number;
  sizeBytes: number;
  sourceIp: string;
  channel: Channel;
  /** Per-direction delivery number, assigned when the relay accepted the message. */
  number: number;
  /** Written or returned at least once. Only entries for a capable receiver stay in this state. */
  handed: boolean;
  /**
   * The entry backs the live reservation of its target: its frame may still be
   * in the transport. It counts as in-flight, so no budget shortage releases it.
   */
  inflight: boolean;
}

/** Redelivery bookkeeping for one direction (named by its receiver role). */
interface Direction {
  next: number;
  handed: number;
  acked: number;
  capable: boolean;
}

/** The oldest handed entry that does not back a live reservation. */
function firstReleasable(
  entries: ReadonlySet<BufferedMessage> | undefined
): BufferedMessage | undefined {
  if (!entries) return undefined;
  for (const entry of entries) {
    if (!entry.inflight) return entry;
  }
  return undefined;
}

function newDirection(): Direction {
  return { next: 1, handed: 0, acked: 0, capable: false };
}

type EvictionReason = 'count' | 'age' | 'budget' | 'join' | 'close';

interface Channel {
  participants: Map<string, Participant>;
  lastActivity: number;
  /** Accepted messages for both directions in acceptance order (pending and handed). */
  messageBuffer: BufferedMessage[];
  bufferedBytes: number;
  directInflightBytes: number;
  /** Monotonic sequence numbers per sender socketId */
  seqNumbers: Map<string, number>;
  /** dApp's base64-encoded KEM public key. */
  publicKey: string | null;
  /** Set when a participant explicitly closed the channel. */
  terminated: boolean;
  /** When the channel was terminated (for tombstone TTL). */
  terminatedAt: number;
  /** Normalized address of the client whose join created the channel. */
  creatorIp: string | null;
  /** Redelivery epoch: fixed for the life of this record. */
  epoch: string;
  /** Per-direction numbering and confirmation state, keyed by receiver role. */
  directions: Record<ClientType, Direction>;
}

export interface JoinSuccess {
  success: true;
  bufferedMessages: unknown[];
  channelPublicKey: string | null;
  participants: ClientType[];
  terminated: boolean;
  /** Present only when the join carried a valid `redelivery` claim and the switch is on. */
  redelivery?: RedeliveryAck;
}

export interface JoinFailure {
  success: false;
  error: string;
}

export type JoinResult = JoinSuccess | JoinFailure;

export interface RouteResult {
  targetSocketId?: string;
  backpressuredSocketId?: string;
  buffered: boolean;
  error?: string;
  /** Set for a direct delivery to a receiver that negotiated redelivery. */
  delivery?: DeliveryStamp;
  targetClientType?: ClientType;
}

/** A buffered message promoted into the live reservation. */
export interface AdvancedDelivery {
  data: RelayPayload;
  delivery?: DeliveryStamp;
}

export interface ChannelStats {
  activeChannels: number;
  totalParticipants: number;
  totalBufferedMessages: number;
  totalBufferedBytes: number;
  totalDirectInflightBytes: number;
  totalHandedEntries: number;
  totalHandedBytes: number;
}

export interface ChannelManagerOptions {
  isSocketActive?: (socketId: string) => boolean;
  canSocketReceive?: (socketId: string) => boolean;
  /** Live channels one creator address may hold. Unset means no per-address cap. */
  maxChannelsPerIp?: number;
}

interface DirectDeliveryReservation {
  channel: Channel;
  sourceIp: string;
  sizeBytes: number;
  /** Set for a capable receiver, whose frame is kept as an entry and holds no reserved bytes. */
  entry?: BufferedMessage;
}

class ChannelManager {
  channels = new Map<string, Channel>();
  /** FIFO of terminated channelIds, for tombstone eviction. */
  terminatedOrder: string[] = [];
  isSocketActive: (socketId: string) => boolean;
  canSocketReceive: (socketId: string) => boolean;
  maxChannelsPerIp: number;
  totalBufferedBytes = 0;
  totalDirectInflightBytes = 0;
  directDeliveries = new Map<string, DirectDeliveryReservation>();
  /** Combined buffered plus live-egress bytes retained on behalf of each IP. */
  bufferedBytesByIp = new Map<string, number>();
  /** Handed entries (kept until the receiver confirms), oldest hand-over first. */
  private handedGlobal = new Set<BufferedMessage>();
  private handedByIp = new Map<string, Set<BufferedMessage>>();
  private handedBytes = 0;
  private cleanupTimer: NodeJS.Timeout | null;

  constructor(options: ChannelManagerOptions = {}) {
    this.isSocketActive = options.isSocketActive ?? (() => false);
    this.canSocketReceive = options.canSocketReceive ?? (() => true);
    this.maxChannelsPerIp = options.maxChannelsPerIp ?? Number.POSITIVE_INFINITY;
    this.cleanupTimer = setInterval(() => {
      this.cleanup();
    }, CLEANUP_INTERVAL_MS);
  }

  /**
   * Join or create a channel. Returns buffered messages if any and, for
   * wallet joins, the dApp's public key bound to the channel.
   *
   * v2 protocol: the dApp uploads its KEM public key with its first
   * join_channel. The relay binds that PK to the channel and serves it
   * to the wallet on its join. The QR carries only `SHA-256(label||cid||pk)`
   * so the wallet can verify the served PK against that out-of-band
   * commitment. That means:
   *  - An attacker can't substitute the PK via the relay (fp mismatch).
   *  - The PK is no longer carried in the QR (24x smaller URI).
   *
   * `publicKeyBase64` is dApp-only and ignored for wallet joins. First dApp
   * sets it; later dApp joins must match the stored value (protects against
   * impersonation attempts on stale channels).
   */
  join(
    channelId: string,
    socketId: string,
    clientType: ClientType,
    publicKeyBase64?: string,
    creatorIp?: string,
    redelivery?: RedeliveryClaim | null
  ): JoinResult {
    let canonicalPublicKey: string | undefined;
    if (
      clientType === 'dapp' &&
      typeof publicKeyBase64 === 'string' &&
      publicKeyBase64.length > 0
    ) {
      // Validate before allocating a channel. Otherwise invalid keys on fresh
      // channel IDs leave empty channel records behind until the 30-minute TTL.
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(publicKeyBase64)) {
        return { success: false, error: 'Public key is not valid base64' };
      }
      const decoded = Buffer.from(publicKeyBase64, 'base64');
      if (decoded.length === 0) {
        return { success: false, error: 'Public key is empty' };
      }
      if (decoded.length > MAX_PUBLIC_KEY_BYTES) {
        return { success: false, error: 'Public key exceeds size limit' };
      }
      canonicalPublicKey = decoded.toString('base64');
    }

    let channel = this.channels.get(channelId);

    // Re-join to an explicitly closed channel: report the tombstone so the
    // (re)joining peer drops its stored session, but do NOT resurrect it or
    // add a participant. Parking a socket in a dead channel would both skip
    // the active-channel admission cap (getChannelInfo stays truthy) and let
    // an attacker loop join->close to flood the tombstone FIFO.
    if (channel?.terminated) {
      return {
        success: true,
        bufferedMessages: [],
        channelPublicKey: null,
        participants: [],
        terminated: true,
      };
    }

    if (!channel) {
      if (
        creatorIp !== undefined &&
        this.countLiveChannelsCreatedBy(creatorIp) >= this.maxChannelsPerIp
      ) {
        return { success: false, error: 'Too many open channels from this address' };
      }
      channel = {
        participants: new Map<string, Participant>(),
        lastActivity: Date.now(),
        messageBuffer: [],
        bufferedBytes: 0,
        directInflightBytes: 0,
        seqNumbers: new Map<string, number>(),
        publicKey: null,
        terminated: false,
        terminatedAt: 0,
        creatorIp: creatorIp ?? null,
        epoch: randomEpoch(),
        directions: { dapp: newDirection(), wallet: newDirection() },
      };
      this.channels.set(channelId, channel);
    }

    // Once a dApp key is bound, every dApp join must present it. Without
    // this check a join that omits the key would skip the binding comparison
    // below and could claim the dApp slot.
    if (clientType === 'dapp' && channel.publicKey !== null && canonicalPublicKey === undefined) {
      return { success: false, error: 'dApp public key required for this channel' };
    }

    const existingParticipant = channel.participants.get(socketId);
    if (existingParticipant && existingParticipant.clientType !== clientType) {
      return {
        success: false,
        error: 'A participant cannot change clientType while joined',
      };
    }

    // Prevent active participant hijacking by requiring stale socket replacement only.
    for (const [existingSocketId, participant] of channel.participants) {
      if (participant.clientType === clientType && existingSocketId !== socketId) {
        if (this.isSocketActive(existingSocketId)) {
          return {
            success: false,
            error: `A ${clientType} participant is already connected`,
          };
        }
        // Allow replacing stale/disconnected participant socket.
        channel.participants.delete(existingSocketId);
        channel.seqNumbers.delete(existingSocketId);
        this.releaseDirectDelivery(existingSocketId);
        break;
      }
    }

    if (!channel.participants.has(socketId) && channel.participants.size >= MAX_PARTICIPANTS) {
      return { success: false, error: 'Channel is full (max 2 participants)' };
    }

    // Bind the dApp PK on first dApp join. Reject mismatches so a hijack
    // attempt (someone else trying to claim the same channelId with a
    // different PK) fails loudly instead of silently routing the wallet
    // to an attacker.
    if (canonicalPublicKey !== undefined) {
      if (channel.publicKey === null) {
        channel.publicKey = canonicalPublicKey;
      } else if (channel.publicKey !== canonicalPublicKey) {
        return {
          success: false,
          error: 'Channel is already bound to a different dApp public key',
        };
      }
    }

    // Note: a wallet may legitimately join a channel with no PK bound;
    // either the dApp hasn't arrived yet (fresh scan race), or the relay
    // restarted and forgot the binding (wallet has a persisted session
    // and doesn't need to re-verify). The wallet's join ack carries
    // `channelPublicKey: null` in both cases; the wallet decides what to
    // do with that based on whether it's in a fresh-handshake flow.

    channel.participants.set(socketId, { clientType, joinedAt: Date.now() });
    channel.lastActivity = Date.now();

    // Deliver buffered messages for this client type. A receiver that sent no
    // valid `redelivery` claim gets the plain list and nothing stays behind
    // (R6). A receiver that did gets every retained entry above its confirmed
    // position, numbered, and the entries stay until it confirms them (R5).
    const direction = channel.directions[clientType];
    let buffered: unknown[];
    let redeliveryAck: RedeliveryAck | undefined;
    // A claim for this record's epoch that is above the highest number the
    // relay has issued for the direction cannot come from an honest receiver.
    // It is treated as invalid, so the join is a legacy join.
    const claimAhead =
      redelivery !== null &&
      redelivery !== undefined &&
      redelivery.epoch === channel.epoch &&
      redelivery.last > direction.next - 1;
    if (redelivery && !claimAhead) {
      redeliveryAck = this.joinCapable(channel, clientType, direction, redelivery);
      buffered = this.listAboveAcked(channel, clientType, direction);
    } else {
      buffered = this.joinLegacy(channel, clientType, direction);
    }

    // Roster of the OTHER participants' client types, so a (re)joining peer
    // can immediately tell whether its counterparty is present rather than
    // waiting on a future participants_changed event that may never come
    // (e.g. the wallet left while the dApp tab was closed). Computed after
    // adding self, then filtered to exclude self.
    const counterpartyTypes: ClientType[] = [];
    for (const [sid, p] of channel.participants) {
      if (sid !== socketId) counterpartyTypes.push(p.clientType);
    }

    return {
      success: true,
      bufferedMessages: buffered,
      channelPublicKey: channel.publicKey,
      participants: counterpartyTypes,
      terminated: channel.terminated,
      ...(redeliveryAck ? { redelivery: redeliveryAck } : {}),
    };
  }

  /** R6: legacy join. Returns the pending entries in today's plain form and keeps nothing. */
  private joinLegacy(channel: Channel, clientType: ClientType, direction: Direction): unknown[] {
    direction.capable = false;
    const returned: RelayPayload[] = [];
    const kept: BufferedMessage[] = [];
    for (const msg of channel.messageBuffer) {
      if (msg.targetClientType !== clientType) {
        kept.push(msg);
      } else if (msg.handed) {
        this.dropEntryAccounting(channel, msg, 'join');
      } else {
        returned.push(msg.data);
        this.dropEntryAccounting(channel, msg);
      }
    }
    channel.messageBuffer = kept;
    direction.acked = direction.next - 1;
    direction.handed = direction.next - 1;
    return returned;
  }

  /** R5: apply the receiver's claim, then report where the relay stands. */
  private joinCapable(
    channel: Channel,
    clientType: ClientType,
    direction: Direction,
    claim: RedeliveryClaim
  ): RedeliveryAck {
    direction.capable = true;
    if (claim.epoch === channel.epoch) {
      this.releaseUpTo(channel, clientType, claim.last);
      direction.acked = Math.max(direction.acked, claim.last);
      direction.handed = Math.max(direction.handed, claim.last);
    }
    return { v: 1, epoch: channel.epoch, through: direction.acked };
  }

  /** The numbered list for a capable join. Listed entries count as handed. */
  private listAboveAcked(
    channel: Channel,
    clientType: ClientType,
    direction: Direction
  ): DeliveryEnvelope[] {
    const listed: DeliveryEnvelope[] = [];
    let redelivered = 0;
    for (const msg of channel.messageBuffer) {
      if (msg.targetClientType !== clientType) continue;
      if (msg.handed && msg.number <= direction.acked) continue;
      if (msg.handed) redelivered += 1;
      else this.markHanded(msg);
      direction.handed = Math.max(direction.handed, msg.number);
      listed.push(toDeliveryEnvelope(msg.data, { epoch: channel.epoch, number: msg.number }));
    }
    if (redelivered > 0) metrics.redeliveredEntries.inc(redelivered);
    return listed;
  }

  /** Release every entry of a direction with a number at or below `through`. */
  private releaseUpTo(
    channel: Channel,
    clientType: ClientType,
    through: number,
    onlyHanded = false
  ): void {
    channel.messageBuffer = channel.messageBuffer.filter((msg) => {
      if (msg.targetClientType !== clientType || msg.number > through) return true;
      if (onlyHanded && !msg.handed) return true;
      this.dropEntryAccounting(channel, msg);
      return false;
    });
  }

  /**
   * R7: a receiver confirms everything up to `through`. Counts only from the
   * socket holding the role, with redelivery negotiated, for this record's
   * epoch, and for a number the relay has handed out and not yet confirmed.
   */
  confirm(
    channelId: string,
    socketId: string,
    epoch: string,
    through: number
  ): 'accepted' | 'pending_kept' | 'ignored' {
    const channel = this.channels.get(channelId);
    if (!channel || channel.terminated) return 'ignored';
    const participant = channel.participants.get(socketId);
    if (!participant) return 'ignored';
    const direction = channel.directions[participant.clientType];
    if (!direction.capable || epoch !== channel.epoch) return 'ignored';
    if (!(through > direction.acked && through <= direction.handed)) return 'ignored';
    // Only handed entries are released. A pending entry at or below `through`
    // was never sent and stays (the receiver's filter discards it if it is).
    const pendingBelow = channel.messageBuffer.some(
      (msg) =>
        msg.targetClientType === participant.clientType && !msg.handed && msg.number <= through
    );
    this.releaseUpTo(channel, participant.clientType, through, true);
    direction.acked = through;
    return pendingBelow ? 'pending_kept' : 'accepted';
  }

  /**
   * R9: a hand-off to a capable receiver failed. The entry goes back to
   * pending so the next join lists it.
   */
  revertHandoff(channelId: string, targetClientType: ClientType, number: number): void {
    const channel = this.channels.get(channelId);
    if (!channel) return;
    const entry = channel.messageBuffer.find(
      (msg) => msg.targetClientType === targetClientType && msg.number === number
    );
    if (entry?.handed) this.unmarkHanded(entry);
  }

  private countLiveChannelsCreatedBy(ip: string): number {
    let count = 0;
    for (const channel of this.channels.values()) {
      if (!channel.terminated && channel.creatorIp === ip) count += 1;
    }
    return count;
  }

  /**
   * Explicitly terminate a channel (wallet- or dApp-initiated disconnect /
   * "forget"). Marks a durable tombstone so a peer re-joining later learns
   * the session was torn down on purpose and drops its stored session,
   * instead of sitting on a liveness timeout or re-pairing a dead channel.
   * The tombstone is retained for TOMBSTONE_TTL_MS and is excluded from the
   * active-channel admission count so it cannot block new channels.
   */
  close(channelId: string): boolean {
    const channel = this.channels.get(channelId);
    // Only mark an existing channel. Never fabricate a tombstone for an
    // unknown channelId: a non-existent channel is already dead (a re-joining
    // peer sees no participants anyway), and creating one would let an
    // attacker fill memory with tombstones that bypass the channel cap.
    if (!channel) return false;
    // Idempotent: a channel can only be tombstoned once. Without this a
    // repeated close() (or a re-join->close loop on the same id) would push
    // duplicate entries into terminatedOrder and the FIFO eviction would then
    // flush out legitimate tombstones.
    if (channel.terminated) return false;
    channel.terminated = true;
    channel.terminatedAt = Date.now();
    channel.lastActivity = Date.now();
    // A terminated channel routes nothing, so drop its heavy state now rather
    // than holding it for TOMBSTONE_TTL_MS. The tombstone keeps only the
    // terminated flag + timestamps.
    for (const message of channel.messageBuffer) {
      this.dropEntryAccounting(channel, message, 'close');
    }
    channel.messageBuffer = [];
    channel.directions = { dapp: newDirection(), wallet: newDirection() };
    channel.participants.clear();
    channel.seqNumbers.clear();
    channel.publicKey = null;
    // Bound the number of retained tombstones (see MAX_TOMBSTONES). Evict the
    // oldest when over budget; entries already removed by the TTL cleanup are
    // skipped.
    this.terminatedOrder.push(channelId);
    while (this.terminatedOrder.length > MAX_TOMBSTONES) {
      const oldest = this.terminatedOrder.shift();
      if (oldest === undefined) break;
      const stale = this.channels.get(oldest);
      if (stale?.terminated) {
        this.channels.delete(oldest);
      }
    }
    return true;
  }

  /**
   * Remove a participant from their channel. Returns the removed participant
   * record, or null if this socket was not in the channel.
   */
  leave(socketId: string, channelId: string): Participant | null {
    const channel = this.channels.get(channelId);
    if (!channel) return null;

    const participant = channel.participants.get(socketId);
    if (!participant) return null;

    channel.participants.delete(socketId);
    channel.seqNumbers.delete(socketId);
    channel.lastActivity = Date.now();

    // Don't delete channel immediately - allow reconnection.
    // Cleanup timer will handle stale channels.
    return participant;
  }

  /**
   * Route a message to the counterparty in the channel.
   * If counterparty is disconnected, buffer the message.
   */
  routeMessage(
    channelId: string,
    senderSocketId: string,
    data: RelayPayload,
    sourceIp = 'unknown'
  ): RouteResult {
    const channel = this.channels.get(channelId);
    if (!channel) {
      return { buffered: false, error: 'Channel not found' };
    }

    // A terminated channel (explicit close / tombstone) is dead. Refuse to
    // route so a peer that never received or ignored the 'close' event cannot
    // keep using it until the 24h tombstone TTL expires.
    if (channel.terminated) {
      return { buffered: false, error: 'Channel terminated' };
    }

    const sender = channel.participants.get(senderSocketId);
    if (!sender) {
      return { buffered: false, error: 'Sender not in channel' };
    }

    if (data.clientType !== sender.clientType) {
      return { buffered: false, error: 'clientType does not match channel participant' };
    }

    channel.lastActivity = Date.now();

    // Replay protection: enforce monotonic sequence numbers per sender.
    // If the message includes a seq number, reject duplicates and out-of-order.
    if (data.seq !== undefined) {
      const lastSeq = channel.seqNumbers.get(senderSocketId) ?? -1;
      if (data.seq <= lastSeq) {
        return { buffered: false, error: 'Duplicate or out-of-order message (replay rejected)' };
      }
    }

    const sizeBytes = this.getSerializedSize(data);
    if (sizeBytes === null) {
      return { buffered: false, error: 'Message payload is not serializable' };
    }

    // Find counterparty (the other participant)
    let targetSocketId: string | null = null;

    for (const [sid] of channel.participants) {
      if (sid !== senderSocketId) {
        targetSocketId = sid;
        break;
      }
    }

    const otherClientType: ClientType = sender.clientType === 'dapp' ? 'wallet' : 'dapp';
    const direction = channel.directions[otherClientType];
    const capable = direction.capable;

    if (
      targetSocketId &&
      this.canSocketReceive(targetSocketId) &&
      !this.directDeliveries.has(targetSocketId) &&
      !this.hasPending(channel, otherClientType) &&
      this.admit(channel, sourceIp, sizeBytes, otherClientType, capable) === null
    ) {
      const number = direction.next++;
      direction.handed = Math.max(direction.handed, number);
      // A capable receiver's frame is kept as an entry (and counted once in the
      // buffer budgets) until confirmed, so its reservation holds no bytes. A
      // legacy receiver's frame is reserved exactly as before and forgotten.
      let reservedBytes = sizeBytes;
      let delivery: DeliveryStamp | undefined;
      let reservedEntry: BufferedMessage | undefined;
      if (capable) {
        this.evictLowestIfFull(channel, otherClientType);
        const entry: BufferedMessage = {
          data,
          targetClientType: otherClientType,
          timestamp: Date.now(),
          sizeBytes,
          sourceIp,
          channel,
          number,
          handed: false,
          inflight: false,
        };
        channel.messageBuffer.push(entry);
        this.retainBufferedBytes(channel, entry);
        this.markHanded(entry);
        entry.inflight = true;
        reservedEntry = entry;
        reservedBytes = 0;
        delivery = { epoch: channel.epoch, number };
      }
      const reservation: DirectDeliveryReservation = {
        channel,
        sourceIp,
        sizeBytes: reservedBytes,
        ...(reservedEntry ? { entry: reservedEntry } : {}),
      };
      this.directDeliveries.set(targetSocketId, reservation);
      if (reservedBytes > 0) {
        channel.directInflightBytes += reservedBytes;
        this.totalDirectInflightBytes += reservedBytes;
        this.retainIpBytes(sourceIp, reservedBytes);
      }
      if (data.seq !== undefined) channel.seqNumbers.set(senderSocketId, data.seq);
      return delivery
        ? { targetSocketId, buffered: false, delivery, targetClientType: otherClientType }
        : { targetSocketId, buffered: false };
    }

    // Counterparty is absent or its transport cannot accept a bounded direct
    // delivery. Retain the payload under the offline budgets. A live target
    // with an in-flight reservation consumes this buffer one message per
    // transport drain.
    const backpressuredSocketId = targetSocketId ?? undefined;
    const backpressureContext = backpressuredSocketId ? { backpressuredSocketId } : {};

    const refusal = this.admit(channel, sourceIp, sizeBytes, otherClientType, true);
    if (refusal !== null) {
      return { ...backpressureContext, buffered: false, error: refusal };
    }

    // Preserve the per-direction message-count cap by evicting the lowest
    // number (the budgets above already counted that removal).
    this.evictLowestIfFull(channel, otherClientType);

    const bufferedMessage: BufferedMessage = {
      data,
      targetClientType: otherClientType,
      timestamp: Date.now(),
      sizeBytes,
      sourceIp,
      channel,
      number: direction.next++,
      handed: false,
      inflight: false,
    };
    channel.messageBuffer.push(bufferedMessage);
    this.retainBufferedBytes(channel, bufferedMessage);
    if (data.seq !== undefined) channel.seqNumbers.set(senderSocketId, data.seq);

    return { ...backpressureContext, buffered: true };
  }

  /** True when a direction holds an entry that was never handed. A direct write must not overtake it. */
  private hasPending(channel: Channel, role: ClientType): boolean {
    return channel.messageBuffer.some((msg) => msg.targetClientType === role && !msg.handed);
  }

  /** The entry the count cap would evict for this direction, if it is full. */
  private lowestIfFull(channel: Channel, role: ClientType): BufferedMessage | undefined {
    let count = 0;
    let lowest: BufferedMessage | undefined;
    for (const msg of channel.messageBuffer) {
      if (msg.targetClientType !== role) continue;
      lowest ??= msg;
      count += 1;
    }
    return count >= MAX_BUFFERED_MESSAGES ? lowest : undefined;
  }

  private evictLowestIfFull(channel: Channel, role: ClientType): void {
    const lowest = this.lowestIfFull(channel, role);
    if (!lowest) return;
    channel.messageBuffer.splice(channel.messageBuffer.indexOf(lowest), 1);
    this.dropEntryAccounting(channel, lowest, 'count');
  }

  /**
   * Check the byte budgets for a message of `sizeBytes` and, before reporting a
   * shortage, release handed entries (oldest first) within the scope of the
   * budget that is short. `addsEntry` says whether the message will become a
   * buffered entry, in which case the count cap's eviction is counted as a
   * removal. Returns null when the message fits, else the refusal text.
   */
  private admit(
    channel: Channel,
    sourceIp: string,
    sizeBytes: number,
    role: ClientType,
    addsEntry: boolean
  ): string | null {
    for (;;) {
      const dirEvict = addsEntry ? this.lowestIfFull(channel, role) : undefined;
      const credits = dirEvict ? [dirEvict] : [];
      const short = this.shortage(channel, sourceIp, sizeBytes, credits);
      if (!short) return null;

      // 1. Release a handed entry (oldest first) within the short budget's scope.
      //    The entry backing a live reservation is in flight and stays.
      let victim: BufferedMessage | undefined;
      if (short.scope === 'channel') {
        victim = channel.messageBuffer.find((msg) => msg.handed && !msg.inflight);
      } else if (short.scope === 'ip') {
        victim = firstReleasable(this.handedByIp.get(sourceIp));
      } else {
        victim = firstReleasable(this.handedGlobal);
      }
      if (victim) {
        victim.channel.messageBuffer.splice(victim.channel.messageBuffer.indexOf(victim), 1);
        this.dropEntryAccounting(victim.channel, victim, 'budget');
        continue;
      }

      // 2. The relay's older rule: a channel holding 50 or more entries in total
      //    gives up its overall oldest entry, and that entry's bytes count as
      //    freed. It applies only when that is enough to take the message.
      if (addsEntry && channel.messageBuffer.length >= MAX_BUFFERED_MESSAGES) {
        const oldest = channel.messageBuffer.find((msg) => !msg.inflight && msg !== dirEvict);
        if (oldest && !this.shortage(channel, sourceIp, sizeBytes, [...credits, oldest])) {
          channel.messageBuffer.splice(channel.messageBuffer.indexOf(oldest), 1);
          this.dropEntryAccounting(channel, oldest, 'count');
          return null;
        }
      }
      return short.refusal;
    }
  }

  /** The first byte budget the message would exceed, given entries about to be removed. */
  private shortage(
    channel: Channel,
    sourceIp: string,
    sizeBytes: number,
    credits: BufferedMessage[]
  ): { refusal: string; scope: 'channel' | 'ip' | 'global' } | null {
    let freed = 0;
    let sourceFreed = 0;
    for (const entry of credits) {
      freed += entry.sizeBytes;
      if (entry.sourceIp === sourceIp) sourceFreed += entry.sizeBytes;
    }
    const sourceBytes = this.bufferedBytesByIp.get(sourceIp) ?? 0;
    if (
      channel.bufferedBytes + channel.directInflightBytes - freed + sizeBytes >
      CONFIG.RELAY_MAX_BUFFERED_BYTES_PER_CHANNEL
    ) {
      return { refusal: 'Channel buffered-byte capacity exceeded', scope: 'channel' };
    }
    if (sourceBytes - sourceFreed + sizeBytes > CONFIG.RELAY_MAX_BUFFERED_BYTES_PER_IP) {
      return { refusal: 'Per-IP buffered-byte capacity exceeded', scope: 'ip' };
    }
    if (
      this.totalBufferedBytes + this.totalDirectInflightBytes - freed + sizeBytes >
      CONFIG.RELAY_MAX_BUFFERED_BYTES_GLOBAL
    ) {
      return { refusal: 'Global buffered-byte capacity exceeded', scope: 'global' };
    }
    return null;
  }

  private markHanded(entry: BufferedMessage): void {
    if (entry.handed) return;
    entry.handed = true;
    this.handedGlobal.add(entry);
    let perIp = this.handedByIp.get(entry.sourceIp);
    if (!perIp) {
      perIp = new Set<BufferedMessage>();
      this.handedByIp.set(entry.sourceIp, perIp);
    }
    perIp.add(entry);
    this.handedBytes += entry.sizeBytes;
    this.refreshHandedGauges();
  }

  private unmarkHanded(entry: BufferedMessage): void {
    if (!entry.handed) return;
    entry.handed = false;
    this.handedGlobal.delete(entry);
    const perIp = this.handedByIp.get(entry.sourceIp);
    if (perIp) {
      perIp.delete(entry);
      if (perIp.size === 0) this.handedByIp.delete(entry.sourceIp);
    }
    this.handedBytes = Math.max(0, this.handedBytes - entry.sizeBytes);
    this.refreshHandedGauges();
  }

  private refreshHandedGauges(): void {
    metrics.handedEntries.set(this.handedGlobal.size);
    metrics.handedBytes.set(this.handedBytes);
  }

  /**
   * Release an entry's byte accounting and handed registration. The caller
   * removes it from `channel.messageBuffer`. `reason` is set when the entry is
   * dropped without having been delivered or confirmed.
   */
  private dropEntryAccounting(
    channel: Channel,
    entry: BufferedMessage,
    reason?: EvictionReason
  ): void {
    if (reason) {
      metrics.evictedEntries.inc({ reason, state: entry.handed ? 'handed' : 'pending' });
    }
    this.unmarkHanded(entry);
    this.releaseBufferedBytes(channel, entry);
  }

  /** Release the one bounded live-egress reservation for a target socket. */
  releaseDirectDelivery(socketId: string): void {
    const reservation = this.directDeliveries.get(socketId);
    if (!reservation) return;
    this.directDeliveries.delete(socketId);
    if (reservation.entry) reservation.entry.inflight = false;
    reservation.channel.directInflightBytes = Math.max(
      0,
      reservation.channel.directInflightBytes - reservation.sizeBytes
    );
    this.totalDirectInflightBytes = Math.max(
      0,
      this.totalDirectInflightBytes - reservation.sizeBytes
    );
    if (reservation.sizeBytes > 0) this.releaseIpBytes(reservation.sourceIp, reservation.sizeBytes);
  }

  /**
   * Complete a target's in-flight delivery and reserve its oldest buffered
   * message for the next transport write. The buffered-to-direct transition
   * preserves every byte budget while keeping at most one live reservation.
   */
  advanceDirectDelivery(socketId: string): RelayPayload | null {
    return this.advanceDelivery(socketId)?.data ?? null;
  }

  /**
   * Like advanceDirectDelivery, and also reports the delivery stamp when the
   * target negotiated redelivery. A capable target's entry stays retained
   * (handed) until it confirms; a legacy target's entry moves into the
   * reservation as before.
   */
  advanceDelivery(socketId: string): AdvancedDelivery | null {
    const reservation = this.directDeliveries.get(socketId);
    if (!reservation) return null;

    const { channel } = reservation;
    const participant = channel.participants.get(socketId);
    this.releaseDirectDelivery(socketId);
    if (!participant || channel.terminated) return null;

    const nextIndex = channel.messageBuffer.findIndex(
      (message) => message.targetClientType === participant.clientType && !message.handed
    );
    if (nextIndex < 0) return null;
    const next = channel.messageBuffer[nextIndex];
    if (!next) return null;

    const direction = channel.directions[participant.clientType];
    direction.handed = Math.max(direction.handed, next.number);

    if (direction.capable) {
      this.markHanded(next);
      next.inflight = true;
      this.directDeliveries.set(socketId, {
        channel,
        sourceIp: next.sourceIp,
        sizeBytes: 0,
        entry: next,
      });
      return { data: next.data, delivery: { epoch: channel.epoch, number: next.number } };
    }

    channel.messageBuffer.splice(nextIndex, 1);
    this.releaseBufferedBytes(channel, next);
    this.directDeliveries.set(socketId, {
      channel,
      sourceIp: next.sourceIp,
      sizeBytes: next.sizeBytes,
    });
    channel.directInflightBytes += next.sizeBytes;
    this.totalDirectInflightBytes += next.sizeBytes;
    this.retainIpBytes(next.sourceIp, next.sizeBytes);
    return { data: next.data };
  }

  hasDirectDelivery(socketId: string): boolean {
    return this.directDeliveries.has(socketId);
  }

  private getSerializedSize(data: RelayPayload): number | null {
    try {
      const serialized = JSON.stringify(data);
      return typeof serialized === 'string' ? Buffer.byteLength(serialized, 'utf8') : null;
    } catch {
      return null;
    }
  }

  private retainBufferedBytes(channel: Channel, message: BufferedMessage): void {
    channel.bufferedBytes += message.sizeBytes;
    this.totalBufferedBytes += message.sizeBytes;
    this.retainIpBytes(message.sourceIp, message.sizeBytes);
  }

  private releaseBufferedBytes(channel: Channel, message: BufferedMessage): void {
    channel.bufferedBytes = Math.max(0, channel.bufferedBytes - message.sizeBytes);
    this.totalBufferedBytes = Math.max(0, this.totalBufferedBytes - message.sizeBytes);
    this.releaseIpBytes(message.sourceIp, message.sizeBytes);
  }

  private retainIpBytes(sourceIp: string, sizeBytes: number): void {
    this.bufferedBytesByIp.set(sourceIp, (this.bufferedBytesByIp.get(sourceIp) ?? 0) + sizeBytes);
  }

  private releaseIpBytes(sourceIp: string, sizeBytes: number): void {
    const ipBytes = (this.bufferedBytesByIp.get(sourceIp) ?? 0) - sizeBytes;
    if (ipBytes > 0) this.bufferedBytesByIp.set(sourceIp, ipBytes);
    else this.bufferedBytesByIp.delete(sourceIp);
  }

  /**
   * Get channel info for debugging/monitoring.
   */
  getChannelInfo(channelId: string): {
    participantCount: number;
    bufferedMessages: number;
    lastActivity: number;
    age: number;
  } | null {
    const channel = this.channels.get(channelId);
    if (!channel) return null;

    return {
      participantCount: channel.participants.size,
      bufferedMessages: channel.messageBuffer.filter((msg) => !msg.handed).length,
      lastActivity: channel.lastActivity,
      age: Date.now() - channel.lastActivity,
    };
  }

  /**
   * Find which channel a socket belongs to.
   */
  findChannelBySocket(socketId: string): string | null {
    for (const [channelId, channel] of this.channels) {
      if (channel.participants.has(socketId)) {
        return channelId;
      }
    }
    return null;
  }

  /**
   * Cleanup stale channels and expired buffered messages.
   */
  cleanup(): void {
    const now = Date.now();

    for (const [channelId, channel] of this.channels) {
      // Remove expired buffered messages and release every byte-accounting
      // bucket at the same time.
      const retained: BufferedMessage[] = [];
      for (const message of channel.messageBuffer) {
        if (now - message.timestamp < BUFFER_TTL_MS) retained.push(message);
        else this.dropEntryAccounting(channel, message, 'age');
      }
      channel.messageBuffer = retained;

      // Terminated tombstones live on their own (longer) TTL so a dApp that
      // re-joins within a day still learns the session was closed on purpose.
      // Delete strictly on age regardless of participant count: a lingering
      // participant (or a socket leak) must not pin a tombstone in memory
      // forever.
      if (channel.terminated) {
        if (now - channel.terminatedAt > TOMBSTONE_TTL_MS) {
          this.channels.delete(channelId);
        }
        continue;
      }

      // Remove channels inactive beyond TTL with no participants
      if (channel.participants.size === 0 && now - channel.lastActivity > CHANNEL_TTL_MS) {
        this.channels.delete(channelId);
      }
    }

    // Keep the tombstone FIFO in sync with the TTL deletions above so it does
    // not retain references to channels that no longer exist.
    if (this.terminatedOrder.length > 0) {
      this.terminatedOrder = this.terminatedOrder.filter((id) => this.channels.has(id));
    }
  }

  /**
   * Get stats for health check / monitoring.
   */
  getStats(): ChannelStats {
    let totalParticipants = 0;
    let totalBuffered = 0;

    for (const channel of this.channels.values()) {
      totalParticipants += channel.participants.size;
      for (const msg of channel.messageBuffer) {
        if (!msg.handed) totalBuffered += 1;
      }
    }

    return {
      activeChannels: this.channels.size,
      totalParticipants,
      totalBufferedMessages: totalBuffered,
      totalBufferedBytes: Math.max(0, this.totalBufferedBytes - this.handedBytes),
      totalDirectInflightBytes: this.totalDirectInflightBytes,
      totalHandedEntries: this.handedGlobal.size,
      totalHandedBytes: this.handedBytes,
    };
  }

  /**
   * Get the number of live (non-terminated) channels, used for admission
   * control before creating new channels. Terminated tombstones are excluded
   * so a burst of closes cannot exhaust the active-channel budget. Bounded by
   * the channel cap, so the linear scan is cheap.
   */
  getActiveChannelCount(): number {
    let count = 0;
    for (const channel of this.channels.values()) {
      if (!channel.terminated) count += 1;
    }
    return count;
  }

  /**
   * Shutdown cleanup timer.
   */
  destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.totalBufferedBytes = 0;
    this.totalDirectInflightBytes = 0;
    this.directDeliveries.clear();
    this.bufferedBytesByIp.clear();
    this.handedGlobal.clear();
    this.handedByIp.clear();
    this.handedBytes = 0;
    this.refreshHandedGauges();
  }
}

export { ChannelManager };
