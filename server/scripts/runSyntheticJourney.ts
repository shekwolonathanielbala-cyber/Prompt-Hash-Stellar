import { Keypair } from "@stellar/stellar-sdk";
import {
  runSyntheticJourney,
  type SyntheticMode,
} from "../src/services/syntheticJourneyMonitor";
import {
  DEFAULT_CONSECUTIVE_FAILURE_THRESHOLD,
  SyntheticAlertTracker,
} from "../src/services/syntheticAlertPolicy";
import { createFileAlertStateStore } from "../src/services/syntheticAlertStateStore";

const mode = (process.env.SYNTHETIC_MODE ??
  "authorization-probe") as SyntheticMode;
const secret = process.env.SYNTHETIC_BUYER_SECRET;
const keypair = secret ? Keypair.fromSecret(secret) : undefined;
const buyerAddress =
  process.env.SYNTHETIC_BUYER_ADDRESS ?? keypair?.publicKey();

if (
  !process.env.SYNTHETIC_BASE_URL ||
  !process.env.SYNTHETIC_PROMPT_ID ||
  !buyerAddress
) {
  console.error(
    "SYNTHETIC_BASE_URL, SYNTHETIC_PROMPT_ID, and a synthetic buyer address are required.",
  );
  process.exit(2);
}
if (mode !== "authorized" && mode !== "authorization-probe") {
  console.error("SYNTHETIC_MODE must be authorized or authorization-probe.");
  process.exit(2);
}
if (mode === "authorized" && !keypair) {
  console.error("SYNTHETIC_BUYER_SECRET is required in authorized mode.");
  process.exit(2);
}

const threshold = Number(
  process.env.SYNTHETIC_ALERT_THRESHOLD ??
    DEFAULT_CONSECUTIVE_FAILURE_THRESHOLD,
);
if (!Number.isInteger(threshold) || threshold < 1) {
  console.error("SYNTHETIC_ALERT_THRESHOLD must be a positive integer.");
  process.exit(2);
}

const alertState = createFileAlertStateStore(
  process.env.SYNTHETIC_ALERT_STATE_FILE,
);
const tracker = new SyntheticAlertTracker({ threshold });

async function main(): Promise<void> {
  const restore = tracker.restore(await alertState.load());
  if (!restore.restored && restore.reason) {
    console.error(
      JSON.stringify({
        event: "synthetic_alert_state_discarded",
        reason: restore.reason,
      }),
    );
  }

  const result = await runSyntheticJourney(
    {
      baseUrl: process.env.SYNTHETIC_BASE_URL!,
      promptId: process.env.SYNTHETIC_PROMPT_ID!,
      buyerAddress: buyerAddress!,
      mode,
    },
    {
      fetch: globalThis.fetch,
      signChallenge: keypair
        ? (challenge) =>
            Buffer.from(keypair.sign(Buffer.from(challenge, "utf8"))).toString(
              "base64",
            )
        : undefined,
    },
  );

  console.log(JSON.stringify(result));

  const alerts = tracker.record(result);
  await alertState.save(tracker.snapshot());
  for (const alert of alerts) {
    console.log(JSON.stringify({ event: "synthetic_alert", ...alert }));
  }

  // Exit 1 only once an incident is open: a single transient failure stays
  // below the threshold so cron does not page on one blip, but it is still
  // visible as a pending failure in the result payload.
  process.exitCode = tracker.hasOpenIncident() ? 1 : 0;
}

void main().catch(() => {
  console.error("Synthetic journey runner failed.");
  process.exitCode = 1;
});
