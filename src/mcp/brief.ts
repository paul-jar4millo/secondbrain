import type { FastifyBaseLogger } from "fastify";
import type { Credential } from "../server/auth/credentials.js";
import { type Model, modelFrom, renderBrief } from "../server/model/brief.js";
import type { NotesView, ScopedNotes } from "../server/notes/index.js";
import type { StatusRegistry } from "../server/status.js";

export const MODEL_COMPONENT = "model";
/** About 400 tokens: the brief every session receives at connect time. */
export const INSTRUCTIONS_BRIEF_CHARS = 1600;
/** About 800 tokens: what brief_get returns. */
export const BRIEF_GET_CHARS = 3200;

const BRIEF_KEY = "brief";
const NOTE_KEY = "note:";

export const USAGE =
  "SecondBrain holds a model of the user you are working with: the decisions they made and the principles they follow. Prefer choices consistent with it, and say when you deviate from it. Call brief_get for more of the model, filtered by tags or a query, and read a note with notes_read to see the reasons behind it. The brief is only a summary: when a task touches the user's life, work, projects or past decisions, look in their notes with notes_search before you answer, without waiting to be asked.";

/**
 * Reads the model through the caller's view and reports its health. Invalid
 * notes are tracked per path: only a caller that can see a path may clear
 * it, so tokens with different views cannot make `/status` flap. `/status`
 * gets a count, never the paths (threat model T6).
 */
export async function loadModel(
  view: NotesView,
  credential: Credential,
  registry?: StatusRegistry,
): Promise<Model> {
  let model: Model;
  try {
    model = modelFrom(await view.readAll());
  } catch (error) {
    registry?.reportFailure(
      MODEL_COMPONENT,
      "brief_failed",
      BRIEF_KEY,
      "Could not read the model for the session brief; see logs",
    );
    throw error;
  }
  if (!registry) return model;
  registry.reportSuccess(MODEL_COMPONENT, BRIEF_KEY);
  const invalid = new Set(model.invalidPaths);
  for (const key of registry.failingKeys(MODEL_COMPONENT)) {
    const path = key.slice(NOTE_KEY.length);
    if (
      key.startsWith(NOTE_KEY) &&
      credential.notesVisible(path) &&
      !invalid.has(path)
    ) {
      registry.reportSuccess(MODEL_COMPONENT, key);
    }
  }
  for (const path of invalid) {
    registry.reportFailure(
      MODEL_COMPONENT,
      "invalid_model_note",
      NOTE_KEY + path,
    );
  }
  // Derive the report from the keys still failing, so its code and count
  // never go stale whichever caller cleared what.
  const remaining = registry
    .failingKeys(MODEL_COMPONENT)
    .filter((key) => key.startsWith(NOTE_KEY)).length;
  if (remaining > 0) {
    registry.report(MODEL_COMPONENT, {
      state: "degraded",
      code: "invalid_model_note",
      message: `${remaining} decision or principle note(s) have invalid front matter and are left out of the brief; sb brief lists them`,
    });
  }
  return model;
}

/**
 * The MCP `initialize` instructions for one credential: fixed usage text and
 * a short brief (ADR-0014). Never throws, so a broken brief cannot block a
 * session; a credential that may not read notes gets no instructions.
 */
export async function instructionsFor(
  credential: Credential,
  notes: ScopedNotes | undefined,
  logger: FastifyBaseLogger,
  registry?: StatusRegistry,
  /** Called only when a brief was built and is about to be sent. */
  onBrief?: () => void,
): Promise<string | undefined> {
  if (!credential.scopes.has("notes:read")) return undefined;
  // Without notes there is nothing to read; do not point agents at tools
  // that would fail.
  if (!notes) return undefined;
  try {
    const model = await loadModel(
      notes.view(credential.notesVisible),
      credential,
      registry,
    );
    const brief = renderBrief(model, { maxChars: INSTRUCTIONS_BRIEF_CHARS });
    onBrief?.();
    return `${USAGE}\n\nThe user's model:\n\n${brief.markdown}`;
  } catch (error) {
    logger.error(
      { errorType: error instanceof Error ? error.name : "unknown" },
      "Could not build the session brief",
    );
    return USAGE;
  }
}
