import type { MarkdownSession } from "../affine/contractSession.js";
import { parseMarkdownToOperations } from "../markdown/parse.js";
import { blobSourceIdToUrl } from "../urlSafety.js";
import { htmlBlocksAsCode, parseContractMarkdown, type ContractBlock } from "./markdown.js";

/**
 * The legacy Markdown tools hand Markdown with contract syntax, a block tag, an image, a page mention or a native-block
 * token, to the contract writers, since the legacy importer can only write it as text. Returns the contract reader's
 * blocks, or the contract reader's refusal, for Markdown the two readers read differently. Null when they agree, as
 * they do on escaped tags, tag-like prose and raw HTML, and when the legacy reader already reports the Markdown lossy.
 */
export function contractRoute(
  markdown: string,
  session: Pick<MarkdownSession, "ref">,
  options?: Parameters<typeof parseMarkdownToOperations>[1],
): ContractBlock[] | Error | null {
  // Every such construct opens with < or ![, so other Markdown skips both parses.
  if (!/<|!\[/.test(markdown)) return null;
  const legacy = parseMarkdownToOperations(htmlBlocksAsCode(markdown), options);
  let blocks: ContractBlock[];
  try {
    blocks = parseContractMarkdown(markdown, session);
  } catch (error) {
    return legacy.lossy ? null : (error as Error);
  }
  // Legacy Markdown handles affine://blob/ images natively (including canvas sizing on surface)
  // and keeps relative/unsupported image URLs as lossy plain text, whereas contract mediaProps
  // only accepts file:// and http(s)://.
  const normalize = (items: unknown[]) => JSON.stringify(items, (_key, value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (record.type === "image" && typeof record.source === "string") {
        if (record.source.startsWith("affine://blob/")) {
          return { type: "affine-blob-image", url: record.source, caption: record.caption || undefined };
        }
        if (!/^(file|https?):\/\//.test(record.source)) {
          const text = `![${String(record.caption ?? "")}](${record.source})`;
          return { type: "paragraph", text, deltas: [{ insert: text }] };
        }
      }
      if (record.type === "image" && typeof record.sourceId === "string") {
        return { type: "affine-blob-image", url: blobSourceIdToUrl(record.sourceId), caption: record.caption || undefined };
      }
      if (record.type === "bookmark" && typeof record.url === "string" && record.url.startsWith("affine://blob/")) {
        return { type: "affine-blob-image", url: record.url, caption: record.caption || undefined };
      }
    }
    return value;
  });
  return normalize(blocks) === normalize(legacy.operations) ? null : blocks;
}
