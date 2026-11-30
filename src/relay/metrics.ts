/**
 * Prometheus metrics for the relay server.
 * Exposes counters, gauges, and histograms for monitoring.
 */
import { Registry, Gauge, Counter, Histogram, collectDefaultMetrics } from 'prom-client';

const register = new Registry();

// Collect default Node.js metrics (CPU, memory, event loop, etc.)
collectDefaultMetrics({ register });

// --- Gauges (current values) ---

export const activeChannels = new Gauge({
  name: 'relay_active_channels',
  help: 'Number of active relay channels',
  registers: [register],
});

export const activeSockets = new Gauge({
  name: 'relay_active_sockets',
  help: 'Number of active socket connections',
  registers: [register],
});

export const bufferedMessages = new Gauge({
  name: 'relay_buffered_messages',
  help: 'Total number of buffered messages across all channels',
  registers: [register],
});

export const bufferedBytes = new Gauge({
  name: 'relay_buffered_bytes',
  help: 'Total buffered relay payload bytes across all channels',
  registers: [register],
});

export const directInflightBytes = new Gauge({
  name: 'relay_direct_inflight_bytes',
  help: 'Relay payload bytes reserved until target transport drain',
  registers: [register],
});

export const handedEntries = new Gauge({
  name: 'relay_handed_entries',
  help: 'Entries handed to a receiver and retained until it confirms them',
  registers: [register],
});

export const handedBytes = new Gauge({
  name: 'relay_handed_bytes',
  help: 'Payload bytes of handed entries awaiting receiver confirmation',
  registers: [register],
});

// --- Counters (cumulative) ---

export const messagesRouted = new Counter({
  name: 'relay_messages_routed_total',
  help: 'Total messages routed through the relay',
  labelNames: ['status'],
  registers: [register],
});

export const connectionsTotal = new Counter({
  name: 'relay_connections_total',
  help: 'Total socket connections',
  registers: [register],
});

export const rateLimitHits = new Counter({
  name: 'relay_rate_limit_hits_total',
  help: 'Total rate limit rejections',
  labelNames: ['bucket'],
  registers: [register],
});

export const channelJoins = new Counter({
  name: 'relay_channel_joins_total',
  help: 'Total channel join operations',
  labelNames: ['status'],
  registers: [register],
});

export const redeliveredEntries = new Counter({
  name: 'relay_redelivered_entries_total',
  help: 'Entries listed again to a rejoining receiver after an earlier hand-over',
  registers: [register],
});

export const deliveryAcks = new Counter({
  name: 'relay_delivery_acks_total',
  help: 'delivery_ack events by result',
  labelNames: ['result'],
  registers: [register],
});

export const evictedEntries = new Counter({
  name: 'relay_evicted_entries_total',
  help: 'Entries dropped without confirmation, by reason and state',
  labelNames: ['reason', 'state'],
  registers: [register],
});

export const roomLeaveFailures = new Counter({
  name: 'relay_room_leave_failures_total',
  help: 'Room leaves that failed after a channel switch (the socket is disconnected)',
  registers: [register],
});

export const redeliveryJoins = new Counter({
  name: 'relay_redelivery_joins_total',
  help: 'Successful joins by redelivery mode',
  labelNames: ['mode'],
  registers: [register],
});

// --- Histograms ---

export const messageSize = new Histogram({
  name: 'relay_message_size_bytes',
  help: 'Size of messages in bytes',
  buckets: [100, 500, 1000, 5000, 10000, 50000, 100000, 256000],
  registers: [register],
});

export { register };
