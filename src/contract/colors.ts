import { invalid } from "./errors.js";
// Notion option color -> AFFiNE 0.27.4 tag color. AFFiNE has no brown, so brown is stored as gray.
const affineTag: Record<string, string> = {
  default: "white",
  gray: "gray",
  brown: "gray",
  orange: "orange",
  yellow: "yellow",
  green: "green",
  blue: "blue",
  purple: "purple",
  pink: "pink",
  red: "red",
};
const tagVar = (tag: string) => `var(--affine-tag-${tag})`;
// Stored AFFiNE color -> the Notion name it reads back as. The first Notion name per tag wins, so gray beats brown.
const notionName: Record<string, string> = {};
for (const [notion, tag] of Object.entries(affineTag)) notionName[tagVar(tag)] ??= notion;
export const defaultOptionColor = tagVar(affineTag.default);
// The stored color for an input color. `fallback` names the AFFiNE color used for a Notion color AFFiNE cannot show.
export function affineOptionColor(color: unknown): { color: string; fallback?: string } {
  if (typeof color === "string" && /^var\(--affine-tag-[a-z]+\)$/.test(color)) return { color };
  const tag = typeof color === "string" && Object.hasOwn(affineTag, color) ? affineTag[color] : undefined;
  if (!tag)
    invalid(
      `Unknown option color ${JSON.stringify(color)}. Use a Notion color (${Object.keys(affineTag).join(", ")}) or var(--affine-tag-<name>).`,
    );
  return notionName[tagVar(tag)] === color ? { color: tagVar(tag) } : { color: tagVar(tag), fallback: tag };
}
// Read-back color: the Notion name of a stored AFFiNE tag color. Colors with no Notion name come back as stored.
export const notionOptionColor = (stored: unknown): string =>
  typeof stored === "string" ? (notionName[stored] ?? stored) : "default";
