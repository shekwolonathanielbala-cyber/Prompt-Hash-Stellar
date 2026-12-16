import type {
  SyntheticJourneyResult,
  SyntheticMode,
  SyntheticStep,
} from "./syntheticJourneyMonitor";

/**
 * Alert policy for synthetic journeys (#1154).
 *
 * The journey runner (`npm run monitor:synthetic`) is a stateless cron job: one
 * failed run says nothing on its own, because a single 503 is usually a blip,
 * while two consecutive failures on the same journey mean buyers cannot browse
 * or unlock. The policy below turns a stream of run results into incidents:
 *
 * - every failed run increments a counter keyed by (mode, journey step owner)
 * - crossing `consecutiveFailureThreshold` opens one incident and routes it to
 *   the owning team
 * - further failures while an incident is open do not re-page (no alert storm)
 * - one successful run resolves the open incident exactly once
 *
 * State is small, serialisable and process-independent so the runner can carry
 * it across cron invocations (see `createFileAlertStateStore`). Nothing here
 * touches the network or the database, which keeps it unit-testable.
 */

export const DEFAULT_CONSECUTIVE_FAILURE_THRESHOLD = 2;

/**
 * Where a failed step wakes someone up. Browse failures are catalog/indexer
 * work; challenge and unlock failures are wallet-session and entitlement work.
 */
export const OWNER_BY_STEP: Record<SyntheticStep["name"], string> = {
  browse: "marketplace-api",
  challenge: "auth-unlock",
  unlock: "auth-unlock",
};

export type SyntheticAlertKind = "incident_opened" | "incident_resolved";

export interface SyntheticAlert {
  kind: SyntheticAlertKind;
  /** Stable key: one identity per monitored mode, so the probe and the authorized journey never mask each other. */
  journeyKey: string;
  mode: SyntheticMode;
  owner: string;
  /** `critical` while an incident is open, `recovered` on the resolving event. */
  severity: "critical" | "recovered";
  consecutiveFailures: number;
  failedStep?: SyntheticStep["name"];
  /** Correlation id of the run that opened or resolved the incident. */
  correlationId: string;
  incidentOpenedAt?: string;
  /** Set on `incident_resolved`: how long the incident stayed open. */
  incidentDurationMs?: number;
  timestamp: string;
}

interface JourneyState {
  mode: SyntheticMode;
  consecutiveFailures: number;
  incidentOpenedAt?: string;
  owner?: string;
  failedStep?: SyntheticStep["name"];
  lastCorrelationId?: string;
  lastRunAt?: string;
}

export interface AlertPolicySnapshot {
  version: 1;
  threshold: number;
  journeys: Record<string, JourneyState>;
  updatedAt: string;
}

export interface AlertTrackerOptions {
  threshold?: number;
  now?: () => number;
}

export function journeyKey(mode: SyntheticMode): string {
  return `synthetic:${mode}`;
}

/**
 * In-memory policy engine. `record` returns the alerts a run produced: none,
 * one `incident_opened`, or one `incident_resolved`. Callers persist
 * `snapshot()` after each run so the next cron invocation resumes the count.
 */
export class SyntheticAlertTracker {
  private readonly threshold: number;
  private readonly now: () => number;
  private journeys: Record<string, JourneyState> = {};

  constructor(options: AlertTrackerOptions = {}) {
    const threshold =
      options.threshold ?? DEFAULT_CONSECUTIVE_FAILURE_THRESHOLD;
    if (!Number.isInteger(threshold) || threshold < 1) {
      throw new Error("alert threshold must be a positive integer");
    }
    this.threshold = threshold;
    this.now = options.now ?? (() => Date.now());
  }

  getThreshold(): number {
    return this.threshold;
  }

  /** True when any journey currently has an open incident. */
  hasOpenIncident(): boolean {
    return Object.values(this.journeys).some((state) => !!state.incidentOpenedAt);
  }

  record(result: SyntheticJourneyResult): SyntheticAlert[] {
    const key = journeyKey(result.mode);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const state: JourneyState = this.journeys[key] ?? {
      mode: result.mode,
      consecutiveFailures: 0,
    };

    state.lastRunAt = nowIso;
    state.lastCorrelationId = result.correlationId;

    if (result.success) {
      // Recovery closes the incident once, and only for a run that actually
      // exercised the journey. A probe success never clears an authorized
      // incident because the two modes are keyed separately.
      const resolved: SyntheticAlert[] = state.incidentOpenedAt
        ? [
            {
              kind: "incident_resolved",
              journeyKey: key,
              mode: result.mode,
              owner: state.owner ?? "marketplace-api",
              severity: "recovered",
              consecutiveFailures: state.consecutiveFailures,
              failedStep: state.failedStep,
              correlationId: result.correlationId,
              incidentOpenedAt: state.incidentOpenedAt,
              incidentDurationMs:
                nowMs - new Date(state.incidentOpenedAt).getTime(),
              timestamp: nowIso,
            },
          ]
        : [];

      state.consecutiveFailures = 0;
      delete state.incidentOpenedAt;
      delete state.owner;
      delete state.failedStep;
      this.journeys[key] = state;
      return resolved;
    }

    state.consecutiveFailures += 1;
    const failedStep = result.failedStep;
    if (failedStep) state.failedStep = failedStep;
    const owner = failedStep
      ? OWNER_BY_STEP[failedStep]
      : (state.owner ?? "marketplace-api");
    this.journeys[key] = state;

    if (state.incidentOpenedAt) {
      // Already paged: keep counting for the resolution summary, stay quiet.
      return [];
    }

    if (state.consecutiveFailures < this.threshold) {
      return [];
    }

    state.incidentOpenedAt = nowIso;
    state.owner = owner;
    return [
      {
        kind: "incident_opened",
        journeyKey: key,
        mode: result.mode,
        owner,
        severity: "critical",
        consecutiveFailures: state.consecutiveFailures,
        failedStep,
        correlationId: result.correlationId,
        incidentOpenedAt: nowIso,
        timestamp: nowIso,
      },
    ];
  }

  snapshot(): AlertPolicySnapshot {
    return {
      version: 1,
      threshold: this.threshold,
      journeys: JSON.parse(JSON.stringify(this.journeys)),
      updatedAt: new Date(this.now()).toISOString(),
    };
  }

  /**
   * Restore a snapshot written by a previous run. A corrupt, future-versioned
   * or differently-thresholded snapshot is discarded rather than trusted:
   * losing one failure count is cheaper than alarming on stale state.
   */
  restore(
    snapshot: unknown,
  ): { restored: boolean; reason?: "invalid_snapshot" | "threshold_changed" } {
    if (!isAlertPolicySnapshot(snapshot)) {
      return { restored: false, reason: "invalid_snapshot" };
    }
    if (snapshot.threshold !== this.threshold) {
      return { restored: false, reason: "threshold_changed" };
    }
    const journeys: Record<string, JourneyState> = {};
    for (const [key, state] of Object.entries(snapshot.journeys)) {
      if (
        !state ||
        (state.mode !== "authorized" && state.mode !== "authorization-probe")
      ) {
        return { restored: false, reason: "invalid_snapshot" };
      }
      journeys[key] = {
        mode: state.mode,
        consecutiveFailures: Number(state.consecutiveFailures) || 0,
        incidentOpenedAt: state.incidentOpenedAt,
        owner: state.owner,
        failedStep: state.failedStep,
        lastCorrelationId: state.lastCorrelationId,
        lastRunAt: state.lastRunAt,
      };
    }
    this.journeys = journeys;
    return { restored: true };
  }
}

export function isAlertPolicySnapshot(
  value: unknown,
): value is AlertPolicySnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<AlertPolicySnapshot>;
  if (candidate.version !== 1) return false;
  if (typeof candidate.threshold !== "number") return false;
  if (!candidate.journeys || typeof candidate.journeys !== "object") return false;
  return true;
}

export interface AlertStateStore {
  load(): Promise<unknown | undefined>;
  save(snapshot: AlertPolicySnapshot): Promise<void>;
}
