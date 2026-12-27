// Loss accounting for the legacy Markdown parser. Each handler records the markdown-it tokens its
// operations hold. Any token left unrecorded was lost, whatever shape it came in, so the parser
// never needs a list of the shapes it cannot keep.

type Token = { type: string; nesting: number; children?: Token[] | null };

/**
 * How the produced operations hold a token: "native" as its own AFFiNE structure (or under an
 * explicit warning the parser already gave), "text" only as literal text inside another block.
 */
export type Kept = Map<object, "native" | "text">;

const LABELS: Record<string, string> = {
  hr: "Horizontal rules",
  fence: "Code blocks",
  code_block: "Code blocks",
  math_block: "Display math blocks",
  heading_open: "Headings",
  paragraph_open: "Paragraphs",
  blockquote_open: "Blockquotes",
  bullet_list_open: "Lists",
  ordered_list_open: "Lists",
  list_item_open: "List items",
  table_open: "Tables",
  inline: "Text spans",
  image: "Images",
  link_open: "Links",
};

// The block a lost token sat in: its plural name and the text a flattened token joined.
const CONTAINERS: Record<string, [string, string]> = {
  blockquote_open: ["blockquotes", "quote text"],
  list_item_open: ["list items", "list item text"],
  th_open: ["tables", "table cell text"],
  td_open: ["tables", "table cell text"],
  heading_open: ["headings", "heading text"],
  paragraph_open: ["paragraphs", "paragraph text"],
};

type Loss = { token: Token; container?: Token; textKept: boolean };

function describe({ token, container, textKept }: Loss): string {
  if (token.type === "image" && textKept)
    return "Markdown images inside text, list items, quotes or tables were kept as Markdown text, not image blocks.";
  const label = LABELS[token.type] ?? `Markdown ${token.type.replace(/_open$/, "")} tokens`;
  const [where, text] = container ? CONTAINERS[container.type] : [undefined, "text"];
  return `${label}${where ? ` inside markdown ${where}` : ""} were ${textKept ? `flattened into ${text}` : "dropped"}.`;
}

/** One warning per outermost token the operations do not hold natively; its whole subtree is in it. */
export function unkeptTokenWarnings(tokens: Token[], kept: Kept): string[] {
  const warnings: string[] = [];
  const stack: { token: Token; loss?: Loss }[] = [];
  const innermost = (has: (frame: (typeof stack)[number]) => unknown) => [...stack].reverse().find(has);
  const container = () => innermost((frame) => CONTAINERS[frame.token.type])?.token;
  for (const token of tokens) {
    if (token.nesting < 0) {
      const loss = stack.pop()?.loss;
      if (loss) warnings.push(describe(loss));
      continue;
    }
    const outer = innermost((frame) => frame.loss)?.loss;
    let loss: Loss | undefined;
    if (outer) outer.textKept ||= kept.has(token);
    else if (kept.get(token) !== "native") loss = { token, container: container(), textKept: kept.get(token) === "text" };
    for (const child of token.children ?? []) {
      if (child.nesting < 0) continue;
      const enclosing = loss ?? outer;
      if (enclosing) enclosing.textKept ||= kept.has(child);
      else if (kept.get(child) !== "native")
        warnings.push(describe({ token: child, container: container(), textKept: kept.get(child) === "text" }));
    }
    if (token.nesting > 0) stack.push({ token, loss });
    else if (loss) warnings.push(describe(loss));
  }
  return warnings;
}
