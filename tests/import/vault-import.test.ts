/** Tests offline legacy vault import with synthetic fixtures in temporary directories. */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { applyVaultImport } from "../../src/cli/import/apply.js";
import { legacyStableId } from "../../src/cli/import/parse.js";
import { scanLegacyVault } from "../../src/cli/import/scan.js";
import type { VaultImportReport } from "../../src/cli/import/types.js";
import { main } from "../../src/cli/main.js";
import * as database from "../../src/server/data/db.js";
import { openDatabase } from "../../src/server/data/db.js";
import { listProjects } from "../../src/server/data/projects.js";
import { projects } from "../../src/server/data/schema/projects.js";
import { tasks } from "../../src/server/data/schema/tasks.js";
import { listTasks } from "../../src/server/data/tasks.js";
import { NotesStore } from "../../src/server/notes/index.js";

vi.setConfig({ testTimeout: 25_000 });

const tempDirs: string[] = [];

vi.mock("node:fs/promises", { spy: true });
vi.mock("../../src/server/data/db.js", { spy: true });

afterEach(async () => {
  vi.resetAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir)
      await rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 8,
        retryDelay: 250,
      });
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

// One initialised repository, copied for each test instead of spawning git.
let notesTemplate: string;

beforeAll(async () => {
  notesTemplate = await mkdtemp(path.join(tmpdir(), "sb-import-template-"));
  git(notesTemplate, "init", "--initial-branch=main");
  git(notesTemplate, "config", "core.autocrlf", "false");
});

afterAll(async () => {
  await rm(notesTemplate, {
    recursive: true,
    force: true,
    maxRetries: 8,
    retryDelay: 250,
  });
});

async function initNotesRepo(notesDir: string): Promise<void> {
  await cp(notesTemplate, notesDir, { recursive: true });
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

  // 1. Exact note bytes: UTF-8 BOM + CRLF + unknown YAML comments + links to archived documents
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
  it("archives deleted notes while excluding tombstoned projects and tasks", async () => {
    const source = await createTempDir("sb-import-tombstones-");
    const target = await createTempDir("sb-import-tombstones-target-");
    const notesDir = path.join(target, "notes");
    await initNotesRepo(notesDir);
    const document = (kind: string) =>
      `---\nsecond_brain:\n  kind: ${kind}\n  deleted: true\n---\n# Original body\n`;
    for (const kind of ["note", "project", "task"]) {
      await writeFixture(source, `${kind}.md`, document(kind));
    }
    const plan = await scanLegacyVault(source);
    expect(plan.excluded.map((entry) => entry.path)).toEqual([
      "project.md",
      "task.md",
    ]);
    expect(plan.projects).toEqual([]);
    expect(plan.tasks).toEqual([]);
    expect(plan.filesToCopy.map((entry) => entry.path)).toEqual(["note.md"]);
    await applyVaultImport(plan, {
      notesDir,
      dataDir: path.join(target, "data"),
    });
    expect(git(notesDir, "ls-tree", "--name-only", "HEAD")).toBe("note.md");
    expect(gitBuffer(notesDir, "cat-file", "blob", "HEAD:note.md")).toEqual(
      Buffer.from(document("note")),
    );
  });

  it("keeps duplicate projects and tasks under legacy fallback IDs", async () => {
    const { source } = await buildComprehensiveVault();
    const target = await createTempDir("sb-import-duplicates-target-");
    const notesDir = path.join(target, "notes");
    const dataDir = path.join(target, "data");
    await initNotesRepo(notesDir);
    const plan = await scanLegacyVault(source);
    const duplicatePaths = [
      "01-Proyectos/Dup-B.md",
      "00-Inbox/Tareas/Dup-Task-B.md",
      "00-Inbox/Dup-Inline-B.md",
    ];
    expect(
      plan.warnings
        .filter((warning) => warning.code === "duplicate-id")
        .map((warning) => warning.path)
        .sort(),
    ).toEqual([...duplicatePaths].sort());
    expect(plan.projects.map((project) => project.title)).toContain(
      "Dup Project B",
    );
    await applyVaultImport(plan, { notesDir, dataDir });
    const db = openDatabase(path.join(dataDir, "secondbrain.sqlite"));
    try {
      const importedProjects = db.select().from(projects).all();
      const importedTasks = db.select().from(tasks).all();
      expect(
        importedProjects.find((project) => project.title === "Dup Project A")
          ?.legacyId,
      ).toBe(DUP_PROJECT_ID);
      expect(
        importedProjects.find((project) => project.title === "Dup Project B")
          ?.legacyId,
      ).toBe(legacyStableId("duplicate:01-Proyectos/Dup-B.md"));
      expect(
        importedTasks.find((task) => task.title === "Dup Task A")?.legacyId,
      ).toBe(DUP_TASK_ID);
      expect(
        importedTasks.find((task) => task.title === "Dup Task B")?.legacyId,
      ).toBe(legacyStableId("duplicate:00-Inbox/Tareas/Dup-Task-B.md"));
      expect(
        importedTasks.find((task) => task.title === "First inline dup")
          ?.legacyId,
      ).toBe(DUP_INLINE_ID);
      expect(
        importedTasks.find((task) => task.title === "Second inline dup")
          ?.legacyId,
      ).toBe(legacyStableId("duplicate-task:00-Inbox/Dup-Inline-B.md:2"));
    } finally {
      db.$client.close();
    }
  });

  it("archives valid and invalid standalone documents byte-for-byte", async () => {
    const source = await createTempDir("sb-import-archives-");
    const target = await createTempDir("sb-import-archives-target-");
    const notesDir = path.join(target, "notes");
    await initNotesRepo(notesDir);
    const documents = new Map([
      [
        "project.md",
        `\uFEFF---\r\ntype: project\r\ntags: [archive]\r\n---\r\n# Project\r\nSee [[task]].\r\n`,
      ],
      ["task.md", "---\ntype: task\nchecked: [one]\n---\n# Task\n"],
      [
        "invalid-project.md",
        `---\ntype: project\n---\n# ${"a".repeat(501)}\n- [ ] Retain inline task\n`,
      ],
      ["invalid-task.md", "---\ntype: task\n---\n# Cannot\0parse\n"],
    ]);
    for (const [file, content] of documents)
      await writeFixture(source, file, content);
    const plan = await scanLegacyVault(source);
    expect(plan.projects.map((project) => project.sourcePath)).toEqual([
      "project.md",
    ]);
    expect(plan.tasks.map((task) => task.title)).toEqual(
      expect.arrayContaining(["Task", "Retain inline task"]),
    );
    expect(plan.tasks).toHaveLength(2);
    expect(
      plan.warnings
        .filter((warning) => warning.code === "invalid-title")
        .map((warning) => warning.path),
    ).toEqual(["invalid-project.md", "invalid-task.md"]);
    expect(plan.excluded).toEqual([]);
    await applyVaultImport(plan, {
      notesDir,
      dataDir: path.join(target, "data"),
    });
    for (const [file, content] of documents) {
      expect(gitBuffer(notesDir, "cat-file", "blob", `HEAD:${file}`)).toEqual(
        Buffer.from(content),
      );
    }
  });

  it("excludes finance inputs and attachments while keeping ordinary Markdown", async () => {
    const source = await createTempDir("sb-import-finance-");
    const finance = "02-Areas/Finanzas";
    const ordinary = [
      "account.md",
      "overview.md",
      `${finance}/goals.md`,
    ] as const;
    await writeFixture(
      source,
      ordinary[0],
      "---\ntype: account\n---\n# Ordinary note\n",
    );
    await writeFixture(
      source,
      ordinary[1],
      "---\ntype: finanzas\nfinance: { topic: planning }\n---\n# Overview\n",
    );
    await writeFixture(
      source,
      ordinary[2],
      "---\ntype: finanzas\n---\n# Goals\n",
    );
    const inputs = [
      `${finance}/entry.md`,
      `${finance}/export.csv`,
      `${finance}/statement.pdf`,
    ] as const;
    await writeFixture(
      source,
      inputs[0],
      "---\ntype: cuenta\n---\n# Finance entry\n",
    );
    await writeFixture(source, inputs[1], "row,column\n");
    await writeFixture(source, inputs[2], Buffer.from([0, 255]));
    const plan = await scanLegacyVault(source);
    expect(plan.filesToCopy.map((file) => file.path)).toEqual(
      [...ordinary].sort(),
    );
    expect(
      plan.excluded
        .filter((entry) => entry.reason === "finance")
        .map((entry) => entry.path),
    ).toEqual(inputs);
  });

  it("identifies identical snapshot bytes across different filesystem timestamps", async () => {
    const first = await createTempDir("sb-import-snapshot-first-");
    const second = await createTempDir("sb-import-snapshot-second-");
    const content = "---\ntype: task\n---\n# Task\n";
    await writeFixture(first, "task.md", content);
    await writeFixture(second, "task.md", content);
    await utimes(path.join(second, "task.md"), new Date(1000), new Date(1000));
    expect((await scanLegacyVault(second)).snapshotDigest).toBe(
      (await scanLegacyVault(first)).snapshotDigest,
    );
    await writeFixture(second, "task.md", `${content}\n`);
    expect((await scanLegacyVault(second)).snapshotDigest).not.toBe(
      (await scanLegacyVault(first)).snapshotDigest,
    );
  });

  it("rejects occupied destinations even when their files and tables are unrelated", async () => {
    const source = await createTempDir("sb-import-fresh-source-");
    const target = await createTempDir("sb-import-fresh-target-");
    const notesDir = path.join(target, "notes");
    const dataDir = path.join(target, "data");
    await writeFixture(source, "note.md", "# Note\n");
    const plan = await scanLegacyVault(source);
    await initNotesRepo(notesDir);
    await mkdir(path.join(notesDir, "untracked-empty-directory"));
    await expect(applyVaultImport(plan, { notesDir, dataDir })).rejects.toThrow(
      "empty notes checkout",
    );
    await rm(path.join(notesDir, "untracked-empty-directory"), {
      recursive: true,
    });

    await mkdir(dataDir);
    const db = openDatabase(path.join(dataDir, "secondbrain.sqlite"));
    try {
      db.$client.exec(
        'CREATE TABLE "other data" (id INTEGER); INSERT INTO "other data" VALUES (1)',
      );
    } finally {
      db.$client.close();
    }
    await expect(applyVaultImport(plan, { notesDir, dataDir })).rejects.toThrow(
      "other data",
    );
    expect(git(notesDir, "status", "--porcelain")).toBe("");
  });

  it("refuses a destination that resolves inside the source through a directory link", async () => {
    const source = await createTempDir("vault-import-source-");
    const destination = await createTempDir("vault-import-destination-");
    const notes = path.join(destination, "notes");
    const alias = path.join(destination, "source-alias");
    await initNotesRepo(notes);
    await writeFixture(source, "note.md", "Synthetic note");
    await symlink(
      source,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );

    const plan = await scanLegacyVault(source);
    await expect(
      applyVaultImport(plan, {
        dataDir: path.join(alias, "data"),
        notesDir: notes,
      }),
    ).rejects.toThrow(/source copy separate/i);
    await expect(fs.stat(path.join(source, "data"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("refuses to reuse an import manifest with a different checkout or database", async () => {
    const source = await createTempDir("sb-import-destination-source-");
    const target = await createTempDir("sb-import-destination-target-");
    const notesDir = path.join(target, "notes");
    const dataDir = path.join(target, "data");
    const stateDir = path.join(target, "state");
    const otherNotesDir = path.join(target, "other-notes");
    await writeFixture(source, "note.md", "# Note\n");
    const plan = await scanLegacyVault(source);
    await initNotesRepo(notesDir);
    await initNotesRepo(otherNotesDir);
    await applyVaultImport(plan, { notesDir, dataDir, stateDir });
    await expect(
      applyVaultImport(plan, { notesDir: otherNotesDir, dataDir, stateDir }),
    ).rejects.toThrow("different destination");
    await expect(
      applyVaultImport(plan, {
        notesDir,
        dataDir: path.join(target, "other-data"),
        stateDir,
      }),
    ).rejects.toThrow("different destination");
  });

  it("refuses Git attributes that would change the committed bytes", async () => {
    const source = await createTempDir("sb-import-git-source-");
    const target = await createTempDir("sb-import-git-target-");
    const notesDir = path.join(target, "notes");
    const dataDir = path.join(target, "data");
    const bytes = Buffer.from("\uFEFF# Note\r\n");
    await writeFixture(source, "note.md", bytes);
    await initNotesRepo(notesDir);
    await writeFixture(notesDir, ".git/info/attributes", "*.md text eol=lf\n");
    const plan = await scanLegacyVault(source);
    await expect(applyVaultImport(plan, { notesDir, dataDir })).rejects.toThrow(
      'Git blob differs for "note.md"',
    );
    expect(() => git(notesDir, "rev-parse", "--verify", "HEAD")).toThrow();
    await rm(path.join(notesDir, ".git", "info", "attributes"));
    await applyVaultImport(plan, { notesDir, dataDir });
    expect(gitBuffer(notesDir, "cat-file", "blob", "HEAD:note.md")).toEqual(
      bytes,
    );
  });

  it("rehashes notes on retry even when the stale index entry is not racy", async () => {
    const source = await createTempDir("sb-import-stale-source-");
    const target = await createTempDir("sb-import-stale-target-");
    const notesDir = path.join(target, "notes");
    const dataDir = path.join(target, "data");
    const bytes = Buffer.from("# Note\r\n");
    await writeFixture(source, "note.md", bytes);
    await initNotesRepo(notesDir);
    const attributes = path.join(notesDir, ".git", "info", "attributes");
    await writeFixture(notesDir, ".git/info/attributes", "*.md text eol=lf\n");
    const plan = await scanLegacyVault(source);
    await expect(applyVaultImport(plan, { notesDir, dataDir })).rejects.toThrow(
      'Git blob differs for "note.md"',
    );
    // Make the index strictly newer than the file so Git trusts the stale stat data.
    const { mtime } = await fs.stat(path.join(notesDir, "note.md"));
    const later = new Date(mtime.getTime() + 60_000);
    await utimes(path.join(notesDir, ".git", "index"), later, later);
    await rm(attributes);
    await applyVaultImport(plan, { notesDir, dataDir });
    expect(gitBuffer(notesDir, "cat-file", "blob", "HEAD:note.md")).toEqual(
      bytes,
    );
  });

  it.skipIf(process.platform === "darwin")(
    "rejects Unicode aliases before applying",
    async () => {
      const source = await createTempDir("sb-import-normalization-");
      await writeFixture(source, "Caf\u00e9/one.md", "# One\n");
      await writeFixture(source, "Cafe\u0301/two.md", "# Two\n");
      await expect(scanLegacyVault(source)).rejects.toThrow(
        "Source paths collide",
      );
    },
  );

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
      notesToCopy: 19,
      attachmentsToCopy: 1,
      projectsToCreate: 5,
      tasksToCreate: 19,
      standaloneTasks: 5,
      inlineTasks: 14,
      excludedFinance: 4,
    });

    // Copied Markdown includes standalone projects and tasks at their original paths.
    const copiedPaths = report.filesToCopy.map((file) => file.path);
    expect(copiedPaths).toEqual([
      "00-Inbox/Bad-Inline-Json.md",
      "00-Inbox/Broken-Yaml.md",
      "00-Inbox/Dup-Inline-A.md",
      "00-Inbox/Dup-Inline-B.md",
      "00-Inbox/Duplicate-Keys.md",
      "00-Inbox/Tareas/Daily-Check.md",
      "00-Inbox/Tareas/Deploy.md",
      "00-Inbox/Tareas/Dup-Task-A.md",
      "00-Inbox/Tareas/Dup-Task-B.md",
      "00-Inbox/Tareas/Orphan-Task.md",
      "01-Proyectos/Alpha.md",
      "01-Proyectos/Beta.md",
      "01-Proyectos/Dup-A.md",
      "01-Proyectos/Dup-B.md",
      "02-Areas/Finanzas/General-Notes.md",
      "03-Recursos/Code-Fences.md",
      "03-Recursos/diagram.png",
      "04-Archivo/Legacy-Done.md",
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

    // Other exclusions cover hidden files, excluded roots, secrets, symlinks and tombstones.
    const exclusionReasons = new Set(
      report.excludedOther.map((entry) => entry.reason),
    );
    expect(exclusionReasons).toEqual(
      new Set(["hidden", "excluded-root", "secret", "symlink", "tombstone"]),
    );

    expect(report.projects.map((p) => p.title).sort()).toEqual([
      "Beta Heading Title",
      "Dup Project A",
      "Dup Project B",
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
    expect(taskTitles).toContain("Dup Task B");
    expect(taskTitles).toContain("Second inline dup");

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
        "invalid-date",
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
      filesCopied: 20,
      projectsCreated: 5,
      projectsExisting: 0,
      tasksCreated: 19,
      tasksExisting: 0,
    });

    // Exactly one commit authored by "import" with a clean working tree.
    expect(git(notesDir, "rev-list", "--count", "HEAD")).toBe("1");
    expect(git(notesDir, "log", "-1", "--format=%an")).toBe("import");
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
      "00-Inbox/Tareas/Daily-Check.md",
      "00-Inbox/Tareas/Deploy.md",
      "00-Inbox/Tareas/Dup-Task-A.md",
      "00-Inbox/Tareas/Dup-Task-B.md",
      "00-Inbox/Tareas/Orphan-Task.md",
      "01-Proyectos/Alpha.md",
      "01-Proyectos/Beta.md",
      "01-Proyectos/Dup-A.md",
      "01-Proyectos/Dup-B.md",
      "02-Areas/Finanzas/General-Notes.md",
      "03-Recursos/Code-Fences.md",
      "04-Archivo/Legacy-Done.md",
      "99-Meta/Templates/Project-Template.md",
      "Home.md",
    ]);

    // Verify SQLite projects and tasks through the existing data layer.
    const db = openDatabase(path.join(dataDir, "secondbrain.sqlite"));
    try {
      expect(db.$client.pragma("journal_mode", { simple: true })).toBe("wal");

      const allProjects = listProjects(db, { limit: 100 }).items;
      expect(allProjects).toHaveLength(5);
      const alpha = allProjects.find((p) => p.title === "Project Alpha");
      const beta = allProjects.find((p) => p.title === "Beta Heading Title");
      const archived = allProjects.find((p) => p.title === "Legacy-Done");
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
      expect(allTasks).toHaveLength(19);

      // Standalone task with monthly recurrence + anchor day + explicit projectId
      const deploy = allTasks.find((t) => t.title === "Ship release");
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
      const inherited = allTasks.find(
        (t) => t.title === "Inherited pending task",
      );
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
      projectsExisting: 5,
      tasksCreated: 0,
      tasksExisting: 19,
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

    const { writeFile: originalWriteFile } =
      await vi.importActual<typeof fs>("node:fs/promises");

    // Case A: crash after copying 1st file -> resume completes cleanly with 1 git commit and all DB rows.
    const rootA = await createTempDir("sb-import-crash-copy-");
    const dataA = path.join(rootA, "data");
    const notesA = path.join(rootA, "notes");
    await initNotesRepo(notesA);

    const stopCopy = vi
      .spyOn(fs, "writeFile")
      .mockImplementation(async (file, ...args) => {
        if (file === path.join(notesA, "notes", "one.md")) {
          throw new Error("simulated power loss mid-copy");
        }
        return originalWriteFile(file, ...args);
      });
    await expect(
      applyVaultImport(plan, { dataDir: dataA, notesDir: notesA }),
    ).rejects.toThrow("simulated power loss mid-copy");
    stopCopy.mockRestore();
    expect(
      JSON.parse(
        await readFile(path.join(dataA, "vault-import-manifest.json"), "utf8"),
      ),
    ).toEqual({
      snapshotDigest: plan.snapshotDigest,
      notesDir: notesA,
      databasePath: path.join(dataA, "secondbrain.sqlite"),
      completed: false,
    });

    const resumedA = await applyVaultImport(plan, {
      dataDir: dataA,
      notesDir: notesA,
    });
    expect(resumedA).toMatchObject({
      applied: true,
      resumed: true,
      alreadyCompleted: false,
      notesCommitted: true,
      filesCopied: 2,
      projectsCreated: 1,
      tasksCreated: 3,
    });
    expect(git(notesA, "rev-list", "--count", "HEAD")).toBe("1");

    // Case B: crash after notes commit (and even partial DB insert) -> resume creates 0 new commits and only missing DB rows.
    const rootB = await createTempDir("sb-import-crash-commit-");
    const dataB = path.join(rootB, "data");
    const notesB = path.join(rootB, "notes");
    await initNotesRepo(notesB);

    const stopDb = vi
      .spyOn(database, "openDatabase")
      .mockImplementationOnce(() => {
        throw new Error("simulated crash before db import");
      });
    await expect(
      applyVaultImport(plan, { dataDir: dataB, notesDir: notesB }),
    ).rejects.toThrow("simulated crash before db import");
    stopDb.mockRestore();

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

    const stopManifest = vi
      .spyOn(fs, "writeFile")
      .mockImplementation(async (file, content, options) => {
        if (
          typeof content === "string" &&
          content.includes('"completed": true')
        ) {
          throw new Error("simulated crash before final manifest");
        }
        return originalWriteFile(file, content, options);
      });
    await expect(
      applyVaultImport(plan, { dataDir: dataC, notesDir: notesC }),
    ).rejects.toThrow("simulated crash before final manifest");
    stopManifest.mockRestore();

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

    const stopChanged = vi
      .spyOn(database, "openDatabase")
      .mockImplementationOnce(() => {
        throw new Error("stop before DB import");
      });
    await expect(
      applyVaultImport(plan, { dataDir: dataD, notesDir: notesD }),
    ).rejects.toThrow("stop before DB import");
    stopChanged.mockRestore();

    await writeFixture(source, "notes/one.md", "# One mutated\n");
    const changedPlan = await scanLegacyVault(source);
    await expect(
      applyVaultImport(changedPlan, { dataDir: dataD, notesDir: notesD }),
    ).rejects.toThrow("Source snapshot changed");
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
      "00-Inbox/Tareas/Bad-Monthly.md",
      "bomb.md",
      "list-root.md",
    ]);
    expect(plan.tasks).toEqual([
      expect.objectContaining({
        title: "Fallback Monthly Title",
        recurrence: null,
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
    expect(res.code, res.stderr).toBe(0);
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
      expect(res.code, res.stderr).toBe(0);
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
