import { promises as fs } from "fs";
import { dirname, resolve } from "path";
import { logger } from "./structuredLogger";
import type { AlertPolicySnapshot, AlertStateStore } from "./syntheticAlertPolicy";

/**
 * File-backed alert state for the synthetic monitor (#1154).
 *
 * The runner is a cron job, so consecutive-failure counting has to survive
 * process exit. A single JSON file is enough for that: one writer at a time
 * (cron overlap is prevented by the runner's own exit codes), no database
 * dependency, and state that an operator can inspect or delete by hand.
 *
 * Durability rules:
 * - writes go to `<path>.tmp` then `rename` so a killed run never leaves a
 *   half-written snapshot behind (rename is atomic on the same filesystem)
 * - a missing file means "first run", not an error
 * - an unreadable or corrupt file is quarantined to `<path>.corrupt` and the
 *   tracker starts clean instead of crashing the monitor; the next run pages
 *   only after a fresh threshold crossing, which is the safe direction
 */

export const DEFAULT_ALERT_STATE_PATH = resolve(
  process.cwd(),
  ".synthetic-monitor-state.json",
);

export function createFileAlertStateStore(
  filePath: string = DEFAULT_ALERT_STATE_PATH,
): AlertStateStore {
  const target = resolve(filePath);

  return {
    async load(): Promise<unknown | undefined> {
      let raw: string;
      try {
        raw = await fs.readFile(target, "utf8");
      } catch (err) {
        if (isNotFound(err)) return undefined;
        throw err;
      }

      try {
        return JSON.parse(raw);
      } catch {
        const quarantine = `${target}.corrupt`;
        await fs.rename(target, quarantine).catch(() => undefined);
        logger.warn("Synthetic alert state was unreadable; starting fresh", {
          statePath: target,
          quarantinedTo: quarantine,
        });
        return undefined;
      }
    },

    async save(snapshot: AlertPolicySnapshot): Promise<void> {
      await fs.mkdir(dirname(target), { recursive: true });
      const tmp = `${target}.tmp`;
      await fs.writeFile(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await fs.rename(tmp, target);
    },
  };
}

function isNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as NodeJS.ErrnoException).code === "ENOENT"
  );
}
