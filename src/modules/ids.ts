/**
 * Built-in module ids (ADR-0016). Kept apart from the module definitions so
 * configuration and the CLI can validate `SB_MODULES` without loading the
 * tools.
 */
export const moduleIds = [
  "notes",
  "projects",
  "tasks",
  "status",
  "finance",
  "proposals",
] as const;

export type ModuleId = (typeof moduleIds)[number];

/** The core: always on, whatever `SB_MODULES` lists. */
export const coreModuleIds: readonly ModuleId[] = [
  "notes",
  "status",
  "proposals",
];

function isModuleId(value: string): value is ModuleId {
  return (moduleIds as readonly string[]).includes(value);
}

/**
 * Parses a comma-separated `SB_MODULES` value into the enabled modules, core
 * included, in catalog order. Unset or blank enables every module, as before
 * modules existed. Throws a readable error naming unknown ids.
 */
export function parseModuleList(value: string | undefined): ModuleId[] {
  const listed = (value ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (listed.length === 0) return [...moduleIds];
  const unknown = listed.filter((entry) => !isModuleId(entry));
  if (unknown.length > 0) {
    throw new Error(
      `unknown module ${unknown.map((id) => `"${id}"`).join(", ")}; known modules: ${moduleIds.join(", ")}`,
    );
  }
  const enabled = new Set<string>([...coreModuleIds, ...listed]);
  return moduleIds.filter((id) => enabled.has(id));
}
