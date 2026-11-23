/** Tests offline legacy vault import with synthetic fixtures in temporary directories. */
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyVaultImport,
  IMPORT_GIT_AUTHOR,
  ImportExecutionError,
  legacyStableId,
  scanLegacyVault,
  type VaultImportManifest,
  type VaultImportReport,
} from "../../src/cli/import/index.js";
import { main } from "../../src/cli/main.js";
import { openDatabase } from "../../src/server/data/db.js";
import { listProjects } from "../../src/server/data/projects.js";
import { projects } from "../../src/server/data/schema/projects.js";
import { tasks } from "../../src/server/data/schema/tasks.js";
import { listTasks } from "../../src/server/data/tasks.js";
import { NotesStore } from "../../src/server/notes/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function gitBuffer(cwd: string, ...args: string[]): Buffer {
  return execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function initNotesRepo(notesDir: string): Promise<void> {
  await mkdir(notesDir, { recursive: true });
  git(notesDir, "init", "--initial-branch=main");
  git(notesDir, "config", "core.autocrlf", "false");
}

async function writeFixture(
  root: string,
  relativePath: string,
  content: string | Buffer,
): Promise<void> {
  const fullPath = path.join(root, ...relativePath.split("/"));
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content);
}

async function runCli(
  argv: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    env,
    stdin: Readable.from([]),
    stdout: {
      write: (chunk) => {
        stdout += chunk;
      },
    },
    stderr: {
      write: (chunk) => {
        stderr += chunk;
      },
    },
  });
  return { code, stdout, stderr };
}

const PROJECT_ALPHA_ID = "11111111-1111-4111-a111-111111111111";
const PROJECT_ARCHIVED_ID = "22222222-2222-4222-a222-222222222222";
const STANDALONE_TASK_ID = "33333333-3333-4333-a333-333333333333";
const INLINE_ANCHOR_ID = "44444444-4444-4444-a444-444444444444";
const MISSING_PROJECT_ID = "55555555-5555-4555-a555-555555555555";
const DUP_PROJECT_ID = "66666666-6666-4666-a666-666666666666";
const DUP_TASK_ID = "77777777-7777-4777-a777-777777777777";
const DUP_INLINE_ID = "88888888-8888-4888-a888-888888888888";

async function buildComprehensiveVault(): Promise<{
  source: string;
  crlfBomBytes: Buffer;
  attachmentBytes: Buffer;
}> {
  const source = await createTempDir("sb-import-src-");

  // 1. Exact note bytes: UTF-8 BOM + CRLF + unknown YAML comments + wikilinks to moved docs
  const crlfBomText =
    "\uFEFF---\r\ntype: nota\r\ncustom: keep-me # comment\r\n---\r\n# Home Index\r\n\r\nSee [[01-Proyectos/Alpha]] and [Task Link](00-Inbox/Tareas/Deploy.md).\r\n\r\n- [ ] Plain note task 📅 2027-03-10 ⏳ 2027-03-08\r\n- [ ] Repeat identical title\r\n- [ ] Repeat identical title\r\n";
  const crlfBomBytes = Buffer.from(crlfBomText, "utf8");
  await writeFixture(source, "Home.md", crlfBomBytes);

  // Regular binary attachment in an included vault folder
  const attachmentBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xff,
  ]);
  await writeFixture(source, "03-Recursos/diagram.png", attachmentBytes);

  // 2. Standalone project (second_brain.kind + embedded UUID + inline tasks inheriting project)
  await writeFixture(
    source,
    "01-Proyectos/Alpha.md",
    [
      "---",
      "type: proyecto",
      "title: Project Alpha",
      "status: active",
      "second_brain:",
      `  id: ${PROJECT_ALPHA_ID}`,
      "  kind: project",
      '  createdAt: "2026-10-01T12:00:00.000Z"',
      "---",
      "# Project Alpha",
      "",
      "Project description with **Markdown**.",
      "",
      `- [ ] Inherited pending task 📅 2027-04-01 <!-- sb-task:{"priority":true,"body":"arrow --\\u003e kept","recurrence":"monthly","recurrenceDay":15} --> ^sb-${INLINE_ANCHOR_ID}`,
      "1. [/] Numbered doing task ⏳ 2027-04-02",
      "  * [x] Indented done task",
      "+ [X] Uppercase done task",
      "- [-] Cancelled inline task",
      `- [-] Deleted tombstone inline <!-- sb-task:{"deleted":true} --> ^sb-99999999-9999-4999-a999-999999999999`,
      `- [ ] Override project inline <!-- sb-task:{"projectId":"${PROJECT_ARCHIVED_ID}","recurrence":"weekly"} -->`,
      "",
    ].join("\n"),
  );

  // Standalone project using legacy alias `type: proyecto` and heading title (no embedded UUID)
  await writeFixture(
    source,
    "01-Proyectos/Beta.md",
    [
      "---",
      "type: proyecto",
      "status: paused",
      "---",
      "# Beta Heading Title",
      "",
      "Paused project mapped with warning.",
      "",
    ].join("\n"),
  );

  // Archived project with explicit UUID
  await writeFixture(
    source,
    "04-Archivo/Legacy-Done.md",
    [
      "---",
      "type: project",
      "status: archived",
      `id: ${PROJECT_ARCHIVED_ID}`,
      "---",
      "Archived body without H1 heading.",
      "",
    ].join("\n"),
  );

  // Tombstoned standalone project (must be excluded)
  await writeFixture(
    source,
    "01-Proyectos/Deleted-Project.md",
    [
      "---",
      "type: proyecto",
      "second_brain:",
      "  kind: project",
      "  deleted: true",
      "---",
      "# Deleted Project",
      "- [ ] Should not import from tombstoned doc",
      "",
    ].join("\n"),
  );

  // 3. Standalone tasks (explicit projectId, path-derived projectId, missing projectId, recurrence, unsupported status)
  await writeFixture(
    source,
    "00-Inbox/Tareas/Deploy.md",
    [
      "---",
      "type: tarea",
      "title: Ship release",
      "status: doing",
      "priority: true",
      'date: "2027-05-01"',
      'plannedDate: "2027-04-28"',
      "recurrence: monthly",
      "recurrenceDay: 28",
      `projectId: ${PROJECT_ALPHA_ID}`,
      "second_brain:",
      `  id: ${STANDALONE_TASK_ID}`,
      "  kind: task",
      "---",
      "Standalone task markdown body.",
      "",
    ].join("\n"),
  );

  const betaLegacyId = legacyStableId("01-Proyectos/Beta.md");
  await writeFixture(
    source,
    "00-Inbox/Tareas/Daily-Check.md",
    [
      "---",
      "type: tarea",
      "status: done",
      "recurrence: daily",
      "recurrenceDay: 12",
      `projectId: ${betaLegacyId}`,
      "---",
      "# Daily Check Heading",
      "",
      "Legacy daily task with stray recurrenceDay.",
      "",
    ].join("\n"),
  );

  await writeFixture(
    source,
    "00-Inbox/Tareas/Orphan-Task.md",
    [
      "---",
      "type: task",
      "status: waiting",
      "recurrence: yearly",
      'date: "2027-02-30"',
      `projectId: ${MISSING_PROJECT_ID}`,
      "---",
      "Task with missing project, unsupported status, unsupported recurrence, and invalid date.",
      "",
    ].join("\n"),
  );

  // 4. Code fences containing task-like lines (must NOT be imported as tasks)
  await writeFixture(
    source,
    "03-Recursos/Code-Fences.md",
    [
      "# Code Examples",
      "",
      "- [ ] Real task before fences",
      "",
      "```markdown",
      "- [ ] Fake task inside backticks",
      "1. [x] Fake numbered task inside backticks",
      "~~~",
      "- [ ] Still inside backtick fence after tildes",
      "```",
      "",
      "~~~md",
      "- [ ] Fake task inside tildes",
      "```",
      "- [/] Still inside tilde fence after backticks",
      "~~~",
      "",
      "````markdown",
      "```",
      "- [ ] Fake task inside nested 4-backtick fence",
      "```",
      "````",
      "",
      "- [x] Real task after fences",
      "",
    ].join("\n"),
  );

  // 5. Malformed frontmatter and malformed inline metadata
  await writeFixture(
    source,
    "00-Inbox/Broken-Yaml.md",
    "---\nlist: [unclosed\n---\n# Broken YAML\n\nPreserved verbatim.\n",
  );
  await writeFixture(
    source,
    "00-Inbox/Duplicate-Keys.md",
    "---\ntype: tarea\ntype: nota\n---\n# Duplicate YAML Keys\n",
  );
  await writeFixture(
    source,
    "00-Inbox/Bad-Inline-Json.md",
    "# Bad Inline\n\n- [ ] Task with broken JSON <!-- sb-task:{not valid json -->\n",
  );

  // 6. Duplicate legacy IDs (projects, standalone tasks, inline tasks)
  await writeFixture(
    source,
    "01-Proyectos/Dup-A.md",
    `---\ntype: proyecto\nsecond_brain:\n  id: ${DUP_PROJECT_ID}\n  kind: project\n---\n# Dup Project A\n`,
  );
  await writeFixture(
    source,
    "01-Proyectos/Dup-B.md",
    `---\ntype: proyecto\nsecond_brain:\n  id: ${DUP_PROJECT_ID}\n  kind: project\n---\n# Dup Project B\n`,
  );
  await writeFixture(
    source,
    "00-Inbox/Tareas/Dup-Task-A.md",
    `---\ntype: tarea\nsecond_brain:\n  id: ${DUP_TASK_ID}\n  kind: task\n---\n# Dup Task A\n`,
  );
  await writeFixture(
    source,
    "00-Inbox/Tareas/Dup-Task-B.md",
    `---\ntype: tarea\nsecond_brain:\n  id: ${DUP_TASK_ID}\n  kind: task\n---\n# Dup Task B\n`,
  );
  await writeFixture(
    source,
    "00-Inbox/Dup-Inline-A.md",
    `# Inline A\n\n- [ ] First inline dup ^sb-${DUP_INLINE_ID}\n`,
  );
  await writeFixture(
    source,
    "00-Inbox/Dup-Inline-B.md",
    `# Inline B\n\n- [ ] Second inline dup ^sb-${DUP_INLINE_ID}\n`,
  );

  // 7. Templates (copied as notes; template types and checkboxes excluded from SQLite)
  await writeFixture(
    source,
    "99-Meta/Templates/Project-Template.md",
    "---\ntype: proyecto\n---\n# Template\n\n- [ ] Template placeholder step\n",
  );

  // 8. Excluded finance sources + one regular non-finance note in Finanzas
  await writeFixture(
    source,
    "02-Areas/Finanzas/Datos-financieros.md",
    "---\ntype: finanzas\nfinance:\n  schemaVersion: 1\n  currency: MXN\n  cards: []\n---\n# Synthetic Finance Data\n",
  );
  await writeFixture(
    source,
    "02-Areas/Finanzas/App/account-1.md",
    "---\ntype: cuenta\naccountType: asset\ncurrency: MXN\n---\n# Synthetic Account\n",
  );
  await writeFixture(
    source,
    "02-Areas/Finanzas/Txn-Outside-App.md",
    "---\ntype: movimiento\namountMinor: 100\nstatus: confirmed\n---\n# Synthetic Movement\n",
  );
  await writeFixture(
    source,
    "02-Areas/Finanzas/Registro financiero 2026-11-05.md",
    "# Registro\n\n### Resumen (exportado 2026-11-05)\n\n### Indicadores\n| Indicador | Valor |\n|---|---|\n",
  );
  await writeFixture(
    source,
    "02-Areas/Finanzas/General-Notes.md",
    "---\ntype: nota\n---\n# General Notes\n\nPlain prose note kept as a note.\n",
  );

  // 9. Excluded roots, dotfiles, secrets, and symlink
  await writeFixture(source, "apps/tooling.md", "# Ignored app file\n");
  await writeFixture(source, "secrets/api.md", "# Ignored secret folder\n");
  await writeFixture(source, ".obsidian/app.json", "{}\n");
  await writeFixture(source, ".env", "TOKEN=synthetic\n");
  await writeFixture(source, "03-Recursos/private.pem", "SYNTHETIC KEY\n");

  const outsideDir = await createTempDir("sb-import-outside-");
  await writeFixture(outsideDir, "escaped.md", "# Outside vault\n");
  await symlink(outsideDir, path.join(source, "linked-dir"), "junction");

  return { source, crlfBomBytes, attachmentBytes };
}

describe("legacy vault importer", () => {
  it("runs dry-run by default without touching targets and reports notes, projects, tasks, finance exclusions and warnings", async () => {
    const { source } = await buildComprehensiveVault();

    const result = await runCli(["import", "vault", "--source", source]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("dry-run");
    expect(result.stdout).toContain("Excluded finance sources: 4");
    expect(result.stdout).toContain("02-Areas/Finanzas/Datos-financieros.md");
    expect(result.stdout).toContain("malformed-frontmatter");
    expect(result.stdout).toContain("duplicate-id");
    expect(result.stdout).toContain("missing-project");
    expect(result.stdout).toContain("link-to-moved-document");

    const jsonResult = await runCli([
      "--json",
      "import",
      "vault",
      "--source",
      source,
    ]);
    expect(jsonResult.code).toBe(0);
    expect(jsonResult.stderr).toBe("");
    const report = JSON.parse(jsonResult.stdout) as VaultImportReport;

    expect(report.mode).toBe("dry-run");
    expect(report.apply).toBeUndefined();
    expect(report.counts).toMatchObject({
      notesToCopy: 9,
      attachmentsToCopy: 1,
      projectsToCreate: 4,
      tasksToCreate: 17,
      standaloneTasks: 4,
      inlineTasks: 13,
      excludedFinance: 4,
    });

    // Copied notes include regular notes, templates, malformed notes, and plain note inside Finanzas,
    // and exclude standalone projects/tasks, finance sources, dotfiles, secrets, symlinks, excluded roots.
    const copiedPaths = report.filesToCopy.map((file) => file.path);
    expect(copiedPaths).toEqual([
      "00-Inbox/Bad-Inline-Json.md",
      "00-Inbox/Broken-Yaml.md",
      "00-Inbox/Dup-Inline-A.md",
      "00-Inbox/Dup-Inline-B.md",
      "00-Inbox/Duplicate-Keys.md",
      "02-Areas/Finanzas/General-Notes.md",
      "03-Recursos/Code-Fences.md",
      "03-Recursos/diagram.png",
      "99-Meta/Templates/Project-Template.md",
      "Home.md",
    ]);

    // Finance exclusions are reported separately.
    expect(report.excludedFinance.map((entry) => entry.path).sort()).toEqual([
      "02-Areas/Finanzas/App/account-1.md",
      "02-Areas/Finanzas/Datos-financieros.md",
      "02-Areas/Finanzas/Registro financiero 2026-11-05.md",
      "02-Areas/Finanzas/Txn-Outside-App.md",
    ]);

    // Other exclusions cover hidden, excluded roots, secrets, symlinks, tombstones, duplicates.
    const exclusionReasons = new Set(
      report.excludedOther.map((entry) => entry.reason),
    );
    expect(exclusionReasons).toEqual(
      new Set([
        "hidden",
        "excluded-root",
        "secret",
        "symlink",
        "tombstone",
        "duplicate-id",
      ]),
    );

    // Projects: Alpha, Beta, Legacy-Done, Dup-A (Dup-B skipped as duplicate, Deleted-Project skipped as tombstone, template excluded).
    expect(report.projects.map((p) => p.title).sort()).toEqual([
      "Beta Heading Title",
      "Dup Project A",
      "Legacy-Done",
      "Project Alpha",
    ]);

    // Code-fence tasks and template tasks must NOT appear in imported tasks.
    const taskTitles = report.tasks.map((t) => t.title);
    expect(taskTitles).toContain("Real task before fences");
    expect(taskTitles).toContain("Real task after fences");
    expect(taskTitles).not.toContain("Fake task inside backticks");
    expect(taskTitles).not.toContain("Fake numbered task inside backticks");
    expect(taskTitles).not.toContain(
      "Still inside backtick fence after tildes",
    );
    expect(taskTitles).not.toContain("Fake task inside tildes");
    expect(taskTitles).not.toContain(
      "Still inside tilde fence after backticks",
    );
    expect(taskTitles).not.toContain(
      "Fake task inside nested 4-backtick fence",
    );
    expect(taskTitles).not.toContain("Template placeholder step");
    expect(taskTitles).not.toContain("Should not import from tombstoned doc");
    expect(taskTitles).not.toContain("Deleted tombstone inline");
    expect(taskTitles).not.toContain("Dup Task B");
    expect(taskTitles).not.toContain("Second inline dup");

    // Duplicate identical unanchored checkboxes in Home.md both import with distinct stable IDs.
    expect(
      taskTitles.filter((title) => title === "Repeat identical title"),
    ).toHaveLength(2);

    // Warning codes cover all expected conditions.
    const warningCodes = new Set(report.warnings.map((w) => w.code));
    expect(warningCodes).toEqual(
      new Set([
        "malformed-frontmatter",
        "malformed-inline-metadata",
        "duplicate-id",
        "missing-project",
        "unsupported-status",
        "unsupported-recurrence",
        "invalid-field",
        "invalid-date",
        "link-to-moved-document",
      ]),
    );
  });

  it("applies offline with exact bytes, one import commit, full SQLite metadata, and idempotent repeat apply", async () => {
    const { source, crlfBomBytes, attachmentBytes } =
      await buildComprehensiveVault();
    const targetRoot = await createTempDir("sb-import-target-");
    const dataDir = path.join(targetRoot, "data");
    const notesDir = path.join(targetRoot, "notes");
    await initNotesRepo(notesDir);

    const env = { SB_DATA_DIR: dataDir, SB_NOTES_DIR: notesDir };
    const first = await runCli(
      ["--json", "import", "vault", "--source", source, "--apply"],
      env,
    );
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    const firstReport = JSON.parse(first.stdout) as VaultImportReport;
    expect(firstReport.mode).toBe("apply");
    expect(firstReport.apply).toMatchObject({
      applied: true,
      alreadyCompleted: false,
      resumed: false,
      notesCommitted: true,
      filesCopied: 10,
      projectsCreated: 4,
      projectsExisting: 0,
      tasksCreated: 17,
      tasksExisting: 0,
    });

    // Exactly one commit authored by "import" with a clean working tree.
    expect(git(notesDir, "rev-list", "--count", "HEAD")).toBe("1");
    expect(git(notesDir, "log", "-1", "--format=%an")).toBe(
      IMPORT_GIT_AUTHOR.name,
    );
    expect(git(notesDir, "status", "--porcelain")).toBe("");
    const commitOid = git(notesDir, "rev-parse", "HEAD");
    expect(firstReport.apply?.commitOid).toBe(commitOid);

    // Exact byte-for-byte preservation on disk AND inside Git blob object (UTF-8 BOM + CRLF + binary).
    const homeOnDisk = await readFile(path.join(notesDir, "Home.md"));
    const homeInGit = gitBuffer(notesDir, "show", "HEAD:Home.md");
    expect(homeOnDisk.equals(crlfBomBytes)).toBe(true);
    expect(homeInGit.equals(crlfBomBytes)).toBe(true);

    const attachmentOnDisk = await readFile(
      path.join(notesDir, "03-Recursos", "diagram.png"),
    );
    const attachmentInGit = gitBuffer(
      notesDir,
      "show",
      "HEAD:03-Recursos/diagram.png",
    );
    expect(attachmentOnDisk.equals(attachmentBytes)).toBe(true);
    expect(attachmentInGit.equals(attachmentBytes)).toBe(true);

    // Verify NotesStore reads the imported checkout cleanly.
    const store = new NotesStore({
      root: notesDir,
      committer: { name: "Test", email: "test@example.invalid" },
    });
    expect(await store.list()).toEqual([
      "00-Inbox/Bad-Inline-Json.md",
      "00-Inbox/Broken-Yaml.md",
      "00-Inbox/Dup-Inline-A.md",
      "00-Inbox/Dup-Inline-B.md",
      "00-Inbox/Duplicate-Keys.md",
      "02-Areas/Finanzas/General-Notes.md",
      "03-Recursos/Code-Fences.md",
      "99-Meta/Templates/Project-Template.md",
      "Home.md",
    ]);

    // Verify SQLite projects and tasks through the existing data layer.
    const db = openDatabase(path.join(dataDir, "secondbrain.sqlite"));
    try {
      expect(db.$client.pragma("journal_mode", { simple: true })).toBe("wal");

      const allProjects = listProjects(db, { limit: 100 }).items;
      expect(allProjects).toHaveLength(4);
      const alpha = allProjects.find((p) => p.legacyId === PROJECT_ALPHA_ID);
      const beta = allProjects.find(
        (p) => p.legacyId === legacyStableId("01-Proyectos/Beta.md"),
      );
      const archived = allProjects.find(
        (p) => p.legacyId === PROJECT_ARCHIVED_ID,
      );
      expect(alpha).toMatchObject({
        title: "Project Alpha",
        status: "active",
        createdAt: Date.parse("2026-10-01T12:00:00.000Z"),
      });
      expect(alpha?.bodyMd).toContain("Project description with **Markdown**.");
      expect(beta).toMatchObject({
        title: "Beta Heading Title",
        status: "active",
      });
      expect(archived).toMatchObject({
        title: "Legacy-Done",
        status: "archived",
      });

      const allTasks = listTasks(db, { limit: 100 }).items;
      expect(allTasks).toHaveLength(17);

      // Standalone task with monthly recurrence + anchor day + explicit projectId
      const deploy = allTasks.find((t) => t.legacyId === STANDALONE_TASK_ID);
      expect(deploy).toMatchObject({
        title: "Ship release",
        bodyMd: "Standalone task markdown body.\n",
        status: "doing",
        priority: true,
        dueOn: "2027-05-01",
        plannedOn: "2027-04-28",
        recurrence: "monthly",
        recurrenceDay: 28,
        projectId: alpha?.id,
        closedAt: null,
      });

      // Standalone daily task linked to path-derived Beta project, stray recurrenceDay cleared, done closedAt null
      const daily = allTasks.find((t) => t.title === "Daily Check Heading");
      expect(daily).toMatchObject({
        status: "done",
        recurrence: "daily",
        recurrenceDay: null,
        projectId: beta?.id,
        closedAt: null,
      });

      // Inline task inheriting Alpha project, with escaped --> body, priority, monthly recurrence, and ^sb- anchor
      const inherited = allTasks.find((t) => t.legacyId === INLINE_ANCHOR_ID);
      expect(inherited).toMatchObject({
        title: "Inherited pending task",
        bodyMd: "arrow --> kept",
        status: "pending",
        priority: true,
        dueOn: "2027-04-01",
        recurrence: "monthly",
        recurrenceDay: 15,
        projectId: alpha?.id,
      });

      // All 4 checkbox states and weekly recurrence override
      expect(
        allTasks.find((t) => t.title === "Numbered doing task"),
      ).toMatchObject({
        status: "doing",
        plannedOn: "2027-04-02",
        projectId: alpha?.id,
      });
      expect(
        allTasks.find((t) => t.title === "Indented done task"),
      ).toMatchObject({
        status: "done",
        projectId: alpha?.id,
        closedAt: null,
      });
      expect(
        allTasks.find((t) => t.title === "Uppercase done task"),
      ).toMatchObject({
        status: "done",
        projectId: alpha?.id,
      });
      expect(
        allTasks.find((t) => t.title === "Cancelled inline task"),
      ).toMatchObject({
        status: "cancelled",
        projectId: alpha?.id,
        closedAt: null,
      });
      expect(
        allTasks.find((t) => t.title === "Override project inline"),
      ).toMatchObject({
        projectId: archived?.id,
        recurrence: "weekly",
        recurrenceDay: null,
      });

      // Task with missing project, invalid date, unsupported recurrence and status
      const orphan = allTasks.find((t) => t.title === "Orphan-Task");
      expect(orphan).toMatchObject({
        status: "pending",
        projectId: null,
        dueOn: null,
        recurrence: null,
        recurrenceDay: null,
      });
    } finally {
      db.$client.close();
    }

    // Repeat apply = no changes (no new commit, no new rows).
    const repeat = await runCli(
      ["--json", "import", "vault", "--source", source, "--apply"],
      env,
    );
    expect(repeat.code).toBe(0);
    expect(repeat.stderr).toBe("");
    const repeatReport = JSON.parse(repeat.stdout) as VaultImportReport;
    expect(repeatReport.apply).toMatchObject({
      applied: true,
      alreadyCompleted: true,
      resumed: false,
      notesCommitted: false,
      filesCopied: 0,
      projectsCreated: 0,
      projectsExisting: 4,
      tasksCreated: 0,
      tasksExisting: 17,
      commitOid,
    });
    expect(git(notesDir, "rev-list", "--count", "HEAD")).toBe("1");
    expect(git(notesDir, "rev-parse", "HEAD")).toBe(commitOid);
  });

  it("resumes safely after interruption mid-copy, after notes commit, and after DB write, and refuses changed snapshots", async () => {
    const source = await createTempDir("sb-import-resume-src-");
    await writeFixture(source, "notes/one.md", "# One\n- [ ] Task one\n");
    await writeFixture(source, "notes/two.md", "# Two\n- [ ] Task two\n");
    await writeFixture(
      source,
      "01-Proyectos/Proj.md",
      "---\ntype: proyecto\n---\n# Proj\n- [ ] Proj task\n",
    );

    const plan = await scanLegacyVault(source);

    // Case A: crash after copying 1st file -> resume completes cleanly with 1 git commit and all DB rows.
    const rootA = await createTempDir("sb-import-crash-copy-");
    const dataA = path.join(rootA, "data");
    const notesA = path.join(rootA, "notes");
    await initNotesRepo(notesA);

    await expect(
      applyVaultImport(plan, {
        dataDir: dataA,
        notesDir: notesA,
        onPhase: (phase) => {
          if (phase === "after-copy-file") {
            throw new Error("simulated power loss mid-copy");
          }
        },
      }),
    ).rejects.toThrow("simulated power loss mid-copy");

    const manifestAfterCopyCrash = JSON.parse(
      await readFile(path.join(dataA, "vault-import-manifest.json"), "utf8"),
    ) as VaultImportManifest;
    expect(manifestAfterCopyCrash.phase).toBe("started");

    const resumedA = await applyVaultImport(plan, {
      dataDir: dataA,
      notesDir: notesA,
    });
    expect(resumedA).toMatchObject({
      applied: true,
      resumed: true,
      alreadyCompleted: false,
      notesCommitted: true,
      filesCopied: 1,
      projectsCreated: 1,
      tasksCreated: 3,
    });
    expect(git(notesA, "rev-list", "--count", "HEAD")).toBe("1");

    // Case B: crash after notes commit (and even partial DB insert) -> resume creates 0 new commits and only missing DB rows.
    const rootB = await createTempDir("sb-import-crash-commit-");
    const dataB = path.join(rootB, "data");
    const notesB = path.join(rootB, "notes");
    await initNotesRepo(notesB);

    await expect(
      applyVaultImport(plan, {
        dataDir: dataB,
        notesDir: notesB,
        onPhase: (phase) => {
          if (phase === "after-commit") {
            throw new Error("simulated crash before db import");
          }
        },
      }),
    ).rejects.toThrow("simulated crash before db import");

    expect(git(notesB, "rev-list", "--count", "HEAD")).toBe("1");
    const commitBeforeResume = git(notesB, "rev-parse", "HEAD");

    // Pre-insert the project to verify partial DB recovery via legacy_id.
    const dbPartial = openDatabase(path.join(dataB, "secondbrain.sqlite"));
    try {
      const p = plan.projects[0];
      if (!p) throw new Error("Expected planned project");
      dbPartial
        .insert(projects)
        .values({
          legacyId: p.legacyId,
          title: p.title,
          bodyMd: p.bodyMd,
          status: p.status,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
        })
        .run();
    } finally {
      dbPartial.$client.close();
    }

    const resumedB = await applyVaultImport(plan, {
      dataDir: dataB,
      notesDir: notesB,
    });
    expect(resumedB).toMatchObject({
      applied: true,
      resumed: true,
      notesCommitted: false,
      commitOid: commitBeforeResume,
      projectsCreated: 0,
      projectsExisting: 1,
      tasksCreated: 3,
      tasksExisting: 0,
    });
    expect(git(notesB, "rev-list", "--count", "HEAD")).toBe("1");

    // Case C: crash after DB import before manifest completed -> resume makes 0 writes and marks completed.
    const rootC = await createTempDir("sb-import-crash-db-");
    const dataC = path.join(rootC, "data");
    const notesC = path.join(rootC, "notes");
    await initNotesRepo(notesC);

    await expect(
      applyVaultImport(plan, {
        dataDir: dataC,
        notesDir: notesC,
        onPhase: (phase) => {
          if (phase === "after-db") {
            throw new Error("simulated crash before final manifest");
          }
        },
      }),
    ).rejects.toThrow("simulated crash before final manifest");

    const resumedC = await applyVaultImport(plan, {
      dataDir: dataC,
      notesDir: notesC,
    });
    expect(resumedC).toMatchObject({
      applied: true,
      resumed: true,
      notesCommitted: false,
      projectsCreated: 0,
      projectsExisting: 1,
      tasksCreated: 0,
      tasksExisting: 3,
    });

    // Case D: changing the source snapshot refuses to resume an interrupted import.
    const rootD = await createTempDir("sb-import-changed-");
    const dataD = path.join(rootD, "data");
    const notesD = path.join(rootD, "notes");
    await initNotesRepo(notesD);

    await expect(
      applyVaultImport(plan, {
        dataDir: dataD,
        notesDir: notesD,
        onPhase: (phase) => {
          if (phase === "after-copy") throw new Error("stop after copy");
        },
      }),
    ).rejects.toThrow("stop after copy");

    await writeFixture(source, "notes/one.md", "# One mutated\n");
    const changedPlan = await scanLegacyVault(source);
    await expect(
      applyVaultImport(changedPlan, { dataDir: dataD, notesDir: notesD }),
    ).rejects.toThrow(ImportExecutionError);
  });

  it("handles YAML alias bombs, non-mapping frontmatter, and out-of-range monthly recurrenceDay safely", async () => {
    const source = await createTempDir("sb-import-alias-");
    await writeFixture(
      source,
      "bomb.md",
      [
        "---",
        "a: &a [1, 2, 3, 4, 5]",
        "b: &b [*a, *a, *a, *a, *a]",
        "c: &c [*b, *b, *b, *b, *b]",
        "d: &d [*c, *c, *c, *c, *c]",
        "---",
        "# Alias Bomb Note",
        "",
      ].join("\n"),
    );
    await writeFixture(
      source,
      "list-root.md",
      "---\n- item-a\n- item-b\n---\n# List Root\n",
    );
    await writeFixture(
      source,
      "00-Inbox/Tareas/Bad-Monthly.md",
      [
        "---",
        "type: tarea",
        "title:",
        "  nested: bad",
        "recurrence: monthly",
        "recurrenceDay: 32",
        "---",
        "# Fallback Monthly Title",
        "",
      ].join("\n"),
    );
    const plan = await scanLegacyVault(source);
    expect(plan.warnings).toContainEqual(
      expect.objectContaining({
        code: "malformed-frontmatter",
        path: "bomb.md",
      }),
    );
    expect(plan.warnings).toContainEqual(
      expect.objectContaining({
        code: "malformed-frontmatter",
        path: "list-root.md",
      }),
    );
    expect(plan.filesToCopy.map((f) => f.path)).toEqual([
      "bomb.md",
      "list-root.md",
    ]);
    expect(plan.tasks).toEqual([
      expect.objectContaining({
        title: "Fallback Monthly Title",
        recurrence: "monthly",
        recurrenceDay: null,
      }),
    ]);

    // Apply with explicit SB_IMPORT_STATE_DIR and verify SQLite accepts the sanitized row.
    const targetRoot = await createTempDir("sb-import-state-dir-");
    const dataDir = path.join(targetRoot, "data");
    const notesDir = path.join(targetRoot, "notes");
    const stateDir = path.join(targetRoot, "state");
    await initNotesRepo(notesDir);
    const res = await runCli(
      ["--json", "import", "vault", "--source", source, "--apply"],
      {
        SB_DATA_DIR: dataDir,
        SB_NOTES_DIR: notesDir,
        SB_IMPORT_STATE_DIR: stateDir,
      },
    );
    expect(res.code).toBe(0);
    const report = JSON.parse(res.stdout) as VaultImportReport;
    expect(report.apply?.manifestPath).toBe(
      path.join(stateDir, "vault-import-manifest.json"),
    );
  });

  it("returns documented CLI exit codes for usage, config, and destination safety errors", async () => {
    const source = await createTempDir("sb-import-codes-src-");
    await writeFixture(source, "note.md", "# Note\n");
    const fileInsteadOfDir = path.join(source, "note.md");

    // Exit 0: help flags work offline without env vars.
    for (const args of [
      ["import", "--help"],
      ["import", "vault", "--help"],
    ]) {
      const res = await runCli(args, {});
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("sb import vault --source <path> [--apply]");
      expect(res.stderr).toBe("");
    }

    // Exit 2: usage errors.
    for (const args of [
      ["import", "vault"],
      ["import", "vault", "--source", "   "],
      ["import", "vault", "--source", path.join(source, "missing-dir")],
      ["import", "vault", "--source", fileInsteadOfDir],
      ["import", "vault", "--source", source, "extra-arg"],
      ["import", "vault", "--source", source, "--unknown"],
      ["status", "--apply"],
    ]) {
      const res = await runCli(args, {});
      expect(res.code, args.join(" ")).toBe(2);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("--help");
    }

    // Exit 3: configuration errors on --apply.
    const targetRoot = await createTempDir("sb-import-codes-target-");
    const nonGitDir = path.join(targetRoot, "not-git");
    await mkdir(nonGitDir, { recursive: true });
    const validNotesDir = path.join(targetRoot, "notes");
    await initNotesRepo(validNotesDir);

    const configCases: [NodeJS.ProcessEnv, string][] = [
      [{}, "SB_DATA_DIR"],
      [{ SB_DATA_DIR: path.join(targetRoot, "data") }, "SB_NOTES_DIR"],
      [
        {
          SB_DATA_DIR: path.join(targetRoot, "data"),
          SB_NOTES_DIR: nonGitDir,
        },
        "Git working copy",
      ],
      [
        {
          SB_DATA_DIR: path.join(validNotesDir, "data"),
          SB_NOTES_DIR: validNotesDir,
        },
        "outside SB_NOTES_DIR",
      ],
    ];
    for (const [env, expected] of configCases) {
      const res = await runCli(
        ["import", "vault", "--source", source, "--apply"],
        env,
      );
      expect(res.code, expected).toBe(3);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain(expected);
    }

    // Exit 1: refusing to overwrite dirty notes repo.
    const dirtyNotes = path.join(targetRoot, "dirty-notes");
    await initNotesRepo(dirtyNotes);
    await writeFixture(dirtyNotes, "uncommitted.md", "dirty\n");
    const dirtyRes = await runCli(
      ["import", "vault", "--source", source, "--apply"],
      {
        SB_DATA_DIR: path.join(targetRoot, "data-dirty"),
        SB_NOTES_DIR: dirtyNotes,
      },
    );
    expect(dirtyRes.code).toBe(1);
    expect(dirtyRes.stderr).toContain("dirty notes checkout");

    // Exit 1: refusing to overwrite an active non-empty SQLite DB without manifest.
    const activeNotes = path.join(targetRoot, "active-notes");
    const activeData = path.join(targetRoot, "active-data");
    await initNotesRepo(activeNotes);
    await mkdir(activeData, { recursive: true });
    const db = openDatabase(path.join(activeData, "secondbrain.sqlite"));
    try {
      const now = Date.now();
      db.insert(tasks)
        .values({
          title: "Existing live task",
          bodyMd: "",
          createdAt: now,
          updatedAt: now,
        })
        .run();
      expect(
        db
          .select()
          .from(tasks)
          .where(eq(tasks.title, "Existing live task"))
          .all(),
      ).toHaveLength(1);
    } finally {
      db.$client.close();
    }
    const activeDbRes = await runCli(
      ["import", "vault", "--source", source, "--apply"],
      { SB_DATA_DIR: activeData, SB_NOTES_DIR: activeNotes },
    );
    expect(activeDbRes.code).toBe(1);
    expect(activeDbRes.stderr).toContain("active SQLite database");

    // Exit 1: refusing to overwrite an existing committed file in SB_NOTES_DIR.
    const collidingNotes = path.join(targetRoot, "colliding-notes");
    await initNotesRepo(collidingNotes);
    await writeFixture(collidingNotes, "note.md", "# Existing\n");
    git(collidingNotes, "add", "note.md");
    git(
      collidingNotes,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--no-gpg-sign",
      "-m",
      "Existing file",
    );
    const collidingRes = await runCli(
      ["import", "vault", "--source", source, "--apply"],
      {
        SB_DATA_DIR: path.join(targetRoot, "colliding-data"),
        SB_NOTES_DIR: collidingNotes,
      },
    );
    expect(collidingRes.code).toBe(1);
    expect(collidingRes.stderr).toContain("Refusing to overwrite");
  });
});
