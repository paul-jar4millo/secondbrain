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
import { tool } from "./tools.js";

export function createFinanceTools(db: Database) {
  return new Map(
    Object.entries({
      finance_active_records: tool(
        "finance:read",
        "List installment plans, recurring charges and pending movements",
        listActiveFinanceSchema,
        (input) => listActiveFinance(db, input),
      ),
      finance_save_active_record: tool(
        "finance:write",
        "Create or update an installment plan, recurring charge or pending movement",
        saveActiveFinanceSchema,
        (input, { roleId }) => saveActiveFinance(db, input, roleId),
      ),
      finance_archive_active_record: tool(
        "finance:write",
        "Archive an active finance record using its current revision",
        activeFinanceRevisionSchema,
        (input, { roleId }) => archiveActiveFinance(db, input, roleId),
      ),
      finance_settle_pending: tool(
        "finance:write",
        "Post a pending movement exactly once using its current revision",
        activeFinanceRevisionSchema,
        (input, { roleId }) => settlePendingFinance(db, input, roleId),
      ),
      finance_accounts: tool(
        "finance:read",
        "List finance accounts with balances in minor units, through asOf inclusive when given",
        listAccountsSchema,
        (input) => listAccounts(db, input),
      ),
      finance_create_account: tool(
        "finance:write",
        "Create a finance account. Retry with the same key to get the same result.",
        createAccountSchema,
        (input, { roleId }) => createAccount(db, input, roleId),
      ),
      finance_close_account: tool(
        "finance:write",
        "Close an empty finance account to new movements; move its balance out first. Retry with the same key to get the same result.",
        closeAccountSchema,
        (input, { roleId }) => closeAccount(db, input, roleId),
      ),
      finance_movements: tool(
        "finance:read",
        "List finance movements by effective date, optionally for one account and a date range",
        listMovementsSchema,
        (input) => listMovements(db, input),
      ),
      finance_record_movement: tool(
        "finance:write",
        "Record a balanced movement in minor units, or a reversal of an earlier movement. Retry with the same key to get the same result.",
        recordMovementSchema,
        (input, { roleId }) => recordMovement(db, input, roleId),
      ),
    }),
  );
}
