// One printable line of at most `SERVER_NAME_MAX_CHARS` characters: the rule a
// person's own name for a joined server or Space is cleaned by. It is the same
// rule Polyth Link applies to the names it sends, kept here as a small local
// copy so this package does not depend on that package.

export const SERVER_NAME_MAX_CHARS = 80;

export function cleanServerName(value: unknown): string {
  const text = typeof value === "string" ? value : "";
  const words = text.split(/[\s\p{Cc}]+/u).filter(Boolean).join(" ");
  return Array.from(words).slice(0, SERVER_NAME_MAX_CHARS).join("").trimEnd();
}
