/** Atomically applies a scanned legacy finance plan offline to SQLite and reconciles balances. */
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { saveActiveFinance } from "../../server/data/active-finance.js";
import { type Database, openDatabase } from "../../server/data/db.js";
import {
  type AccountWithBalance,
  closeAccount,
  createAccount,
  listAccounts,
  recordMovement,
} from "../../server/data/finance.js";
import { isMissing } from "../../server/notes/paths.js";
import type {
  AccountReconciliationRow,
  ExpectedBalanceOracle,
  FinanceImportApplySummary,
  FinanceImportPlan,
  FinanceReconciliation,
} from "./finance-types.js";
import { ImportError } from "./types.js";

const MAX_MINOR = 9_223_372_036_854_775_807n;
const financeTables = [
  "finance_accounts",
  "finance_movements",
  "finance_idempotency_keys",
  "active_finance_records",
] as const;

export interface ApplyFinanceOptions {
  dataDir: string;
  stateDir?: string;
  expectedBalances?: ExpectedBalanceOracle;
}

interface FinanceImportManifest {
  snapshotDigest: string;
  completed: true;
  databasePath: string;
}

class ReconciliationRollbackError extends Error {
  constructor(readonly reconciliation: FinanceReconciliation) {
    super("Finance reconciliation mismatch");
  }
}

const inside = (child: string, parent: string) => {
  const rel = path.relative(parent, child);
  return (
    rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
};

function parseOracleBalance(value: unknown): bigint | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = BigInt(value.trim());
    return parsed >= -MAX_MINOR && parsed <= MAX_MINOR ? parsed : null;
  }
  return null;
}

/** Loads an owner-supplied JSON map of account name/legacyId -> expected closing minor units. */
export async function loadExpectedBalances(
  filePath: string,
): Promise<ExpectedBalanceOracle> {
  const resolved = path.resolve(filePath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(resolved, "utf8"));
  } catch (error) {
    throw new ImportError(
      2,
      error instanceof SyntaxError
        ? `--expected-balances must contain valid JSON: ${filePath}`
        : `--expected-balances file cannot be read: ${filePath}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ImportError(
      2,
      "--expected-balances must be a JSON object mapping account names or legacy IDs to integer minor units.",
    );
  }
  const balances = new Map<string, bigint>();
  for (const [key, value] of Object.entries(parsed)) {
    const trimmed = key.trim();
    const minor = parseOracleBalance(value);
    if (!trimmed || minor === null) {
      throw new ImportError(
        2,
        `Invalid --expected-balances entry for "${key}": expected nonblank key and 64-bit integer minor units.`,
      );
    }
    balances.set(trimmed, minor);
  }
  return { path: resolved, balances };
}

async function readManifest(
  filename: string,
): Promise<FinanceImportManifest | null> {
  try {
    const v = JSON.parse(await readFile(filename, "utf8"));
    if (
      typeof v?.snapshotDigest !== "string" ||
      v.completed !== true ||
      typeof v.databasePath !== "string"
    ) {
      throw new Error("Invalid manifest fields");
    }
    return v;
  } catch (error) {
    if (isMissing(error)) return null;
    throw new Error(`Could not read finance import manifest at ${filename}.`, {
      cause: error,
    });
  }
}

async function writeManifest(
  filename: string,
  manifest: FinanceImportManifest,
): Promise<void> {
  await mkdir(path.dirname(filename), { recursive: true });
  const temp = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(manifest, null, 2)}\n`, {
      flag: "wx",
    });
    await rename(temp, filename);
  } finally {
    await rm(temp, { force: true });
  }
}

async function assertDatabaseFile(databasePath: string): Promise<void> {
  const info = await lstat(databasePath).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
  if (!info) return;
  if (!info.isFile() || info.nlink > 1) {
    throw new Error(
      "SB_DATA_DIR must hold a regular, unlinked SQLite database.",
    );
  }
}

function assertEmptyFinanceLedger(db: Database): void {
  for (const table of financeTables) {
    if (
      db.$client.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get() !== undefined
    ) {
      throw new Error(
        `Refusing to overwrite an active finance ledger (table "${table}" has rows). Use a fresh SB_DATA_DIR to run a new import.`,
      );
    }
  }
}

function listAllLedgerAccounts(db: Database): AccountWithBalance[] {
  const all: AccountWithBalance[] = [];
  let cursor: string | undefined;
  while (true) {
    const page = listAccounts(
      db,
      cursor === undefined ? { limit: 100 } : { limit: 100, cursor },
    );
    all.push(...page.items);
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  return all;
}

function compareBalance(
  base: Pick<
    AccountReconciliationRow,
    "accountId" | "legacyId" | "name" | "kind" | "currency"
  >,
  expected: bigint,
  ledger?: AccountWithBalance,
): AccountReconciliationRow {
  const actual = ledger ? BigInt(ledger.balanceMinor) : null;
  const diff = actual !== null ? actual - expected : null;
  return {
    ...base,
    accountId: ledger?.id ?? base.accountId,
    kind: ledger?.kind ?? base.kind,
    currency: ledger?.currency ?? base.currency,
    expectedClosingMinor: expected.toString(),
    ledgerBalanceMinor: actual?.toString() ?? null,
    differenceMinor: diff?.toString() ?? null,
    matched: diff === 0n,
  };
}

/**
 * Checks imported SQLite balances against an owner-supplied `--expected-balances`
 * oracle or the plan's own expected closing balances (engine self-check only).
 */
export function reconcileFinanceLedger(
  db: Database,
  plan: FinanceImportPlan,
  accountIdsByRef: Map<string, number>,
  oracle?: ExpectedBalanceOracle,
): FinanceReconciliation {
  const ledgerAccounts = listAllLedgerAccounts(db);
  const byId = new Map(ledgerAccounts.map((a) => [a.id, a]));
  const rows: AccountReconciliationRow[] = [];
  const matchedKeys = new Set<string>();

  for (const planned of plan.accounts) {
    if (planned.role !== "legacy" || planned.expectedClosingMinor === null) {
      continue;
    }
    const oracleKey = oracle?.balances.has(planned.legacyId)
      ? planned.legacyId
      : oracle?.balances.has(planned.name)
        ? planned.name
        : null;
    if (oracleKey) matchedKeys.add(oracleKey);
    const expected = oracleKey
      ? (oracle?.balances.get(oracleKey) as bigint)
      : BigInt(planned.expectedClosingMinor);
    const accountId = accountIdsByRef.get(planned.ref) ?? null;
    rows.push(
      compareBalance(
        {
          accountId,
          legacyId: planned.legacyId,
          name: planned.name,
          kind: planned.kind,
          currency: planned.currency,
        },
        expected,
        accountId !== null ? byId.get(accountId) : undefined,
      ),
    );
  }

  for (const [key, expected] of oracle?.balances ?? []) {
    if (matchedKeys.has(key)) continue;
    const matches = ledgerAccounts.filter((a) => a.name === key);
    const found = matches.length === 1 ? matches[0] : undefined;
    rows.push(
      compareBalance(
        {
          accountId: null,
          legacyId: null,
          name: found?.name ?? key,
          kind: null,
          currency: null,
        },
        expected,
        found,
      ),
    );
  }

  const mismatchedAccounts = rows.filter((row) => !row.matched).length;
  return {
    ok: mismatchedAccounts === 0,
    oracle: oracle ? "expected-balances" : "engine-self-check",
    ...(oracle && { oraclePath: oracle.path }),
    checkedAccounts: rows.length,
    mismatchedAccounts,
    accounts: rows,
  };
}

export async function applyFinanceImport(
  plan: FinanceImportPlan,
  options: ApplyFinanceOptions,
): Promise<FinanceImportApplySummary> {
  if (plan.errors.length > 0) {
    throw new Error(
      `Refusing to apply finance import with ${plan.errors.length} blocking error(s).`,
    );
  }
  const dataDir = path.resolve(options.dataDir);
  const stateDir = path.resolve(options.stateDir ?? dataDir);
  if (
    (!plan.sourceIsFile &&
      (inside(dataDir, plan.sourceRoot) ||
        inside(stateDir, plan.sourceRoot))) ||
    inside(plan.sourceRoot, dataDir) ||
    inside(plan.sourceRoot, stateDir)
  ) {
    throw new ImportError(
      3,
      "Use a finance source copy separate from SB_DATA_DIR and SB_IMPORT_STATE_DIR.",
    );
  }

  const databasePath = path.join(dataDir, "secondbrain.sqlite");
  const manifestPath = path.join(stateDir, "finance-import-manifest.json");
  const manifest = await readManifest(manifestPath);
  if (manifest && manifest.databasePath !== databasePath) {
    throw new Error(
      "Finance import manifest belongs to a different database. Check SB_DATA_DIR and SB_IMPORT_STATE_DIR.",
    );
  }

  await assertDatabaseFile(databasePath);
  await mkdir(dataDir, { recursive: true });
  const db = openDatabase(databasePath);

  let accountsCreated = 0;
  let movementsCreated = 0;
  let activeRecordsCreated = 0;
  let accountsClosed = 0;
  let rolledBack = false;
  let reconciliation: FinanceReconciliation | undefined;
  let alreadyCompleted = false;

  try {
    const runAtomic = db.$client.transaction(() => {
      const completed = db.$client
        .prepare<
          [],
          { snapshot_digest: string; active_records_imported: number }
        >(
          "SELECT snapshot_digest, active_records_imported FROM finance_import_state WHERE id = 1",
        )
        .get();
      if (completed) {
        if (completed.snapshot_digest !== plan.snapshotDigest) {
          throw new Error(
            "Finance import already completed for a different source snapshot. Use a fresh destination to re-import.",
          );
        }
        if (completed.active_records_imported) {
          alreadyCompleted = true;
          return;
        }
      } else {
        assertEmptyFinanceLedger(db);
      }
      const accountIdsByRef = new Map<string, number>();
      const accountExists = db.$client.prepare<[string, string]>(
        "SELECT 1 FROM finance_accounts WHERE currency = ? AND name = ?",
      );
      for (const p of plan.accounts) {
        const exists =
          completed && accountExists.get(p.currency, p.name) !== undefined;
        const acct = createAccount(db, {
          key: p.idempotencyKey,
          name: p.name,
          kind: p.kind,
          currency: p.currency,
        });
        accountIdsByRef.set(p.ref, acct.id);
        if (!exists) accountsCreated++;
      }
      for (const m of completed ? [] : plan.movements) {
        const debitAccountId = accountIdsByRef.get(m.debitAccountRef);
        const creditAccountId = accountIdsByRef.get(m.creditAccountRef);
        if (debitAccountId === undefined || creditAccountId === undefined) {
          throw new Error(
            `Internal error: unresolved account reference for movement "${m.legacyId}".`,
          );
        }
        recordMovement(db, {
          key: m.idempotencyKey,
          kind: m.kind,
          debitAccountId,
          creditAccountId,
          currency: m.currency,
          amountMinor: m.amountMinor,
          effectiveOn: m.effectiveOn,
          ...(m.memo !== null && { memo: m.memo }),
        });
        movementsCreated++;
      }
      const accountId = (ref: string) => {
        const id = accountIdsByRef.get(ref);
        if (id === undefined)
          throw new Error("Unresolved active finance account reference.");
        return id;
      };
      for (const planned of plan.activeRecords) {
        if (planned.kind === "pending") {
          const {
            kind,
            debitAccountRef,
            creditAccountRef,
            currency,
            amountMinor,
            effectiveOn,
            memo,
          } = planned.movement;
          saveActiveFinance(db, {
            record: {
              ...planned,
              movement: {
                kind,
                debitAccountId: accountId(debitAccountRef),
                ...(creditAccountRef !== undefined && {
                  creditAccountId: accountId(creditAccountRef),
                }),
                currency,
                amountMinor,
                effectiveOn,
                ...(memo !== null && { memo }),
              },
            },
          });
        } else {
          const { accountRef, ...record } = planned;
          saveActiveFinance(db, {
            record: {
              ...record,
              ...(accountRef && { accountId: accountId(accountRef) }),
            },
          });
        }
        activeRecordsCreated++;
      }
      if (completed) {
        db.$client
          .prepare(
            "UPDATE finance_import_state SET active_records_imported = 1 WHERE id = 1",
          )
          .run();
        return;
      }
      for (const p of plan.accounts) {
        if (!p.closed || !p.closeIdempotencyKey) continue;
        const accountId = accountIdsByRef.get(p.ref);
        if (accountId === undefined) continue;
        closeAccount(db, { key: p.closeIdempotencyKey, accountId });
        accountsClosed++;
      }
      const result = reconcileFinanceLedger(
        db,
        plan,
        accountIdsByRef,
        options.expectedBalances,
      );
      if (!result.ok) throw new ReconciliationRollbackError(result);
      db.$client
        .prepare(
          "INSERT INTO finance_import_state (id, snapshot_digest, active_records_imported) VALUES (1, ?, 1)",
        )
        .run(plan.snapshotDigest);
      return result;
    });

    try {
      reconciliation = runAtomic.immediate();
    } catch (error) {
      if (!(error instanceof ReconciliationRollbackError)) throw error;
      reconciliation = error.reconciliation;
      rolledBack = true;
      accountsCreated = 0;
      movementsCreated = 0;
      activeRecordsCreated = 0;
      accountsClosed = 0;
    }
  } finally {
    db.$client.close();
  }

  if (!rolledBack) {
    await writeManifest(manifestPath, {
      snapshotDigest: plan.snapshotDigest,
      databasePath,
      completed: true,
    });
  }

  return {
    applied: !rolledBack && !alreadyCompleted,
    alreadyCompleted,
    rolledBack,
    databasePath,
    manifestPath,
    accountsCreated,
    movementsCreated,
    activeRecordsCreated,
    accountsClosed,
    ...(reconciliation && { reconciliation }),
  };
}
