import { promises as fs } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_CONSECUTIVE_FAILURE_THRESHOLD,
  SyntheticAlertTracker,
  journeyKey,
  OWNER_BY_STEP,
} from "../services/syntheticAlertPolicy";
import { createFileAlertStateStore } from "../services/syntheticAlertStateStore";
import type {
  SyntheticJourneyResult,
  SyntheticMode,
  SyntheticStep,
} from "../services/syntheticJourneyMonitor";

const at = (iso: string) => new Date(iso).getTime();

const failed = (
  mode: SyntheticMode,
  failedStep: SyntheticStep["name"],
  correlationId: string,
  timestamp = "2026-12-03T10:00:00.000Z",
): SyntheticJourneyResult => ({
  timestamp,
  success: false,
  mode,
  totalDurationMs: 1200,
  correlationId,
  failedStep,
  steps: [
    { name: "browse", success: failedStep !== "browse", latencyMs: 40, attempts: 1 },
    {
      name: "challenge",
      success: failedStep !== "challenge",
      latencyMs: 60,
      attempts: 1,
    },
    { name: "unlock", success: false, latencyMs: 80, attempts: 3 },
  ],
});

const passed = (
  mode: SyntheticMode,
  timestamp = "2026-12-03T10:05:00.000Z",
): SyntheticJourneyResult => ({
  timestamp,
  success: true,
  mode,
  totalDurationMs: 300,
  correlationId: `run-ok-${timestamp}`,
  steps: [
    { name: "browse", success: true, latencyMs: 40, attempts: 1 },
    { name: "challenge", success: true, latencyMs: 60, attempts: 1 },
    { name: "unlock", success: true, latencyMs: 80, attempts: 1 },
  ],
});

const tempDirs: string[] = [];

async function tempStatePath(): Promise<string> {
  const dir = await fs.mkdtemp(join(tmpdir(), "synthetic-alert-"));
  tempDirs.push(dir);
  return join(dir, "state.json");
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("synthetic journey alert policy (#1154)", () => {
  it("stays quiet across healthy runs", () => {
    const tracker = new SyntheticAlertTracker();

    expect(tracker.record(passed("authorization-probe"))).toEqual([]);
    expect(tracker.record(passed("authorization-probe"))).toEqual([]);
    expect(tracker.hasOpenIncident()).toBe(false);
    expect(tracker.snapshot().journeys[journeyKey("authorization-probe")]).toMatchObject({
      mode: "authorization-probe",
      consecutiveFailures: 0,
    });
  });

  it("does not page on a single failure and pages on the second", () => {
    const tracker = new SyntheticAlertTracker({
      now: () => at("2026-12-03T10:00:00.000Z"),
    });

    expect(tracker.record(failed("authorized", "browse", "run-1"))).toEqual([]);
    expect(tracker.hasOpenIncident()).toBe(false);

    const [alert] = tracker.record(failed("authorized", "unlock", "run-2"));
    expect(alert).toMatchObject({
      kind: "incident_opened",
      severity: "critical",
      mode: "authorized",
      owner: OWNER_BY_STEP.unlock,
      consecutiveFailures: DEFAULT_CONSECUTIVE_FAILURE_THRESHOLD,
      failedStep: "unlock",
      correlationId: "run-2",
      incidentOpenedAt: "2026-12-03T10:00:00.000Z",
    });
    expect(tracker.hasOpenIncident()).toBe(true);
  });

  it("routes browse failures to the catalog owner and auth failures to unlock", () => {
    const browse = new SyntheticAlertTracker({ threshold: 1 });
    expect(browse.record(failed("authorized", "browse", "run-1"))[0]).toMatchObject({
      owner: "marketplace-api",
      failedStep: "browse",
    });

    const challenge = new SyntheticAlertTracker({ threshold: 1 });
    expect(
      challenge.record(failed("authorized", "challenge", "run-2"))[0],
    ).toMatchObject({
      owner: "auth-unlock",
      failedStep: "challenge",
    });
  });

  it("does not re-page while an incident is open, and counts the failures", () => {
    const tracker = new SyntheticAlertTracker({ threshold: 2 });
    tracker.record(failed("authorized", "unlock", "run-1"));
    tracker.record(failed("authorized", "unlock", "run-2"));

    expect(tracker.record(failed("authorized", "unlock", "run-3"))).toEqual([]);
    expect(tracker.record(failed("authorized", "unlock", "run-4"))).toEqual([]);
    expect(
      tracker.snapshot().journeys[journeyKey("authorized")].consecutiveFailures,
    ).toBe(4);
  });

  it("resolves an incident exactly once with its duration", () => {
    let now = at("2026-12-03T10:00:00.000Z");
    const tracker = new SyntheticAlertTracker({ threshold: 2, now: () => now });
    tracker.record(failed("authorized", "unlock", "run-1"));
    tracker.record(failed("authorized", "unlock", "run-2"));

    now = at("2026-12-03T10:07:30.000Z");
    const [resolved] = tracker.record(
      passed("authorized", "2026-12-03T10:07:30.000Z"),
    );
    expect(resolved).toMatchObject({
      kind: "incident_resolved",
      severity: "recovered",
      owner: "auth-unlock",
      failedStep: "unlock",
      consecutiveFailures: 2,
      incidentOpenedAt: "2026-12-03T10:00:00.000Z",
      incidentDurationMs: 450_000,
    });
    expect(tracker.hasOpenIncident()).toBe(false);
    expect(tracker.record(passed("authorized"))).toEqual([]);
  });

  it("re-arms the threshold after recovery instead of paging on one blip", () => {
    const tracker = new SyntheticAlertTracker({ threshold: 2 });
    tracker.record(failed("authorized", "unlock", "run-1"));
    tracker.record(failed("authorized", "unlock", "run-2"));
    tracker.record(passed("authorized"));

    expect(tracker.record(failed("authorized", "unlock", "run-3"))).toEqual([]);
    expect(tracker.record(failed("authorized", "unlock", "run-4"))).toHaveLength(1);
  });

  it("keeps the probe and the authorized journey independent", () => {
    const tracker = new SyntheticAlertTracker({ threshold: 2 });
    tracker.record(failed("authorized", "unlock", "auth-1"));
    const [alert] = tracker.record(failed("authorized", "unlock", "auth-2"));
    expect(alert.kind).toBe("incident_opened");

    // A passing probe only proves the authorization boundary; it must not clear
    // an incident that says real buyers cannot unlock.
    expect(tracker.record(passed("authorization-probe"))).toEqual([]);
    expect(tracker.hasOpenIncident()).toBe(true);
    expect(tracker.snapshot().journeys[journeyKey("authorized")].incidentOpenedAt).toBeDefined();
  });

  it("pages on an authorization boundary regression reported by the probe", () => {
    const tracker = new SyntheticAlertTracker({ threshold: 1 });
    const [alert] = tracker.record(
      failed("authorization-probe", "unlock", "probe-1"),
    );
    expect(alert).toMatchObject({
      mode: "authorization-probe",
      failedStep: "unlock",
      owner: "auth-unlock",
      severity: "critical",
    });
  });

  it("restores counts across runs and refuses unusable snapshots", () => {
    const first = new SyntheticAlertTracker({ threshold: 2 });
    first.record(failed("authorized", "unlock", "run-1"));
    const snapshot = first.snapshot();

    const second = new SyntheticAlertTracker({ threshold: 2 });
    expect(second.restore(snapshot)).toEqual({ restored: true });
    const [alert] = second.record(failed("authorized", "unlock", "run-2"));
    expect(alert.kind).toBe("incident_opened");

    expect(second.restore({ version: 2, threshold: 2, journeys: {} })).toEqual({
      restored: false,
      reason: "invalid_snapshot",
    });
    expect(second.restore(null)).toEqual({
      restored: false,
      reason: "invalid_snapshot",
    });
    expect(second.restore({ ...snapshot, threshold: 5 })).toEqual({
      restored: false,
      reason: "threshold_changed",
    });
    expect(
      second.restore({
        version: 1,
        threshold: 2,
        updatedAt: "2026-12-03T00:00:00.000Z",
        journeys: { "synthetic:authorized": { mode: "nope", consecutiveFailures: 3 } },
      }),
    ).toEqual({ restored: false, reason: "invalid_snapshot" });
  });

  it("rejects thresholds that cannot page", () => {
    expect(() => new SyntheticAlertTracker({ threshold: 0 })).toThrow();
    expect(() => new SyntheticAlertTracker({ threshold: 1.5 })).toThrow();
  });
});

describe("synthetic alert state store (#1154)", () => {
  it("treats a missing state file as a first run", async () => {
    const store = createFileAlertStateStore(await tempStatePath());
    await expect(store.load()).resolves.toBeUndefined();
  });

  it("round-trips a snapshot without leaving temp files behind", async () => {
    const path = await tempStatePath();
    const store = createFileAlertStateStore(path);
    const tracker = new SyntheticAlertTracker({ threshold: 2 });
    tracker.record(failed("authorized", "unlock", "run-1"));

    await store.save(tracker.snapshot());

    const raw = await fs.readFile(path, "utf8");
    expect(JSON.parse(raw).journeys[journeyKey("authorized")].consecutiveFailures).toBe(1);
    await expect(fs.stat(`${path}.tmp`)).rejects.toMatchObject({ code: "ENOENT" });

    const revived = new SyntheticAlertTracker({ threshold: 2 });
    expect(revived.restore(await store.load())).toEqual({ restored: true });
  });

  it("quarantines a corrupt state file instead of crashing the monitor", async () => {
    const path = await tempStatePath();
    await fs.writeFile(path, "{ not json", "utf8");
    const store = createFileAlertStateStore(path);

    await expect(store.load()).resolves.toBeUndefined();
    await expect(fs.stat(`${path}.corrupt`)).resolves.toBeTruthy();
    await expect(fs.stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("creates the parent directory on save", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "synthetic-alert-"));
    tempDirs.push(dir);
    const store = createFileAlertStateStore(join(dir, "nested", "state.json"));
    const tracker = new SyntheticAlertTracker();

    await store.save(tracker.snapshot());
    await expect(store.load()).resolves.toMatchObject({ version: 1 });
  });
});
