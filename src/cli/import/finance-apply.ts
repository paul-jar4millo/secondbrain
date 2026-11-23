/** Applies a scanned legacy finance plan offline to SQLite and reconciles balances. */
import { randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import SQLite from "better-sqlite3";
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
  FinanceImportApplySummary,
  FinanceImportPlan,
  FinanceReconciliation,
} from "./finance-types.js";
import { ImportError } from "./types.js";

export interface ApplyFinanceOptions {
  dataDir: string;
  stateDir?: string;
}

interface FinanceImportManifest {
  snapshotDigest: string;
  completed: boolean;
  databasePath: string;
}

function inside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function readManifest(
  filename: string,
): Promise<FinanceImportManifest | null> {
  try {
    const value = JSON.parse(await readFile(filename, "utf8"));
    if (
      typeof value?.snapshotDigest !== "string" ||
      typeof value.completed !== "boolean" ||
      typeof value.databasePath !== "string"
    ) {
      throw new Error("Invalid manifest fields");
    }
    return value;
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
    if (manifest.completed) {
      await rename(temp, filename);
    } else {
      // An overlapping first run must not replace the initial manifest.
      await link(temp, filename);
    }
  } finally {
    await rm(temp, { force: true });
  }
}

const financeTables = [
  "finance_accounts",
  "finance_movements",
  "finance_idempotency_keys",
] as const;

async function assertEmptyFinanceLedger(databasePath: string): Promise<void> {
  const info = await lstat(databasePath).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
  if (!info) return;
  if (!info.isFile() || info.nlink > 1) {
    throw new Error(
      "SB_DATA_DIR must hold a regular, unlinked SQLite database.",
    );
  }
  const db = new SQLite(databasePath, { readonly: true, fileMustExist: true });
  try {
    const existingTables = new Set(
      db
        .prepare<[], { name: string }>(
          "SELECT name FROM sqlite_schema WHERE type = 'table'",
        )
        .all()
        .map((row) => row.name),
    );
    for (const table of financeTables) {
      if (!existingTables.has(table)) continue;
      const row = db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get();
      if (row !== undefined) {
        throw new Error(
          `Refusing to overwrite an active finance ledger (table "${table}" has rows). Use a fresh finance ledger or restore the original import manifest.`,
        );
      }
    }
  } finally {
    db.close();
  }
}

function hasIdempotencyKey(
  db: Database,
  operation: "create_account" | "close_account" | "record_movement",
  key: string,
): boolean {
  return (
    db.$client
      .prepare(
        "SELECT 1 FROM finance_idempotency_keys WHERE operation = ? AND key = ?",
      )
      .get(operation, key) !== undefined
  );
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

/**
 * Reconciles every imported legacy account's expected closing balance against
 * the ledger balance computed by SQLite.
 */
export function reconcileFinanceLedger(
  db: Database,
  plan: FinanceImportPlan,
  accountIdsByRef: Map<string, number>,
): FinanceReconciliation {
  const ledgerAccounts = listAllLedgerAccounts(db);
  const byId = new Map(ledgerAccounts.map((account) => [account.id, account]));
  const rows: AccountReconciliationRow[] = [];

  for (const planned of plan.accounts) {
    if (planned.role !== "legacy" || planned.expectedClosingMinor === null) {
      continue;
    }
    const accountId = accountIdsByRef.get(planned.ref) ?? null;
    const ledgerAccount = accountId !== null ? byId.get(accountId) : undefined;
    const expected = BigInt(planned.expectedClosingMinor);
    if (!ledgerAccount) {
      rows.push({
        accountId,
        legacyId: planned.legacyId,
        name: planned.name,
        kind: planned.kind,
        currency: planned.currency,
        legacyClosingMinor: expected.toString(),
        ledgerBalanceMinor: null,
        differenceMinor: null,
        matched: false,
      });
      continue;
    }
    const actual = BigInt(ledgerAccount.balanceMinor);
    const diff = actual - expected;
    rows.push({
      accountId: ledgerAccount.id,
      legacyId: planned.legacyId,
      name: planned.name,
      kind: planned.kind,
      currency: planned.currency,
      legacyClosingMinor: expected.toString(),
      ledgerBalanceMinor: actual.toString(),
      differenceMinor: diff.toString(),
      matched: diff === 0n,
    });
  }

  const mismatchedAccounts = rows.filter((row) => !row.matched).length;
  return {
    ok: mismatchedAccounts === 0,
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
  if (manifest && manifest.snapshotDigest !== plan.snapshotDigest) {
    throw new Error(
      "Source snapshot changed since the destination was used. Restore the original snapshot or use a fresh destination.",
    );
  }

  if (!manifest) {
    await assertEmptyFinanceLedger(databasePath);
    await writeManifest(manifestPath, {
      snapshotDigest: plan.snapshotDigest,
      databasePath,
      completed: false,
    });
  }

  const alreadyCompleted = manifest?.completed ?? false;
  const resumed = manifest !== null && !alreadyCompleted;

  await mkdir(dataDir, { recursive: true });
  const db = openDatabase(databasePath);

  let accountsCreated = 0;
  let accountsExisting = 0;
  let movementsCreated = 0;
  let movementsExisting = 0;
  let accountsClosed = 0;
  let accountsAlreadyClosed = 0;
  let reconciliation: FinanceReconciliation;

  try {
    const accountIdsByRef = new Map<string, number>();

    // 1. Create (or replay) all planned accounts via deterministic idempotency keys.
    for (const planned of plan.accounts) {
      const existed = hasIdempotencyKey(
        db,
        "create_account",
        planned.idempotencyKey,
      );
      const account = createAccount(db, {
        key: planned.idempotencyKey,
        name: planned.name,
        kind: planned.kind,
        currency: planned.currency,
      });
      accountIdsByRef.set(planned.ref, account.id);
      if (existed) accountsExisting++;
      else accountsCreated++;
    }

    // 2. Record (or replay) all planned movements via deterministic idempotency keys.
    for (const movement of plan.movements) {
      const debitAccountId = accountIdsByRef.get(movement.debitAccountRef);
      const creditAccountId = accountIdsByRef.get(movement.creditAccountRef);
      if (debitAccountId === undefined || creditAccountId === undefined) {
        throw new Error(
          `Internal error: unresolved account reference for movement "${movement.legacyId}".`,
        );
      }
      const existed = hasIdempotencyKey(
        db,
        "record_movement",
        movement.idempotencyKey,
      );
      recordMovement(db, {
        key: movement.idempotencyKey,
        kind: movement.kind,
        debitAccountId,
        creditAccountId,
        currency: movement.currency,
        amountMinor: movement.amountMinor,
        effectiveOn: movement.effectiveOn,
        ...(movement.memo !== null && { memo: movement.memo }),
      });
      if (existed) movementsExisting++;
      else movementsCreated++;
    }

    // 3. Close any legacy accounts marked closed after all movements have posted.
    for (const planned of plan.accounts) {
      if (!planned.closed || !planned.closeIdempotencyKey) continue;
      const accountId = accountIdsByRef.get(planned.ref);
      if (accountId === undefined) continue;
      const existed = hasIdempotencyKey(
        db,
        "close_account",
        planned.closeIdempotencyKey,
      );
      closeAccount(db, {
        key: planned.closeIdempotencyKey,
        accountId,
      });
      if (existed) accountsAlreadyClosed++;
      else accountsClosed++;
    }

    // 4. Reconcile every legacy account closing balance against SQLite.
    reconciliation = reconcileFinanceLedger(db, plan, accountIdsByRef);
  } finally {
    db.$client.close();
  }

  if (reconciliation.ok && !alreadyCompleted) {
    await writeManifest(manifestPath, {
      snapshotDigest: plan.snapshotDigest,
      databasePath,
      completed: true,
    });
  }

  return {
    applied: true,
    alreadyCompleted,
    resumed,
    databasePath,
    manifestPath,
    accountsCreated,
    accountsExisting,
    movementsCreated,
    movementsExisting,
    accountsClosed,
    accountsAlreadyClosed,
    reconciliation,
  };
}
