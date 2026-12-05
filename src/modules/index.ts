import { type CommandTable, commandsByModule } from "../cli/commands.js";
import { createFinanceTools } from "../mcp/finance.js";
import { createProposalTools } from "../mcp/proposals.js";
import {
  createNoteTools,
  createProjectTools,
  createStatusTools,
  createTaskTools,
  type ToolDependencies,
  type ToolMap,
} from "../mcp/tools.js";
import type { Scope } from "../server/auth/credentials.js";
import { coreModuleIds, type ModuleId, moduleIds } from "./ids.js";

export { type ModuleId, moduleIds, parseModuleList } from "./ids.js";

/**
 * A built-in domain (ADR-0016). A disabled module contributes nothing: no
 * MCP tools, no CLI commands and no scopes.
 *
 * Tables are not part of the interface: migrations are one forward-only
 * Drizzle journal that always runs, so a disabled module's tables exist and
 * stay empty. A module that needs a `/status` component adds a hook here
 * when it has one to report.
 */
export interface Module {
  readonly id: ModuleId;
  /** Core modules are always on (ADR-0016: notes, the brief, proposals). */
  readonly core: boolean;
  /**
   * The actions a credential can be granted for this module: its scopes,
   * the policy catalog of ADR-0004 as narrowed by ADR-0012.
   */
  readonly scopes: readonly Scope[];
  /** MCP tools, in the order clients list them. */
  tools(context: ToolDependencies): ToolMap;
  /** `sb` commands, each calling one of this module's tools. */
  readonly commands: CommandTable;
}

function builtIn(
  id: ModuleId,
  scopes: readonly Scope[],
  tools: (context: ToolDependencies) => ToolMap,
): Module {
  return {
    id,
    core: coreModuleIds.includes(id),
    scopes,
    tools,
    commands: commandsByModule[id],
  };
}

/** Every built-in module, in the order their tools are listed. */
export const builtInModules: readonly Module[] = [
  builtIn("notes", ["notes:read", "notes:write"], createNoteTools),
  builtIn("projects", ["projects:read", "projects:write"], createProjectTools),
  builtIn("tasks", ["tasks:read", "tasks:write"], createTaskTools),
  builtIn(
    "status",
    ["status:read", "notes:sync", "checkin:write"],
    createStatusTools,
  ),
  builtIn("finance", ["finance:read", "finance:write"], ({ db }) =>
    createFinanceTools(db),
  ),
  builtIn(
    "proposals",
    ["memory:propose", "memory:approve"],
    createProposalTools,
  ),
];

/** The enabled modules; `undefined` enables every module. */
export function enabledModules(
  ids: readonly ModuleId[] = moduleIds,
): readonly Module[] {
  return builtInModules.filter(
    (module) => module.core || ids.includes(module.id),
  );
}

/** Scopes of disabled modules: no credential holds them. */
export function disabledScopes(
  ids: readonly ModuleId[] = moduleIds,
): ReadonlySet<Scope> {
  const enabled = enabledModules(ids);
  return new Set(
    builtInModules
      .filter((module) => !enabled.includes(module))
      .flatMap((module) => module.scopes),
  );
}

/** The tools of the enabled modules, in listing order. */
export function moduleTools(
  modules: readonly Module[],
  context: ToolDependencies,
): ToolMap {
  return new Map(modules.flatMap((module) => [...module.tools(context)]));
}
