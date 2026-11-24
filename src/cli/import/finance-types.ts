/** Shared types for the offline legacy finance importer. */
import type { ActiveFinanceRecord } from "../../server/data/active-finance.js";
import type { AccountKind, MovementKind } from "../../server/data/finance.js";

export type LegacyFinanceSourceKind =
  | "structured-note"
  | "typed-notes"
  | "secondary-export";

export type FinanceExclusionCategory =
  | "installment-plan"
  | "recurring-charge"
  | "statement"
  | "pending-transaction"
  | "cash-flow-projection"
  | "unfunded-card-payment"
  | "legacy-receipts"
  | "question"
  | "reference-setting"
  | "secondary-export"
  | "attachment"
  | "tombstone"
  | "skipped-file";

export type FinanceWarningCode =
  | "memo-truncated"
  | "date-overlap"
  | "post-asof-transaction"
  | "derived-opening-plug"
  | "path-derived-id"
  | "defaulted-currency";

export type FinanceErrorCode =
  | "no-finance-sources"
  | "malformed-frontmatter"
  | "malformed-field"
  | "unsupported-schema-version"
  | "invalid-currency"
  | "invalid-date"
  | "invalid-amount"
  | "invalid-account"
  | "invalid-transaction"
  | "missing-reference"
  | "missing-opening-date"
  | "duplicate-id"
  | "duplicate-account-name"
  | "source-overlap";

export interface FinanceExclusion {
  category: FinanceExclusionCategory;
  sourcePath: string;
  legacyId?: string;
  label?: string;
  detail: string;
}

export interface FinanceImportWarning {
  code: FinanceWarningCode;
  sourcePath: string;
  legacyId?: string;
  message: string;
}

export interface FinanceImportErrorItem {
  code: FinanceErrorCode;
  sourcePath: string;
  legacyId?: string;
  message: string;
}

export interface DiscoveredFinanceSource {
  path: string;
  kind: LegacyFinanceSourceKind;
  sha256: string;
}

export type PlannedAccountRole = "legacy" | "contra";

export interface PlannedFinanceAccount {
  /** Stable internal reference key used by planned movements. */
  ref: string;
  /** Deterministic idempotency key passed to `createAccount`. */
  idempotencyKey: string;
  role: PlannedAccountRole;
  sourceKind: "structured-card" | "typed" | "system";
  sourcePath: string;
  legacyId: string;
  name: string;
  kind: AccountKind;
  currency: string;
  /** Expected legacy closing balance in minor units (decimal string); present for legacy accounts. */
  expectedClosingMinor: string | null;
  /** Net sum of imported posted transactions for structured cards; null for other accounts. */
  postedDeltaMinor: string | null;
  /** Opening balance date when an opening plug is derived from a snapshot. */
  openingDate: string | null;
  /** Derived opening plug in minor units (signed decimal string); null when not snapshot-derived. */
  openingMinor: string | null;
  /** Stated as-of date from legacy metadata when available. */
  asOf: string | null;
  /** True when a legacy typed account was explicitly marked closed. */
  closed: boolean;
  /** Deterministic idempotency key for `closeAccount` when `closed` is true. */
  closeIdempotencyKey: string | null;
}

export interface PlannedFinanceMovement {
  /** Deterministic idempotency key passed to `recordMovement`. */
  idempotencyKey: string;
  sourceKind: "structured-opening" | "structured-tx" | "typed-tx";
  sourcePath: string;
  legacyId: string;
  kind: Exclude<MovementKind, "reversal">;
  debitAccountRef: string;
  creditAccountRef: string;
  currency: string;
  amountMinor: string;
  effectiveOn: string;
  memo: string | null;
}

export type PlannedActiveFinanceRecord =
  | (Omit<
      Extract<ActiveFinanceRecord, { kind: "installment" }>,
      "accountId"
    > & { accountRef?: string })
  | (Omit<Extract<ActiveFinanceRecord, { kind: "recurring" }>, "accountId"> & {
      accountRef?: string;
    })
  | (Omit<Extract<ActiveFinanceRecord, { kind: "pending" }>, "movement"> & {
      movement: Omit<PlannedFinanceMovement, "creditAccountRef"> & {
        creditAccountRef?: string;
      };
    });

export interface FinanceImportPlan {
  sourceRoot: string;
  sourceIsFile: boolean;
  defaultCurrency: string;
  snapshotDigest: string;
  sources: DiscoveredFinanceSource[];
  accounts: PlannedFinanceAccount[];
  movements: PlannedFinanceMovement[];
  activeRecords: PlannedActiveFinanceRecord[];
  exclusions: FinanceExclusion[];
  warnings: FinanceImportWarning[];
  errors: FinanceImportErrorItem[];
}

export interface ExpectedBalanceOracle {
  path: string;
  balances: Map<string, bigint>;
}

export interface AccountReconciliationRow {
  accountId: number | null;
  legacyId: string | null;
  name: string;
  kind: AccountKind | null;
  currency: string | null;
  expectedClosingMinor: string;
  ledgerBalanceMinor: string | null;
  differenceMinor: string | null;
  matched: boolean;
}

export interface FinanceReconciliation {
  ok: boolean;
  oracle: "engine-self-check" | "expected-balances";
  oraclePath?: string;
  checkedAccounts: number;
  mismatchedAccounts: number;
  accounts: AccountReconciliationRow[];
}

export interface FinanceImportApplySummary {
  applied: boolean;
  alreadyCompleted: boolean;
  rolledBack: boolean;
  databasePath: string;
  manifestPath: string;
  accountsCreated: number;
  movementsCreated: number;
  activeRecordsCreated: number;
  accountsClosed: number;
  reconciliation?: FinanceReconciliation;
}

export interface FinanceImportReport {
  ok: boolean;
  mode: "dry-run" | "apply";
  source: string;
  defaultCurrency: string;
  snapshotDigest: string;
  failureSummary?: string;
  counts: {
    sources: number;
    legacyAccounts: number;
    contraAccounts: number;
    totalAccounts: number;
    openingMovements: number;
    regularMovements: number;
    totalMovements: number;
    activeRecords: Record<PlannedActiveFinanceRecord["kind"], number>;
    accountsToClose: number;
    exclusions: number;
    exclusionsByCategory: Partial<Record<FinanceExclusionCategory, number>>;
    warnings: number;
    errors: number;
  };
  sources: DiscoveredFinanceSource[];
  accounts: {
    legacyId: string;
    role: PlannedAccountRole;
    sourceKind: PlannedFinanceAccount["sourceKind"];
    sourcePath: string;
    name: string;
    kind: AccountKind;
    currency: string;
    expectedClosingMinor: string | null;
    postedDeltaMinor: string | null;
    openingDate: string | null;
    openingMinor: string | null;
    asOf: string | null;
    closed: boolean;
  }[];
  movements: {
    legacyId: string;
    sourceKind: PlannedFinanceMovement["sourceKind"];
    sourcePath: string;
    kind: Exclude<MovementKind, "reversal">;
    debitAccountName: string;
    creditAccountName: string;
    currency: string;
    amountMinor: string;
    effectiveOn: string;
    memo: string | null;
  }[];
  exclusions: FinanceExclusion[];
  warnings: FinanceImportWarning[];
  errors: FinanceImportErrorItem[];
  apply?: FinanceImportApplySummary;
}
