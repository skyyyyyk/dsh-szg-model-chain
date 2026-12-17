# dsh-szg-model-chain

English | [中文](README.md)

An ordered model fallback for DeepSeek Harness. When the primary model hits **quota exhaustion,
an authentication failure, or an unsupported capability**, the plugin switches to the next
configured model and continues inside the **same open turn**. The switch is runtime-only: it does
not write configuration, change the default model, or modify the model the user selected.

- Host: `dsh` >= 0.2.0-rc.2 (verified on 0.3.0-rc.2)
- Plugin version: 0.1.5
- License: MIT

## What it does

| Situation | Behavior |
|---|---|
| Primary model QUOTA / AUTH / unsupported capability | Switch to the next entry; retry the step in the same turn |
| Transient errors (429 rate limit, 5xx, timeout, stream interruption) | **Do not switch**; leave it to the host's existing retry policy |
| Context overflow, image offload required | **Do not switch**; use the host's native compaction/offload |
| Model wrote malformed tool-call JSON | **Do not switch**; bounded retry on the same route |
| User manually selects another model | Plugin hands over control immediately |

Guarantees:

- **Every turn starts on the primary model** — recovery is automatic when quota returns.
- **A turn ends the fallback**: `turn/end` (including manual pause) clears the degraded state and
  writes the session's model selection back to the origin.
- **Never permanently changes the user's selection**: no `sessionController.selectModel()` call, no
  global default-model mutation.
- **No evidence, no failover**: unknown failures stay on the current model.

## Install

### Through the DSH plugin manager (recommended)

```bash
dsh plugin --profile web add github:skyyyyyk/dsh-szg-model-chain
```

Restart DSH after installation (new composition entries are not hot-added). Then open
**Settings → Model chain** to enable the feature and edit the chain.

### From a local checkout

```bash
node scripts/install-into-profile.mjs --profile web
# dry run: node scripts/install-into-profile.mjs --profile web --dry-run
# remove:  node scripts/install-into-profile.mjs --profile web --uninstall
```

The script edits the profile in the order "dependency → pnpm link → composition entry" and backs
up the affected files to `$DSH_HOME/szg-model-chain/backups/mount-<timestamp>/`. Restart the host
afterwards.

## Configuration

The settings page (**Settings → Model chain**) exposes two main things:

- **Toggle**: "Switch models when quota is insufficient".
- **Fallback chain**: an ordered list of `provider` + `model` (+ optional `reasoningEffort`).
  Saving replaces the whole chain; an empty chain means "never switch".

Other configuration keys (all have defaults):

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch; the settings page and tools write `chain.json` |
| `maxEntries` | `12` | Maximum number of fallback entries |
| `wsMaxRetries` | `2` | Bounded same-model retries after a WebSocket close |
| `wsInitialDelayMs` | `250` | Initial backoff for those retries |
| `capabilityTimeoutMs` | `8000` | Timeout for capability probes such as reading the model catalog |
| `egressGuard` | `true` | Fall back to direct connections when the local proxy is down (see below) |
| `toolCallIndexRepair` | `true` | Re-index parallel tool calls by `id` when upstream merges them into one `index` |
| `dshHome` | empty | Data directory; empty means `$DSH_HOME`, then `~/.dsh` |

Tools:

| Tool | Purpose |
|---|---|
| `model_chain_status` | Show the toggle, chain, cumulative switch count, recent switches, degraded sessions |
| `model_chain_set` | Update the toggle/chain (`provider\|model` strings or object entries) |
| `model_chain_reset` | Reset one session or all sessions to the primary model immediately |

## When it switches: failure classification

Three buckets, in priority order.

**Do not switch (transient)**: `EMPTY_RESPONSE`, `RATE_LIMIT`, `SERVER`, `TIMEOUT`, `TRANSPORT`,
`HTTP_408`, `HTTP_429`. The host retries these with backoff.

**Do not switch (dedicated recovery)**: `CONTEXT_WINDOW_EXCEEDED`, `CONTEXT_LENGTH_EXCEEDED`,
`IMAGE_OFFLOAD_REQUIRED`. Compaction/offload is more correct than changing models.

**Do not switch (model generation defect)**: a `MALFORMED_RESPONSE` carrying a
`Tool call "..."` + `Received arguments:` envelope. The model broke its own tool-call arguments;
a bounded retry on the same route is correct. The argument text never participates in
classification, so a path containing `workspace` cannot cool down an unrelated account.

**Switch (no way through)**: `QUOTA`, `ACCOUNT_QUOTA`, `AUTH`, `MISSING_CREDENTIAL`,
`INVALID_CREDENTIAL`, `NO_ADAPTER`, `UNKNOWN_MODEL`, `INVALID_CONFIG`, `INVALID_REQUEST`,
`UNSUPPORTED_CONTENT`, `UNSUPPORTED_OPTION`, `UNSUPPORTED_REASONING_EFFORT`,
`INVALID_RESPONSE`, `INVALID_REPLAY_STATE`, plus quota/auth rejections with explicit evidence.

`PI_AI_ERROR` and plain `HTTP_4xx` are not automatically failovers: the decision uses the upstream
error body, code, and status. Per-minute request/token quotas are rate limits, not billing quota.

## How it works

The plugin only uses public host extension points; it does not patch the kernel:

| Extension point | Role |
|---|---|
| `agent/request-error` | Classify "no way through" → advance the chain → return `{ kind: 'retry' }` so the kernel re-runs the step inside the same open turn |
| `agent/pre-step` | Reset at turn start (`step === 1` or a new turn number): clear degraded state and attempt records |
| `session/event` | `assistant/message` confirms the candidate; `turn/end` clears the degraded state and restores the session's model selection; `model/selection` separates user switches from plugin writes |
| `agent/request` | Applies the active chain entry to `LlmCallConfig`; pulls a stale request header back to the origin after a reset |

Multi-account support: a chain entry may point at another account route for the same model
(`route` / `route2`). When the starting account is cooling down, the plugin prefers a **sibling
account of the same model** rather than parking the session on a fallback model from another
provider.

### Egress proxy guard

If the host uses `HTTPS_PROXY` + `NODE_USE_ENV_PROXY=1` through a local proxy and that proxy exits,
every proxied provider request fails during connect, and the official SDK collapses the cause into
`Connection error.`. With `egressGuard`:

1. Probe the proxy once with TCP, only for URLs that the policy says must use the proxy.
2. If the proxy is unreachable, send that one request through the built-in direct transport
   (redirects, compression, streaming, AbortSignal).
3. If a real request still fails with a connection-class error, mark the proxy unreachable and
   retry once directly.

Direct providers, `NO_PROXY`, and loopback addresses are unaffected. When neither the proxy nor a
direct connection works, the guard returns a `424` plain-text attributable error
(`x-dsh-egress: proxy-unreachable`).

## Data and privacy

Data directory: `$DSH_HOME/szg-model-chain/` (override with `dshHome`).

| File | Content |
|---|---|
| `chain.json` | Toggle and ordered chain (atomic write) |
| `switches.jsonl` | Switch audit log, append-only; compacted above a threshold |
| `failures.jsonl` | Failure evidence: time, session id, turn/step, provider, classification, reason, truncated upstream message |
| `egress-failures.log` | Diagnostic lines from direct-fallback failures |

Failure messages are redacted and truncated before writing (Bearer tokens / API keys / password
fields become `[REDACTED]`, max 500 characters). System prompts, full request bodies, and complete
tool arguments are not recorded.

## Compatibility and known limits

- The plugin relies on the host's `LlmFailure.code` contract. If an adapter normalizes a quota
  error into a different code, classification lands on "unknown → do not switch". This is
  intentionally conservative.
- Only model calls that go through the DSH agent loop are covered.
- In-turn fallback lasts for the current open turn; a new turn starts on the primary model again.
- Starting with 0.3.0, the `connection` service no longer exposes `requestRejection`; the plugin's
  data plane relies on the host's named-route authentication (`auth='required'` by default) and
  does not implement a second source check.

## Development

```bash
# Tests: Node 24; the official packages may be provided by a DSH runtime
node tests/run-all.mjs

# If the test process cannot find the official packages, point it at a directory
# containing @deepseek-ai/*:
#   DSH_OFFICIAL_PACKAGES=/path/to/node_modules/@deepseek-ai
# DSH_INSTALL_DIR / DSH_HOME are also consulted by the resolve hook.

# Build the browser half (requires esbuild)
pnpm add -D esbuild
node scripts/build_client.mjs
# or: ESBUILD_PATH=/path/to/esbuild node scripts/build_client.mjs
```

The suite covers chain semantics, configuration storage, failure classification, multi-account
cooldown, request wiring, the egress guard, and the client render contract. It runs offline.

## License

MIT. See [LICENSE](LICENSE).
