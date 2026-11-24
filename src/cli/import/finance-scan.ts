/** Offline read-only scanner and mapper for legacy SecondBrain finance sources. */
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { AccountKind, MovementKind } from "../../server/data/finance.js";
import { isSafeSegment } from "../../server/notes/paths.js";
import type {
  DiscoveredFinanceSource,
  FinanceErrorCode,
  FinanceExclusion,
  FinanceExclusionCategory,
  FinanceImportErrorItem,
  FinanceImportPlan,
  FinanceImportWarning,
  FinanceWarningCode,
  PlannedActiveFinanceRecord,
  PlannedFinanceAccount,
  PlannedFinanceMovement,
} from "./finance-types.js";
import {
  isValidDay,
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
const TYPED_KIND_ALIASES: Record<string, TypedFinanceKind> = {
  account: "account",
  cuenta: "account",
  transaction: "transaction",
  movimiento: "transaction",
  statement: "statement",
  corte: "statement",
  obligation: "obligation",
  compromiso: "obligation",
};
const SPANISH_TYPES = new Set(["cuenta", "movimiento", "corte", "compromiso"]);
const ENGLISH_TYPES = new Set([
  "account",
  "transaction",
  "statement",
  "obligation",
]);
const STRUCTURED_FIELDS = [
  "schemaVersion",
  "cards",
  "transactions",
  "installments",
  "commitments",
  "cash",
  "questions",
];
const STRUCTURED_TX_TYPES = new Set([
  "charge",
  "payment",
  "reversal",
  "cashback",
]);
const TYPED_TX_TYPES = new Set([
  "expense",
  "income",
  "payment",
  "transfer",
  "refund",
  "opening",
  "opening_debt",
]);

type MetadataObject = Record<string, unknown>;
type TypedFinanceKind = "account" | "transaction" | "statement" | "obligation";
type DateRange = { min: string | null; max: string | null };

interface ScanContext {
  exclusions: FinanceExclusion[];
  warnings: FinanceImportWarning[];
  errors: FinanceImportErrorItem[];
  err: (
    code: FinanceErrorCode,
    sourcePath: string,
    message: string,
    legacyId?: string,
  ) => void;
  warn: (
    code: FinanceWarningCode,
    sourcePath: string,
    message: string,
    legacyId?: string,
  ) => void;
  exclude: (
    category: FinanceExclusionCategory,
    sourcePath: string,
    detail: string,
    extra?: { legacyId?: string; label?: string },
  ) => void;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const isPlainObject = (v: unknown): v is MetadataObject =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const normStr = (v: unknown): string | null =>
  typeof v === "string" ? v.trim().toLowerCase() : null;
const trimStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const normLookup = (v: unknown): string =>
  String(v ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/** Normalizes a category label for deterministic case-folded account identity. */
function normalizeCategory(raw: string): { key: string; label: string } {
  const key = raw.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
  const [first = "", ...rest] = [...key];
  return { key, label: `${first.toUpperCase()}${rest.join("")}` };
}

function parseExactInteger(v: unknown): bigint | null {
  if (typeof v === "bigint") {
    return v >= -MAX_MINOR && v <= MAX_MINOR ? v : null;
  }
  return typeof v === "number" && Number.isSafeInteger(v) ? BigInt(v) : null;
}

/** Deterministic <= 100 character key derived from namespace and canonical parts. */
export function buildFinanceImportKey(
  tag: string,
  hint: string,
  parts: string[],
): string {
  const digest = sha256Hex(JSON.stringify([tag, ...parts])).slice(0, 24);
  const slug = hint
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);
  return slug ? `fi:${tag}:${slug}:${digest}` : `fi:${tag}:${digest}`;
}

function validateName(
  value: unknown,
): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof value !== "string") {
    return { ok: false, reason: "must be a nonblank string" };
  }
  const cleaned = value.replace(/[\r\n]+/g, " ").trim();
  if (!cleaned) return { ok: false, reason: "must not be blank" };
  if (cleaned.includes("\0")) {
    return { ok: false, reason: "must not contain a null character" };
  }
  if ([...cleaned].length > 500) {
    return { ok: false, reason: "exceeds 500 characters" };
  }
  return { ok: true, value: cleaned };
}

function formatKeyValues(pairs: [string, unknown][]): string {
  return pairs
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(", ");
}

function resolveCurrency(
  raw: unknown,
  fallback: string,
  warnOnDefault: boolean,
  label: string,
  sourcePath: string,
  ctx: ScanContext,
  legacyId?: string,
): string | null {
  if (raw === undefined || raw === null || raw === "") {
    if (warnOnDefault) {
      ctx.warn(
        "defaulted-currency",
        sourcePath,
        `${label} omitted currency; defaulted to ${fallback}.`,
        legacyId,
      );
    }
    return fallback;
  }
  const trimmed = trimStr(raw);
  if (typeof raw !== "string" || !CURRENCY_PATTERN.test(trimmed)) {
    const reason =
      typeof raw === "string"
        ? `has invalid currency "${trimmed}" (expected three uppercase letters such as MXN)`
        : "must be a three-letter uppercase ISO currency code";
    ctx.err("invalid-currency", sourcePath, `${label} ${reason}.`, legacyId);
    return null;
  }
  return trimmed;
}

/** Returns null when absent, YYYY-MM-DD when valid, or undefined on error. */
function parseOptionalDay(
  raw: unknown,
  label: string,
  sourcePath: string,
  ctx: ScanContext,
  legacyId?: string,
): string | null | undefined {
  if (raw === undefined || raw === null || raw === "") return null;
  if (isValidDay(raw)) return raw;
  ctx.err(
    "invalid-date",
    sourcePath,
    `${label} has invalid date: ${String(raw)}.`,
    legacyId,
  );
  return undefined;
}

/** Returns trimmed category string, undefined when absent, or null on error. */
function parseOptionalCategory(
  raw: unknown,
  label: string,
  sourcePath: string,
  ctx: ScanContext,
  legacyId: string,
): string | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    ctx.err(
      "malformed-field",
      sourcePath,
      `${label} category must be a string.`,
      legacyId,
    );
    return null;
  }
  const trimmed = raw.replace(/[\r\n]+/g, " ").trim();
  if (trimmed.includes("\0")) {
    ctx.err(
      "malformed-field",
      sourcePath,
      `${label} category must not contain a null character.`,
      legacyId,
    );
    return null;
  }
  return trimmed || undefined;
}

function buildMemo(
  rawText: string,
  sourcePath: string,
  legacyId: string,
  ctx: ScanContext,
): string | null | undefined {
  const cleaned = rawText.replace(/\r\n/g, "\n").trim();
  if (!cleaned) return null;
  if (cleaned.includes("\0")) {
    ctx.err(
      "malformed-field",
      sourcePath,
      `Transaction "${legacyId}" memo contains a null character.`,
      legacyId,
    );
    return undefined;
  }
  const chars = [...cleaned];
  if (chars.length <= 1000) return cleaned;
  ctx.warn(
    "memo-truncated",
    sourcePath,
    `Memo for ${legacyId} exceeded 1000 characters and was truncated`,
    legacyId,
  );
  return `${chars.slice(0, 997).join("")}...`;
}

function getSecondBrainBlock(metadata: MetadataObject): MetadataObject {
  return isPlainObject(metadata.second_brain)
    ? metadata.second_brain
    : (Object.create(null) as MetadataObject);
}

function resolveDocumentTitle(
  relativePath: string,
  metadata: MetadataObject,
  sb: MetadataObject,
  body: string,
): unknown {
  const rawTitle = metadata.title ?? sb.title;
  if (rawTitle !== undefined && rawTitle !== null) return rawTitle;
  return (
    body.match(/^#\s+(.+)$/m)?.[1]?.trim() ||
    path.posix.basename(relativePath).replace(/\.md$/i, "")
  );
}

function resolveTypedLegacyId(
  relativePath: string,
  metadata: MetadataObject,
  sb: MetadataObject,
  ctx?: ScanContext,
): string {
  const rawId = sb.id ?? metadata.id;
  if (typeof rawId === "string" && UUID_PATTERN.test(rawId.trim())) {
    return rawId.trim().toLowerCase();
  }
  const derived = legacyStableId(relativePath);
  ctx?.warn(
    "path-derived-id",
    relativePath,
    `Typed finance note lacks a UUID; derived id ${derived} from its file path (renaming the file before import changes its key).`,
    derived,
  );
  return derived;
}

function isSecondaryExportFile(relativePath: string, body: string): boolean {
  const base = path.posix.basename(relativePath).toLowerCase();
  return (
    /^registro[-_\s]financiero(?:[-_\s]\d{4}-\d{2}-\d{2})?\.md$/.test(base) ||
    (/exportado\s+\d{4}-\d{2}-\d{2}/i.test(body) &&
      /^#{2,4}\s+(?:Indicadores|Tarjetas|Movimientos)\b/im.test(body) &&
      /^\s*\|.+\|\s*$/m.test(body))
  );
}

function classifyTypedKind(
  relativePath: string,
  metadata: MetadataObject,
  singleFileMode: boolean,
): TypedFinanceKind | null {
  const sbKind = normStr(getSecondBrainBlock(metadata).kind) ?? "";
  if (sbKind) return TYPED_KIND_ALIASES[sbKind] ?? null;
  const topType = normStr(metadata.type) ?? "";
  if (SPANISH_TYPES.has(topType)) return TYPED_KIND_ALIASES[topType] ?? null;
  if (ENGLISH_TYPES.has(topType)) {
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
      relativePath.toLowerCase().startsWith(FINANCE_FOLDER) ||
      hasFinanceFields
    ) {
      return TYPED_KIND_ALIASES[topType] ?? null;
    }
  }
  return null;
}

function* iterKeyedEntries(
  list: unknown[],
  section: string,
  invalidCode: FinanceErrorCode,
  err: (code: FinanceErrorCode, message: string, id?: string) => void,
): Generator<{ id: string; entry: MetadataObject }> {
  const seen = new Set<string>();
  for (const [index, entry] of list.entries()) {
    if (!isPlainObject(entry)) {
      err(invalidCode, `finance.${section}[${index}] must be a YAML mapping.`);
      continue;
    }
    const id = trimStr(entry.id);
    if (!id) {
      err(
        invalidCode,
        `finance.${section}[${index}] is missing a nonblank "id".`,
      );
      continue;
    }
    if (seen.has(id)) {
      err("duplicate-id", `Duplicate id "${id}" in finance.${section}.`, id);
      continue;
    }
    seen.add(id);
    yield { id, entry };
  }
}

interface ScannedTypedNote {
  kind: TypedFinanceKind;
  relativePath: string;
  metadata: MetadataObject;
  sb: MetadataObject;
  body: string;
}

const allowedPairs: Record<
  Exclude<MovementKind, "reversal">,
  (debit: AccountKind, credit: AccountKind) => boolean
> = {
  opening: (d, c) =>
    ((d === "asset" || d === "liability") && c === "equity") ||
    (d === "equity" && (c === "asset" || c === "liability")),
  transfer: (d, c) =>
    (d === "asset" && c === "asset") ||
    (d === "liability" && c === "liability") ||
    (d === "asset" && c === "liability"),
  payment: (d, c) => d === "liability" && c === "asset",
  income: (d, c) => d === "asset" && c === "income",
  expense: (d, c) => d === "expense" && (c === "asset" || c === "liability"),
  refund: (d, c) => (d === "asset" || d === "liability") && c === "expense",
};

interface AccountCollector {
  accountsByRef: Map<string, PlannedFinanceAccount>;
  ensureOpeningEquity: (currency: string, sourcePath: string) => string;
  ensureCategoryAccount: (
    kind: "expense" | "income",
    rawCategory: string,
    currency: string,
    sourcePath: string,
    legacyId: string,
    ctx: ScanContext,
  ) => string | null;
}

function createAccountCollector(): AccountCollector {
  const accountsByRef = new Map<string, PlannedFinanceAccount>();
  const ensureSystem = (
    ref: string,
    idempotencyKey: string,
    name: string,
    kind: AccountKind,
    currency: string,
    sourcePath: string,
    legacyId: string,
  ): string => {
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
        postedDeltaMinor: null,
        openingDate: null,
        openingMinor: null,
        asOf: null,
        closed: false,
        closeIdempotencyKey: null,
      });
    }
    return ref;
  };

  return {
    accountsByRef,
    ensureOpeningEquity(currency, sourcePath) {
      return ensureSystem(
        `sys:opening-equity:${currency}`,
        `fi:acct:sys:opening-equity:${currency}`,
        "Opening equity",
        "equity",
        currency,
        sourcePath,
        `system:opening-equity:${currency}`,
      );
    },
    ensureCategoryAccount(kind, raw, currency, sourcePath, id, ctx) {
      const { key, label } = normalizeCategory(raw);
      const prefix = kind === "expense" ? "Expense" : "Income";
      const nameCheck = validateName(`${prefix}: ${label}`);
      if (!nameCheck.ok) {
        ctx.err(
          "malformed-field",
          sourcePath,
          `Transaction "${id}" category account name ${nameCheck.reason}.`,
          id,
        );
        return null;
      }
      return ensureSystem(
        `sys:${kind}:${currency}:${key}`,
        buildFinanceImportKey("cat", `${kind}-${currency}`, [
          kind,
          currency,
          key,
        ]),
        nameCheck.value,
        kind,
        currency,
        sourcePath,
        `system:${kind}:${currency}:${key}`,
      );
    },
  };
}

function recordDateRange(range: DateRange, day: string) {
  if (range.min === null || day < range.min) range.min = day;
  if (range.max === null || day > range.max) range.max = day;
}

function processStructuredNote(
  note: { relativePath: string; metadata: MetadataObject },
  collector: AccountCollector,
  movements: PlannedFinanceMovement[],
  activeRecords: PlannedActiveFinanceRecord[],
  ctx: ScanContext,
  sourceDates: DateRange,
) {
  const { relativePath, metadata } = note;
  const err = (code: FinanceErrorCode, message: string, id?: string) =>
    ctx.err(code, relativePath, message, id);

  const rawFinance = metadata.finance;
  if (!isPlainObject(rawFinance)) {
    err(
      "malformed-field",
      'Structured finance document is missing a valid "finance" YAML mapping.',
    );
    return;
  }
  if (
    rawFinance.schemaVersion !== undefined &&
    rawFinance.schemaVersion !== 1
  ) {
    err(
      "unsupported-schema-version",
      `Unsupported legacy finance schemaVersion: ${String(rawFinance.schemaVersion)} (expected 1).`,
    );
  }

  const currency =
    resolveCurrency(
      rawFinance.currency,
      DEFAULT_CURRENCY,
      true,
      "Structured finance",
      relativePath,
      ctx,
    ) ?? DEFAULT_CURRENCY;
  const reconciledAt =
    parseOptionalDay(
      rawFinance.reconciledAt,
      "finance.reconciledAt",
      relativePath,
      ctx,
    ) ?? null;

  if (
    isPlainObject(metadata.financeReceipts) &&
    Object.keys(metadata.financeReceipts).length > 0
  ) {
    ctx.exclude(
      "legacy-receipts",
      relativePath,
      `${Object.keys(metadata.financeReceipts).length} legacy financeReceipts entry(ies) kept outside the ledger (legacy receipts lack request hashes)`,
    );
  }
  if (
    typeof rawFinance.incomeMonthlyMinor === "number" &&
    rawFinance.incomeMonthlyMinor !== 0
  ) {
    ctx.exclude(
      "reference-setting",
      relativePath,
      `Reference monthly income indicator (${rawFinance.incomeMonthlyMinor} minor units) is not a ledger movement`,
      { label: "incomeMonthlyMinor" },
    );
  }
  if (
    Array.isArray(rawFinance.leakCategories) &&
    rawFinance.leakCategories.length > 0
  ) {
    ctx.exclude(
      "reference-setting",
      relativePath,
      `Leak category watchlist (${rawFinance.leakCategories.length} categories) is not represented in the ledger`,
      { label: "leakCategories" },
    );
  }

  const arrayField = (name: string): unknown[] => {
    const value = rawFinance[name];
    if (value === undefined || value === null) return [];
    if (Array.isArray(value)) return value;
    err("malformed-field", `finance.${name} must be a YAML list.`);
    return [];
  };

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

  // 1. Parse cards -> liability accounts.
  const parsedCards: ParsedCard[] = [];
  const cardById = new Map<string, ParsedCard>();
  const cardByNormName = new Map<string, ParsedCard[]>();

  for (const { id: rawId, entry } of iterKeyedEntries(
    arrayField("cards"),
    "cards",
    "invalid-account",
    err,
  )) {
    const nameResult = validateName(entry.name);
    if (!nameResult.ok) {
      err(
        "invalid-account",
        `Card "${rawId}" name ${nameResult.reason}.`,
        rawId,
      );
      continue;
    }
    if (entry.balanceMinor === undefined || entry.balanceMinor === null) {
      err(
        "invalid-amount",
        `Card "${rawId}" is missing required balanceMinor (use 0 explicitly if paid off).`,
        rawId,
      );
      continue;
    }
    const closingMinor = parseExactInteger(entry.balanceMinor);
    if (closingMinor === null) {
      err(
        "invalid-amount",
        `Card "${rawId}" balanceMinor must be a whole integer in minor units.`,
        rawId,
      );
      continue;
    }
    const asOf = parseOptionalDay(
      entry.asOf,
      `Card "${rawId}" asOf`,
      relativePath,
      ctx,
      rawId,
    );
    const cycleStart = parseOptionalDay(
      entry.cycleStart,
      `Card "${rawId}" cycleStart`,
      relativePath,
      ctx,
      rawId,
    );
    if (asOf === undefined || cycleStart === undefined) continue;

    const stmtDetails = formatKeyValues([
      ["limit", entry.limitMinor],
      ["pay", entry.payMinor],
      ["cutDate", entry.cutDate],
      ["cycleStart", entry.cycleStart],
      ["dueDate", entry.dueDate],
      ["last4", entry.last4],
    ]);
    if (stmtDetails) {
      ctx.exclude(
        "statement",
        relativePath,
        `Card billing/statement metadata not represented in ledger (${stmtDetails})`,
        { legacyId: rawId, label: nameResult.value },
      );
    }

    const ref = `structured:card:${currency}:${rawId}`;
    collector.accountsByRef.set(ref, {
      ref,
      idempotencyKey: buildFinanceImportKey("acct-s", rawId, [
        "structured-card",
        currency,
        rawId,
      ]),
      role: "legacy",
      sourceKind: "structured-card",
      sourcePath: relativePath,
      legacyId: rawId,
      name: nameResult.value,
      kind: "liability",
      currency,
      expectedClosingMinor: closingMinor.toString(),
      postedDeltaMinor: "0",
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
    const normKey = normLookup(nameResult.value);
    cardByNormName.set(normKey, [
      ...(cardByNormName.get(normKey) ?? []),
      parsedCard,
    ]);
  }

  // 2. Exclude all finance.cash[] rows unconditionally as cash-flow projections.
  for (const { id: rawId, entry } of iterKeyedEntries(
    arrayField("cash"),
    "cash",
    "malformed-field",
    err,
  )) {
    if (entry.recurring !== undefined && typeof entry.recurring !== "boolean") {
      err(
        "malformed-field",
        `Cash entry "${rawId}" recurring must be a boolean.`,
        rawId,
      );
      continue;
    }
    const details = formatKeyValues([
      ["kind", normStr(entry.kind) ?? "income"],
      ["recurring", String(entry.recurring === true)],
      ["amountMinor", entry.amountMinor ?? 0],
      ["available", entry.available],
    ]);
    ctx.exclude(
      "cash-flow-projection",
      relativePath,
      `Cash entry (${details}) excluded as a cash-flow projection (not imported as a ledger balance)`,
      { legacyId: rawId, label: trimStr(entry.label) || rawId },
    );
  }

  // 3. Parse transactions -> posted charges/refunds, excluded pending txs, skipped unfunded payments.
  let skippedPaymentCount = 0;
  let skippedPaymentTotalMinor = 0n;

  for (const { id: rawId, entry } of iterKeyedEntries(
    arrayField("transactions"),
    "transactions",
    "invalid-transaction",
    err,
  )) {
    const status = entry.status == null ? "posted" : normStr(entry.status);
    if (status !== "posted" && status !== "pending") {
      err(
        "invalid-transaction",
        `Transaction "${rawId}" has unsupported status "${String(entry.status)}".`,
        rawId,
      );
      continue;
    }
    if (!isValidDay(entry.date)) {
      err(
        "invalid-date",
        `Transaction "${rawId}" has invalid date: ${String(entry.date)}.`,
        rawId,
      );
      continue;
    }

    const cardKey = trimStr(entry.card);
    const byName = cardKey
      ? cardByNormName.get(normLookup(cardKey))
      : undefined;
    const card =
      cardById.get(cardKey) ?? (byName?.length === 1 ? byName[0] : undefined);
    if (!card) {
      err(
        "missing-reference",
        `Transaction "${rawId}" references unknown card "${String(entry.card ?? "")}".`,
        rawId,
      );
      continue;
    }

    const txType = normStr(entry.type);
    if (!txType || !STRUCTURED_TX_TYPES.has(txType)) {
      err(
        "invalid-transaction",
        `Transaction "${rawId}" has unsupported type "${String(entry.type)}".`,
        rawId,
      );
      continue;
    }
    const amount = parseExactInteger(entry.amountMinor);
    if (amount === null || amount === 0n) {
      err(
        "invalid-amount",
        `Transaction "${rawId}" amountMinor must be a non-zero integer in minor units.`,
        rawId,
      );
      continue;
    }
    if (txType === "charge" ? amount < 0n : amount > 0n) {
      err(
        "invalid-amount",
        `${txType} transaction "${rawId}" has invalid sign for amountMinor (got ${amount}).`,
        rawId,
      );
      continue;
    }

    const absMinor = amount < 0n ? -amount : amount;
    if (txType === "payment" && status === "posted") {
      skippedPaymentCount++;
      skippedPaymentTotalMinor += absMinor;
      continue;
    }

    const descResult = validateName(entry.desc);
    if (!descResult.ok) {
      err(
        "invalid-transaction",
        `Transaction "${rawId}" desc ${descResult.reason}.`,
        rawId,
      );
      continue;
    }
    const rawCategory = parseOptionalCategory(
      entry.category,
      `Transaction "${rawId}"`,
      relativePath,
      ctx,
      rawId,
    );
    if (rawCategory === null) continue;

    const notePart = trimStr(entry.note) ? ` — ${trimStr(entry.note)}` : "";
    const refPart = trimStr(entry.ref) ? ` [ref: ${trimStr(entry.ref)}]` : "";
    const memo = buildMemo(
      `${descResult.value}${notePart}${refPart}`,
      relativePath,
      rawId,
      ctx,
    );
    if (memo === undefined) continue;

    if (txType === "payment") {
      activeRecords.push({
        kind: "pending",
        legacyId: rawId,
        label: descResult.value,
        movement: {
          idempotencyKey: buildFinanceImportKey("mov-s", rawId, [
            "structured-tx",
            currency,
            rawId,
          ]),
          sourceKind: "structured-tx",
          sourcePath: relativePath,
          legacyId: rawId,
          kind: "payment",
          debitAccountRef: card.accountRef,
          currency,
          amountMinor: absMinor.toString(),
          effectiveOn: entry.date,
          memo,
        },
      });
      continue;
    }

    // Ledger `income` only debits assets, so card cashback/reversals post as `refund` crediting Expense:<category>.
    const category =
      rawCategory ?? (txType === "cashback" ? "Cashback" : "Unclassified");
    const categoryRef = collector.ensureCategoryAccount(
      "expense",
      category,
      currency,
      relativePath,
      rawId,
      ctx,
    );
    if (!categoryRef) continue;

    const isCharge = txType === "charge";
    const movement: PlannedFinanceMovement = {
      idempotencyKey: buildFinanceImportKey("mov-s", rawId, [
        "structured-tx",
        currency,
        rawId,
      ]),
      sourceKind: "structured-tx",
      sourcePath: relativePath,
      legacyId: rawId,
      kind: isCharge ? "expense" : "refund",
      debitAccountRef: isCharge ? categoryRef : card.accountRef,
      creditAccountRef: isCharge ? card.accountRef : categoryRef,
      currency,
      amountMinor: absMinor.toString(),
      effectiveOn: entry.date,
      memo,
    };
    if (status === "pending") {
      activeRecords.push({
        kind: "pending",
        legacyId: rawId,
        label: descResult.value,
        movement,
      });
      continue;
    }
    card.postedDelta += amount;
    card.hasPostedTx = true;
    if (card.earliestTxDate === null || entry.date < card.earliestTxDate) {
      card.earliestTxDate = entry.date;
    }
    const cardAsOf = card.asOf ?? reconciledAt;
    if (cardAsOf && entry.date > cardAsOf) {
      ctx.warn(
        "post-asof-transaction",
        relativePath,
        `Posted transaction "${rawId}" on ${entry.date} is dated after ${card.name} asOf (${cardAsOf}).`,
        rawId,
      );
    }

    movements.push(movement);
    recordDateRange(sourceDates, entry.date);
  }

  if (skippedPaymentCount > 0) {
    ctx.exclude(
      "unfunded-card-payment",
      relativePath,
      `${skippedPaymentCount} structured card payment(s) totaling ${skippedPaymentTotalMinor} ${currency} minor units skipped (legacy format omits funding account; card closing balances already reflect them)`,
    );
  }

  // 4. Derive opening balance plugs for each card without double-counting imported posted transactions.
  for (const card of parsedCards) {
    const openingMinor = card.closingMinor - card.postedDelta;
    const account = collector.accountsByRef.get(card.accountRef);
    const openingDate =
      card.hasPostedTx && card.earliestTxDate
        ? card.cycleStart && card.cycleStart <= card.earliestTxDate
          ? card.cycleStart
          : card.earliestTxDate
        : (card.asOf ?? reconciledAt ?? card.cycleStart);

    if (account) {
      account.postedDeltaMinor = card.postedDelta.toString();
      account.openingDate = openingDate;
      account.openingMinor = openingMinor.toString();
    }
    if (openingMinor === 0n) continue;
    if (!openingDate) {
      err(
        "missing-opening-date",
        `Card "${card.name}" requires a derived opening plug (${openingMinor} minor units) but has no stated cycleStart, transaction date, asOf, or reconciledAt date.`,
        card.id,
      );
      continue;
    }

    if (openingMinor < 0n) {
      ctx.warn(
        "derived-opening-plug",
        relativePath,
        `Card "${card.name}" has a negative derived opening plug (${openingMinor} minor units vs closing ${card.closingMinor}); verify overpayment or card history.`,
        card.id,
      );
    } else if (
      card.hasPostedTx &&
      (card.closingMinor <= 0n || openingMinor * 2n > card.closingMinor)
    ) {
      ctx.warn(
        "derived-opening-plug",
        relativePath,
        `Card "${card.name}" has a large derived opening plug (${openingMinor} minor units vs closing ${card.closingMinor} and posted delta ${card.postedDelta}); verify prior-cycle balance.`,
        card.id,
      );
    }

    const equityRef = collector.ensureOpeningEquity(currency, relativePath);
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
      amountMinor: (openingMinor < 0n
        ? -openingMinor
        : openingMinor
      ).toString(),
      effectiveOn: openingDate,
      memo: `Derived opening balance plug (${card.name})`,
    });
    recordDateRange(sourceDates, openingDate);
  }

  // 5. Report non-representable sections in the exclusion report.
  const excludeList = (
    section: string,
    category: "installment-plan" | "recurring-charge" | "question",
    prefix: string,
    describe: (e: MetadataObject) => { label?: string; detail: string },
  ) => {
    for (const [index, entry] of arrayField(section).entries()) {
      if (!isPlainObject(entry)) {
        err(
          "malformed-field",
          `finance.${section}[${index}] must be a YAML mapping.`,
        );
        continue;
      }
      const info = describe(entry);
      ctx.exclude(category, relativePath, info.detail, {
        legacyId: trimStr(entry.id) || `${prefix}-${index + 1}`,
        label: info.label,
      });
    }
  };

  for (const section of ["installments", "commitments"] as const) {
    for (const { id: legacyId, entry } of iterKeyedEntries(
      arrayField(section),
      section,
      "malformed-field",
      err,
    )) {
      const label = validateName(entry.label);
      const cardId = trimStr(entry.card);
      const card = cardById.get(cardId);
      if (!label.ok || (cardId && !card)) {
        err(
          "malformed-field",
          "Active finance record has an invalid label or card.",
          legacyId,
        );
        continue;
      }
      const base = {
        legacyId,
        label: label.value,
        ...(card && { accountRef: card.accountRef }),
      };
      if (section === "installments") {
        const months = entry.months;
        const paid = entry.paid ?? 0;
        const monthly = parseExactInteger(entry.monthlyMinor);
        const remaining =
          entry.remainingMinor == null
            ? undefined
            : parseExactInteger(entry.remainingMinor);
        const original =
          entry.originalMinor == null
            ? undefined
            : parseExactInteger(entry.originalMinor);
        if (
          typeof months !== "number" ||
          !Number.isSafeInteger(months) ||
          months < 1 ||
          typeof paid !== "number" ||
          !Number.isSafeInteger(paid) ||
          paid < 0 ||
          paid > months ||
          monthly === null ||
          monthly <= 0n ||
          remaining === null ||
          original === null ||
          (remaining !== undefined && remaining < 0n) ||
          (original !== undefined && original < 0n)
        ) {
          err(
            "malformed-field",
            "Invalid installment amount or progress.",
            legacyId,
          );
          continue;
        }
        activeRecords.push({
          ...base,
          kind: "installment",
          months,
          paid,
          monthlyMinor: monthly.toString(),
          ...(remaining !== undefined && {
            remainingMinor: remaining.toString(),
          }),
          ...(original !== undefined && { originalMinor: original.toString() }),
          ...(typeof entry.estimated === "boolean" && {
            estimated: entry.estimated,
          }),
        });
      } else {
        const amount = parseExactInteger(entry.amountMinor);
        const day = entry.dayOfMonth;
        if (
          amount === null ||
          amount <= 0n ||
          (day != null &&
            (typeof day !== "number" ||
              !Number.isInteger(day) ||
              day < 1 ||
              day > 31))
        ) {
          err(
            "malformed-field",
            "Invalid recurring charge amount or day.",
            legacyId,
          );
          continue;
        }
        activeRecords.push({
          ...base,
          kind: "recurring",
          amountMinor: amount.toString(),
          ...(typeof day === "number" && { dayOfMonth: day }),
          ...(typeof entry.note === "string" && { note: entry.note }),
        });
      }
    }
  }
  excludeList("questions", "question", "question", (e) => ({
    detail: `Open finance question not represented in ledger${trimStr(e.text) ? `: ${trimStr(e.text)}` : ""}`,
  }));
}

function processTypedNotes(
  notes: ScannedTypedNote[],
  collector: AccountCollector,
  movements: PlannedFinanceMovement[],
  activeRecords: PlannedActiveFinanceRecord[],
  ctx: ScanContext,
  sourceDates: DateRange,
) {
  interface TypedAccountState {
    legacyId: string;
    ref: string;
    name: string;
    kind: "asset" | "liability";
    currency: string;
    debits: bigint;
    credits: bigint;
  }

  const typedAccounts = new Map<string, TypedAccountState>();
  const skipTombstone = (note: ScannedTypedNote, label: string): boolean => {
    if (note.sb.deleted !== true) return false;
    ctx.exclude(
      "tombstone",
      note.relativePath,
      `Tombstoned legacy ${label} note skipped`,
      {
        legacyId: resolveTypedLegacyId(
          note.relativePath,
          note.metadata,
          note.sb,
        ),
      },
    );
    return true;
  };

  // Pass 1: accounts.
  for (const note of notes.filter((n) => n.kind === "account")) {
    const { relativePath, metadata, sb, body } = note;
    if (skipTombstone(note, "finance account")) continue;
    const legacyId = resolveTypedLegacyId(relativePath, metadata, sb, ctx);
    if (typedAccounts.has(legacyId)) {
      ctx.err(
        "duplicate-id",
        relativePath,
        `Duplicate legacy account id "${legacyId}".`,
        legacyId,
      );
      continue;
    }
    const nameResult = validateName(
      resolveDocumentTitle(relativePath, metadata, sb, body),
    );
    if (!nameResult.ok) {
      ctx.err(
        "invalid-account",
        relativePath,
        `Typed account note title ${nameResult.reason}.`,
        legacyId,
      );
      continue;
    }
    const rawType = normStr(metadata.accountType ?? sb.accountType);
    const kind =
      rawType === "asset"
        ? "asset"
        : rawType === "credit" || rawType === "liability"
          ? "liability"
          : null;
    if (!kind) {
      ctx.err(
        "invalid-account",
        relativePath,
        `Typed account "${nameResult.value}" has unsupported accountType "${String(metadata.accountType ?? sb.accountType ?? "")}" (expected "asset" or "credit").`,
        legacyId,
      );
      continue;
    }
    const currency = resolveCurrency(
      metadata.currency ?? sb.currency,
      DEFAULT_CURRENCY,
      true,
      `Typed account "${nameResult.value}"`,
      relativePath,
      ctx,
      legacyId,
    );
    if (!currency) continue;

    const closed = normStr(metadata.status ?? sb.status) === "closed";
    const ref = `typed:account:${currency}:${legacyId}`;
    collector.accountsByRef.set(ref, {
      ref,
      idempotencyKey: buildFinanceImportKey("acct-t", legacyId, [
        "typed-account",
        currency,
        legacyId,
      ]),
      role: "legacy",
      sourceKind: "typed",
      sourcePath: relativePath,
      legacyId,
      name: nameResult.value,
      kind,
      currency,
      expectedClosingMinor: "0",
      postedDeltaMinor: null,
      openingDate: null,
      openingMinor: null,
      asOf: null,
      closed,
      closeIdempotencyKey: closed
        ? buildFinanceImportKey("close-t", legacyId, [
            "typed-close",
            currency,
            legacyId,
          ])
        : null,
    });
    typedAccounts.set(legacyId, {
      legacyId,
      ref,
      name: nameResult.value,
      kind,
      currency,
      debits: 0n,
      credits: 0n,
    });
  }

  // Pass 2: transactions.
  const seenTxIds = new Set<string>();
  for (const note of notes.filter((n) => n.kind === "transaction")) {
    const { relativePath, metadata, sb, body } = note;
    if (skipTombstone(note, "finance transaction")) continue;
    const status = normStr(metadata.status ?? sb.status);
    if (status !== "confirmed" && status !== "pending") {
      ctx.exclude(
        "pending-transaction",
        relativePath,
        `Typed transaction note with status "${status ?? "missing"}" is not confirmed and is excluded from the ledger`,
        { legacyId: resolveTypedLegacyId(relativePath, metadata, sb) },
      );
      continue;
    }
    const legacyId = resolveTypedLegacyId(relativePath, metadata, sb, ctx);
    const err = (code: FinanceErrorCode, message: string) =>
      ctx.err(code, relativePath, message, legacyId);

    if (seenTxIds.has(legacyId)) {
      err("duplicate-id", `Duplicate legacy transaction id "${legacyId}".`);
      continue;
    }
    seenTxIds.add(legacyId);

    const rawDate = metadata.date ?? sb.date;
    if (!isValidDay(rawDate)) {
      err(
        "invalid-date",
        `Typed transaction "${legacyId}" has invalid date: ${String(rawDate ?? "")}.`,
      );
      continue;
    }
    const amount = parseExactInteger(metadata.amountMinor ?? sb.amountMinor);
    if (amount === null || amount <= 0n) {
      err(
        "invalid-amount",
        `Typed transaction "${legacyId}" amountMinor must be a positive integer in minor units.`,
      );
      continue;
    }
    const txType = normStr(metadata.transactionType ?? sb.transactionType);
    if (!txType || !TYPED_TX_TYPES.has(txType)) {
      err(
        "invalid-transaction",
        `Typed transaction "${legacyId}" has unsupported transactionType "${String(metadata.transactionType ?? sb.transactionType ?? "")}".`,
      );
      continue;
    }

    const rawAccountId = metadata.accountId ?? sb.accountId;
    const account = typedAccounts.get(normStr(rawAccountId) ?? "");
    if (!account) {
      err(
        "missing-reference",
        `Typed transaction "${legacyId}" references unknown accountId "${String(rawAccountId ?? "")}".`,
      );
      continue;
    }
    const currency = resolveCurrency(
      metadata.currency ?? sb.currency,
      account.currency,
      false,
      `Typed transaction "${legacyId}"`,
      relativePath,
      ctx,
      legacyId,
    );
    if (!currency) continue;
    if (currency !== account.currency) {
      err(
        "invalid-currency",
        `Typed transaction "${legacyId}" currency (${currency}) does not match account "${account.name}" (${account.currency}).`,
      );
      continue;
    }

    const rawCategory = parseOptionalCategory(
      metadata.category ?? sb.category,
      `Typed transaction "${legacyId}"`,
      relativePath,
      ctx,
      legacyId,
    );
    if (rawCategory === null) continue;

    const titleCandidate = resolveDocumentTitle(
      relativePath,
      metadata,
      sb,
      body,
    );
    const memo = buildMemo(
      typeof titleCandidate === "string" ? titleCandidate : "",
      relativePath,
      legacyId,
      ctx,
    );
    if (memo === undefined) continue;

    let movementKind: Exclude<MovementKind, "reversal">;
    let debitRef: string;
    let creditRef: string;
    let debitKind: AccountKind;
    let creditKind: AccountKind;
    let other: TypedAccountState | undefined;

    if (txType === "transfer" || txType === "payment") {
      const rawOtherId = metadata.otherAccountId ?? sb.otherAccountId;
      other = typedAccounts.get(normStr(rawOtherId) ?? "");
      if (!other) {
        err(
          "missing-reference",
          `Typed ${txType} "${legacyId}" references unknown otherAccountId "${String(rawOtherId ?? "")}".`,
        );
        continue;
      }
      if (other.legacyId === account.legacyId) {
        err(
          "invalid-transaction",
          `Typed ${txType} "${legacyId}" must reference two distinct accounts.`,
        );
        continue;
      }
      if (other.currency !== currency) {
        err(
          "invalid-currency",
          `Typed ${txType} "${legacyId}" crosses currencies (${account.currency} vs ${other.currency}).`,
        );
        continue;
      }
      movementKind = txType;
      debitRef = other.ref;
      creditRef = account.ref;
      debitKind = other.kind;
      creditKind = account.kind;
    } else if (txType === "expense" || txType === "refund") {
      const catRef = collector.ensureCategoryAccount(
        "expense",
        rawCategory ?? "Unclassified",
        currency,
        relativePath,
        legacyId,
        ctx,
      );
      if (!catRef) continue;
      movementKind = txType;
      const isExp = txType === "expense";
      debitRef = isExp ? catRef : account.ref;
      creditRef = isExp ? account.ref : catRef;
      debitKind = isExp ? "expense" : account.kind;
      creditKind = isExp ? account.kind : "expense";
    } else if (txType === "income") {
      const catRef = collector.ensureCategoryAccount(
        "income",
        rawCategory ?? "General",
        currency,
        relativePath,
        legacyId,
        ctx,
      );
      if (!catRef) continue;
      movementKind = "income";
      debitRef = account.ref;
      creditRef = catRef;
      debitKind = account.kind;
      creditKind = "income";
    } else if (txType === "opening") {
      movementKind = "opening";
      debitRef = account.ref;
      creditRef = collector.ensureOpeningEquity(currency, relativePath);
      debitKind = account.kind;
      creditKind = "equity";
    } else {
      if (account.kind !== "liability") {
        err(
          "invalid-transaction",
          `Typed opening_debt "${legacyId}" targets non-credit account "${account.name}".`,
        );
        continue;
      }
      movementKind = "opening";
      debitRef = collector.ensureOpeningEquity(currency, relativePath);
      creditRef = account.ref;
      debitKind = "equity";
      creditKind = account.kind;
    }

    if (!allowedPairs[movementKind](debitKind, creditKind)) {
      err(
        "invalid-transaction",
        `Typed ${txType} "${legacyId}" cannot debit ${debitKind} and credit ${creditKind}.`,
      );
      continue;
    }

    const movement: PlannedFinanceMovement = {
      idempotencyKey: buildFinanceImportKey("mov-t", legacyId, [
        "typed-tx",
        currency,
        legacyId,
      ]),
      sourceKind: "typed-tx",
      sourcePath: relativePath,
      legacyId,
      kind: movementKind,
      debitAccountRef: debitRef,
      creditAccountRef: creditRef,
      currency,
      amountMinor: amount.toString(),
      effectiveOn: rawDate,
      memo,
    };
    if (status === "pending") {
      const label = validateName(titleCandidate);
      activeRecords.push({
        kind: "pending",
        legacyId,
        label: label.ok ? label.value : legacyId,
        movement,
      });
      continue;
    }
    if (debitRef === account.ref) account.debits += amount;
    if (creditRef === account.ref) account.credits += amount;
    if (other) {
      if (debitRef === other.ref) other.debits += amount;
      if (creditRef === other.ref) other.credits += amount;
    }

    movements.push(movement);
    recordDateRange(sourceDates, rawDate);
  }

  for (const s of typedAccounts.values()) {
    const account = collector.accountsByRef.get(s.ref);
    if (!account) continue;
    account.expectedClosingMinor = (
      s.kind === "asset" ? s.debits - s.credits : s.credits - s.debits
    ).toString();
  }

  // Pass 3: statements & obligations -> exclusion report.
  for (const note of notes.filter(
    (n) => n.kind === "statement" || n.kind === "obligation",
  )) {
    const { relativePath, metadata, sb, body } = note;
    if (skipTombstone(note, note.kind)) continue;
    const legacyId = resolveTypedLegacyId(relativePath, metadata, sb);
    const label = String(
      resolveDocumentTitle(relativePath, metadata, sb, body) ?? "",
    );
    if (note.kind === "obligation") {
      const amount = parseExactInteger(metadata.amountMinor ?? sb.amountMinor);
      const dueOn = metadata.dueDate ?? sb.dueDate;
      const recurrence = trimStr(metadata.recurrence ?? sb.recurrence);
      if (
        amount === null ||
        amount <= 0n ||
        (dueOn != null && !isValidDay(dueOn))
      ) {
        ctx.err(
          "malformed-field",
          relativePath,
          "Invalid recurring obligation amount or due date.",
          legacyId,
        );
        continue;
      }
      activeRecords.push({
        kind: "recurring",
        legacyId,
        label: label || legacyId,
        amountMinor: amount.toString(),
        ...(isValidDay(dueOn) && { dueOn }),
        ...(recurrence && { recurrence }),
      });
      continue;
    }
    const parts = formatKeyValues(
      note.kind === "statement"
        ? [
            ["cutDate", metadata.date],
            ["dueDate", metadata.dueDate],
            ["statementBalanceMinor", metadata.statementBalanceMinor],
            ["minimumMinor", metadata.minimumMinor],
            ["noInterestMinor", metadata.noInterestMinor],
          ]
        : [
            ["amountMinor", metadata.amountMinor],
            ["dueDate", metadata.dueDate],
            ["recurrence", metadata.recurrence],
          ],
    );
    const isStmt = note.kind === "statement";
    ctx.exclude(
      isStmt ? "statement" : "recurring-charge",
      relativePath,
      `Legacy ${isStmt ? "statement" : "obligation/recurring charge"} note not represented in ledger${parts ? ` (${parts})` : ""}`,
      { legacyId, ...(label && { label }) },
    );
  }
}

function preSkipReason(
  entry: {
    name: string;
    isSymbolicLink: () => boolean;
    isDirectory: () => boolean;
  },
  relativeDir: string,
): string | null {
  const lower = entry.name.toLowerCase();
  if (entry.isSymbolicLink()) return "Symbolic link skipped";
  if (entry.name.startsWith(".")) return "Hidden file or directory skipped";
  if (entry.isDirectory() && !relativeDir && EXCLUDED_ROOTS.has(lower)) {
    return "Excluded non-vault root directory skipped";
  }
  if (
    (entry.isDirectory() && lower === "secrets") ||
    SECRET_FILENAME.test(entry.name)
  ) {
    return "Secret or database entry skipped";
  }
  if (
    !isSafeSegment(entry.name) ||
    (!relativeDir && /^[A-Za-z]:/.test(entry.name))
  ) {
    return "Unsafe path segment skipped";
  }
  return null;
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
  const ctx: ScanContext = {
    exclusions,
    warnings,
    errors,
    err: (code, sourcePath, message, legacyId) =>
      errors.push({
        code,
        sourcePath,
        ...(legacyId !== undefined && { legacyId }),
        message,
      }),
    warn: (code, sourcePath, message, legacyId) =>
      warnings.push({
        code,
        sourcePath,
        ...(legacyId !== undefined && { legacyId }),
        message,
      }),
    exclude: (category, sourcePath, detail, extra) =>
      exclusions.push({
        category,
        sourcePath,
        ...(extra?.legacyId !== undefined && { legacyId: extra.legacyId }),
        ...(extra?.label !== undefined && { label: extra.label }),
        detail,
      }),
  };

  const structuredNotes: { relativePath: string; metadata: MetadataObject }[] =
    [];
  const typedNotes: ScannedTypedNote[] = [];

  async function inspectMarkdownFile(
    relative: string,
    fullPath: string,
    singleFileMode: boolean,
  ): Promise<void> {
    const bytes = await readFile(fullPath);
    const digest = sha256Hex(bytes);
    const { rawYaml, body } = splitFrontmatter(bytes.toString("utf8"));
    const { metadata, errors: yamlErrors } = parseFrontmatter(rawYaml);

    const lower = relative.toLowerCase();
    const isDatosFile = path.posix.basename(lower) === "datos-financieros.md";
    const isInFinanceFolder = lower.startsWith(FINANCE_FOLDER);
    const isInFinanceApp = lower.startsWith(`${FINANCE_FOLDER}app/`);

    if (yamlErrors.length > 0) {
      if (singleFileMode || isDatosFile || isInFinanceFolder) {
        ctx.err(
          "malformed-frontmatter",
          relative,
          `Malformed YAML frontmatter: ${yamlErrors.join("; ")}`,
        );
      } else {
        ctx.exclude(
          "skipped-file",
          relative,
          `Markdown file outside finance folder skipped due to malformed YAML frontmatter (${yamlErrors.join("; ")})`,
        );
      }
      return;
    }
    if (isSecondaryExportFile(relative, body)) {
      sources.push({
        path: relative,
        kind: "secondary-export",
        sha256: digest,
      });
      ctx.exclude(
        "secondary-export",
        relative,
        "Dated Markdown ledger export treated as a secondary source and excluded to avoid double counting",
      );
      return;
    }
    const hasStructured =
      isPlainObject(metadata.finance) &&
      STRUCTURED_FIELDS.some(
        (field) => field in (metadata.finance as MetadataObject),
      );
    if (
      isDatosFile ||
      hasStructured ||
      (singleFileMode && "finance" in metadata)
    ) {
      sources.push({ path: relative, kind: "structured-note", sha256: digest });
      structuredNotes.push({ relativePath: relative, metadata });
      return;
    }
    const typedKind = classifyTypedKind(relative, metadata, singleFileMode);
    if (typedKind) {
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
      ctx.err(
        "malformed-field",
        relative,
        "Markdown file under the legacy finance app directory is missing a recognized finance type/kind.",
      );
    } else if (isInFinanceFolder) {
      ctx.exclude(
        "skipped-file",
        relative,
        "Unclassified Markdown file under finance folder skipped",
      );
    }
  }

  async function walk(relativeDir: string): Promise<void> {
    const absoluteDir = path.join(sourceRoot, relativeDir);
    const entries = (await readdir(absoluteDir, { withFileTypes: true })).sort(
      (a, b) => compare(a.name, b.name),
    );
    for (const entry of entries) {
      const relative = relativeDir
        ? `${relativeDir}/${entry.name}`
        : entry.name;
      const reason = preSkipReason(entry, relativeDir);
      if (reason) {
        ctx.exclude("skipped-file", relative, reason);
        continue;
      }
      const fullPath = path.join(absoluteDir, entry.name);
      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) {
        ctx.exclude("skipped-file", relative, "Symbolic link skipped");
        continue;
      }
      if (info.isDirectory()) {
        if (relative.toLowerCase() === "99-meta/templates") {
          ctx.exclude("skipped-file", relative, "Template directory skipped");
          continue;
        }
        await walk(relative);
        continue;
      }
      if (!info.isFile()) {
        ctx.exclude(
          "skipped-file",
          relative,
          "Special filesystem entry skipped",
        );
        continue;
      }
      if (!entry.name.toLowerCase().endsWith(".md")) {
        if (relative.toLowerCase().startsWith(FINANCE_FOLDER)) {
          ctx.exclude(
            "attachment",
            relative,
            "Non-Markdown finance attachment excluded from ledger import",
          );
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
  const structuredDates: DateRange = { min: null, max: null };
  const typedDates: DateRange = { min: null, max: null };

  if (structuredNotes.length > 1) {
    ctx.err(
      "source-overlap",
      structuredNotes[1]?.relativePath ?? "",
      `Multiple structured finance documents found (${structuredNotes.map((n) => n.relativePath).join(", ")}); pass one authoritative --source.`,
    );
  }
  const activeRecords: PlannedActiveFinanceRecord[] = [];
  for (const note of structuredNotes) {
    processStructuredNote(
      note,
      collector,
      movements,
      activeRecords,
      ctx,
      structuredDates,
    );
  }
  if (typedNotes.length > 0) {
    processTypedNotes(
      typedNotes,
      collector,
      movements,
      activeRecords,
      ctx,
      typedDates,
    );
  }

  const seenAccountKey = new Map<string, PlannedFinanceAccount>();
  for (const account of collector.accountsByRef.values()) {
    const key = `${account.currency}\0${account.name}`;
    const existing = seenAccountKey.get(key);
    if (existing) {
      const across =
        existing.role === "legacy" &&
        account.role === "legacy" &&
        existing.sourceKind !== account.sourceKind;
      ctx.err(
        across ? "source-overlap" : "duplicate-account-name",
        account.sourcePath,
        across
          ? `Account "${account.name}" (${account.currency}) is defined in both ${existing.sourcePath} and ${account.sourcePath}; choose one authoritative --source.`
          : `Duplicate ${account.currency} account name "${account.name}" (conflicts with ${existing.sourcePath}).`,
        account.legacyId,
      );
    } else {
      seenAccountKey.set(key, account);
    }
  }

  if (
    structuredDates.min &&
    structuredDates.max &&
    typedDates.min &&
    typedDates.max &&
    structuredDates.min <= typedDates.max &&
    typedDates.min <= structuredDates.max
  ) {
    ctx.warn(
      "date-overlap",
      structuredNotes[0]?.relativePath ?? sourceRoot,
      `Both structured finance (${structuredDates.min}..${structuredDates.max}) and typed finance notes (${typedDates.min}..${typedDates.max}) cover overlapping dates; verify accounts do not overlap before applying.`,
    );
  }

  if (
    structuredNotes.length === 0 &&
    typedNotes.length === 0 &&
    errors.length === 0
  ) {
    const onlySecondary = sources.some((s) => s.kind === "secondary-export");
    ctx.err(
      "no-finance-sources",
      sourceIsFile ? path.basename(sourceRoot) : ".",
      onlySecondary
        ? "Only secondary Markdown table export(s) were found; import from Datos-financieros.md or typed finance notes instead."
        : "No legacy finance sources were found at --source.",
    );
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

  const snapshotDigest = sha256Hex(
    JSON.stringify(
      sources
        .filter((s) => s.kind !== "secondary-export")
        .map((s) => [s.path, s.sha256]),
    ),
  );

  return {
    sourceRoot,
    sourceIsFile,
    defaultCurrency: DEFAULT_CURRENCY,
    snapshotDigest,
    sources,
    accounts,
    movements,
    activeRecords,
    exclusions,
    warnings,
    errors,
  };
}
