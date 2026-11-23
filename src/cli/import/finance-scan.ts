/** Offline read-only scanner and mapper for legacy SecondBrain finance sources. */
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { AccountKind, MovementKind } from "../../server/data/finance.js";
import { isSafeSegment } from "../../server/notes/paths.js";
import type {
  DiscoveredFinanceSource,
  FinanceExclusion,
  FinanceImportErrorItem,
  FinanceImportPlan,
  FinanceImportWarning,
  PlannedFinanceAccount,
  PlannedFinanceMovement,
} from "./finance-types.js";
import {
  legacyStableId,
  parseFrontmatter,
  sha256Hex,
  splitFrontmatter,
} from "./parse.js";
import { ImportError } from "./types.js";

const DEFAULT_CURRENCY = "MXN";
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MINOR = 9_223_372_036_854_775_807n;
const FINANCE_FOLDER = "02-areas/finanzas/";

const EXCLUDED_ROOTS = new Set([
  "apps",
  "skills",
  "tooling",
  "node_modules",
  "artifacts",
  "dist",
  "shared",
  "scratch",
  "library-files",
  "secondbrain",
]);

const SECRET_FILENAME =
  /(?:\.(?:pem|key|p12|pfx|sqlite|sqlite-wal|sqlite-shm)$|^(?:id_rsa|id_ed25519)(?:\.pub)?$)/i;

const SPANISH_FINANCE_TYPES = new Set([
  "cuenta",
  "movimiento",
  "corte",
  "compromiso",
]);
const ENGLISH_FINANCE_TYPES = new Set([
  "account",
  "transaction",
  "statement",
  "obligation",
]);

type MetadataObject = Record<string, unknown>;

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value: unknown): value is MetadataObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizedString(value: unknown): string | null {
  return typeof value === "string" ? value.trim().toLowerCase() : null;
}

function normalizeLookup(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function isValidDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const timestamp = Date.parse(`${value}T12:00:00Z`);
  if (Number.isNaN(timestamp)) return false;
  return new Date(timestamp).toISOString().slice(0, 10) === value;
}

function parseExactInteger(value: unknown): bigint | null {
  if (typeof value === "bigint") {
    return value >= -MAX_MINOR && value <= MAX_MINOR ? value : null;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  return null;
}

function sanitizeSlug(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);
}

/** Deterministic <= 100 character key derived from namespace and canonical parts. */
export function buildFinanceImportKey(
  tag: string,
  hint: string,
  parts: string[],
): string {
  const digest = sha256Hex(JSON.stringify([tag, ...parts])).slice(0, 24);
  const slug = sanitizeSlug(hint);
  return slug ? `fi:${tag}:${slug}:${digest}` : `fi:${tag}:${digest}`;
}

function validateName(
  value: unknown,
): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof value !== "string") {
    return { ok: false, reason: "must be a nonblank string" };
  }
  const cleaned = value.replace(/[\r\n]+/g, " ").trim();
  if (!cleaned) {
    return { ok: false, reason: "must not be blank" };
  }
  if (cleaned.includes("\0")) {
    return { ok: false, reason: "must not contain a null character" };
  }
  if ([...cleaned].length > 500) {
    return { ok: false, reason: "exceeds 500 characters" };
  }
  return { ok: true, value: cleaned };
}

function validateCurrency(
  raw: unknown,
  fallback: string,
): { ok: true; value: string } | { ok: false; reason: string } {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: fallback };
  }
  if (typeof raw !== "string") {
    return {
      ok: false,
      reason: "must be a three-letter uppercase ISO currency code",
    };
  }
  const trimmed = raw.trim();
  if (!CURRENCY_PATTERN.test(trimmed)) {
    return {
      ok: false,
      reason: `invalid currency "${trimmed}" (expected three uppercase letters such as MXN)`,
    };
  }
  return { ok: true, value: trimmed };
}

function buildMemo(
  rawText: string,
  sourcePath: string,
  legacyId: string,
  warnings: FinanceImportWarning[],
): { ok: true; value: string | null } | { ok: false; reason: string } {
  const cleaned = rawText.replace(/\r\n/g, "\n").trim();
  if (!cleaned) return { ok: true, value: null };
  if (cleaned.includes("\0")) {
    return { ok: false, reason: "memo contains a null character" };
  }
  const chars = [...cleaned];
  if (chars.length <= 1000) {
    return { ok: true, value: cleaned };
  }
  warnings.push({
    code: "memo-truncated",
    sourcePath,
    legacyId,
    message: `Memo for ${legacyId} exceeded 1000 characters and was truncated`,
  });
  return { ok: true, value: `${chars.slice(0, 997).join("")}...` };
}

function getSecondBrainBlock(metadata: MetadataObject): MetadataObject {
  const block = metadata.second_brain;
  return isPlainObject(block) ? block : (Object.create(null) as MetadataObject);
}

function resolveDocumentTitle(
  relativePath: string,
  metadata: MetadataObject,
  sb: MetadataObject,
  body: string,
): unknown {
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const fallback = path.posix.basename(relativePath).replace(/\.md$/i, "");
  const rawTitle = metadata.title ?? sb.title;
  if (rawTitle !== undefined && rawTitle !== null) return rawTitle;
  return heading || fallback;
}

function resolveTypedLegacyId(
  relativePath: string,
  metadata: MetadataObject,
  sb: MetadataObject,
): string {
  const rawId = sb.id ?? metadata.id;
  if (typeof rawId === "string" && UUID_PATTERN.test(rawId.trim())) {
    return rawId.trim().toLowerCase();
  }
  return legacyStableId(relativePath);
}

function looksLikeStructuredFinanceData(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    "schemaVersion" in value ||
    "cards" in value ||
    "transactions" in value ||
    "installments" in value ||
    "commitments" in value ||
    "cash" in value ||
    "questions" in value
  );
}

function isSecondaryExportFile(relativePath: string, body: string): boolean {
  const base = path.posix.basename(relativePath).toLowerCase();
  if (/^registro[-_\s]financiero(?:[-_\s]\d{4}-\d{2}-\d{2})?\.md$/.test(base)) {
    return true;
  }
  return (
    /exportado\s+\d{4}-\d{2}-\d{2}/i.test(body) &&
    /^#{2,4}\s+(?:Indicadores|Tarjetas|Movimientos)\b/im.test(body) &&
    /^\s*\|.+\|\s*$/m.test(body)
  );
}

type TypedFinanceKind = "account" | "transaction" | "statement" | "obligation";

function classifyTypedKind(
  relativePath: string,
  metadata: MetadataObject,
  singleFileMode: boolean,
): TypedFinanceKind | null {
  const sb = getSecondBrainBlock(metadata);
  const sbKind = normalizedString(sb.kind) ?? "";
  const topType = normalizedString(metadata.type) ?? "";
  const lowerPath = relativePath.toLowerCase();

  const aliasToKind = (raw: string): TypedFinanceKind | null => {
    switch (raw) {
      case "account":
      case "cuenta":
        return "account";
      case "transaction":
      case "movimiento":
        return "transaction";
      case "statement":
      case "corte":
        return "statement";
      case "obligation":
      case "compromiso":
        return "obligation";
      default:
        return null;
    }
  };

  if (sbKind) {
    return aliasToKind(sbKind);
  }
  if (SPANISH_FINANCE_TYPES.has(topType)) {
    return aliasToKind(topType);
  }
  if (ENGLISH_FINANCE_TYPES.has(topType)) {
    const hasFinanceFields =
      "accountType" in metadata ||
      "transactionType" in metadata ||
      "amountMinor" in metadata ||
      "statementBalanceMinor" in metadata ||
      "minimumMinor" in metadata ||
      "noInterestMinor" in metadata ||
      ((topType === "statement" || topType === "obligation") &&
        ("dueDate" in metadata || "recurrence" in metadata));
    if (
      singleFileMode ||
      lowerPath.startsWith(FINANCE_FOLDER) ||
      hasFinanceFields
    ) {
      return aliasToKind(topType);
    }
  }
  return null;
}

interface ScannedTypedNote {
  kind: TypedFinanceKind;
  relativePath: string;
  metadata: MetadataObject;
  sb: MetadataObject;
  body: string;
}

interface ScannedStructuredNote {
  relativePath: string;
  metadata: MetadataObject;
}

const allowedPairs: Record<
  Exclude<MovementKind, "reversal">,
  (debit: AccountKind, credit: AccountKind) => boolean
> = {
  opening: (debit, credit) =>
    ((debit === "asset" || debit === "liability") && credit === "equity") ||
    (debit === "equity" && (credit === "asset" || credit === "liability")),
  transfer: (debit, credit) =>
    (debit === "asset" && credit === "asset") ||
    (debit === "liability" && credit === "liability") ||
    (debit === "asset" && credit === "liability"),
  payment: (debit, credit) => debit === "liability" && credit === "asset",
  income: (debit, credit) => debit === "asset" && credit === "income",
  expense: (debit, credit) =>
    debit === "expense" && (credit === "asset" || credit === "liability"),
  refund: (debit, credit) =>
    (debit === "asset" || debit === "liability") && credit === "expense",
};

interface AccountCollector {
  accountsByRef: Map<string, PlannedFinanceAccount>;
  ensureOpeningEquity: (currency: string, sourcePath: string) => string;
  ensureUnassignedFunding: (currency: string, sourcePath: string) => string;
  ensureCategoryAccount: (
    kind: "expense" | "income",
    category: string,
    currency: string,
    sourcePath: string,
  ) => string;
}

function createAccountCollector(): AccountCollector {
  const accountsByRef = new Map<string, PlannedFinanceAccount>();

  function ensureSystemAccount(
    ref: string,
    idempotencyKey: string,
    name: string,
    kind: AccountKind,
    currency: string,
    sourcePath: string,
    legacyId: string,
  ): string {
    if (!accountsByRef.has(ref)) {
      accountsByRef.set(ref, {
        ref,
        idempotencyKey,
        role: "contra",
        sourceKind: "system",
        sourcePath,
        legacyId,
        name,
        kind,
        currency,
        expectedClosingMinor: null,
        openingDate: null,
        openingMinor: null,
        asOf: null,
        closed: false,
        closeIdempotencyKey: null,
      });
    }
    return ref;
  }

  return {
    accountsByRef,
    ensureOpeningEquity(currency, sourcePath) {
      return ensureSystemAccount(
        `sys:opening-equity:${currency}`,
        `fi:acct:sys:opening-equity:${currency}`,
        "Opening equity",
        "equity",
        currency,
        sourcePath,
        `system:opening-equity:${currency}`,
      );
    },
    ensureUnassignedFunding(currency, sourcePath) {
      return ensureSystemAccount(
        `sys:unassigned-payment:${currency}`,
        `fi:acct:sys:unassigned-payment:${currency}`,
        "Unassigned payment funding",
        "asset",
        currency,
        sourcePath,
        `system:unassigned-payment:${currency}`,
      );
    },
    ensureCategoryAccount(kind, category, currency, sourcePath) {
      const prefix = kind === "expense" ? "Expense" : "Income";
      const name = `${prefix}: ${category}`;
      const ref = `sys:${kind}:${currency}:${category}`;
      const key = buildFinanceImportKey("cat", `${kind}-${currency}`, [
        kind,
        currency,
        category,
      ]);
      return ensureSystemAccount(
        ref,
        key,
        name,
        kind,
        currency,
        sourcePath,
        `system:${kind}:${currency}:${category}`,
      );
    },
  };
}

function processStructuredNote(
  note: ScannedStructuredNote,
  collector: AccountCollector,
  movements: PlannedFinanceMovement[],
  exclusions: FinanceExclusion[],
  warnings: FinanceImportWarning[],
  errors: FinanceImportErrorItem[],
  sourceDates: { min: string | null; max: string | null },
) {
  const { relativePath, metadata } = note;
  const rawFinance = metadata.finance;
  if (!isPlainObject(rawFinance)) {
    errors.push({
      code: "malformed-field",
      sourcePath: relativePath,
      message:
        'Structured finance document is missing a valid "finance" YAML mapping.',
    });
    return;
  }

  if (
    rawFinance.schemaVersion !== undefined &&
    rawFinance.schemaVersion !== 1
  ) {
    errors.push({
      code: "unsupported-schema-version",
      sourcePath: relativePath,
      message: `Unsupported legacy finance schemaVersion: ${String(rawFinance.schemaVersion)} (expected 1).`,
    });
  }

  const currencyResult = validateCurrency(
    rawFinance.currency,
    DEFAULT_CURRENCY,
  );
  if (!currencyResult.ok) {
    errors.push({
      code: "invalid-currency",
      sourcePath: relativePath,
      message: `Structured finance currency ${currencyResult.reason}.`,
    });
  }
  const currency = currencyResult.ok ? currencyResult.value : DEFAULT_CURRENCY;

  let reconciledAt: string | null = null;
  if (
    rawFinance.reconciledAt !== undefined &&
    rawFinance.reconciledAt !== null &&
    rawFinance.reconciledAt !== ""
  ) {
    if (isValidDay(rawFinance.reconciledAt)) {
      reconciledAt = rawFinance.reconciledAt;
    } else {
      errors.push({
        code: "invalid-date",
        sourcePath: relativePath,
        message: `Invalid finance.reconciledAt date: ${String(rawFinance.reconciledAt)}.`,
      });
    }
  }

  // Legacy operation receipts stay outside the new ledger (they lack request hashes).
  const rawReceipts = metadata.financeReceipts;
  if (isPlainObject(rawReceipts)) {
    const count = Object.keys(rawReceipts).length;
    if (count > 0) {
      exclusions.push({
        category: "legacy-receipts",
        sourcePath: relativePath,
        detail: `${count} legacy financeReceipts entry(ies) kept outside the ledger (legacy receipts lack request hashes)`,
      });
    }
  }

  // Reference indicators & settings (not ledger entries).
  if (
    typeof rawFinance.incomeMonthlyMinor === "number" &&
    rawFinance.incomeMonthlyMinor !== 0
  ) {
    exclusions.push({
      category: "reference-setting",
      sourcePath: relativePath,
      label: "incomeMonthlyMinor",
      detail: `Reference monthly income indicator (${rawFinance.incomeMonthlyMinor} minor units) is not a ledger movement`,
    });
  }
  if (
    Array.isArray(rawFinance.leakCategories) &&
    rawFinance.leakCategories.length > 0
  ) {
    exclusions.push({
      category: "reference-setting",
      sourcePath: relativePath,
      label: "leakCategories",
      detail: `Leak category watchlist (${rawFinance.leakCategories.length} categories) is not represented in the ledger`,
    });
  }

  // Validate array sections before reading them.
  const arrayField = (name: string): unknown[] => {
    const value = rawFinance[name];
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      errors.push({
        code: "malformed-field",
        sourcePath: relativePath,
        message: `finance.${name} must be a YAML list.`,
      });
      return [];
    }
    return value;
  };

  const rawCards = arrayField("cards");
  const rawCash = arrayField("cash");
  const rawTransactions = arrayField("transactions");
  const rawInstallments = arrayField("installments");
  const rawCommitments = arrayField("commitments");
  const rawQuestions = arrayField("questions");

  // 1. Parse cards -> liability accounts.
  interface ParsedCard {
    id: string;
    name: string;
    accountRef: string;
    closingMinor: bigint;
    asOf: string | null;
    cycleStart: string | null;
    postedDelta: bigint;
    earliestTxDate: string | null;
    hasPostedTx: boolean;
  }

  const parsedCards: ParsedCard[] = [];
  const cardById = new Map<string, ParsedCard>();
  const cardByNormName = new Map<string, ParsedCard[]>();

  for (let index = 0; index < rawCards.length; index++) {
    const entry = rawCards[index];
    if (!isPlainObject(entry)) {
      errors.push({
        code: "invalid-account",
        sourcePath: relativePath,
        message: `finance.cards[${index}] must be a YAML mapping.`,
      });
      continue;
    }

    const rawId = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!rawId) {
      errors.push({
        code: "invalid-account",
        sourcePath: relativePath,
        message: `finance.cards[${index}] is missing a nonblank "id".`,
      });
      continue;
    }
    if (cardById.has(rawId)) {
      errors.push({
        code: "duplicate-id",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Duplicate card id "${rawId}" in finance.cards.`,
      });
      continue;
    }

    const nameResult = validateName(entry.name);
    if (!nameResult.ok) {
      errors.push({
        code: "invalid-account",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Card "${rawId}" name ${nameResult.reason}.`,
      });
      continue;
    }

    let closingMinor = 0n;
    if (entry.balanceMinor !== undefined && entry.balanceMinor !== null) {
      const parsed = parseExactInteger(entry.balanceMinor);
      if (parsed === null) {
        errors.push({
          code: "invalid-amount",
          sourcePath: relativePath,
          legacyId: rawId,
          message: `Card "${rawId}" balanceMinor must be a whole integer in minor units.`,
        });
        continue;
      }
      closingMinor = parsed;
    }

    let asOf: string | null = null;
    if (entry.asOf !== undefined && entry.asOf !== null && entry.asOf !== "") {
      if (isValidDay(entry.asOf)) {
        asOf = entry.asOf;
      } else {
        errors.push({
          code: "invalid-date",
          sourcePath: relativePath,
          legacyId: rawId,
          message: `Card "${rawId}" has invalid asOf date: ${String(entry.asOf)}.`,
        });
        continue;
      }
    }

    let cycleStart: string | null = null;
    if (
      entry.cycleStart !== undefined &&
      entry.cycleStart !== null &&
      entry.cycleStart !== ""
    ) {
      if (isValidDay(entry.cycleStart)) {
        cycleStart = entry.cycleStart;
      } else {
        errors.push({
          code: "invalid-date",
          sourcePath: relativePath,
          legacyId: rawId,
          message: `Card "${rawId}" has invalid cycleStart date: ${String(entry.cycleStart)}.`,
        });
        continue;
      }
    }

    // Record statement / billing-cycle metadata in the exclusion report.
    const statementDetails: string[] = [];
    if (entry.limitMinor !== undefined)
      statementDetails.push(`limit=${String(entry.limitMinor)}`);
    if (entry.payMinor !== undefined)
      statementDetails.push(`pay=${String(entry.payMinor)}`);
    if (entry.cutDate !== undefined)
      statementDetails.push(`cutDate=${String(entry.cutDate)}`);
    if (entry.cycleStart !== undefined)
      statementDetails.push(`cycleStart=${String(entry.cycleStart)}`);
    if (entry.dueDate !== undefined)
      statementDetails.push(`dueDate=${String(entry.dueDate)}`);
    if (entry.last4 !== undefined)
      statementDetails.push(`last4=${String(entry.last4)}`);
    if (statementDetails.length > 0) {
      exclusions.push({
        category: "statement",
        sourcePath: relativePath,
        legacyId: rawId,
        label: nameResult.value,
        detail: `Card billing/statement metadata not represented in ledger (${statementDetails.join(", ")})`,
      });
    }

    const ref = `structured:card:${currency}:${rawId}`;
    const idempotencyKey = buildFinanceImportKey("acct-s", rawId, [
      "structured-card",
      currency,
      rawId,
    ]);

    collector.accountsByRef.set(ref, {
      ref,
      idempotencyKey,
      role: "legacy",
      sourceKind: "structured-card",
      sourcePath: relativePath,
      legacyId: rawId,
      name: nameResult.value,
      kind: "liability",
      currency,
      expectedClosingMinor: closingMinor.toString(),
      openingDate: null,
      openingMinor: null,
      asOf: asOf ?? reconciledAt,
      closed: false,
      closeIdempotencyKey: null,
    });

    const parsedCard: ParsedCard = {
      id: rawId,
      name: nameResult.value,
      accountRef: ref,
      closingMinor,
      asOf,
      cycleStart,
      postedDelta: 0n,
      earliestTxDate: null,
      hasPostedTx: false,
    };
    parsedCards.push(parsedCard);
    cardById.set(rawId, parsedCard);
    const normKey = normalizeLookup(nameResult.value);
    const bucket = cardByNormName.get(normKey) ?? [];
    bucket.push(parsedCard);
    cardByNormName.set(normKey, bucket);
  }

  // 2. Parse cash entries -> non-recurring savings become asset accounts; others are excluded projections.
  const seenCashIds = new Set<string>();
  for (let index = 0; index < rawCash.length; index++) {
    const entry = rawCash[index];
    if (!isPlainObject(entry)) {
      errors.push({
        code: "malformed-field",
        sourcePath: relativePath,
        message: `finance.cash[${index}] must be a YAML mapping.`,
      });
      continue;
    }
    const rawId = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!rawId) {
      errors.push({
        code: "malformed-field",
        sourcePath: relativePath,
        message: `finance.cash[${index}] is missing a nonblank "id".`,
      });
      continue;
    }
    if (seenCashIds.has(rawId)) {
      errors.push({
        code: "duplicate-id",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Duplicate cash entry id "${rawId}" in finance.cash.`,
      });
      continue;
    }
    seenCashIds.add(rawId);

    const cashKind = normalizedString(entry.kind) ?? "income";
    const recurring = entry.recurring === true;
    const labelText =
      typeof entry.label === "string" && entry.label.trim()
        ? entry.label.trim()
        : rawId;

    if (entry.recurring !== undefined && typeof entry.recurring !== "boolean") {
      errors.push({
        code: "malformed-field",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Cash entry "${rawId}" recurring must be a boolean.`,
      });
      continue;
    }

    if (cashKind !== "savings" || recurring) {
      exclusions.push({
        category: "cash-flow-projection",
        sourcePath: relativePath,
        legacyId: rawId,
        label: labelText,
        detail: `Cash inflow projection (kind=${cashKind}, recurring=${String(recurring)}, amountMinor=${String(entry.amountMinor ?? 0)}) is not a ledger account or posted movement`,
      });
      continue;
    }

    const nameResult = validateName(entry.label);
    if (!nameResult.ok) {
      errors.push({
        code: "invalid-account",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Savings cash entry "${rawId}" label ${nameResult.reason}.`,
      });
      continue;
    }

    const amount = parseExactInteger(entry.amountMinor ?? 0);
    if (amount === null) {
      errors.push({
        code: "invalid-amount",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Savings cash entry "${rawId}" amountMinor must be a whole integer in minor units.`,
      });
      continue;
    }

    let availableDate: string | null = null;
    if (
      entry.available !== undefined &&
      entry.available !== null &&
      entry.available !== ""
    ) {
      if (isValidDay(entry.available)) {
        availableDate = entry.available;
      } else {
        errors.push({
          code: "invalid-date",
          sourcePath: relativePath,
          legacyId: rawId,
          message: `Savings cash entry "${rawId}" has invalid available date: ${String(entry.available)}.`,
        });
        continue;
      }
    }

    const openingDate = availableDate ?? reconciledAt;
    if (amount !== 0n && !openingDate) {
      errors.push({
        code: "missing-opening-date",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Savings account "${nameResult.value}" has a non-zero opening balance (${amount}) but no stated available or reconciledAt date.`,
      });
      continue;
    }

    const ref = `structured:cash:${currency}:${rawId}`;
    const idempotencyKey = buildFinanceImportKey("acct-c", rawId, [
      "structured-cash",
      currency,
      rawId,
    ]);
    collector.accountsByRef.set(ref, {
      ref,
      idempotencyKey,
      role: "legacy",
      sourceKind: "structured-cash",
      sourcePath: relativePath,
      legacyId: rawId,
      name: nameResult.value,
      kind: "asset",
      currency,
      expectedClosingMinor: amount.toString(),
      openingDate,
      openingMinor: amount.toString(),
      asOf: openingDate,
      closed: false,
      closeIdempotencyKey: null,
    });

    if (amount !== 0n && openingDate) {
      const equityRef = collector.ensureOpeningEquity(currency, relativePath);
      const absMinor = amount < 0n ? -amount : amount;
      const memoText =
        typeof entry.note === "string" && entry.note.trim()
          ? `Legacy opening balance (${nameResult.value}) — ${entry.note.trim()}`
          : `Legacy opening balance (${nameResult.value})`;
      const memoRes = buildMemo(memoText, relativePath, rawId, warnings);
      if (!memoRes.ok) {
        errors.push({
          code: "malformed-field",
          sourcePath: relativePath,
          legacyId: rawId,
          message: `Savings entry "${rawId}" ${memoRes.reason}.`,
        });
        continue;
      }
      movements.push({
        idempotencyKey: buildFinanceImportKey("open-c", rawId, [
          "structured-cash-opening",
          currency,
          rawId,
        ]),
        sourceKind: "structured-opening",
        sourcePath: relativePath,
        legacyId: `${rawId}:opening`,
        kind: "opening",
        debitAccountRef: amount > 0n ? ref : equityRef,
        creditAccountRef: amount > 0n ? equityRef : ref,
        currency,
        amountMinor: absMinor.toString(),
        effectiveOn: openingDate,
        memo: memoRes.value,
      });
      recordDateRange(sourceDates, openingDate);
    }
  }

  // 3. Parse transactions -> movements (posted) or exclusions (pending).
  const seenTxIds = new Set<string>();
  let warnedUnassignedFunding = false;

  for (let index = 0; index < rawTransactions.length; index++) {
    const entry = rawTransactions[index];
    if (!isPlainObject(entry)) {
      errors.push({
        code: "invalid-transaction",
        sourcePath: relativePath,
        message: `finance.transactions[${index}] must be a YAML mapping.`,
      });
      continue;
    }

    const rawId = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!rawId) {
      errors.push({
        code: "invalid-transaction",
        sourcePath: relativePath,
        message: `finance.transactions[${index}] is missing a nonblank "id".`,
      });
      continue;
    }
    if (seenTxIds.has(rawId)) {
      errors.push({
        code: "duplicate-id",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Duplicate transaction id "${rawId}" in finance.transactions.`,
      });
      continue;
    }
    seenTxIds.add(rawId);

    const status =
      entry.status === undefined || entry.status === null
        ? "posted"
        : normalizedString(entry.status);
    if (status === "pending") {
      exclusions.push({
        category: "pending-transaction",
        sourcePath: relativePath,
        legacyId: rawId,
        label: typeof entry.desc === "string" ? entry.desc.trim() : undefined,
        detail: `Pending card transaction (${String(entry.date ?? "undated")}, card=${String(entry.card ?? "unknown")}, amountMinor=${String(entry.amountMinor ?? "?")}) does not affect the legacy closing balance`,
      });
      continue;
    }
    if (status !== "posted") {
      errors.push({
        code: "invalid-transaction",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Transaction "${rawId}" has unsupported status "${String(entry.status)}".`,
      });
      continue;
    }

    if (!isValidDay(entry.date)) {
      errors.push({
        code: "invalid-date",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Transaction "${rawId}" has invalid date: ${String(entry.date)}.`,
      });
      continue;
    }

    const cardRefKey = typeof entry.card === "string" ? entry.card.trim() : "";
    let card = cardById.get(cardRefKey);
    if (!card && cardRefKey) {
      const byName = cardByNormName.get(normalizeLookup(cardRefKey));
      if (byName && byName.length === 1) {
        card = byName[0];
      }
    }
    if (!card) {
      errors.push({
        code: "missing-reference",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Transaction "${rawId}" references unknown card "${String(entry.card ?? "")}".`,
      });
      continue;
    }

    const txType = normalizedString(entry.type);
    if (
      txType !== "charge" &&
      txType !== "payment" &&
      txType !== "reversal" &&
      txType !== "cashback"
    ) {
      errors.push({
        code: "invalid-transaction",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Transaction "${rawId}" has unsupported type "${String(entry.type)}".`,
      });
      continue;
    }

    const amount = parseExactInteger(entry.amountMinor);
    if (amount === null || amount === 0n) {
      errors.push({
        code: "invalid-amount",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Transaction "${rawId}" amountMinor must be a non-zero integer in minor units.`,
      });
      continue;
    }

    if (txType === "charge" && amount < 0n) {
      errors.push({
        code: "invalid-amount",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Charge transaction "${rawId}" must have a positive amountMinor (got ${amount}).`,
      });
      continue;
    }
    if (txType !== "charge" && amount > 0n) {
      errors.push({
        code: "invalid-amount",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `${txType} transaction "${rawId}" must have a negative amountMinor in legacy format (got ${amount}).`,
      });
      continue;
    }

    const descResult = validateName(entry.desc);
    if (!descResult.ok) {
      errors.push({
        code: "invalid-transaction",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Transaction "${rawId}" desc ${descResult.reason}.`,
      });
      continue;
    }

    let rawCategory: string | undefined;
    if (entry.category !== undefined && entry.category !== null) {
      if (typeof entry.category !== "string") {
        errors.push({
          code: "malformed-field",
          sourcePath: relativePath,
          legacyId: rawId,
          message: `Transaction "${rawId}" category must be a string.`,
        });
        continue;
      }
      const trimmed = entry.category.replace(/[\r\n]+/g, " ").trim();
      if (trimmed.includes("\0")) {
        errors.push({
          code: "malformed-field",
          sourcePath: relativePath,
          legacyId: rawId,
          message: `Transaction "${rawId}" category must not contain a null character.`,
        });
        continue;
      }
      if (trimmed) rawCategory = trimmed;
    }

    const notePart =
      typeof entry.note === "string" && entry.note.trim()
        ? ` — ${entry.note.trim()}`
        : "";
    const refPart =
      typeof entry.ref === "string" && entry.ref.trim()
        ? ` [ref: ${entry.ref.trim()}]`
        : "";
    const memoRes = buildMemo(
      `${descResult.value}${notePart}${refPart}`,
      relativePath,
      rawId,
      warnings,
    );
    if (!memoRes.ok) {
      errors.push({
        code: "malformed-field",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Transaction "${rawId}" ${memoRes.reason}.`,
      });
      continue;
    }

    const absMinor = amount < 0n ? -amount : amount;
    let movementKind: Exclude<MovementKind, "reversal">;
    let debitAccountRef: string;
    let creditAccountRef: string;

    if (txType === "charge") {
      const category = rawCategory ?? "Unclassified";
      const expenseNameCheck = validateName(`Expense: ${category}`);
      if (!expenseNameCheck.ok) {
        errors.push({
          code: "malformed-field",
          sourcePath: relativePath,
          legacyId: rawId,
          message: `Transaction "${rawId}" category account name ${expenseNameCheck.reason}.`,
        });
        continue;
      }
      movementKind = "expense";
      debitAccountRef = collector.ensureCategoryAccount(
        "expense",
        category,
        currency,
        relativePath,
      );
      creditAccountRef = card.accountRef;
    } else if (txType === "reversal" || txType === "cashback") {
      const category =
        rawCategory ?? (txType === "cashback" ? "Cashback" : "Unclassified");
      const expenseNameCheck = validateName(`Expense: ${category}`);
      if (!expenseNameCheck.ok) {
        errors.push({
          code: "malformed-field",
          sourcePath: relativePath,
          legacyId: rawId,
          message: `Transaction "${rawId}" category account name ${expenseNameCheck.reason}.`,
        });
        continue;
      }
      movementKind = "refund";
      debitAccountRef = card.accountRef;
      creditAccountRef = collector.ensureCategoryAccount(
        "expense",
        category,
        currency,
        relativePath,
      );
    } else {
      // Card payment: legacy Datos-financieros.md does not record the funding asset account.
      movementKind = "payment";
      debitAccountRef = card.accountRef;
      creditAccountRef = collector.ensureUnassignedFunding(
        currency,
        relativePath,
      );
      if (!warnedUnassignedFunding) {
        warnedUnassignedFunding = true;
        warnings.push({
          code: "unassigned-payment-funding",
          sourcePath: relativePath,
          legacyId: rawId,
          message:
            'Legacy structured finance card payments do not identify a funding bank account; credited "Unassigned payment funding" asset.',
        });
      }
    }

    card.postedDelta += amount;
    card.hasPostedTx = true;
    if (card.earliestTxDate === null || entry.date < card.earliestTxDate) {
      card.earliestTxDate = entry.date;
    }
    const cardAsOf = card.asOf ?? reconciledAt;
    if (cardAsOf && entry.date > cardAsOf) {
      warnings.push({
        code: "post-asof-transaction",
        sourcePath: relativePath,
        legacyId: rawId,
        message: `Posted transaction "${rawId}" on ${entry.date} is dated after ${card.name} asOf (${cardAsOf}).`,
      });
    }

    movements.push({
      idempotencyKey: buildFinanceImportKey("mov-s", rawId, [
        "structured-tx",
        currency,
        rawId,
      ]),
      sourceKind: "structured-tx",
      sourcePath: relativePath,
      legacyId: rawId,
      kind: movementKind,
      debitAccountRef,
      creditAccountRef,
      currency,
      amountMinor: absMinor.toString(),
      effectiveOn: entry.date,
      memo: memoRes.value,
    });
    recordDateRange(sourceDates, entry.date);
  }

  // 4. Derive opening balance movements for each card without double-counting posted transactions.
  for (const card of parsedCards) {
    const openingMinor = card.closingMinor - card.postedDelta;
    const account = collector.accountsByRef.get(card.accountRef);
    let openingDate: string | null = null;
    if (card.hasPostedTx && card.earliestTxDate) {
      openingDate =
        card.cycleStart && card.cycleStart <= card.earliestTxDate
          ? card.cycleStart
          : card.earliestTxDate;
    } else {
      openingDate = card.asOf ?? reconciledAt ?? card.cycleStart;
    }

    if (account) {
      account.openingDate = openingDate;
      account.openingMinor = openingMinor.toString();
    }

    if (openingMinor === 0n) continue;

    if (!openingDate) {
      errors.push({
        code: "missing-opening-date",
        sourcePath: relativePath,
        legacyId: card.id,
        message: `Card "${card.name}" requires an opening balance movement (${openingMinor} minor units) but has no stated cycleStart, transaction date, asOf, or reconciledAt date.`,
      });
      continue;
    }

    const equityRef = collector.ensureOpeningEquity(currency, relativePath);
    const absMinor = openingMinor < 0n ? -openingMinor : openingMinor;
    // Liability balance = credits - debits: positive debt credits card, negative overpayment debits card.
    movements.push({
      idempotencyKey: buildFinanceImportKey("open-s", card.id, [
        "structured-card-opening",
        currency,
        card.id,
      ]),
      sourceKind: "structured-opening",
      sourcePath: relativePath,
      legacyId: `${card.id}:opening`,
      kind: "opening",
      debitAccountRef: openingMinor > 0n ? equityRef : card.accountRef,
      creditAccountRef: openingMinor > 0n ? card.accountRef : equityRef,
      currency,
      amountMinor: absMinor.toString(),
      effectiveOn: openingDate,
      memo: `Legacy opening balance (${card.name})`,
    });
    recordDateRange(sourceDates, openingDate);
  }

  // 5. Report non-representable sections in the exclusion report.
  for (let index = 0; index < rawInstallments.length; index++) {
    const entry = rawInstallments[index];
    if (!isPlainObject(entry)) {
      errors.push({
        code: "malformed-field",
        sourcePath: relativePath,
        message: `finance.installments[${index}] must be a YAML mapping.`,
      });
      continue;
    }
    const id =
      typeof entry.id === "string"
        ? entry.id.trim()
        : `installment-${index + 1}`;
    const label =
      typeof entry.label === "string" && entry.label.trim()
        ? entry.label.trim()
        : id;
    const paid = entry.paid ?? 0;
    const months = entry.months ?? "?";
    const monthly = entry.monthlyMinor ?? "?";
    const remaining = entry.remainingMinor ?? "?";
    const cardLabel = entry.card ? `, card=${String(entry.card)}` : "";
    exclusions.push({
      category: "installment-plan",
      sourcePath: relativePath,
      legacyId: id,
      label,
      detail: `Installment plan (MSI) not represented in ledger (${String(paid)}/${String(months)} paid, monthlyMinor=${String(monthly)}, remainingMinor=${String(remaining)}${cardLabel})`,
    });
  }

  for (let index = 0; index < rawCommitments.length; index++) {
    const entry = rawCommitments[index];
    if (!isPlainObject(entry)) {
      errors.push({
        code: "malformed-field",
        sourcePath: relativePath,
        message: `finance.commitments[${index}] must be a YAML mapping.`,
      });
      continue;
    }
    const id =
      typeof entry.id === "string"
        ? entry.id.trim()
        : `commitment-${index + 1}`;
    const label =
      typeof entry.label === "string" && entry.label.trim()
        ? entry.label.trim()
        : id;
    const amount = entry.amountMinor ?? "?";
    const dayPart =
      entry.dayOfMonth !== undefined
        ? `, dayOfMonth=${String(entry.dayOfMonth)}`
        : "";
    const cardPart = entry.card ? `, card=${String(entry.card)}` : "";
    exclusions.push({
      category: "recurring-charge",
      sourcePath: relativePath,
      legacyId: id,
      label,
      detail: `Recurring/fixed charge not represented in ledger (amountMinor=${String(amount)}${dayPart}${cardPart})`,
    });
  }

  for (let index = 0; index < rawQuestions.length; index++) {
    const entry = rawQuestions[index];
    if (!isPlainObject(entry)) {
      errors.push({
        code: "malformed-field",
        sourcePath: relativePath,
        message: `finance.questions[${index}] must be a YAML mapping.`,
      });
      continue;
    }
    const id =
      typeof entry.id === "string" ? entry.id.trim() : `question-${index + 1}`;
    const text = typeof entry.text === "string" ? entry.text.trim() : "";
    exclusions.push({
      category: "question",
      sourcePath: relativePath,
      legacyId: id,
      detail: `Open finance question not represented in ledger${text ? `: ${text}` : ""}`,
    });
  }
}

function processTypedNotes(
  notes: ScannedTypedNote[],
  collector: AccountCollector,
  movements: PlannedFinanceMovement[],
  exclusions: FinanceExclusion[],
  warnings: FinanceImportWarning[],
  errors: FinanceImportErrorItem[],
  sourceDates: { min: string | null; max: string | null },
) {
  interface TypedAccountState {
    legacyId: string;
    ref: string;
    name: string;
    kind: "asset" | "liability";
    currency: string;
    sourcePath: string;
    explicitClosingMinor: bigint | null;
    computedDebits: bigint;
    computedCredits: bigint;
  }

  const accountNotes = notes.filter((note) => note.kind === "account");
  const txNotes = notes.filter((note) => note.kind === "transaction");
  const statementNotes = notes.filter((note) => note.kind === "statement");
  const obligationNotes = notes.filter((note) => note.kind === "obligation");

  const typedAccounts = new Map<string, TypedAccountState>();

  // Pass 1: accounts.
  for (const note of accountNotes) {
    const { relativePath, metadata, sb, body } = note;
    const legacyId = resolveTypedLegacyId(relativePath, metadata, sb);
    if (sb.deleted === true) {
      exclusions.push({
        category: "tombstone",
        sourcePath: relativePath,
        legacyId,
        detail: "Tombstoned legacy finance account note skipped",
      });
      continue;
    }
    if (typedAccounts.has(legacyId)) {
      errors.push({
        code: "duplicate-id",
        sourcePath: relativePath,
        legacyId,
        message: `Duplicate legacy account id "${legacyId}".`,
      });
      continue;
    }

    const nameResult = validateName(
      resolveDocumentTitle(relativePath, metadata, sb, body),
    );
    if (!nameResult.ok) {
      errors.push({
        code: "invalid-account",
        sourcePath: relativePath,
        legacyId,
        message: `Typed account note title ${nameResult.reason}.`,
      });
      continue;
    }

    const rawAccountType = normalizedString(
      metadata.accountType ?? sb.accountType,
    );
    let kind: "asset" | "liability";
    if (rawAccountType === "asset") {
      kind = "asset";
    } else if (rawAccountType === "credit" || rawAccountType === "liability") {
      kind = "liability";
    } else {
      errors.push({
        code: "invalid-account",
        sourcePath: relativePath,
        legacyId,
        message: `Typed account "${nameResult.value}" has unsupported accountType "${String(metadata.accountType ?? sb.accountType ?? "")}" (expected "asset" or "credit").`,
      });
      continue;
    }

    const currencyResult = validateCurrency(
      metadata.currency ?? sb.currency,
      DEFAULT_CURRENCY,
    );
    if (!currencyResult.ok) {
      errors.push({
        code: "invalid-currency",
        sourcePath: relativePath,
        legacyId,
        message: `Typed account "${nameResult.value}" ${currencyResult.reason}.`,
      });
      continue;
    }

    let explicitClosingMinor: bigint | null = null;
    const rawBalance = metadata.balanceMinor ?? sb.balanceMinor;
    if (rawBalance !== undefined && rawBalance !== null) {
      const parsed = parseExactInteger(rawBalance);
      if (parsed === null) {
        errors.push({
          code: "invalid-amount",
          sourcePath: relativePath,
          legacyId,
          message: `Typed account "${nameResult.value}" balanceMinor must be a whole integer in minor units.`,
        });
        continue;
      }
      explicitClosingMinor = parsed;
    }

    const status = normalizedString(metadata.status ?? sb.status);
    const closed = status === "closed";

    const ref = `typed:account:${currencyResult.value}:${legacyId}`;
    const idempotencyKey = buildFinanceImportKey("acct-t", legacyId, [
      "typed-account",
      currencyResult.value,
      legacyId,
    ]);
    const closeIdempotencyKey = closed
      ? buildFinanceImportKey("close-t", legacyId, [
          "typed-close",
          currencyResult.value,
          legacyId,
        ])
      : null;

    collector.accountsByRef.set(ref, {
      ref,
      idempotencyKey,
      role: "legacy",
      sourceKind: "typed",
      sourcePath: relativePath,
      legacyId,
      name: nameResult.value,
      kind,
      currency: currencyResult.value,
      expectedClosingMinor: "0",
      openingDate: null,
      openingMinor: null,
      asOf: null,
      closed,
      closeIdempotencyKey,
    });

    typedAccounts.set(legacyId, {
      legacyId,
      ref,
      name: nameResult.value,
      kind,
      currency: currencyResult.value,
      sourcePath: relativePath,
      explicitClosingMinor,
      computedDebits: 0n,
      computedCredits: 0n,
    });
  }

  // Pass 2: transactions.
  const seenTxIds = new Set<string>();
  for (const note of txNotes) {
    const { relativePath, metadata, sb, body } = note;
    const legacyId = resolveTypedLegacyId(relativePath, metadata, sb);
    if (sb.deleted === true) {
      exclusions.push({
        category: "tombstone",
        sourcePath: relativePath,
        legacyId,
        detail: "Tombstoned legacy finance transaction note skipped",
      });
      continue;
    }
    if (seenTxIds.has(legacyId)) {
      errors.push({
        code: "duplicate-id",
        sourcePath: relativePath,
        legacyId,
        message: `Duplicate legacy transaction id "${legacyId}".`,
      });
      continue;
    }
    seenTxIds.add(legacyId);

    const status = normalizedString(metadata.status ?? sb.status);
    if (status !== "confirmed") {
      exclusions.push({
        category: "pending-transaction",
        sourcePath: relativePath,
        legacyId,
        detail: `Typed transaction note with status "${status ?? "missing"}" is not confirmed and is excluded from the ledger`,
      });
      continue;
    }

    const rawDate = metadata.date ?? sb.date;
    if (!isValidDay(rawDate)) {
      errors.push({
        code: "invalid-date",
        sourcePath: relativePath,
        legacyId,
        message: `Typed transaction "${legacyId}" has invalid date: ${String(rawDate ?? "")}.`,
      });
      continue;
    }

    const amount = parseExactInteger(metadata.amountMinor ?? sb.amountMinor);
    if (amount === null || amount <= 0n) {
      errors.push({
        code: "invalid-amount",
        sourcePath: relativePath,
        legacyId,
        message: `Typed transaction "${legacyId}" amountMinor must be a positive integer in minor units.`,
      });
      continue;
    }

    const txType = normalizedString(
      metadata.transactionType ?? sb.transactionType,
    );
    if (
      txType !== "expense" &&
      txType !== "income" &&
      txType !== "payment" &&
      txType !== "transfer" &&
      txType !== "refund" &&
      txType !== "opening" &&
      txType !== "opening_debt"
    ) {
      errors.push({
        code: "invalid-transaction",
        sourcePath: relativePath,
        legacyId,
        message: `Typed transaction "${legacyId}" has unsupported transactionType "${String(metadata.transactionType ?? sb.transactionType ?? "")}".`,
      });
      continue;
    }

    const rawAccountId = metadata.accountId ?? sb.accountId;
    const accountId =
      typeof rawAccountId === "string" ? rawAccountId.trim().toLowerCase() : "";
    const account = typedAccounts.get(accountId);
    if (!account) {
      errors.push({
        code: "missing-reference",
        sourcePath: relativePath,
        legacyId,
        message: `Typed transaction "${legacyId}" references unknown accountId "${String(rawAccountId ?? "")}".`,
      });
      continue;
    }

    const currencyResult = validateCurrency(
      metadata.currency ?? sb.currency,
      account.currency,
    );
    if (!currencyResult.ok) {
      errors.push({
        code: "invalid-currency",
        sourcePath: relativePath,
        legacyId,
        message: `Typed transaction "${legacyId}" ${currencyResult.reason}.`,
      });
      continue;
    }
    const currency = currencyResult.value;
    if (currency !== account.currency) {
      errors.push({
        code: "invalid-currency",
        sourcePath: relativePath,
        legacyId,
        message: `Typed transaction "${legacyId}" currency (${currency}) does not match account "${account.name}" currency (${account.currency}).`,
      });
      continue;
    }

    let rawCategory: string | undefined;
    const categoryInput = metadata.category ?? sb.category;
    if (categoryInput !== undefined && categoryInput !== null) {
      if (typeof categoryInput !== "string") {
        errors.push({
          code: "malformed-field",
          sourcePath: relativePath,
          legacyId,
          message: `Typed transaction "${legacyId}" category must be a string.`,
        });
        continue;
      }
      const trimmed = categoryInput.replace(/[\r\n]+/g, " ").trim();
      if (trimmed.includes("\0")) {
        errors.push({
          code: "malformed-field",
          sourcePath: relativePath,
          legacyId,
          message: `Typed transaction "${legacyId}" category must not contain a null character.`,
        });
        continue;
      }
      if (trimmed) rawCategory = trimmed;
    }

    const titleCandidate = resolveDocumentTitle(
      relativePath,
      metadata,
      sb,
      body,
    );
    const memoText = typeof titleCandidate === "string" ? titleCandidate : "";
    const memoRes = buildMemo(memoText, relativePath, legacyId, warnings);
    if (!memoRes.ok) {
      errors.push({
        code: "malformed-field",
        sourcePath: relativePath,
        legacyId,
        message: `Typed transaction "${legacyId}" ${memoRes.reason}.`,
      });
      continue;
    }

    let movementKind: Exclude<MovementKind, "reversal">;
    let debitAccountRef: string;
    let creditAccountRef: string;
    let debitAccountKind: AccountKind;
    let creditAccountKind: AccountKind;
    let otherAccount: TypedAccountState | undefined;

    if (txType === "transfer" || txType === "payment") {
      const rawOtherId = metadata.otherAccountId ?? sb.otherAccountId;
      const otherId =
        typeof rawOtherId === "string" ? rawOtherId.trim().toLowerCase() : "";
      otherAccount = typedAccounts.get(otherId);
      if (!otherAccount) {
        errors.push({
          code: "missing-reference",
          sourcePath: relativePath,
          legacyId,
          message: `Typed ${txType} "${legacyId}" references unknown otherAccountId "${String(rawOtherId ?? "")}".`,
        });
        continue;
      }
      if (otherAccount.legacyId === account.legacyId) {
        errors.push({
          code: "invalid-transaction",
          sourcePath: relativePath,
          legacyId,
          message: `Typed ${txType} "${legacyId}" must reference two distinct accounts.`,
        });
        continue;
      }
      if (otherAccount.currency !== currency) {
        errors.push({
          code: "invalid-currency",
          sourcePath: relativePath,
          legacyId,
          message: `Typed ${txType} "${legacyId}" crosses currencies (${account.currency} vs ${otherAccount.currency}).`,
        });
        continue;
      }
      movementKind = txType;
      debitAccountRef = otherAccount.ref;
      creditAccountRef = account.ref;
      debitAccountKind = otherAccount.kind;
      creditAccountKind = account.kind;
    } else if (txType === "expense") {
      const category = rawCategory ?? "Unclassified";
      const catCheck = validateName(`Expense: ${category}`);
      if (!catCheck.ok) {
        errors.push({
          code: "malformed-field",
          sourcePath: relativePath,
          legacyId,
          message: `Typed transaction "${legacyId}" category account name ${catCheck.reason}.`,
        });
        continue;
      }
      movementKind = "expense";
      debitAccountRef = collector.ensureCategoryAccount(
        "expense",
        category,
        currency,
        relativePath,
      );
      creditAccountRef = account.ref;
      debitAccountKind = "expense";
      creditAccountKind = account.kind;
    } else if (txType === "refund") {
      const category = rawCategory ?? "Unclassified";
      const catCheck = validateName(`Expense: ${category}`);
      if (!catCheck.ok) {
        errors.push({
          code: "malformed-field",
          sourcePath: relativePath,
          legacyId,
          message: `Typed transaction "${legacyId}" category account name ${catCheck.reason}.`,
        });
        continue;
      }
      movementKind = "refund";
      debitAccountRef = account.ref;
      creditAccountRef = collector.ensureCategoryAccount(
        "expense",
        category,
        currency,
        relativePath,
      );
      debitAccountKind = account.kind;
      creditAccountKind = "expense";
    } else if (txType === "income") {
      const category = rawCategory ?? "General";
      const catCheck = validateName(`Income: ${category}`);
      if (!catCheck.ok) {
        errors.push({
          code: "malformed-field",
          sourcePath: relativePath,
          legacyId,
          message: `Typed transaction "${legacyId}" category account name ${catCheck.reason}.`,
        });
        continue;
      }
      movementKind = "income";
      debitAccountRef = account.ref;
      creditAccountRef = collector.ensureCategoryAccount(
        "income",
        category,
        currency,
        relativePath,
      );
      debitAccountKind = account.kind;
      creditAccountKind = "income";
    } else if (txType === "opening") {
      movementKind = "opening";
      debitAccountRef = account.ref;
      creditAccountRef = collector.ensureOpeningEquity(currency, relativePath);
      debitAccountKind = account.kind;
      creditAccountKind = "equity";
    } else {
      // opening_debt: debits Opening equity, credits account.
      if (account.kind !== "liability") {
        errors.push({
          code: "invalid-transaction",
          sourcePath: relativePath,
          legacyId,
          message: `Typed opening_debt "${legacyId}" targets non-credit account "${account.name}".`,
        });
        continue;
      }
      movementKind = "opening";
      debitAccountRef = collector.ensureOpeningEquity(currency, relativePath);
      creditAccountRef = account.ref;
      debitAccountKind = "equity";
      creditAccountKind = account.kind;
    }

    if (!allowedPairs[movementKind](debitAccountKind, creditAccountKind)) {
      errors.push({
        code: "invalid-transaction",
        sourcePath: relativePath,
        legacyId,
        message: `Typed ${txType} "${legacyId}" cannot debit ${debitAccountKind} and credit ${creditAccountKind}.`,
      });
      continue;
    }

    // Track legacy closing balance independently using the vault-ledger debit/credit rules.
    if (debitAccountRef === account.ref) account.computedDebits += amount;
    if (creditAccountRef === account.ref) account.computedCredits += amount;
    if (otherAccount) {
      if (debitAccountRef === otherAccount.ref)
        otherAccount.computedDebits += amount;
      if (creditAccountRef === otherAccount.ref)
        otherAccount.computedCredits += amount;
    }

    movements.push({
      idempotencyKey: buildFinanceImportKey("mov-t", legacyId, [
        "typed-tx",
        currency,
        legacyId,
      ]),
      sourceKind: "typed-tx",
      sourcePath: relativePath,
      legacyId,
      kind: movementKind,
      debitAccountRef,
      creditAccountRef,
      currency,
      amountMinor: amount.toString(),
      effectiveOn: rawDate,
      memo: memoRes.value,
    });
    recordDateRange(sourceDates, rawDate);
  }

  // Finalize expected closing balance on each typed account.
  for (const state of typedAccounts.values()) {
    const account = collector.accountsByRef.get(state.ref);
    if (!account) continue;
    const computed =
      state.kind === "asset"
        ? state.computedDebits - state.computedCredits
        : state.computedCredits - state.computedDebits;
    account.expectedClosingMinor = (
      state.explicitClosingMinor ?? computed
    ).toString();
  }

  // Pass 3: statements & obligations -> exclusion report.
  for (const note of statementNotes) {
    const { relativePath, metadata, sb, body } = note;
    const legacyId = resolveTypedLegacyId(relativePath, metadata, sb);
    if (sb.deleted === true) {
      exclusions.push({
        category: "tombstone",
        sourcePath: relativePath,
        legacyId,
        detail: "Tombstoned legacy statement note skipped",
      });
      continue;
    }
    const label = String(
      resolveDocumentTitle(relativePath, metadata, sb, body) ?? "",
    );
    const parts: string[] = [];
    if (metadata.date) parts.push(`cutDate=${String(metadata.date)}`);
    if (metadata.dueDate) parts.push(`dueDate=${String(metadata.dueDate)}`);
    if (metadata.statementBalanceMinor !== undefined) {
      parts.push(
        `statementBalanceMinor=${String(metadata.statementBalanceMinor)}`,
      );
    }
    if (metadata.minimumMinor !== undefined) {
      parts.push(`minimumMinor=${String(metadata.minimumMinor)}`);
    }
    if (metadata.noInterestMinor !== undefined) {
      parts.push(`noInterestMinor=${String(metadata.noInterestMinor)}`);
    }
    exclusions.push({
      category: "statement",
      sourcePath: relativePath,
      legacyId,
      label: label || undefined,
      detail: `Legacy statement note not represented in ledger${parts.length ? ` (${parts.join(", ")})` : ""}`,
    });
  }

  for (const note of obligationNotes) {
    const { relativePath, metadata, sb, body } = note;
    const legacyId = resolveTypedLegacyId(relativePath, metadata, sb);
    if (sb.deleted === true) {
      exclusions.push({
        category: "tombstone",
        sourcePath: relativePath,
        legacyId,
        detail: "Tombstoned legacy obligation note skipped",
      });
      continue;
    }
    const label = String(
      resolveDocumentTitle(relativePath, metadata, sb, body) ?? "",
    );
    const parts: string[] = [];
    if (metadata.amountMinor !== undefined) {
      parts.push(`amountMinor=${String(metadata.amountMinor)}`);
    }
    if (metadata.dueDate) parts.push(`dueDate=${String(metadata.dueDate)}`);
    if (metadata.recurrence)
      parts.push(`recurrence=${String(metadata.recurrence)}`);
    exclusions.push({
      category: "recurring-charge",
      sourcePath: relativePath,
      legacyId,
      label: label || undefined,
      detail: `Legacy obligation/recurring charge note not represented in ledger${parts.length ? ` (${parts.join(", ")})` : ""}`,
    });
  }
}

function recordDateRange(
  range: { min: string | null; max: string | null },
  day: string,
) {
  if (range.min === null || day < range.min) range.min = day;
  if (range.max === null || day > range.max) range.max = day;
}

export async function scanLegacyFinance(
  sourceInput: string,
): Promise<FinanceImportPlan> {
  const sourceRoot = path.resolve(sourceInput);
  const rootInfo = await stat(sourceRoot).catch(() => {
    throw new ImportError(
      2,
      `--source does not exist or cannot be read: ${sourceInput}`,
    );
  });

  const sourceIsFile = rootInfo.isFile();
  if (!rootInfo.isDirectory() && !sourceIsFile) {
    throw new ImportError(
      2,
      `--source must point to a legacy vault directory or Markdown finance file: ${sourceInput}`,
    );
  }
  if (sourceIsFile && !sourceRoot.toLowerCase().endsWith(".md")) {
    throw new ImportError(
      2,
      `--source file must be a Markdown (.md) finance document: ${sourceInput}`,
    );
  }

  const sources: DiscoveredFinanceSource[] = [];
  const exclusions: FinanceExclusion[] = [];
  const warnings: FinanceImportWarning[] = [];
  const errors: FinanceImportErrorItem[] = [];
  const structuredNotes: ScannedStructuredNote[] = [];
  const typedNotes: ScannedTypedNote[] = [];
  const hashedFiles: [string, string][] = [];

  async function inspectMarkdownFile(
    relative: string,
    fullPath: string,
    singleFileMode: boolean,
  ): Promise<void> {
    const bytes = await readFile(fullPath);
    const digest = sha256Hex(bytes);
    const text = bytes.toString("utf8");
    const { rawYaml, body } = splitFrontmatter(text);
    const { metadata, errors: yamlErrors } = parseFrontmatter(rawYaml);

    const lower = relative.toLowerCase();
    const base = path.posix.basename(lower);
    const isDatosFile = base === "datos-financieros.md";
    const isInFinanceApp = lower.startsWith(`${FINANCE_FOLDER}app/`);

    if (yamlErrors.length > 0) {
      if (
        singleFileMode ||
        isDatosFile ||
        isInFinanceApp ||
        lower.startsWith(FINANCE_FOLDER)
      ) {
        hashedFiles.push([relative, digest]);
        errors.push({
          code: "malformed-frontmatter",
          sourcePath: relative,
          message: `Malformed YAML frontmatter: ${yamlErrors.join("; ")}`,
        });
      }
      return;
    }

    if (isSecondaryExportFile(relative, body)) {
      hashedFiles.push([relative, digest]);
      sources.push({
        path: relative,
        kind: "secondary-export",
        sha256: digest,
      });
      exclusions.push({
        category: "secondary-export",
        sourcePath: relative,
        detail:
          "Dated Markdown ledger export treated as a secondary source and excluded to avoid double counting",
      });
      return;
    }

    if (
      isDatosFile ||
      looksLikeStructuredFinanceData(metadata.finance) ||
      (singleFileMode && "finance" in metadata)
    ) {
      hashedFiles.push([relative, digest]);
      sources.push({ path: relative, kind: "structured-note", sha256: digest });
      structuredNotes.push({ relativePath: relative, metadata });
      return;
    }

    const typedKind = classifyTypedKind(relative, metadata, singleFileMode);
    if (typedKind) {
      hashedFiles.push([relative, digest]);
      sources.push({ path: relative, kind: "typed-notes", sha256: digest });
      typedNotes.push({
        kind: typedKind,
        relativePath: relative,
        metadata,
        sb: getSecondBrainBlock(metadata),
        body,
      });
      return;
    }

    if (isInFinanceApp) {
      hashedFiles.push([relative, digest]);
      errors.push({
        code: "malformed-field",
        sourcePath: relative,
        message:
          "Markdown file under the legacy finance app directory is missing a recognized finance type/kind.",
      });
    }
  }

  async function walk(relativeDir: string): Promise<void> {
    const absoluteDir = path.join(sourceRoot, relativeDir);
    const entries = await readdir(absoluteDir, { withFileTypes: true });
    entries.sort((a, b) => compare(a.name, b.name));

    for (const entry of entries) {
      const relative = relativeDir
        ? `${relativeDir}/${entry.name}`
        : entry.name;
      const lowerName = entry.name.toLowerCase();
      const fullPath = path.join(absoluteDir, entry.name);

      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      if (
        entry.isDirectory() &&
        !relativeDir &&
        EXCLUDED_ROOTS.has(lowerName)
      ) {
        continue;
      }
      if (
        (entry.isDirectory() && lowerName === "secrets") ||
        SECRET_FILENAME.test(entry.name)
      ) {
        continue;
      }
      if (
        !isSafeSegment(entry.name) ||
        (!relativeDir && /^[A-Za-z]:/.test(entry.name))
      ) {
        continue;
      }

      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        if (relative.toLowerCase() === "99-meta/templates") continue;
        await walk(relative);
        continue;
      }
      if (!info.isFile()) continue;

      const lowerRel = relative.toLowerCase();
      if (!lowerName.endsWith(".md")) {
        if (lowerRel.startsWith(FINANCE_FOLDER)) {
          exclusions.push({
            category: "attachment",
            sourcePath: relative,
            detail:
              "Non-Markdown finance attachment excluded from ledger import",
          });
        }
        continue;
      }

      await inspectMarkdownFile(relative, fullPath, false);
    }
  }

  if (sourceIsFile) {
    await inspectMarkdownFile(path.basename(sourceRoot), sourceRoot, true);
  } else {
    await walk("");
  }

  const collector = createAccountCollector();
  const movements: PlannedFinanceMovement[] = [];
  const structuredDates: { min: string | null; max: string | null } = {
    min: null,
    max: null,
  };
  const typedDates: { min: string | null; max: string | null } = {
    min: null,
    max: null,
  };

  if (structuredNotes.length > 1) {
    errors.push({
      code: "source-overlap",
      sourcePath: structuredNotes[1]?.relativePath ?? "",
      message: `Multiple structured finance documents found (${structuredNotes.map((n) => n.relativePath).join(", ")}); pass one authoritative --source.`,
    });
  }

  for (const note of structuredNotes) {
    processStructuredNote(
      note,
      collector,
      movements,
      exclusions,
      warnings,
      errors,
      structuredDates,
    );
  }

  if (typedNotes.length > 0) {
    processTypedNotes(
      typedNotes,
      collector,
      movements,
      exclusions,
      warnings,
      errors,
      typedDates,
    );
  }

  // Detect account name collisions (within a source or across structured + typed sources).
  const seenAccountKey = new Map<string, PlannedFinanceAccount>();
  for (const account of collector.accountsByRef.values()) {
    const key = `${account.currency}\0${account.name}`;
    const existing = seenAccountKey.get(key);
    if (existing) {
      const acrossSources =
        existing.role === "legacy" &&
        account.role === "legacy" &&
        existing.sourceKind !== account.sourceKind;
      errors.push({
        code: acrossSources ? "source-overlap" : "duplicate-account-name",
        sourcePath: account.sourcePath,
        legacyId: account.legacyId,
        message: acrossSources
          ? `Account "${account.name}" (${account.currency}) is defined in both ${existing.sourcePath} and ${account.sourcePath}; choose one authoritative --source.`
          : `Duplicate ${account.currency} account name "${account.name}" (conflicts with ${existing.sourcePath}).`,
      });
    } else {
      seenAccountKey.set(key, account);
    }
  }

  // Report informational date-range overlap when both legacy sources are present together.
  if (
    structuredDates.min &&
    structuredDates.max &&
    typedDates.min &&
    typedDates.max &&
    structuredDates.min <= typedDates.max &&
    typedDates.min <= structuredDates.max
  ) {
    warnings.push({
      code: "date-overlap",
      sourcePath: structuredNotes[0]?.relativePath ?? sourceRoot,
      message: `Both structured finance (${structuredDates.min}..${structuredDates.max}) and typed finance notes (${typedDates.min}..${typedDates.max}) cover overlapping dates; verify accounts do not overlap before applying.`,
    });
  }

  if (
    structuredNotes.length === 0 &&
    typedNotes.length === 0 &&
    errors.length === 0
  ) {
    const onlySecondary = sources.some(
      (source) => source.kind === "secondary-export",
    );
    errors.push({
      code: "no-finance-sources",
      sourcePath: sourceIsFile ? path.basename(sourceRoot) : ".",
      message: onlySecondary
        ? "Only secondary Markdown table export(s) were found; import from Datos-financieros.md or typed finance notes instead."
        : "No legacy finance sources were found at --source.",
    });
  }

  const accounts = [...collector.accountsByRef.values()].sort(
    (a, b) =>
      compare(a.currency, b.currency) ||
      compare(a.role, b.role) ||
      compare(a.name, b.name) ||
      compare(a.idempotencyKey, b.idempotencyKey),
  );

  movements.sort(
    (a, b) =>
      compare(a.effectiveOn, b.effectiveOn) ||
      (a.kind === "opening" ? 0 : 1) - (b.kind === "opening" ? 0 : 1) ||
      compare(a.idempotencyKey, b.idempotencyKey),
  );

  exclusions.sort(
    (a, b) =>
      compare(a.category, b.category) ||
      compare(a.sourcePath, b.sourcePath) ||
      compare(a.legacyId ?? "", b.legacyId ?? "") ||
      compare(a.detail, b.detail),
  );

  sources.sort((a, b) => compare(a.path, b.path));
  hashedFiles.sort((a, b) => compare(a[0], b[0]));

  const snapshotDigest = sha256Hex(JSON.stringify(hashedFiles));

  return {
    sourceRoot,
    sourceIsFile,
    snapshotDigest,
    sources,
    accounts,
    movements,
    exclusions,
    warnings,
    errors,
  };
}
