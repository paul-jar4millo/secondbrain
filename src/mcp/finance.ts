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
        (input) => createAccount(db, input),
      ),
      finance_close_account: tool(
        "finance:write",
        "Close a finance account to new movements. Retry with the same key to get the same result.",
        closeAccountSchema,
        (input) => closeAccount(db, input),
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
        (input) => recordMovement(db, input),
      ),
    }),
  );
}
