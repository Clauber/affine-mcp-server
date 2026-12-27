export type MarkdownListStyle = "bulleted" | "numbered" | "todo";

export type TextDeltaAttributes = {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  link?: string;
  latex?: string;
  [key: string]: unknown;
};

export type TextDelta = {
  insert: string;
  attributes?: TextDeltaAttributes;
};

export type MarkdownOperation =
  | {
      type: "heading";
      text: string;
      level: 1 | 2 | 3 | 4 | 5 | 6;
      deltas?: TextDelta[];
    }
  | {
      type: "paragraph";
      text: string;
      deltas?: TextDelta[];
    }
  | {
      type: "quote";
      text: string;
      deltas?: TextDelta[];
    }
  | {
      type: "callout";
      text: string;
      deltas?: TextDelta[];
    }
  | {
      type: "list";
      text: string;
      style: MarkdownListStyle;
      checked?: boolean;
      order?: number;
      deltas?: TextDelta[];
      children?: MarkdownOperation[];
    }
  | {
      type: "code";
      text: string;
      language?: string;
    }
  | {
      type: "divider";
    }
  | {
      type: "table";
      rows: number;
      columns: number;
      tableData: string[][];
      tableCellDeltas?: TextDelta[][][];
    }
  | {
      type: "bookmark";
      url: string;
      caption?: string;
    }
  | {
      type: "image";
      sourceId: string;
      caption?: string;
    }
  | {
      type: "latex";
      latex: string;
    };

export type MarkdownParseResult = {
  operations: MarkdownOperation[];
  warnings: string[];
  lossy: boolean;
  stats: {
    inputChars: number;
    blockCount: number;
    unsupportedCount: number;
  };
};

export type MarkdownRenderableBlock = {
  id: string;
  parentId: string | null;
  flavour: string | null;
  type: string | null;
  text: string | null;
  checked: boolean | null;
  /** The number a numbered list item shows, when it does not continue from the item before it. */
  order?: number | null;
  language: string | null;
  childIds: string[];
  url: string | null;
  sourceId: string | null;
  caption: string | null;
  /** File name of an affine:attachment block (prop:name). */
  name?: string | null;
  tableData: string[][] | null;
  latex?: string | null;
  /** Target doc of a linked-doc or synced-doc card, and that doc's title when known. */
  pageId?: string | null;
  pageTitle?: string | null;
  textDeltas?: TextDelta[] | null;
  tableCellDeltas?: TextDelta[][][] | null;
};

export type MarkdownRenderResult = {
  markdown: string;
  warnings: string[];
  lossy: boolean;
  stats: {
    blockCount: number;
    unsupportedCount: number;
    unsupportedInlineAttributeCount: number;
  };
};
