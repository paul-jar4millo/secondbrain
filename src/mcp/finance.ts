import {
  activeFinanceRevisionSchema,
  archiveActiveFinance,
  listActiveFinance,
  listActiveFinanceSchema,
  saveActiveFinance,
  saveActiveFinanceSchema,
  settlePendingFinance,
} from "../server/data/active-finance.js";
import type { Database } from "../server/data/db.js";
import {
  closeAccount,
  closeAccountSchema,
  createAccount,
  createAccountSchema,
  listAccounts,
  listAccountsSchema,
  listMovements,
  listMovementsSchema,
  recordMovement,
  recordMovementSchema,
} from "../server/data/finance.js";
import { read, tool, write } from "./tools.js";

export function createFinanceTools(db: Database) {
  return new Map(
    Object.entries({
      finance_active_records: tool(
        "finance:read",
        "List active finance records",
        read,
        "List installment plans, recurring charges and pending movements, with the ID and revision each update needs. They do not change balances until settled.",
        listActiveFinanceSchema,
        (input) => listActiveFinance(db, input),
      ),
      finance_save_active_record: tool(
        "finance:write",
        "Save an active finance record",
        write({ destructive: true, idempotent: true }),
        "Create an installment plan, recurring charge or pending movement, or replace one by passing its ID and current revision. Confirm the details with the user first.",
        saveActiveFinanceSchema,
        (input, { roleId }) => saveActiveFinance(db, input, roleId),
      ),
      finance_archive_active_record: tool(
        "finance:write",
        "Archive an active finance record",
        write({ destructive: true, idempotent: true }),
        "Archive an installment plan, recurring charge or pending movement. Pass its ID and current revision from finance_active_records.",
        activeFinanceRevisionSchema,
        (input, { roleId }) => archiveActiveFinance(db, input, roleId),
      ),
      finance_settle_pending: tool(
        "finance:write",
        "Settle a pending movement",
        write({ destructive: false, idempotent: true }),
        "Post a pending movement to the ledger exactly once. Pass its ID and the revision used to create the request; retrying the same values returns the same result.",
        activeFinanceRevisionSchema,
        (input, { roleId }) => settlePendingFinance(db, input, roleId),
      ),
      finance_accounts: tool(
        "finance:read",
        "List finance accounts",
        read,
        "List finance accounts and their balances in minor units (cents), optionally as of a date, inclusive.",
        listAccountsSchema,
        (input) => listAccounts(db, input),
      ),
      finance_create_account: tool(
        "finance:write",
        "Create a finance account",
        write({ destructive: false, idempotent: true }),
        "Create a finance account. Retry with the same idempotencyKey to get the same result; use a new key for a new account.",
        createAccountSchema,
        (input, { roleId }) => createAccount(db, input, roleId),
      ),
      finance_close_account: tool(
        "finance:write",
        "Close a finance account",
        write({ destructive: true, idempotent: true }),
        "Close a finance account to new movements. Its balance must be zero on every date, so move the money out first. Retry with the same idempotencyKey to get the same result.",
        closeAccountSchema,
        (input, { roleId }) => closeAccount(db, input, roleId),
      ),
      finance_movements: tool(
        "finance:read",
        "List finance movements",
        read,
        "List finance movements by effective date, optionally for one account and a date range, one page at a time.",
        listMovementsSchema,
        (input) => listMovements(db, input),
      ),
      finance_record_movement: tool(
        "finance:write",
        "Record a finance movement",
        write({ destructive: false, idempotent: true }),
        "Record a balanced movement in minor units (cents), or reverse an earlier one; posted movements are never edited. Retry with the same idempotencyKey to get the same result. Confirm amounts, accounts and dates with the user first.",
        recordMovementSchema,
        (input, { roleId }) => recordMovement(db, input, roleId),
      ),
    }),
  );
}
