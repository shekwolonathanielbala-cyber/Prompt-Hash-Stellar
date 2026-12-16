# Critical Journey Synthetic Monitor

The monitor exercises the deployed HTTP journey in order: public prompt lookup, wallet challenge issuance, and unlock. It is non-mutating: provision a dedicated prompt and buyer entitlement once; the monitor never purchases, publishes, or changes data.

Run a safe authorization probe (the default):

```sh
SYNTHETIC_BASE_URL=https://preview.example \
SYNTHETIC_PROMPT_ID=42 \
SYNTHETIC_BUYER_ADDRESS=G... \
npm --prefix server run monitor:synthetic
```

For the full authorized path, additionally set `SYNTHETIC_MODE=authorized` and `SYNTHETIC_BUYER_SECRET` in the secret manager. Never use a funded production user wallet. Output contains only status, stable error code, attempt count, and latency; challenge tokens, signatures, plaintext, and wallet secrets are never emitted.

## Failure, retry, and alerting

HTTP 408, 425, 429, and 5xx responses retry up to three attempts with exponential backoff. Validation and authorization failures do not retry. The journey stops at the first failed step and identifies that step. Alerts fire after two consecutive failed runs of the same mode, so one transient response never pages; browse failures route to the marketplace/API owner and challenge/unlock failures to the auth/unlock owner.

`authorization-probe` succeeds only when an intentionally invalid signature receives `401 INVALID_SIGNATURE`; a 2xx is a critical authorization-boundary failure. `authorized` succeeds only on a 2xx unlock response from the pre-entitled fixture.

## Alert policy (#1154)

Consecutive-failure counting lives in `server/src/services/syntheticAlertPolicy.ts` and is persisted by `server/src/services/syntheticAlertStateStore.ts`, because the runner is a cron job with no memory between invocations.

- The runner loads `<SYNTHETIC_ALERT_STATE_FILE>`, defaults to `.synthetic-monitor-state.json` in the working directory, then records the run and writes the state back through a temp file and atomic rename.
- `SYNTHETIC_ALERT_THRESHOLD` sets the consecutive-failure count, default `2`. Invalid values exit `2` like the other configuration errors.
- One `incident_opened` event is emitted when the threshold is crossed, carrying the owner, failed step, correlation id, and opening time. Later failures while the incident is open increment the counter and emit nothing (no alert storm).
- One `incident_resolved` event is emitted on the first successful run of the same mode, with the resolution time and incident duration. A single success re-arms the threshold, so the next page needs a fresh run of failures.
- Incident state is keyed per mode. A passing `authorization-probe` never clears an `authorized` incident: the probe only proves the boundary rejects bad signatures, not that real buyers can unlock.
- Exit code stays `0` for a sub-threshold failure so cron does not page on one blip; the failure is still visible in the result payload. It becomes `1` only while an incident is open, and `2` on configuration errors.

## Alert edge cases and recovery

- Corrupt or unreadable state file: the file is moved to `<path>.corrupt`, the tracker starts clean, and `synthetic_alert_state_discarded` is printed. Paging resumes only after a fresh threshold crossing, which under-alerts rather than spamming.
- Threshold change: a snapshot written under a different threshold is discarded for the same reason, and the count restarts.
- Monitor crash or DNS timeout before a result exists: nothing is recorded, so the failure count is unchanged. The next scheduled run is the retry; a crash loop surfaces through the scheduler's own exit-code monitoring.
- Overlapping cron entries: keep a single scheduler. Two runners share one state file and each success/failure pair would double-count; the atomic rename prevents corruption but not double counting.
- Rollback: delete the state file to clear all incidents (a fresh start under-alerts rather than repeating pages), or stop the scheduler to silence the monitor entirely. No application change is needed.

## Recovery and rollback

- Missing prompt: restore/re-provision the immutable synthetic fixture or update `SYNTHETIC_PROMPT_ID` after verifying its entitlement.
- 429: do not increase production limits first; reduce monitor frequency and confirm no duplicate schedulers are running.
- Secret rotation: update `SYNTHETIC_BUYER_SECRET` and its derived address atomically, then run once manually.
- To disable the monitor during an incident, stop only its scheduler/cron entry. No application rollback is required and application traffic is unaffected.
- If a deploy changes a route contract, keep the old monitor running until the new path passes once, then update the service and tests together. The API itself is not modified by this monitor.

Unlock retries reuse the journey's idempotency key. Each new journey gets a separate key, including concurrent journeys that start in the same millisecond.
