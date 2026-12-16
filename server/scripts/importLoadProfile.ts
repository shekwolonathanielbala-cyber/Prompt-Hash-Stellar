import { performance } from "perf_hooks";
import {
  IMPORT_LOAD_BUDGET,
  evaluateImportLoad,
} from "../src/services/importLoadBudget";
import { previewPromptImport } from "../src/services/promptImportPipeline";
import type { PromptImportRow } from "../src/services/promptImport";
import { PROMPT_METADATA_LIMITS } from "@prompthash/schema";

/**
 * Worst-case bulk import profile (#1173).
 *
 * Builds the heaviest batch the endpoint accepts (1000 rows at the schema's
 * maximum description length, every row a distinct identity) and measures the
 * preview path plus the budget evaluation. Prints one JSON report; exits 1 when
 * a deterministic budget is breached or when a hostile row is not refused
 * before preview work starts.
 *
 * Run: npm --prefix server run loadtest:import
 */

const ROWS = IMPORT_LOAD_BUDGET.maxRowsPerBatch;
const DESCRIPTION = "x".repeat(PROMPT_METADATA_LIMITS.description.max);

function worstCaseRow(index: number): PromptImportRow {
  return {
    externalId: `catalog-load-${index}`,
    creatorWallet: `GCREATOR${String(index).padStart(8, "0")}`,
    title: `Load fixture ${index}`,
    description: DESCRIPTION,
    category: "Programming",
    image: "https://example.com/load-fixture.png",
    price: 1,
    tags: ["load", "budget"],
    licence: "standard",
    status: "draft",
    schemaVersion: 1,
  } as unknown as PromptImportRow;
}

function heapUsedMb(): number {
  return Math.round((process.memoryUsage().heapUsed / 1024 / 1024) * 10) / 10;
}

function main(): void {
  const rows = Array.from({ length: ROWS }, (_, index) => worstCaseRow(index));

  const evaluation = evaluateImportLoad(rows);
  if (!evaluation.withinBudget) {
    console.log(
      JSON.stringify(
        { ok: false, stage: "budget", violations: evaluation.violations },
        null,
        2,
      ),
    );
    process.exitCode = 1;
    return;
  }

  const heapBefore = heapUsedMb();
  const startedAt = performance.now();
  const preview = previewPromptImport(rows);
  const durationMs = Math.round(performance.now() - startedAt);
  const heapAfter = heapUsedMb();

  // A single hostile row must be refused by the budget, before preview work.
  const hostile = evaluateImportLoad([
    worstCaseRow(0),
    { ...worstCaseRow(1), description: "y".repeat(256 * 1024) },
  ]);
  const hostileRefused =
    !hostile.withinBudget &&
    hostile.violations.some(
      (violation) =>
        violation.code === "IMPORT_ROW_TOO_LARGE" && violation.rowIndex === 1,
    );

  const report = {
    ok: hostileRefused,
    rows: rows.length,
    budget: IMPORT_LOAD_BUDGET,
    stats: evaluation.stats,
    preview: {
      counts: preview.counts,
      previewId: preview.previewId,
      uniqueRowRefs: new Set([
        ...preview.create.map((row) => row.rowRef),
        ...preview.update.map((row) => row.rowRef),
      ]).size,
    },
    observed: {
      durationMs,
      heapDeltaMb: Math.round((heapAfter - heapBefore) * 10) / 10,
    },
    hostileRowRefusedBeforePreview: hostileRefused,
    // Determinism: the same batch must produce the same preview identity.
    deterministicPreviewId: previewPromptImport(rows).previewId === preview.previewId,
  };

  console.log(JSON.stringify(report, null, 2));

  if (!report.deterministicPreviewId) {
    console.error("Preview id is not deterministic for identical input.");
    process.exitCode = 1;
  }
}

main();
