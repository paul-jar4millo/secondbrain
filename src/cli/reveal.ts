/**
 * Makes a proposal's hidden content visible for `sb inbox` (threat model
 * T19): an agent could hide instructions in characters a terminal does not
 * draw or in markup a rendered note does not show.
 */

/** Control, format (zero-width, BOM) and bidi characters, except \n and \t. */
const invisible = /[\p{Cc}\p{Cf}\p{Bidi_Control}]/gu;
const htmlComment = /<!--[\s\S]*?(?:-->|$)/g;
const htmlTag = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g;
const linkDefinition = /^ {0,3}\[[^\]]+\]:\s*\S+/gm;

const codePoint = (character: string) =>
  `<U+${character.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}>`;

/** Shows each invisible character as `<U+XXXX>`, keeping newlines and tabs. */
export function reveal(text: string): string {
  return text
    .replaceAll("\r\n", "\n")
    .replace(invisible, (character) =>
      character === "\n" || character === "\t"
        ? character
        : codePoint(character),
    );
}

/**
 * Shows a path or another one-line value on one line: line breaks, tabs and
 * runs of spaces become visible, so it cannot fake more lines of the inbox.
 */
export function revealLine(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}\p{Bidi_Control}]|[^\S ]/gu, codePoint)
    .replace(/ {2,}/g, ({ length }) => `<${length} spaces>`);
}

/** Warnings about content that a rendered view, or the terminal, would hide. */
export function hiddenContent(markdown: string): string[] {
  const count = (pattern: RegExp) => markdown.match(pattern)?.length ?? 0;
  const warnings: string[] = [];
  const characters = [...markdown.replaceAll("\r\n", "\n")].filter(
    (character) =>
      character !== "\n" &&
      character !== "\t" &&
      /^[\p{Cc}\p{Cf}\p{Bidi_Control}]$/u.test(character),
  ).length;
  if (characters > 0) {
    warnings.push(
      `${characters} invisible or direction-changing character(s), shown as <U+XXXX>`,
    );
  }
  const comments = count(htmlComment);
  if (comments > 0) {
    warnings.push(
      `${comments} HTML comment(s), hidden when the note is rendered`,
    );
  }
  const tags = count(htmlTag);
  if (tags > 0) {
    warnings.push(`${tags} HTML tag(s), which can hide or restyle text`);
  }
  const definitions = count(linkDefinition);
  if (definitions > 0) {
    warnings.push(
      `${definitions} link reference definition(s), hidden when the note is rendered`,
    );
  }
  return warnings;
}
