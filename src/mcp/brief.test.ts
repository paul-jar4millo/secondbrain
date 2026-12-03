import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import type { Credential } from "../server/auth/credentials.js";
import type { Note, NotesView } from "../server/notes/index.js";
import { StatusRegistry } from "../server/status.js";
import { instructionsFor, loadModel, MODEL_COMPONENT } from "./brief.js";

const broken: Note = {
  path: "private.md",
  revision: "0".repeat(64),
  content: "---\ntype: decision\nstatus: active\n---\n",
};
const otherBroken: Note = { ...broken, path: "shared.md" };

function caller(visible: (path: string) => boolean): Credential {
  return {
    roleId: "agent",
    scopes: new Set(["notes:read"]),
    gitAuthor: { name: "Synthetic", email: "synthetic@example.invalid" },
    notesVisible: visible,
  };
}

function view(notes: Note[] | Error): NotesView {
  return {
    readAll: () =>
      notes instanceof Error ? Promise.reject(notes) : Promise.resolve(notes),
  } as NotesView;
}

const owner = caller(() => true);
const reader = caller((path) => path !== "private.md");

describe("instructionsFor", () => {
  it("sends nothing when notes are not configured", async () => {
    expect(
      await instructionsFor(owner, undefined, {} as FastifyBaseLogger),
    ).toBeUndefined();
  });
});

describe("loadModel status", () => {
  it("returns to the invalid-note report once a failed brief recovers", async () => {
    const registry = new StatusRegistry();
    await loadModel(view([broken]), owner, registry);
    await expect(
      loadModel(view(new Error("synthetic")), reader, registry),
    ).rejects.toThrow();
    expect(registry.getComponent(MODEL_COMPONENT)?.code).toBe("brief_failed");

    await loadModel(view([]), reader, registry);
    expect(registry.getComponent(MODEL_COMPONENT)).toMatchObject({
      state: "degraded",
      code: "invalid_model_note",
      message: expect.stringMatching(/^1 /),
    });
  });

  it("keeps the invalid-note count current as notes are fixed", async () => {
    const registry = new StatusRegistry();
    await loadModel(view([broken, otherBroken]), owner, registry);
    expect(registry.getComponent(MODEL_COMPONENT)?.message).toMatch(/^2 /);

    await loadModel(view([]), reader, registry);
    expect(registry.getComponent(MODEL_COMPONENT)?.message).toMatch(/^1 /);

    await loadModel(view([]), owner, registry);
    expect(registry.getComponent(MODEL_COMPONENT)?.state).toBe("ok");
  });
});
