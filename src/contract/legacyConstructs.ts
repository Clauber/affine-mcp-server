import type { MarkdownSession } from "../affine/contractSession.js";
import { parseMarkdownToOperations } from "../markdown/parse.js";
import { htmlBlocksAsCode, parseContractMarkdown, type ContractBlock } from "./markdown.js";

/**
 * The legacy Markdown tools hand Markdown with contract syntax, a block tag, an image, a page mention or a native-block
 * token, to the contract writers, since the legacy importer can only write it as text. Returns the contract reader's
 * blocks, or the contract reader's refusal, for Markdown the two readers read differently. Null when they agree, as
 * they do on escaped tags, tag-like prose and raw HTML, and when the legacy reader already reports the Markdown lossy.
 */
export function contractRoute(markdown: string, session: Pick<MarkdownSession, "ref">): ContractBlock[] | Error | null {
  // Every such construct opens with < or ![, so other Markdown skips both parses.
  if (!/<|!\[/.test(markdown)) return null;
  const legacy = parseMarkdownToOperations(htmlBlocksAsCode(markdown));
  let blocks: ContractBlock[];
  try {
    blocks = parseContractMarkdown(markdown, session);
  } catch (error) {
    return legacy.lossy ? null : (error as Error);
  }
  return JSON.stringify(blocks) === JSON.stringify(legacy.operations) ? null : blocks;
}
