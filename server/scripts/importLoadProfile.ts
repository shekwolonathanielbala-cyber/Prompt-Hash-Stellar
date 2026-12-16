import {
  DEFAULT_IMPORT_BUDGET,
  ImportLoadBudgetError,
  parseImportBudgetHint,
  validateImportBudget,
} from "../services/importLoadBudget";

/**
 * Operator helper: price a prospective bulk import before it runs.
 *
 * Prints the worst-case units of work for the requested page count so the
 * caller can compare it with the configured budget, then exits non-zero when
 * the plan would be rejected by the controller.
 */
function readNumber(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

async function main(): Promise<void> {
  const records = readNumber(process.env.IMPORT_RECORDS, 0);
  const pageSize = readNumber(process.env.IMPORT_PAGE_SIZE, 100);
  const nestedFields = readNumber(process.env.IMPORT_NESTED_FIELDS, 1);
  const budget = parseImportBudgetHint(process.env.IMPORT_MAX_WORK_UNITS);

  if (records <= 0) {
    console.error("IMPORT_RECORDS must be a positive integer.");
    process.exit(2);
  }
  if (pageSize <= 0) {
    console.error("IMPORT_PAGE_SIZE must be a positive integer.");
    process.exit(2);
  }

  const plan = validateImportBudget(
    {
      records,
      pageSize,
      nestedFields,
    },
    budget ?? DEFAULT_IMPORT_BUDGET,
  );

  console.log(JSON.stringify(plan));

  if (plan.rejected) {
    console.error(
      `Import plan exceeds the ${plan.limit} work-unit budget: ${plan.workUnits}.`,
    );
    process.exitCode = 1;
    return;
  }
  process.exitCode = 0;
}

void main().catch((error: unknown) => {
  if (error instanceof ImportLoadBudgetError) {
    console.error(error.message);
    process.exitCode = 2;
    return;
  }
  console.error("Import load profile failed.");
  process.exitCode = 1;
});
