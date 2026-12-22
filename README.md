# MyQRLWallet Backend

Backend API service for [MyQRLWallet](https://qrlwallet.com) - a web wallet for the QRL blockchain.

**Production**: https://qrlwallet.com/api

## Features

The backend provides two main services:

### 1. RPC Proxy (`POST /api/qrl-rpc/:network`)

- Routes JSON-RPC calls to QRL blockchain nodes
- Supports testnet and mainnet RPC endpoints
- Response caching via node-cache
- CORS handling for browser requests

### 2. Transaction History (`POST /api/tx-history`)

- Proxies transaction history requests to the configured explorer for the selected network
- Pagination support

## Getting Started

### Prerequisites

- Node.js 22.x
- npm 9.x or later

### Installation

```bash
git clone https://github.com/DigitalGuards/myqrlwallet-backend.git
cd myqrlwallet-backend
npm install
```

### Configuration

```bash
cp .env.example .env
```

Edit `.env` with your settings:

```env
PORT=3000
LISTEN_HOST=127.0.0.1

# RPC Endpoints (testnet node; mainnet stays dormant until launch)
RPC_ENDPOINT_TESTNET=http://localhost:8545

# CORS Origins
ALLOWED_ORIGINS=http://localhost:5173,https://qrlwallet.com
```

Testnet falls back to `http://localhost:8545` when `RPC_ENDPOINTS_TESTNET` and
`RPC_ENDPOINT_TESTNET` are both unset or blank. Dev and mainnet are dormant by
default: with both variables unset the network has no endpoints, nothing polls
it, and `POST /api/qrl-rpc/<network>` answers 503 without an upstream call. For
these two networks `RPC_ENDPOINTS_<NETWORK>` takes precedence over
`RPC_ENDPOINT_<NETWORK>` whenever it is set, and a blank value in the variable
that takes effect keeps the network dormant. Dev turned dormant together with
mainnet because no shipped client calls it; local development sets
`RPC_ENDPOINT_DEV` as `.env.example` does.

To launch mainnet, set all three of these together and restart:

```env
RPC_ENDPOINTS_MAINNET=<trusted-mainnet-node-url>[,<failover-url>]
RPC_EXPECTED_CHAIN_ID_MAINNET=<positive-decimal-chain-id>
RPC_EXPECTED_GENESIS_HASH_MAINNET=<0x-prefixed-32-byte-genesis-hash>
# Optional, once a mainnet explorer indexes the chain:
TX_HISTORY_ORIGIN_MAINNET=<https-origin-of-a-mainnet-explorer>
```

Startup stops when mainnet endpoints are set without both pins, when a mainnet
endpoint matches any testnet or dev endpoint (compared after URL normalization,
with every loopback spelling treated as one host), or when the mainnet chain ID
or genesis hash equals a testnet pin. Keep `RPC_REQUIRED_NETWORKS=testnet`
until `/health` shows mainnet ready.

### Second test network: `testnet512`

The QRL 2.0 test network with Keccak-512 (64-byte) block and transaction
hashes, chain 3151910, runs next to the previous test network (chain 3151909)
until that one is removed. `/api/qrl-rpc/testnet` keeps serving the previous
network for the installed apps, and `/api/qrl-rpc/testnet512` serves the new
one. Like mainnet, `testnet512` is dormant until configured, and its endpoints
need both identity pins (without them it stays dormant and startup logs why):

```env
RPC_ENDPOINTS_TESTNET512=<node-url>[,<failover-url>]
RPC_EXPECTED_CHAIN_ID_TESTNET512=3151910
RPC_EXPECTED_GENESIS_HASH_TESTNET512=<0x-prefixed-64-byte-genesis-hash>
RPC_REQUIRED_NETWORKS=testnet,testnet512
```

When the previous test network is removed, set the `TESTNET` endpoint and pin
variables to the values of the `TESTNET512` ones (both routes then serve the
same chain), move the clients back to `/api/qrl-rpc/testnet`, and unset the
`TESTNET512` variables and drop it from `RPC_REQUIRED_NETWORKS` once no client
calls `/api/qrl-rpc/testnet512`.

### QRL v2.0 RC1 Testnet: `rc1`

The QRL Foundation's QRL v2.0 RC1 Testnet, chain 32382, is served at
`/api/qrl-rpc/rc1` beside both routes above while the installed apps still use
them. It is dormant until configured, and its endpoints need both identity pins
(without them it stays dormant and startup logs why). Its history needs an
explorer origin no other route uses:

```env
RPC_ENDPOINTS_RC1=<node-url>[,<failover-url>]
RPC_EXPECTED_CHAIN_ID_RC1=32382
RPC_EXPECTED_GENESIS_HASH_RC1=<0x-prefixed-64-byte-genesis-hash>
TX_HISTORY_ORIGIN_RC1=<https-origin-of-an-rc1-explorer>
RPC_REQUIRED_NETWORKS=testnet,testnet512,rc1
```

### Suggested tip cap

`RPC_MAX_SUGGESTED_TIP_<NETWORK>` (planck, unset by default) is the highest
`qrl_maxPriorityFeePerGas` answer the proxy passes on for that network. A node
derives its suggestion from recent blocks, so on a quiet network a few high tips
can raise it well above what inclusion needs. The proxy only ever lowers the
number; errors and unrecognised answers pass through unchanged. The lowest
accepted cap is 1 Gplanck. `qrl_gasPrice` is not capped, so a client that prices
from it still sees the node's own figure. Example for 10 Gplanck:
`RPC_MAX_SUGGESTED_TIP_RC1=10000000000`.

### Development

```bash
npm run dev        # Start with tsx watch (auto-reload, runs TS directly)
npm run build      # Compile src/ (TypeScript) to dist/
npm start          # Start production server (requires a prior build)
npm test           # Run tests
npm run typecheck  # tsc --noEmit
npm run lint       # eslint (strict-type-checked)
```

## API Endpoints

| Method | Endpoint                | Description                                                                                   |
| ------ | ----------------------- | --------------------------------------------------------------------------------------------- |
| POST   | `/api/qrl-rpc/:network` | Proxy RPC calls (network: dev, testnet, testnet512, rc1, mainnet)                             |
| GET    | `/api/qrl-rpc/:network` | Usage, allowed methods, `configured` and `ready` for that network; 404 for an unknown network |
| POST   | `/api/tx-history`       | Get transaction history for address                                                           |
| GET    | `/api/ipfs/:cid[/path]` | Fetch IPFS content through ordered gateways                                                   |
| GET    | `/health`               | RPC readiness check                                                                           |
| GET    | `/health/live`          | Process liveness check                                                                        |

### RPC Proxy Example

```bash
curl -X POST https://qrlwallet.com/api/qrl-rpc/testnet \
  -H "Content-Type: application/json" \
  -d '{"method": "qrl_blockNumber", "params": []}'
```

`GET /api/qrl-rpc/<network>` reports `configured` (the network has at least one
endpoint) and `ready` (at least one endpoint currently passes readiness and any
configured identity pin) next to the usage description, so clients can tell a
dormant or unready network apart from a live one.

Every RPC POST, including malformed JSON, rejected methods, and batches, consumes
the general per-IP admission quota. Signed transaction submissions also use a
stricter write quota. Upstream responses are streamed into a bounded parser:
`RPC_MAX_RESPONSE_BYTES` caps one response, while `RPC_MAX_CONCURRENT` and
`RPC_MAX_INFLIGHT_BYTES` cap process-wide admission. Saturation returns 503;
oversized, invalid, or failed upstream responses return 502.

RPC routing returns 503 until an endpoint has a verified readiness sample. Each
poll checks the block height, `qrl_syncing`, and the sampled block's timestamp.
An endpoint must report `qrl_syncing: false`, have a head no older than
`RPC_MAX_HEAD_AGE_MS` (default 300000 ms), and stay within
`RPC_MAX_HEAD_FUTURE_MS` (default 60000 ms) of the server clock. Ready endpoints
must also be within `RPC_MAX_LAG_BLOCKS` (default 8) of the highest fresh head.
A sample expires after the greater of three poll intervals or two poll timeouts.
`/health` reports readiness separately from the endpoint's progress state.
Cached chain identity responses also require a currently ready endpoint.

Each network can additionally pin both `RPC_EXPECTED_CHAIN_ID_<NETWORK>` (a
positive decimal integer, at most 256 bits) and
`RPC_EXPECTED_GENESIS_HASH_<NETWORK>` (`0x` followed by exactly 64 or exactly 128
hex characters: 32-byte hashes on the previous test network, 64-byte hashes on
the Keccak-512 networks). Use the `DEV`, `TESTNET`, `TESTNET512`, or `MAINNET`
suffix. Both variables must be absent to disable identity binding; partial,
blank, or malformed pins stop startup. Mainnet and testnet512 endpoints always
require both of their pins, and both mainnet pins must differ from the testnet
and testnet512 pins.
Configured polls verify `qrl_chainId` and block zero's hash within the existing
poll timeout and response limits. A failed poll immediately revokes that
endpoint's identity readiness, including cached responses, independently of the
progress-state failure threshold. A new complete matching poll is required to
restore readiness. Keep deployment-specific pins and upstream URLs server-side.

Relay payloads use the same byte budgets for offline buffering and live
transport delivery. A slow counterparty cannot grow Socket.IO's internal
egress queue without bound; accepted buffered payloads are delivered on its
next reconnect. Custom relay control events also share a per-IP rate limit.

#### Relay redelivery (receiver acknowledgement)

Without redelivery the relay hands a message to the receiver's socket and keeps
no copy. A message written to a socket that is closing or half-open is lost.
With redelivery the relay keeps each message until the receiver confirms it and
lists it again when the receiver rejoins. The feature is off unless
`RELAY_REDELIVERY_ENABLED=true`. A client that does not send the `redelivery`
join field sees the same envelope, acknowledgements, refusals and texts as
before, and never receives a message twice.

| Where                             | Field or event                                                    | Meaning                                                                                                                                                                             |
| --------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `join_channel` request            | `redelivery: { v: 1, epoch: string or null, last: integer >= 0 }` | The receiver supports redelivery. `epoch` and `last` are the position it last processed (`null` and `0` when it has none). A missing or invalid field makes the join a legacy join. |
| `join_channel` ack                | `redelivery: { v: 1, epoch: string, through: integer >= 0 }`      | Redelivery is active for this socket. Absent when the switch is off, on a tombstone, or when the request had no valid field.                                                        |
| `join_channel` ack                | `bufferedMessages`                                                | With the field: every retained message above `through`, ascending, numbered (at most 50). Without it: the pending messages, as before.                                              |
| `message`, relay to receiver      | `deliveryEpoch`, `deliveryNumber`                                 | Added to the envelope only for a receiver whose join carried the field.                                                                                                             |
| `delivery_ack`, receiver to relay | `{ channelId, epoch, through }`                                   | Cumulative confirmation of every message up to `through`. The callback is optional and receives `{ success: boolean }`.                                                             |

`epoch` is an opaque label of one channel record (`^[A-Za-z0-9_-]{1,64}$`, 32
hex characters from the relay). A restart or the expiry of an empty channel
record starts a new epoch and numbering from 1. Numbers count per direction and
cover every accepted message. The relay never inspects the encrypted `message`
value.

A `delivery_ack` counts only from the socket holding the receiving role, with
redelivery negotiated, for the current epoch, and for a number the relay has
handed out and not yet confirmed. Anything else is ignored. A confirmation
releases handed entries only; a pending entry at or below `through` stays.
Confirmations use their own rate bucket of 300 per minute per address. With the
switch off the event is ignored without any reply, as on a relay that has no
such handler.

A join whose `redelivery` claim carries the channel's own epoch and a `last`
above the highest number the relay has issued for that direction is treated as
invalid, so that join is a legacy join. An honest receiver is never ahead within
one epoch, and it becomes capable again at its next join.

Bounds: at most 50 retained messages per direction, kept for at most 5 minutes
from acceptance. Retained messages count once in the existing per-channel,
per-address and global byte budgets. Before a sender is refused for a byte
budget the relay makes room in this order: handed messages (oldest first,
within the scope of the budget that is short), then, when the channel holds 50
or more messages in total, its overall oldest message, whose bytes count as
freed. The frame currently in flight to a receiver is exempt from the release
for byte budgets only; the count limit and the 5 minute expiry can still drop
it. A sender is refused only where the relay refused before, with the same
texts. If a hand-off to a capable receiver fails, the message stays pending and
the sender's acknowledgement is `{ success: true, buffered: true }`. Closing a
channel releases all of its retained messages. A failed room leave after a
channel switch disconnects the socket.

Stats keep their meaning: `totalBufferedMessages`, `totalBufferedBytes` and the
buffered-bytes gauge count pending messages only. Handed messages and bytes are
reported in `totalHandedEntries`, `totalHandedBytes` and the handed gauges. New
Prometheus metrics: `relay_handed_entries`, `relay_handed_bytes`,
`relay_redelivered_entries_total`, `relay_delivery_acks_total`,
`relay_evicted_entries_total`, `relay_redelivery_joins_total` and
`relay_room_leave_failures_total`.

### Transaction History Example

```bash
curl -X POST https://qrlwallet.com/api/tx-history \
  -H "Content-Type: application/json" \
  -d '{"network": "testnet", "address": "Q1234...", "page": 1, "limit": 10}'
```

The required `network` field accepts `dev`, `testnet`, `testnet512`, or `mainnet`.
A missing or invalid network returns 400. Configure fixed explorer origins using
`TX_HISTORY_ORIGIN_DEV`, `TX_HISTORY_ORIGIN_TESTNET`, `TX_HISTORY_ORIGIN_TESTNET512`,
and `TX_HISTORY_ORIGIN_MAINNET`; requests cannot select a destination URL. Testnet
defaults to `https://shorscan.com`. Dev, testnet512 and mainnet are unconfigured by default,
and any unconfigured network returns 501 with `HISTORY_UNAVAILABLE`. A blank
origin disables history for that network. Origins must be credential-free HTTPS
origins, with HTTP allowed only for explicit loopback origins. History requests
retain an 8-second timeout, a 2 MiB response limit, and disabled redirects.

### IPFS Gateway Configuration

`IPFS_GATEWAYS` is an ordered, comma-separated list of absolute HTTPS gateway
base URLs. Each URL requires a DNS hostname and the exact `/ipfs/` base path
after URL and trailing-slash normalization. IP literals, port zero, blank entries,
malformed URLs, credentials, query strings, and fragments stop startup with a
configuration error. When the list is absent, `IPFS_GATEWAY` supplies a single
legacy gateway.
When both variables are absent, the order is `https://ipfs.filebase.io/ipfs/`,
then `https://gateway.pinata.cloud/ipfs/`. ipfs.io and dweb.link permanently
retired HTTP serving in September 2026, completing the change on 21 September.
Filebase leads because gateway probes with real content returned 200 responses
in 0.04 to 0.16 seconds with correct content types. Pinata is a slow late
fallback: observed responses took 3.7 to 5.4 seconds, and under load it returns
a Cloudflare JavaScript challenge page with status 429 and no `Retry-After`.
A self-hosted gateway is the durable option; operators can point `IPFS_GATEWAYS`
at its HTTPS `/ipfs/` base URL.

Requests advance to the next gateway on 429, 5xx, timeout, or network failure
before streaming starts. Other 4xx responses stop the search; 404 is returned to
the client. Each gateway request refuses redirects. A gateway that returns 429
is skipped across requests for 60 seconds, or for its `Retry-After` delta in
seconds or HTTP date, capped by `IPFS_MAX_COOLDOWN_MS` (default and minimum
900000 ms, or 15 minutes). Invalid `Retry-After` values use 60 seconds.
Upstream 502, 503, and 504 responses trigger a 30-second cooldown only after
`IPFS_SERVER_ERROR_MIN_CIDS` distinct root CIDs (default and minimum 3) fail on
that gateway within `IPFS_SERVER_ERROR_WINDOW_MS` (default 60000 ms). Repeated
failures and different paths for one CID count once, using its most recent
failure time. Failures expire when they reach the window length, and starting
a 5xx cooldown clears the accumulated failures. A 500 response and other 5xx
statuses fall through to the next gateway without contributing to a cooldown.
Cooldowns and failure tracking are local to each backend process and reset on restart.
When every gateway is cooling down, requests return 503 with `Retry-After`.

`IPFS_FETCH_TIMEOUT_MS` (default 8000 ms) covers every attempt and the response
stream. Each attempt gets the remaining budget minus `IPFS_FALLBACK_RESERVE_MS`
(default 1000 ms, minimum 250 ms) for each eligible later gateway. Cooling
gateways reserve no time. Each attempt gets at least 1000 ms, bounded by the
remaining overall deadline. A stream that begins delivering bytes uses the
remaining overall budget. Failed partial streams terminate the response. Size, memory admission,
CID/path validation, and media handling limits apply to every gateway. Logs
identify the gateway origin and CID without including the requested path.
When fallback attempts fail, timeouts take priority, followed by upstream 5xx,
transport or stream errors, and 429. An exhausted overall deadline returns 504.

## Docker Deployment

### Build Image

```bash
docker build -t myqrlwallet-backend:latest .
```

### Run Container

```bash
docker run -d \
  -e LISTEN_HOST=0.0.0.0 \
  -p 127.0.0.1:3000:3000 \
  myqrlwallet-backend:latest
```

The application binds to `127.0.0.1` by default. Containers must explicitly
set `LISTEN_HOST=0.0.0.0`; publish the port only on host loopback or place it
behind an isolated reverse proxy/ClusterIP. Configure `TRUSTED_PROXY_CIDRS`
with the proxy peer CIDRs before accepting `X-Forwarded-For`.

The container:

- Uses Node.js 22 Alpine with non-root user (UID 1000)
- Serves on port 3000
- Includes process health check at `/health/live`
- Has read-only root filesystem (security hardened)

## Kubernetes Deployment

Kubernetes manifests are provided in the `k8s/` directory.

### Prerequisites

- Kubernetes cluster
- Frontend deployed first (creates namespace and ingress)

### Deploy

```bash
# Apply all manifests
kubectl apply -k k8s/

# Or apply individually
kubectl apply -f k8s/deployment.yaml
kubectl apply -f k8s/service.yaml
kubectl apply -f k8s/configmap.yaml
kubectl apply -f k8s/hpa.yaml
```

### Manifests

| File              | Description                                     |
| ----------------- | ----------------------------------------------- |
| `deployment.yaml` | 2 replicas with health checks, security context |
| `service.yaml`    | ClusterIP service on port 3000                  |
| `configmap.yaml`  | Non-sensitive config (RPC URLs, CORS)           |
| `hpa.yaml`        | Horizontal Pod Autoscaler (2-10 replicas)       |

### Security Features

- Runs as non-root user (UID 1000)
- Read-only root filesystem
- `/tmp` mounted as emptyDir for temp files
- No privilege escalation allowed

The example ConfigMap deliberately targets an in-cluster `qrl-node` Service
and leaves mainnet dormant by omitting its variables. Replace that Service name
with the actual trusted node topology before rollout. An RPC endpoint must never
point back to the public wallet proxy because that creates a recursive request
loop.

## CI/CD

The GitHub Actions workflow (`.github/workflows/ci.yml`):

1. **On a pull request into `dev` or `main`**: runs the tests. This is the only test run a change gets, and it is the required `test (22.x)` check.
2. **On a push to `main`**: builds and pushes the release image to GitHub Container Registry. Dev pushes run nothing.
3. **Weekly, on `dev`**: runs the tests to surface drift in the registry and the runtime. Manual dispatch runs them too, and then builds the image.

CI runs `node scripts/audit-gate.mjs` as the last step of `test (22.x)`, blocking high or critical production advisories and failed audits. Matching exceptions in root `audit-allowlist.json` require an advisory ID, package, a reason explaining why the advisory cannot reach users, and an expiry within 90 days; expired matching exceptions fail the gate.

### Image Tags

- `ghcr.io/<owner>/myqrlwallet-backend:latest` - Latest main branch
- `ghcr.io/<owner>/myqrlwallet-backend:main-<sha>` - Specific commit

### Required GitHub Configuration

**Secrets** (Settings → Secrets and variables → Actions → Secrets):

- `KUBECONFIG` - Base64-encoded kubeconfig for deployment

## Technology Stack

| Category      | Technology                               |
| ------------- | ---------------------------------------- |
| Runtime       | Node.js 22                               |
| Language      | TypeScript (strict, compiled to `dist/`) |
| Framework     | Express.js                               |
| HTTP Client   | Native fetch / Axios                     |
| Caching       | node-cache                               |
| Rate Limiting | express-rate-limit                       |
| Container     | Node.js Alpine                           |

## Project Structure

```
server.js               # Entry shim -> dist/server.js (build output)
src/
├── server.ts           # Process entry (HTTP + relay + metrics)
├── app.ts              # Express app setup
├── config/             # Configuration (env parsing, NaN-guarded)
├── crypto/
│   └── primitives.ts   # Crypto boundary (only file importing node:crypto)
├── middleware/
│   ├── cors.ts         # CORS configuration
│   ├── error-handler.ts
│   └── rpc-security.ts # Whitelist, validation, rate limits
├── relay/              # Socket.IO dApp Connect relay
├── routes/
│   ├── index.ts        # Route aggregator
│   ├── app.routes.ts   # tx-history route
│   ├── rpc.routes.ts   # RPC proxy routes
│   ├── ipfs.routes.ts  # IPFS gateway shim
│   └── health.routes.ts
├── services/
│   └── rpc.service.ts  # RPC proxy with caching + failover
└── utils/              # cache, logger, guards, asyncHandler
```

## Related Projects

- [myqrlwallet-frontend](https://github.com/DigitalGuards/myqrlwallet-frontend) - React web wallet
- [myqrlwallet-app](https://github.com/DigitalGuards/myqrlwallet-app) - React Native mobile app
- [QuantaPool](https://github.com/DigitalGuards/QuantaPool) - Liquid staking protocol

## License

MIT License - see LICENSE file for details.
