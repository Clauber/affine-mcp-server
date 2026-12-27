#!/usr/bin/env node
// Contract regressions: one black-box check per data-loss or identity bug found by the AEK-412 branch
// audits (W06 and up), run against a fresh workspace. Each check reproduces the audit's case through
// the affine_* tools only. One JSON receipt per check.
//
//   set -a; . /path/to/affine.env; set +a
//   AFFINE_MCP_ENTRY=dist/index.js RECEIPTS_DIR=/tmp/receipts node tests/contract/contract-regressions.mjs
import { isDeepStrictEqual } from "node:util";
import { FILE_REF, SHAPES, collectAll, createRun, freshWorkspaceServer, pngBytes, postMultipart, writeValue } from "./harness.mjs";

const run = createRun("regressions");
const f = {}; // fixture ids
let workspaceId = null;

const title = text => ({ title: writeValue("title", text) });
const page = (text, markdown) => ({ properties: title(text), content_markdown: markdown });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function markdownOf(r, id) {
  return (await r.tool("affine_fetch", { id }, SHAPES.fetch_page, `fetch ${id}`)).markdown;
}
const taskIdOf = ref => (typeof ref === "string" ? ref : ref?.task_id ?? ref?.id);

await run.check("setup", "Fresh workspace, root page, a mention target page and an uploaded PNG", async r => {
  ({ server: run.server, workspaceId } = await freshWorkspaceServer(r, "regressions"));
  [f.root] = (await r.tool("affine_create_pages", { parent: { workspace_id: workspaceId }, pages: [page("Regressions Root", "Regression fixture root.\n")] }, SHAPES.create_pages)).pages;
  [f.createProbe] = (await r.tool("affine_create_pages", { parent: { page_id: f.root.id }, pages: [page("Create Probe", "Mention target.\n")] }, SHAPES.create_pages)).pages;
  const upload = await r.tool("affine_create_file_upload", { filename: "regressions.png", content_type: "image/png" }, SHAPES.create_file_upload);
  const posted = await postMultipart(upload, pngBytes(), "regressions.png", "image/png");
  r.assert(posted.status >= 200 && posted.status < 300, `multipart POST returned ${posted.status}`);
  f.pngRef = upload.suggested_markdown.match(FILE_REF)?.[0];
  r.assert(f.pngRef, `no file:// ref in ${upload.suggested_markdown}`);
});

// Patching text must not rebuild the page: blocks Markdown cannot express survive, and untouched block IDs stay the same.
await run.check("W06-patch-keeps-blocks", "update_content and insert_content_after keep non-Markdown blocks and existing block IDs", async r => {
  const target = r.need(f.createProbe, "page");
  const [pg] = (await r.tool("affine_create_pages", {
    parent: { page_id: f.root.id },
    pages: [page("Patch Keeps Blocks", "Hello world.\n\nSecond paragraph.\n")],
  }, SHAPES.create_pages)).pages;
  await r.tool("append_block", { docId: pg.id, type: "latex", latex: "E=mc^2" }, undefined, "legacy latex block");
  await r.tool("append_block", { docId: pg.id, type: "embed_linked_doc", pageId: target.id }, undefined, "legacy linked-doc card");
  const before = await collectAll(r, "affine_get_block_children", { block_id: pg.id });
  r.output("before", before.map(b => ({ id: b.id, type: b.type })));
  r.assert(before.length === 4, `expected 4 blocks before patching, got ${before.length}`);

  const patched = await r.tool("affine_update_page", {
    page_id: pg.id, command: "update_content", content_updates: [{ old_str: "Hello world.", new_str: "Howdy world." }],
  }, SHAPES.update_page, "update_content");
  r.assert(patched.warnings.length === 0, `update_content warnings ${JSON.stringify(patched.warnings)}`);
  const afterPatch = await collectAll(r, "affine_get_block_children", { block_id: pg.id });
  r.output("after_update_content", afterPatch.map(b => ({ id: b.id, type: b.type })));
  r.assert(JSON.stringify(afterPatch.map(b => [b.id, b.type])) === JSON.stringify(before.map(b => [b.id, b.type])),
    "update_content changed, dropped or reordered blocks");
  r.assert((await markdownOf(r, pg.id)).includes("Howdy world."), "replacement text is missing");

  await r.tool("affine_update_page", {
    page_id: pg.id, command: "insert_content_after", selection: "Second paragraph.", new_str: "\n\nInserted paragraph.",
  }, SHAPES.update_page, "insert_content_after");
  const afterInsert = await collectAll(r, "affine_get_block_children", { block_id: pg.id });
  r.output("after_insert_content_after", afterInsert.map(b => ({ id: b.id, type: b.type })));
  r.assert(afterInsert.length === 5, `expected 5 blocks after the insert, got ${afterInsert.length}`);
  r.assert(before.every(b => afterInsert.some(a => a.id === b.id && a.type === b.type)), "insert_content_after dropped or replaced an existing block");
  r.assert(afterInsert[2]?.content !== undefined && JSON.stringify(afterInsert[2]).includes("Inserted paragraph."),
    `the inserted paragraph is not right after "Second paragraph.": ${JSON.stringify(afterInsert.map(b => b.type))}`);
});


// ---------- regressions from the e10f8b1 branch audit ----------

async function waitTask(r, asyncTask) {
  const taskId = taskIdOf(asyncTask);
  let task;
  for (let i = 0; i < 60; i += 1) {
    task = await r.tool("affine_get_async_task", { task_id: taskId }, SHAPES.get_async_task);
    if (["succeeded", "failed"].includes(task.status)) return task;
    await sleep(Math.min(2000, Math.max(250, task.poll_after_seconds * 1000)));
  }
  return task;
}
const patch = (r, pageId, old_str, new_str) =>
  r.tool("affine_update_page", { page_id: pageId, command: "update_content", content_updates: [{ old_str, new_str }] }, SHAPES.update_page, `replace ${old_str}`);

await run.check("W07-block-level-edits", "update_content applies block-level and formatted edits and keeps untouched block IDs", async r => {
  const [pg] = (await r.tool("affine_create_pages", {
    parent: { page_id: f.root.id },
    pages: [page("Block Level Edits", "- [ ] task one\n\n# Title\n\nSee [Docs](https://example.com/docs) here.\n\n**Status: draft**\n\nAlpha line.\n")],
  }, SHAPES.create_pages)).pages;
  const before = await collectAll(r, "affine_get_block_children", { block_id: pg.id });
  for (const [from, to] of [
    ["- [ ] task one", "- [x] task one"],
    ["# Title", "## Title"],
    ["Docs", "Guides"],
    ["draft", "final"],
    ["Alpha line.", "Alpha line.\n\n- new item"],
  ]) {
    const out = await patch(r, pg.id, from, to);
    r.assert(out.warnings.length === 0, `"${from}" warnings ${JSON.stringify(out.warnings)}`);
  }
  const md = await markdownOf(r, pg.id);
  r.output("markdown", md);
  for (const expected of ["- [x] task one", "## Title", "[Guides](https://example.com/docs)", "**Status: final**", "\n- new item"])
    r.assert(md.includes(expected), `missing ${JSON.stringify(expected)} in:\n${md}`);
  r.assert(!md.includes("&#10;"), "a multi-block replacement was written as literal text");
  const after = await collectAll(r, "affine_get_block_children", { block_id: pg.id });
  r.output("ids", { before: before.map(b => b.id), after: after.map(b => b.id) });
  r.assert(after.length === before.length + 1, `expected ${before.length + 1} blocks, got ${after.length}`);
  r.assert(before.every((b, i) => after[i]?.id === b.id), "an edited or untouched block lost its ID");
});

await run.check("U01-same-name-uploads", "two uploads with the same filename keep their own bytes", async r => {
  const first = await r.tool("affine_create_attachment", { text_content: "FIRST client notes", filename: "notes.txt" }, SHAPES.create_attachment, "first notes.txt");
  const second = await r.tool("affine_create_attachment", { text_content: "SECOND unrelated", filename: "notes.txt" }, SHAPES.create_attachment, "second notes.txt");
  const refs = [first, second].map(x => x.suggested_markdown.match(FILE_REF)?.[0]);
  r.output("refs", refs);
  r.assert(refs[0] && refs[1] && refs[0] !== refs[1], `same-name uploads share a reference: ${JSON.stringify(refs)}`);
  const contentOf = payload => (typeof payload === "string" ? payload : payload.content ?? payload.text ?? payload.base64 ?? payload.data);
  const a = contentOf(await r.tool("affine_get_file_content", { file_ref: refs[0] }, null, "first content"));
  const b = contentOf(await r.tool("affine_get_file_content", { file_ref: refs[1] }, null, "second content"));
  r.assert(a === "FIRST client notes" && b === "SECOND unrelated", `contents ${JSON.stringify([a, b])}`);
});

await run.check("M01-move-keeps-user-mention", "moving a page out of a parent keeps the parent's user-written mention of it", async r => {
  const [child] = (await r.tool("affine_create_pages", { parent: { page_id: f.root.id }, pages: [page("Mentioned Child", "Child body.\n")] }, SHAPES.create_pages)).pages;
  const [parentPage] = (await r.tool("affine_create_pages", {
    parent: { page_id: f.root.id },
    pages: [page("Mention Parent", `Intro.\n\n<mention-page url="${child.url}">Mentioned Child</mention-page>\n`)],
  }, SHAPES.create_pages)).pages;
  await r.tool("affine_move_pages", { page_ids: [child.id], new_parent: { page_id: parentPage.id } }, SHAPES.move_pages, "move in");
  await r.tool("affine_move_pages", { page_ids: [child.id], new_parent: { page_id: f.root.id } }, SHAPES.move_pages, "move out");
  const md = await markdownOf(r, parentPage.id);
  r.output("parent_markdown", md);
  r.assert(md.includes(`<mention-page url="${child.url}">`), "the user-written mention paragraph was deleted by the move");
});

await run.check("D01-duplicate-with-trashed-row", "duplicate_page succeeds when a database on the page has a trashed row", async r => {
  const [host] = (await r.tool("affine_create_pages", { parent: { page_id: f.root.id }, pages: [page("Duplicate Host", "Host body.\n")] }, SHAPES.create_pages)).pages;
  const db = await r.tool("affine_create_database", {
    parent: { page_id: host.id }, title: "Dup Rows", is_inline: true, properties: { Name: { type: "title" } },
  }, SHAPES.create_database);
  const rows = (await r.tool("affine_create_pages", {
    parent: { data_source_id: db.data_source_id },
    pages: [{ properties: title("Kept row") }, { properties: title("Trashed row") }],
  }, SHAPES.create_pages)).pages;
  await r.tool("affine_delete_pages", { page_ids: [rows[1].id], user_confirmed: true }, SHAPES.trashed, "trash one row");
  const out = await r.tool("affine_duplicate_page", { page_id: host.id }, SHAPES.async_task_ref);
  const task = await waitTask(r, out.async_task);
  r.assert(task.status === "succeeded", `duplicate ended ${task.status}: ${JSON.stringify(task.error ?? null)}`);
  r.assert((await markdownOf(r, task.result.id)).includes("Host body."), "duplicate lost the body");
});

// ---------- regressions from the 7c47dbd branch audit ----------

const blockWith = (blocks, text) => blocks.find(b => JSON.stringify(b.content ?? b).includes(text));
const childrenOf = (r, id) => collectAll(r, "affine_get_block_children", { block_id: id });
const newPage = async (r, name, markdown) =>
  (await r.tool("affine_create_pages", { parent: { page_id: f.root.id }, pages: [page(name, markdown)] }, SHAPES.create_pages)).pages[0];

await run.check("W08-numbered-insert-keeps-ids", "inserting into a numbered list keeps every existing item's block ID on its own content", async r => {
  const pg = await newPage(r, "Numbered Insert", "1. alpha\n2. beta\n3. gamma\n");
  const before = await childrenOf(r, pg.id);
  await patch(r, pg.id, "1. alpha\n2. beta", "1. alpha\n2. inserted\n3. beta");
  const after = await childrenOf(r, pg.id);
  r.output("blocks", { before: before.map(b => b.id), after: after.map(b => [b.id, JSON.stringify(b.content).slice(0, 60)]) });
  r.assert(after.length === before.length + 1, `expected ${before.length + 1} items, got ${after.length}`);
  for (const text of ["alpha", "beta", "gamma"])
    r.assert(blockWith(after, text)?.id === blockWith(before, text)?.id, `"${text}" moved to another block ID`);
});

await run.check("W09-nested-edit-keeps-sibling-ids", "editing one nested child keeps every child's block ID", async r => {
  const pg = await newPage(r, "Nested Edit", "- parent\n  - child a\n  - child b\n  - child c\n");
  const parentBlock = r.need((await childrenOf(r, pg.id)).find(b => b.has_children), "nested list parent");
  const before = await childrenOf(r, parentBlock.id);
  await patch(r, pg.id, "child b", "child B");
  const after = await childrenOf(r, parentBlock.id);
  r.output("children", { before: before.map(b => b.id), after: after.map(b => b.id) });
  r.assert(JSON.stringify(after.map(b => b.id)) === JSON.stringify(before.map(b => b.id)), "a nested child got a new block ID");
  r.assert(blockWith(after, "child B"), "the edit did not apply");
});

await run.check("W10-notion-columns-editable", "a page written with Notion tab-indented columns stays editable, inside and outside the columns", async r => {
  const pg = await newPage(r, "Notion Columns",
    "Intro.\n\n<columns>\n\t<column>\n\t\tLeft text.\n\t</column>\n\t<column>\n\t\tRight text.\n\t</column>\n</columns>\n\nOutro.\n");
  for (const [from, to] of [["Outro.", "Outro edited."], ["Left text.", "Left edited."]]) {
    const out = await patch(r, pg.id, from, to);
    r.assert(out.warnings.length === 0, `"${from}" warnings ${JSON.stringify(out.warnings)}`);
  }
  const md = await markdownOf(r, pg.id);
  r.output("markdown", md);
  for (const text of ["Outro edited.", "Left edited.", "Right text.", "<columns>"]) r.assert(md.includes(text), `missing ${JSON.stringify(text)}`);
});

await run.check("W11-long-fence", "a four-backtick fence holding ``` does not swallow the blocks after it", async r => {
  const pg = await newPage(r, "Long Fence", '````md\n```js\nx\n```\n````\n\n<callout icon="💡" color="blue">After fence.</callout>\n');
  const types = (await childrenOf(r, pg.id)).map(b => b.type);
  r.output("types", types);
  r.assert(types.length === 2 && types[1] === "callout", `expected [code, callout], got ${JSON.stringify(types)}`);
  const md = await markdownOf(r, pg.id);
  r.assert(md.includes("```js") && md.includes('<callout icon="💡" color="blue">After fence.</callout>'), `markdown:\n${md}`);
});

await run.check("M02-move-keeps-edited-link-text", "moving a page out keeps user text that was edited into the parent's link block", async r => {
  const child = await newPage(r, "Linked Child", "Child body.\n");
  const parentPage = await newPage(r, "Link Parent", "Intro.\n");
  await r.tool("affine_move_pages", { page_ids: [child.id], new_parent: { page_id: parentPage.id } }, SHAPES.move_pages, "move in");
  const md = await markdownOf(r, parentPage.id);
  const line = r.need(md.split("\n").find(l => l.includes(child.id)), "generated link line in the parent");
  await patch(r, parentPage.id, line, `My own notes.\n\n${line} (owner: me)`);
  await r.tool("affine_move_pages", { page_ids: [child.id], new_parent: { page_id: f.root.id } }, SHAPES.move_pages, "move out");
  const after = await markdownOf(r, parentPage.id);
  r.output("parent_markdown", after);
  r.assert(after.includes("My own notes."), "the move deleted user-written text");
});

await run.check("W12-identical-opaque-blocks", "replace_content with the fetched Markdown keeps two identical non-Markdown blocks", async r => {
  const pg = await newPage(r, "Twin LaTeX", "Before.\n");
  for (let i = 0; i < 2; i += 1)
    await r.tool("append_block", { docId: pg.id, type: "latex", latex: "x^2" }, undefined, `legacy latex ${i + 1}`);
  const before = await childrenOf(r, pg.id);
  const md = await markdownOf(r, pg.id);
  await r.tool("affine_update_page", { page_id: pg.id, command: "replace_content", new_str: md }, SHAPES.update_page, "replace with fetched markdown");
  const after = await childrenOf(r, pg.id);
  r.output("blocks", { before: before.map(b => [b.id, b.type]), after: after.map(b => [b.id, b.type]) });
  r.assert(JSON.stringify(after.map(b => b.id)) === JSON.stringify(before.map(b => b.id)), "a block was dropped, added or given a new ID");
  r.assert((await markdownOf(r, pg.id)) === md, "the page Markdown changed");
});

// ---------- regressions from the b87c8e9 branch audit ----------

const idOf = (blocks, text) => blocks.find(b => JSON.stringify(b.content ?? b).includes(text))?.id;

await run.check("W13-insert-and-edit-keep-ids", "one call that inserts at the top and edits the bottom keeps every block ID on its own content", async r => {
  const pg = await newPage(r, "Insert And Edit", "Top\n\nAlpha\n\nBravo\n\nCharlie\n");
  const before = await childrenOf(r, pg.id);
  await r.tool("affine_update_page", {
    page_id: pg.id, command: "update_content",
    content_updates: [{ old_str: "Top", new_str: "Top\n\nNew para" }, { old_str: "Charlie", new_str: "Charlie edited" }],
  }, SHAPES.update_page, "insert and edit");
  const after = await childrenOf(r, pg.id);
  r.output("ids", { before: before.map(b => b.id), after: after.map(b => [b.id, JSON.stringify(b.content).slice(0, 40)]) });
  for (const text of ["Top", "Alpha", "Bravo"]) r.assert(idOf(after, text) === idOf(before, text), `"${text}" moved to another block ID`);
  r.assert(idOf(after, "Charlie edited") === idOf(before, "Charlie"), "the edited block lost its ID");
  r.assert(!before.some(b => b.id === idOf(after, "New para")), "the inserted paragraph took an existing block ID");
});

await run.check("W14-delete-duplicate-keeps-other", "deleting the first of two identical paragraphs keeps the second one's block ID", async r => {
  const pg = await newPage(r, "Duplicate Delete", "Intro.\n\nSame line.\n\nMiddle.\n\nSame line.\n\nEnd.\n");
  const before = await childrenOf(r, pg.id);
  await patch(r, pg.id, "Intro.\n\nSame line.", "Intro.");
  const after = await childrenOf(r, pg.id);
  r.output("ids", { before: before.map(b => b.id), after: after.map(b => b.id) });
  r.assert(after.length === before.length - 1, `expected ${before.length - 1} blocks, got ${after.length}`);
  r.assert(after.map(b => b.id).join() === [before[0], before[2], before[3], before[4]].map(b => b.id).join(),
    "the wrong paragraph was deleted or a block ID moved");
});

await run.check("W15-image-caption-underscore", "an image caption with an underscore round-trips and leaves the page editable", async r => {
  const ref = r.need(f.pngRef, "png upload");
  const pg = await newPage(r, "Caption Underscore", `![IMG_1234](${ref})\n\nCaption test.\n`);
  const out = await patch(r, pg.id, "Caption test.", "Caption edited.");
  r.assert(out.warnings.length === 0, `warnings ${JSON.stringify(out.warnings)}`);
  const md = await markdownOf(r, pg.id);
  r.output("markdown", md);
  r.assert(md.includes(`![IMG_1234](${ref})`) && md.includes("Caption edited."), `markdown:\n${md}`);
});

await run.check("W16-inline-tag-text", "text and inline code that look like block tags do not lock the page", async r => {
  const pg = await newPage(r, "Inline Tags", "Use `<details>` tags and write \\<callout> literally.\n\nOther.\n");
  const out = await patch(r, pg.id, "Other.", "Other edited.");
  r.assert(out.warnings.length === 0, `warnings ${JSON.stringify(out.warnings)}`);
  const md = await markdownOf(r, pg.id);
  r.output("markdown", md);
  r.assert(md.includes("`<details>`") && md.includes("Other edited."), `markdown:\n${md}`);
  r.assert((await childrenOf(r, pg.id)).length === 2, "the tag-like text became extra blocks");
});

// ---------- regressions from the f5ad10e branch audit ----------

await run.check("W17-large-replace-time", "replace_content rewriting 1,600 paragraphs finishes in under 10 s", async r => {
  const count = 1600;
  const pg = await newPage(r, "Large Replace", Array.from({ length: count }, (_, i) => `Para ${i}.`).join("\n\n") + "\n");
  const next = Array.from({ length: count }, (_, i) => `Item ${i}.`).join("\n\n") + "\n";
  const started = Date.now();
  await r.tool("affine_update_page", { page_id: pg.id, command: "replace_content", new_str: next }, SHAPES.update_page, "replace 1,600 paragraphs");
  const ms = Date.now() - started;
  r.output("replace_ms", ms);
  r.assert(ms < 10_000, `replace_content took ${ms} ms`);
  const md = await markdownOf(r, pg.id);
  r.assert(md.includes("Item 0.") && md.includes(`Item ${count - 1}.`) && !md.includes("Para 0."), "the replace did not apply");
});

await run.check("W18-delete-trailing-space-paragraph", "update_content can delete a paragraph that ends with a space", async r => {
  const pg = await newPage(r, "Trailing Space", "Keep.\n");
  await r.tool("append_block", { docId: pg.id, type: "paragraph", text: "Spaced line " }, undefined, "legacy paragraph with a trailing space");
  const before = await childrenOf(r, pg.id);
  const md = await markdownOf(r, pg.id);
  const line = r.need(md.split("\n").find(l => l.startsWith("Spaced line")), "spaced line in fetched Markdown");
  const out = await patch(r, pg.id, `Keep.\n\n${line}`, "Keep.");
  r.assert(out.warnings.length === 0, `warnings ${JSON.stringify(out.warnings)}`);
  const after = await childrenOf(r, pg.id);
  r.assert(after.length === before.length - 1 && after[0].id === before[0].id, "the spaced paragraph was not deleted cleanly");
});

// Deletion versus recreation (mapping doc): content that leaves the page is an intended deletion and proceeds;
// content that survives in a new block is a recreation, and losing its UI state needs the destructive flags.
await run.check("W19-formatted-delete-vs-recreate", "deleting an underlined paragraph proceeds; recreating it as code is refused without flags and warns with them", async r => {
  const underlined = async (name) => {
    const pg = await newPage(r, name, "Keep.\n");
    await r.tool("append_block", {
      docId: pg.id, type: "paragraph", text: [{ insert: "Underlined text", attributes: { underline: true } }],
    }, undefined, "legacy underlined paragraph");
    return pg;
  };
  const deleted = await underlined("Underlined Delete");
  await r.tool("affine_update_page", { page_id: deleted.id, command: "replace_content", new_str: "Keep.\n" }, SHAPES.update_page, "intended deletion without flags");
  const left = await childrenOf(r, deleted.id);
  r.assert(left.length === 1 && !JSON.stringify(left).includes("Underlined"), "the deleted paragraph remains");

  const moved = await underlined("Underlined Recreate");
  const before = await childrenOf(r, moved.id);
  const recreate = "Keep.\n\n```\nUnderlined text\n```\n";
  r.error(await r.call("affine_update_page", { page_id: moved.id, command: "replace_content", new_str: recreate }),
    "validation_error", "recreation that loses underline, without flags");
  r.assert((await childrenOf(r, moved.id)).map(b => b.id).join() === before.map(b => b.id).join(), "a refused write changed the page");
  const out = await r.tool("affine_update_page", {
    page_id: moved.id, command: "replace_content", new_str: recreate, allow_deleting_content: true, user_confirmed: true,
  }, SHAPES.update_page, "recreation with the destructive flags");
  r.output("warnings", out.warnings);
  r.assert(out.warnings.some(w => w.code === "native_state_dropped"), "recreation dropped underline without a native_state_dropped warning");
});

await run.check("W20-stray-backticks", "stray backticks in separate paragraphs do not swallow a callout between them", async r => {
  const pg = await newPage(r, "Stray Backticks", "Start.\n");
  await r.tool("affine_update_page", {
    page_id: pg.id, command: "replace_content",
    new_str: 'One ` tick.\n\n<callout icon="💡" color="blue">Note.</callout>\n\nTwo ` tick.\n',
  }, SHAPES.update_page, "replace with stray backticks");
  const types = (await childrenOf(r, pg.id)).map(b => b.type);
  r.output("types", types);
  r.assert(types.length === 3 && types[1] === "callout", `expected [paragraph, callout, paragraph], got ${JSON.stringify(types)}`);
});

// ---------- regressions from the 687cd1c branch audit ----------

await run.check("W21-delete-between-commented", "deleting a block between two edited ones keeps the commented neighbour and every other ID", async r => {
  const pg = await newPage(r, "Delete Between", "Alpha line.\n");
  await r.tool("append_block", { docId: pg.id, type: "paragraph", text: "Obsolete note." }, undefined, "legacy obsolete paragraph");
  await r.tool("append_block", {
    docId: pg.id, type: "paragraph", text: [{ insert: "Beta", attributes: { "comment-w21": true } }, { insert: " line." }],
  }, undefined, "legacy commented paragraph");
  const before = await childrenOf(r, pg.id);
  const md = await markdownOf(r, pg.id);
  r.output("markdown_before", md);
  const out = await patch(r, pg.id, "Alpha line.\n\nObsolete note.\n\nBeta line.", "Alpha line v2.\n\nBeta line v2.");
  r.assert(out.warnings.length === 0, `warnings ${JSON.stringify(out.warnings)}`);
  const after = await childrenOf(r, pg.id);
  r.output("ids", { before: before.map(b => b.id), after: after.map(b => b.id) });
  r.assert(after.length === 2, `expected 2 blocks, got ${after.length}`);
  r.assert(after[0].id === before[0].id && after[1].id === before[2].id, "Alpha or the commented Beta block lost its ID");
});

await run.check("W22-insert-top-rewrite-all", "adding a block on top while rewriting 130 paragraphs keeps every paragraph's ID on its own content", async r => {
  const count = 130;
  const pg = await newPage(r, "Shift Top", Array.from({ length: count }, (_, i) => `Topic ${i}.`).join("\n\n") + "\n");
  const before = await childrenOf(r, pg.id);
  const next = ["New top.", ...Array.from({ length: count }, (_, i) => `Topic ${i} v2.`)].join("\n\n") + "\n";
  await r.tool("affine_update_page", { page_id: pg.id, command: "replace_content", new_str: next }, SHAPES.update_page, "replace 130 paragraphs");
  const after = await childrenOf(r, pg.id);
  r.assert(after.length === count + 1, `expected ${count + 1} blocks, got ${after.length}`);
  const moved = before.filter((b, i) => idOf(after, `Topic ${i} v2.`) !== b.id).length;
  r.output("moved_ids", moved);
  r.assert(moved === 0, `${moved} paragraphs lost or swapped their block ID`);
});

await run.check("W23-large-page-one-edit", "a one-word edit on a 2,105-block page with dividers and a bookmark succeeds fast and keeps every ID", async r => {
  const rows = (from, to) => Array.from({ length: to - from }, (_, i) => `Row ${from + i}.`).join("\n\n");
  const pg = await newPage(r, "Large One Edit", `Client notes\n\n---\n\nIntro\n\n---\n\n${rows(0, 1050)}\n`);
  await r.tool("append_block", { docId: pg.id, type: "bookmark", url: "https://example.com/" }, undefined, "legacy bookmark in the middle");
  await r.tool("append_markdown", { docId: pg.id, markdown: rows(1050, 2100) }, undefined, "legacy append of the second half");
  const before = await childrenOf(r, pg.id);
  const started = Date.now();
  const out = await patch(r, pg.id, "Row 2098.", "Row 2098 edited.");
  const ms = Date.now() - started;
  r.output("edit_ms", ms);
  r.assert(out.warnings.length === 0, `warnings ${JSON.stringify(out.warnings)}`);
  r.assert(ms < 5_000, `one-word edit took ${ms} ms`);
  const after = await childrenOf(r, pg.id);
  r.assert(after.length === before.length && after.every((b, i) => b.id === before[i].id), "a block was added, dropped or given a new ID");
});

// ---------- regressions from the 2cdb5bc branch audit: native state is never lost silently ----------

const commented = (text, id) => [{ insert: text.split(" ")[0], attributes: { [`comment-${id}`]: true } }, { insert: text.slice(text.indexOf(" ")) }];

await run.check("W24-large-shift-keeps-comment", "100 new blocks on top of 200 rewritten ones never move a comment silently", async r => {
  const rows = (from, to) => Array.from({ length: to - from }, (_, i) => `Topic ${from + i} text.`).join("\n\n");
  const pg = await newPage(r, "Large Shift", `${rows(0, 10)}\n`);
  await r.tool("append_block", { docId: pg.id, type: "paragraph", text: commented("Topic 10 text.", "w24") }, undefined, "legacy commented Topic 10");
  await r.tool("append_markdown", { docId: pg.id, markdown: rows(11, 200) }, undefined, "legacy append Topic 11-199");
  const before = await childrenOf(r, pg.id);
  const commentedId = before[10].id;
  const next = [...Array.from({ length: 100 }, (_, i) => `New ${i} line.`), ...Array.from({ length: 200 }, (_, i) => `Topic ${i} text v2.`)].join("\n\n") + "\n";
  const result = await r.call("affine_update_page", { page_id: pg.id, command: "replace_content", new_str: next });
  const payload = result.payload;
  r.output("result", result.isError ? payload : { warnings: payload.warnings });
  if (result.isError) {
    r.assert(payload.code === "validation_error", `unexpected error ${JSON.stringify(payload)}`);
    r.assert((await childrenOf(r, pg.id)).length === before.length, "a refused write changed the page");
    return;
  }
  const after = await childrenOf(r, pg.id);
  const warned = (payload.warnings ?? []).some(w => w.code === "native_state_dropped");
  r.assert(idOf(after, "Topic 10 text v2.") === commentedId || warned, "the commented block's ID moved to other content with no error and no warning");
});

// Rewriting commented text deletes the commented characters: an intended deletion, which proceeds and warns.
await run.check("W25-rewrite-commented-short", "rewriting a commented short paragraph proceeds, keeps the block and warns native_state_dropped", async r => {
  const pg = await newPage(r, "Short Rewrite", "Keep.\n");
  await r.tool("append_block", { docId: pg.id, type: "paragraph", text: [{ insert: "TBD", attributes: { "comment-w25": true } }] }, undefined, "legacy commented TBD");
  const before = await childrenOf(r, pg.id);
  const out = await patch(r, pg.id, "TBD", "Done");
  r.output("warnings", out.warnings);
  r.assert(out.warnings.some(w => w.code === "native_state_dropped"), "the comment was dropped without a native_state_dropped warning");
  const after = await childrenOf(r, pg.id);
  r.assert(after.map(b => b.id).join() === before.map(b => b.id).join(), "the rewritten paragraph lost its block ID");
});

await run.check("W26-move-past-duplicates", "moving a paragraph past identical ones keeps the commented duplicate, refuses, or warns native_state_dropped", async r => {
  const pg = await newPage(r, "Move Past Duplicates", "Intro.\n\nMover.\n\nTBD.\n\nTBD.\n");
  await r.tool("append_block", { docId: pg.id, type: "paragraph", text: [{ insert: "TBD", attributes: { "comment-w26": true } }, { insert: "." }] }, undefined, "legacy commented TBD");
  await r.tool("append_block", { docId: pg.id, type: "paragraph", text: "End." }, undefined, "legacy end");
  const before = await childrenOf(r, pg.id);
  const commentedId = before[4].id;
  const result = await r.call("affine_update_page", {
    page_id: pg.id, command: "update_content",
    content_updates: [{ old_str: "Mover.\n\nTBD.\n\nTBD.\n\nTBD.", new_str: "TBD.\n\nTBD.\n\nTBD.\n\nMover." }],
  });
  const payload = result.payload;
  r.output("result", result.isError ? payload : { warnings: payload.warnings });
  if (result.isError) {
    r.assert(payload.code === "validation_error", `unexpected error ${JSON.stringify(payload)}`);
    return;
  }
  const after = await childrenOf(r, pg.id);
  const warned = (payload.warnings ?? []).some(w => w.code === "native_state_dropped");
  r.assert(after.some(b => b.id === commentedId) || warned, "the commented paragraph was deleted with no error and no native_state_dropped warning");
});

const flagged = { allow_deleting_content: true, user_confirmed: true };
const warnedNativeLoss = (payload) => (payload.warnings ?? []).some(w => w.code === "native_state_dropped");

await run.check("W27-large-shift-with-flags", "with the destructive flags, a large shift keeps the comment on its content or warns native_state_dropped", async r => {
  const rows = (from, to) => Array.from({ length: to - from }, (_, i) => `Topic ${from + i} text.`).join("\n\n");
  const pg = await newPage(r, "Large Shift Flags", `${rows(0, 10)}\n`);
  await r.tool("append_block", { docId: pg.id, type: "paragraph", text: commented("Topic 10 text.", "w27") }, undefined, "legacy commented Topic 10");
  await r.tool("append_markdown", { docId: pg.id, markdown: rows(11, 200) }, undefined, "legacy append Topic 11-199");
  const commentedId = (await childrenOf(r, pg.id))[10].id;
  const next = [...Array.from({ length: 100 }, (_, i) => `New ${i} line.`), ...Array.from({ length: 200 }, (_, i) => `Topic ${i} text v2.`)].join("\n\n") + "\n";
  const out = await r.tool("affine_update_page", { page_id: pg.id, command: "replace_content", new_str: next, ...flagged }, SHAPES.update_page, "replace with flags");
  const kept = idOf(await childrenOf(r, pg.id), "Topic 10 text v2.") === commentedId;
  r.output("outcome", { kept, warnings: out.warnings });
  r.assert(kept || warnedNativeLoss(out), "the comment moved or vanished with no native_state_dropped warning");
});

await run.check("W28-move-past-duplicates-with-flags", "with the destructive flags, moving past duplicates keeps the commented paragraph or warns native_state_dropped", async r => {
  const pg = await newPage(r, "Move Past Duplicates Flags", "Intro.\n\nMover.\n\nTBD.\n\nTBD.\n");
  await r.tool("append_block", { docId: pg.id, type: "paragraph", text: [{ insert: "TBD", attributes: { "comment-w28": true } }, { insert: "." }] }, undefined, "legacy commented TBD");
  await r.tool("append_block", { docId: pg.id, type: "paragraph", text: "End." }, undefined, "legacy end");
  const commentedId = (await childrenOf(r, pg.id))[4].id;
  const out = await r.tool("affine_update_page", {
    page_id: pg.id, command: "replace_content", new_str: "Intro.\n\nTBD.\n\nTBD.\n\nTBD.\n\nMover.\n\nEnd.\n", ...flagged,
  }, SHAPES.update_page, "replace with flags");
  const kept = (await childrenOf(r, pg.id)).some(b => b.id === commentedId);
  r.output("outcome", { kept, warnings: out.warnings });
  r.assert(kept || warnedNativeLoss(out), "the commented paragraph was deleted with no native_state_dropped warning");
});

// ---------- regressions from the 7a8a2ce branch audit ----------

await run.check("W29-delete-contract-made-blocks", "deleting code, image and columns blocks the contract created needs no destructive flags", async r => {
  const ref = r.need(f.pngRef, "png upload");
  const pg = await newPage(r, "Delete Contract Blocks",
    `Intro.\n\n\`\`\`js\nconst x = 1;\n\`\`\`\n\n![pic](${ref})\n\n<columns><column>\n\nLeft.\n\n</column><column>\n\nRight.\n\n</column></columns>\n\nEnd.\n`);
  const md = await markdownOf(r, pg.id);
  const fence = r.need(md.match(/```js[\s\S]*?```/)?.[0], "code fence in fetched Markdown");
  const out = await patch(r, pg.id, `Intro.\n\n${fence}`, "Intro.");
  r.assert(out.warnings.length === 0, `update_content warnings ${JSON.stringify(out.warnings)}`);
  await r.tool("affine_update_page", { page_id: pg.id, command: "replace_content", new_str: "Intro.\n\nEnd.\n" }, SHAPES.update_page, "replace without flags");
  const after = await markdownOf(r, pg.id);
  r.output("markdown_after", after);
  r.assert(after.trim() === "Intro.\n\nEnd.", `unexpected page after deletes:\n${after}`);
});

// ---------- regressions from the 972dabf branch audit: intended deletion warns, only exact recreation refuses ----------

const warnedDrop = (payload) => (payload.warnings ?? []).some(w => w.code === "native_state_dropped");

await run.check("W30-delete-commented-substring", "deleting a commented paragraph whose text appears inside another one proceeds with a warning", async r => {
  const pg = await newPage(r, "Delete Substring", "Approved by legal.\n");
  await r.tool("append_block", { docId: pg.id, type: "paragraph", text: [{ insert: "Approved", attributes: { "comment-w30": true } }] }, undefined, "legacy commented Approved");
  const out = await patch(r, pg.id, "Approved by legal.\n\nApproved", "Approved by legal.");
  r.output("warnings", out.warnings);
  r.assert(warnedDrop(out), "the commented paragraph was deleted without a native_state_dropped warning");
  r.assert((await childrenOf(r, pg.id)).length === 1, "the commented paragraph was not deleted");
});

await run.check("W31-delete-underlined-word", "deleting an underlined word inside a kept paragraph proceeds with a warning and keeps the block ID", async r => {
  const pg = await newPage(r, "Delete Underlined Word", "Keep.\n");
  await r.tool("append_block", {
    docId: pg.id, type: "paragraph", text: [{ insert: "Plain " }, { insert: "styled", attributes: { underline: true } }, { insert: " words." }],
  }, undefined, "legacy paragraph with an underlined word");
  const before = await childrenOf(r, pg.id);
  const out = await patch(r, pg.id, "Plain styled words.", "Plain words.");
  r.output("warnings", out.warnings);
  r.assert(warnedDrop(out), "the underline was dropped without a native_state_dropped warning");
  const after = await childrenOf(r, pg.id);
  r.assert(after.map(b => b.id).join() === before.map(b => b.id).join(), "the paragraph lost its block ID");
});

await run.check("W33-escaped-recreation", "moving underlined text with a Markdown escape into a code block is refused or warns, never silent", async r => {
  const pg = await newPage(r, "Escaped Recreation", "Keep.\n");
  await r.tool("append_block", {
    docId: pg.id, type: "paragraph", text: [{ insert: "SELECT * FROM users", attributes: { underline: true } }],
  }, undefined, "legacy underlined SQL paragraph");
  const result = await r.call("affine_update_page", { page_id: pg.id, command: "replace_content", new_str: "Keep.\n\n```\nSELECT * FROM users\n```\n" });
  r.output("result", result.isError ? result.payload : { warnings: result.payload.warnings });
  if (result.isError) {
    r.assert(result.payload.code === "validation_error", `unexpected error ${JSON.stringify(result.payload)}`);
    return;
  }
  r.assert(warnedDrop(result.payload), "the underline was dropped with no error and no native_state_dropped warning");
});

// ---------- regressions from the 5da2070 branch audit ----------

await run.check("W34-edit-around-card", "an edit whose range spans a linked-doc card keeps the card and writes no token text", async r => {
  const target = r.need(f.createProbe, "card target");
  const pg = await newPage(r, "Edit Around Card", "Intro\n");
  await r.tool("append_block", { docId: pg.id, type: "embed_linked_doc", pageId: target.id }, undefined, "legacy linked-doc card");
  await r.tool("append_block", { docId: pg.id, type: "paragraph", text: "Tail" }, undefined, "legacy tail");
  const before = await childrenOf(r, pg.id);
  const md = await markdownOf(r, pg.id);
  const start = md.indexOf("Intro"), end = md.indexOf("Tail") + "Tail".length;
  r.assert(start >= 0 && end > start, `unexpected Markdown:\n${md}`);
  const span = md.slice(start, end);
  const result = await r.call("affine_update_page", {
    page_id: pg.id, command: "update_content",
    content_updates: [{ old_str: span, new_str: span.replace("Intro", "Intro edited").replace(/Tail$/, "Tail edited") }],
  });
  r.output("result", result.isError ? result.payload : { warnings: result.payload.warnings });
  const after = await childrenOf(r, pg.id);
  r.output("types", after.map(b => b.type));
  r.assert(after.some(b => b.id === before[1].id && b.type === before[1].type), "the linked-doc card was removed or replaced");
  r.assert(!JSON.stringify(after).includes("unsupported"), "an internal token was written into the page as text");
});

await run.check("W35-bracketed-title-mention", "a mention of a page whose title has brackets fetches as mention-page", async r => {
  const [draft] = (await r.tool("affine_create_pages", { parent: { page_id: f.root.id }, pages: [page("[Draft] Q3 plan", "Draft body.\n")] }, SHAPES.create_pages)).pages;
  const pg = await newPage(r, "Mentions Draft", `See <mention-page url="${draft.url}">[Draft] Q3 plan</mention-page> now.\n`);
  const md = await markdownOf(r, pg.id);
  r.output("markdown", md);
  r.assert(md.includes(`<mention-page url="${draft.url}">`), "the mention did not render as mention-page");
});

await run.check("W36-remove-trashed-child-link", "removing the link to a trashed child page needs no destructive flags", async r => {
  const parentPage = await newPage(r, "Trashed Child Parent", "Intro.\n");
  const [child] = (await r.tool("affine_create_pages", { parent: { page_id: parentPage.id }, pages: [page("Soon Trashed", "Child body.\n")] }, SHAPES.create_pages)).pages;
  await r.tool("affine_delete_pages", { page_ids: [child.id], user_confirmed: true }, SHAPES.trashed, "trash the child");
  const md = await markdownOf(r, parentPage.id);
  const line = r.need(md.split("\n").find(l => l.includes(child.id)), "child link line in the parent");
  const out = await patch(r, parentPage.id, `Intro.\n\n${line}`, "Intro.");
  r.output("warnings", out.warnings);
  r.assert(!(await markdownOf(r, parentPage.id)).includes(child.id), "the trashed child's link is still on the page");
});

await run.check("W37-delete-image-add-divider", "deleting an uncaptioned image while adding a divider in one edit proceeds", async r => {
  const ref = r.need(f.pngRef, "png upload");
  const pg = await newPage(r, "Image To Divider", `![](${ref})\n\nAfter.\n`);
  const md = await markdownOf(r, pg.id);
  const image = r.need(md.split("\n").find(l => l.startsWith("![")), "image line");
  const out = await patch(r, pg.id, `${image}\n\nAfter.`, "---\n\nAfter.");
  r.output("warnings", out.warnings);
  const types = (await childrenOf(r, pg.id)).map(b => b.type);
  r.assert(!types.includes("image") && types.includes("divider"), `unexpected blocks ${JSON.stringify(types)}`);
});

// ---------- regressions from the 6129bfb branch audit ----------

await run.check("W38-pipe-title-mention-in-table", "a table-cell mention of a page titled with a pipe survives an unrelated edit", async r => {
  const [plan] = (await r.tool("affine_create_pages", { parent: { page_id: f.root.id }, pages: [page("Plan | Q3", "Plan body.\n")] }, SHAPES.create_pages)).pages;
  const pg = await newPage(r, "Pipe Title Table", "Intro\n");
  const mention = [{ insert: " ", attributes: { reference: { type: "LinkedPage", pageId: plan.id } } }];
  await r.tool("append_block", {
    docId: pg.id, type: "table", rows: 2, columns: 2, tableData: [["H1", "H2"], [" ", "b"]],
    tableCellDeltas: [[[{ insert: "H1" }], [{ insert: "H2" }]], [mention, [{ insert: "b" }]]],
  }, undefined, "legacy table with a UI-style mention");
  const out = await patch(r, pg.id, "Intro", "Intro2");
  r.output("warnings", out.warnings);
  const md = await markdownOf(r, pg.id);
  r.output("markdown", md);
  const row = r.need(md.split("\n").find(l => l.includes(plan.id)), "table row with the mention");
  r.assert(row.includes(`<mention-page url="${plan.url}">`), `the mention became text: ${row}`);
  r.assert(/\|\s*b\s*\|\s*$/.test(row), `the second cell was lost: ${row}`);
});

await run.check("W39-code-with-unsupported-comment", "a code block containing an HTML comment that starts with 'Unsupported' can be created and edited", async r => {
  const created = await r.call("affine_create_pages", {
    parent: { page_id: f.root.id },
    pages: [page("Code Comment", "```html\n<!-- Unsupported browsers: IE11 -->\n```\n\nTypo teh.\n")],
  });
  r.output("create", created.isError ? created.payload : "ok");
  r.assert(!created.isError, `create_pages refused: ${JSON.stringify(created.payload)}`);
  const pg = created.payload.pages[0];
  await patch(r, pg.id, "teh", "the");
  const md = await markdownOf(r, pg.id);
  r.output("markdown", md);
  r.assert(md.includes("<!-- Unsupported browsers: IE11 -->") && md.includes("Typo the."), "the code or the fix is missing");
});

await run.check("W40-summary-keeps-marker", "toggle summaries that start with a block marker keep it", async r => {
  for (const summary of ["1. Agenda", "# Notes", "- item", "> quoted"]) {
    const pg = await newPage(r, `Summary ${summary}`, `<details><summary>${summary}</summary>\n\nBody\n\n</details>\n`);
    const md = await markdownOf(r, pg.id);
    const stored = md.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.replace(/\\(.)/g, "$1");
    r.output(summary, md);
    r.assert(stored === summary, `summary ${JSON.stringify(summary)} fetched as ${JSON.stringify(stored)}`);
  }
});

await run.check("W41-numbered-start-ordinal", "a numbered list starting at 5 keeps its start through edits", async r => {
  const pg = await newPage(r, "Numbered Start", "5. five\n6. six\n\nTail.\n");
  const starts = async () => (await markdownOf(r, pg.id)).match(/^(\d+)\. /m)?.[1];
  r.assert((await starts()) === "5", `created list starts at ${await starts()}`);
  await patch(r, pg.id, "Tail.", "Tail edited.");
  r.assert((await starts()) === "5", `after an unrelated edit the list starts at ${await starts()}`);
  await patch(r, pg.id, "five", "FIVE");
  r.output("markdown", await markdownOf(r, pg.id));
  r.assert((await starts()) === "5", `after editing the first item the list starts at ${await starts()}`);
});

// ---------- regressions from the 55115cc branch audit: legacy Markdown never flattens silently ----------

const exported = async (r, docId) => (await r.tool("export_doc_markdown", { docId }, undefined, "legacy export")).markdown;

await run.check("W46-legacy-markdown-strict-and-list-heading", "legacy append_markdown strict refuses an image in a list item and writes nothing; a heading in a list item becomes its native child", async r => {
  const pg = await newPage(r, "Legacy Markdown", "Start.\n");
  const before = { blocks: await childrenOf(r, pg.id), markdown: await exported(r, pg.id) };
  const refused = await r.call("append_markdown", { docId: pg.id, markdown: "- ![x](https://example.com/x.png)", strict: true });
  r.output("strict_image", { isError: refused.isError, payload: refused.payload });
  r.assert(refused.isError, `strict append of an image in a list item succeeded: ${JSON.stringify(refused.payload).slice(0, 300)}`);
  const afterRefusal = { blocks: await childrenOf(r, pg.id), markdown: await exported(r, pg.id) };
  r.assert(JSON.stringify(afterRefusal) === JSON.stringify(before), `the refused write changed the page:\n${afterRefusal.markdown}`);

  const out = await r.tool("append_markdown", { docId: pg.id, markdown: "- P\n\n  ## H", strict: true }, undefined, "strict append of a heading in a list item");
  const item = r.need((await childrenOf(r, pg.id)).at(-1), "list item P");
  const kids = item.has_children ? await childrenOf(r, item.id) : [];
  const md = await exported(r, pg.id);
  r.output("heading_child", { lossy: out.lossy, item: { id: item.id, type: item.type }, children: kids.map(b => ({ type: b.type, content: b.content })), markdown: md });
  r.assert(out.lossy === false, `the heading append was lossy: ${JSON.stringify(out.warnings)}`);
  // AFFiNE stores a heading as a paragraph block of type h2.
  r.assert(kids.length === 1 && kids[0].content?.type === "h2" && kids[0].content?.text === "H", `list item P has children ${JSON.stringify(kids.map(b => b.content))}, expected one h2 H`);
  r.assert(/- P\n\n {2}## H/.test(md), `the heading is not nested under P:\n${md}`);
});

await run.check("W47-legacy-append-after-columns", "legacy append_markdown to a page that ends in a column group lands after the group, in fetch and in page order", async r => {
  const pg = await newPage(r, "Columns At The End", "Before\n\n<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>\n");
  await r.tool("append_markdown", { docId: pg.id, markdown: "Tail" }, undefined, "legacy append");
  const md = await markdownOf(r, pg.id);
  const order = await exported(r, pg.id);
  r.output("fetched", md);
  r.output("exported", order);
  r.assert(/<\/columns>\n\nTail$/.test(md.trim()), `Tail is not right after the column group in fetch:\n${md}`);
  r.assert(order.indexOf("Right") >= 0 && order.indexOf("Right") < order.indexOf("Tail"), `Tail sits before the columns in page order:\n${order}`);
});

// ---------- regressions from the 40f7b95 branch audit: every parsed token is kept or reported ----------

// One strict legacy append on a fresh page; returns the page, the result and the last top-level block's children.
async function strictAppend(r, name, markdown) {
  const pg = await newPage(r, name, "Start.\n");
  const out = await r.tool("append_markdown", { docId: pg.id, markdown, strict: true }, undefined, `strict append ${JSON.stringify(markdown)}`);
  const item = r.need((await childrenOf(r, pg.id)).at(-1), "appended block");
  const kids = item.has_children ? await childrenOf(r, item.id) : [];
  return { pg, out, item, kids, md: await exported(r, pg.id) };
}

await run.check("W48-legacy-strict-quote-rule-refused", "legacy append_markdown strict refuses a horizontal rule inside a quote, alone and inside a list item, names it, and writes nothing", async r => {
  for (const markdown of ["> Before\n>\n> ---\n>\n> After", "- Parent\n\n  > Before\n  >\n  > ---\n  >\n  > After"]) {
    const pg = await newPage(r, "Quote Rule", "Start.\n");
    const before = { blocks: await childrenOf(r, pg.id), markdown: await exported(r, pg.id) };
    const refused = await r.call("append_markdown", { docId: pg.id, markdown, strict: true });
    const after = { blocks: await childrenOf(r, pg.id), markdown: await exported(r, pg.id) };
    r.output(markdown, { isError: refused.isError, payload: refused.payload, after: after.markdown });
    r.assert(refused.isError, `strict append of ${JSON.stringify(markdown)} succeeded: ${JSON.stringify(refused.payload).slice(0, 300)}`);
    r.assert(/Horizontal rules inside markdown blockquotes/.test(JSON.stringify(refused.payload)), `the refusal does not name horizontal rules in blockquotes: ${JSON.stringify(refused.payload).slice(0, 300)}`);
    r.assert(JSON.stringify(after) === JSON.stringify(before), `the refused write changed the page:\n${after.markdown}`);
  }
});

await run.check("W49-legacy-strict-list-paragraph-and-rule", "legacy append_markdown strict keeps a list item's later paragraph and a horizontal rule as native children, lossy false", async r => {
  const para = await strictAppend(r, "List Paragraph", "- First\n\n  Second paragraph");
  r.output("paragraph", { lossy: para.out.lossy, warnings: para.out.warnings, children: para.kids.map(b => ({ type: b.type, content: b.content })), markdown: para.md });
  r.assert(para.out.lossy === false, `the later paragraph append was lossy: ${JSON.stringify(para.out.warnings)}`);
  r.assert(para.kids.length === 1 && para.kids[0].content?.text === "Second paragraph", `item First has children ${JSON.stringify(para.kids.map(b => b.content))}, expected one paragraph Second paragraph`);
  r.assert(/- First\n\n {2}Second paragraph/.test(para.md), `the paragraph is not nested under First:\n${para.md}`);

  const rule = await strictAppend(r, "List Rule", "- First\n\n  ---\n\n  After");
  r.output("rule", { lossy: rule.out.lossy, warnings: rule.out.warnings, children: rule.kids.map(b => ({ type: b.type, content: b.content })), markdown: rule.md });
  r.assert(rule.out.lossy === false, `the rule append was lossy: ${JSON.stringify(rule.out.warnings)}`);
  r.assert(rule.kids.length === 2 && /divider/.test(rule.kids[0].type) && rule.kids[1].content?.text === "After", `item First has children ${JSON.stringify(rule.kids.map(b => [b.type, b.content]))}, expected a divider then After`);
  r.assert(/- First\n\n {2}---\n\n {2}After/.test(rule.md), `the divider is not nested under First:\n${rule.md}`);
});

await run.check("W50-legacy-strict-formatted-and-double-links", "legacy append_markdown strict keeps a bold link label and two links on one line as links, lossy false", async r => {
  for (const [markdown, expected] of [
    ["[**Docs**](https://example.com/docs)", "[**Docs**](https://example.com/docs)"],
    ["[a](https://example.com/a) [b](https://example.com/b)", "[a](https://example.com/a) [b](https://example.com/b)"],
  ]) {
    const { out, item, md } = await strictAppend(r, "Links", markdown);
    r.output(markdown, { lossy: out.lossy, warnings: out.warnings, block: { type: item.type, content: item.content }, markdown: md });
    r.assert(out.lossy === false, `${markdown} was lossy: ${JSON.stringify(out.warnings)}`);
    r.assert(md.includes(expected), `export lost the bold or a link of ${markdown}:\n${md}`);
  }
});

// ---------- round 5: the content guard keeps every Markdown write or reports it ----------

// Runs every case and reports each failing one, so one failing case does not hide the others.
async function eachCase(r, cases, check) {
  const failed = [];
  for (const c of cases)
    try { await check(c); } catch (error) { failed.push(`${JSON.stringify(c)}: ${error.message}`); }
  r.assert(!failed.length, failed.join("\n"));
}

// A strict legacy append that must be refused: the refusal names the change and the page stays as it was.
async function strictRefused(r, name, markdown) {
  const pg = await newPage(r, name, "Start.\n");
  const before = { blocks: await childrenOf(r, pg.id), markdown: await exported(r, pg.id) };
  const refused = await r.call("append_markdown", { docId: pg.id, markdown, strict: true });
  const after = { blocks: await childrenOf(r, pg.id), markdown: await exported(r, pg.id) };
  r.output(markdown, { isError: refused.isError, payload: refused.payload, after: after.markdown });
  r.assert(refused.isError, `strict append succeeded: ${JSON.stringify(refused.payload).slice(0, 300)}`);
  r.assert(/would change content/.test(JSON.stringify(refused.payload)), `the refusal does not carry the content guard warning: ${JSON.stringify(refused.payload).slice(0, 300)}`);
  r.assert(JSON.stringify(after) === JSON.stringify(before), `the refused write changed the page:\n${after.markdown}`);
}

await run.check("W54-legacy-strict-multiline-link", "legacy append_markdown strict keeps a link label with a line break, soft, two-space or backslash, as one paragraph \"Alpha\\nBeta\" linked throughout, lossy false", async r => {
  await eachCase(r, ["[Alpha\nBeta](https://example.com/a)", "[Alpha  \nBeta](https://example.com/a)", "[Alpha\\\nBeta](https://example.com/a)"], async markdown => {
    const { out, item, md } = await strictAppend(r, "Multiline Link", markdown);
    r.output(markdown, { lossy: out.lossy, warnings: out.warnings, block: { type: item.type, content: item.content }, markdown: md });
    r.assert(out.lossy === false, `lossy: ${JSON.stringify(out.warnings)}`);
    r.assert(item.type === "paragraph" && item.content?.text === "Alpha\nBeta", `stored ${item.type} ${JSON.stringify(item.content?.text)}, expected paragraph "Alpha\\nBeta"`);
    r.assert(md.includes("[Alpha&#10;Beta](https://example.com/a)"), `export does not link all of Alpha, the break and Beta:\n${md}`);
  });
});

await run.check("W57-legacy-create-formatted-h1", "legacy create_doc_from_markdown strict with no title gives a linked, bold or code H1 a plain title and keeps the H1 in the body, lossy false; a plain H1 becomes the title and leaves the body", async r => {
  r.need(workspaceId, "workspace");
  await eachCase(r, [["# [Title link](https://example.com/a)", "Title link"], ["# **Bold**", "Bold"], ["# `code`", "code"], ["# Title", "Title"]], async ([heading, title]) => {
    const out = await r.tool("create_doc_from_markdown", { workspaceId, markdown: `${heading}\n\nBody text.`, strict: true }, undefined, `create ${heading}`);
    const blocks = await childrenOf(r, r.need(out.docId, "created doc"));
    const md = await exported(r, out.docId);
    const headings = blocks.filter(b => b.content?.type === "h1");
    r.output(heading, { title: out.title, lossy: out.lossy, warnings: out.warnings, blocks: blocks.map(b => ({ type: b.type, content: b.content })), markdown: md });
    r.assert(out.title === title, `title is ${JSON.stringify(out.title)}, expected ${JSON.stringify(title)}`);
    r.assert(out.lossy === false, `lossy: ${JSON.stringify(out.warnings)}`);
    if (heading === "# Title") r.assert(!headings.length, `the plain H1 stayed in the body: ${JSON.stringify(headings.map(b => b.content))}`);
    else {
      r.assert(headings.length === 1 && headings[0].content?.text === title, `the body has H1s ${JSON.stringify(headings.map(b => b.content?.text))}, expected one ${title}`);
      r.assert(md.includes(heading), `export lost the H1's formatting:\n${md}`);
    }
  });
});

await run.check("W58-legacy-strict-guard-refusals", "legacy append_markdown strict refuses a link title, an empty link label, an aligned table and a TIP alert with the content guard warning, and writes nothing", async r => {
  await eachCase(r, ['[a](https://example.com/a "t")', "[](https://example.com/a)", "| a | b |\n|:--|--:|\n| 1 | 2 |", "> [!TIP]\n> Keep it short."], markdown => strictRefused(r, "Strict Guard", markdown));
});

await run.check("W59-legacy-hard-break-stored-plain", "legacy append_markdown stores \"Before  \\nAfter\" as \"Before\\nAfter\"", async r => {
  const { out, item, md } = await strictAppend(r, "Hard Break", "Before  \nAfter");
  r.output("block", { lossy: out.lossy, warnings: out.warnings, block: { type: item.type, content: item.content }, markdown: md });
  r.assert(item.content?.text === "Before\nAfter", `stored ${JSON.stringify(item.content?.text)}, expected "Before\\nAfter"`);
});

await run.check("W60-summary-guard-refusals", "update_content refuses a toggle summary with a link title or an empty link label and leaves the page unchanged", async r => {
  await eachCase(r, ['[a](https://example.com/a "t")', "[](https://example.com/a)"], async summary => {
    const pg = await newPage(r, "Summary Guard", "Start.\n");
    const before = await markdownOf(r, pg.id);
    const res = await r.call("affine_update_page", { page_id: pg.id, command: "update_content", content_updates: [{ old_str: "Start.", new_str: `Start.\n\n<details><summary>${summary}</summary>\n\nBody\n\n</details>` }] });
    const after = await markdownOf(r, pg.id);
    r.output(summary, { isError: res.isError, payload: res.payload, after });
    r.assert(res.isError, `the summary was written:\n${after}`);
    r.assert(/would change content/.test(JSON.stringify(res.payload)), `the refusal does not carry the content guard warning: ${JSON.stringify(res.payload).slice(0, 300)}`);
    r.assert(after === before, `the refused edit changed the page:\n${after}`);
  });
});

await run.check("W61-legacy-bold-page-reference", "legacy append_markdown strict stores **[T](LinkedPage:id)** and [**T**](LinkedPage:id) as a bold page reference that exports as **[id](LinkedPage:id)**", async r => {
  const id = r.need(f.createProbe?.id, "mention target page");
  await eachCase(r, [`**[T](LinkedPage:${id})**`, `[**T**](LinkedPage:${id})`], async markdown => {
    const { out, item, md } = await strictAppend(r, "Bold Reference", markdown);
    r.output(markdown, { lossy: out.lossy, warnings: out.warnings, block: { type: item.type, content: item.content }, markdown: md });
    r.assert(out.lossy === false, `lossy: ${JSON.stringify(out.warnings)}`);
    r.assert(md.includes(`**[${id}](LinkedPage:${id})**`), `export is not the bold reference **[${id}](LinkedPage:${id})**:\n${md}`);
  });
});

// ---------- round 6: list starts and partial marks in page-reference labels ----------

await run.check("W65-legacy-list-start", "legacy append_markdown keeps an ordered list's start: \"42. Alpha\\n43. Beta\" is lossy false, exports a list starting at 42 and fetches as 42 and 43; \"0. Zero\" keeps 0; \"- Parent\\n\\n  5. child\" round-trips", async r => {
  await eachCase(r, ["42. Alpha\n43. Beta", "0. Zero", "- Parent\n\n  5. child"], async markdown => {
    const pg = await newPage(r, "List Start", "Start.\n");
    const out = await r.tool("append_markdown", { docId: pg.id, markdown }, undefined, `append ${JSON.stringify(markdown)}`);
    const md = await exported(r, pg.id), fetched = await markdownOf(r, pg.id);
    r.output(markdown, { lossy: out.lossy, warnings: out.warnings, exported: md, fetched });
    r.assert(out.lossy === false, `lossy: ${JSON.stringify(out.warnings)}`);
    if (markdown.startsWith("42.")) {
      // CommonMark numbers the items after the first from the list's start, whatever their markers.
      r.assert(/^42\. Alpha\n\d+\. Beta$/m.test(md), `export does not start the list at 42:\n${md}`);
      r.assert(/^42\. Alpha\n43\. Beta$/m.test(fetched), `fetch does not show 42 and 43:\n${fetched}`);
    } else r.assert(md.includes(markdown), `export does not keep ${JSON.stringify(markdown)}:\n${md}`);
  });
});

await run.check("W66-legacy-strict-partial-reference-mark", "legacy append_markdown strict refuses [**Alpha** Beta](LinkedPage:id) with the page unchanged and accepts [**Alpha Beta**](LinkedPage:id)", async r => {
  const id = r.need(f.createProbe?.id, "mention target page");
  await strictRefused(r, "Partial Reference Mark", `[**Alpha** Beta](LinkedPage:${id})`);
  const { out, md } = await strictAppend(r, "Whole Reference Mark", `[**Alpha Beta**](LinkedPage:${id})`);
  r.output("whole", { lossy: out.lossy, warnings: out.warnings, markdown: md });
  r.assert(out.lossy === false, `lossy: ${JSON.stringify(out.warnings)}`);
  r.assert(md.includes(`**[${id}](LinkedPage:${id})**`), `export is not the bold reference to ${id}:\n${md}`);
});

await run.check("W67-table-header-deltas-and-rejected-linkedpage", "append_block keeps explicit unbolded and bold tableCellDeltas header marks verbatim, auto-bolds plain tableData headers, and a rejected LinkedPage update_table_cell preserves the whole tableCellDeltas matrix with the target pageId intact", async r => {
  const targetId = r.need(f.createProbe?.id, "mention target page");
  const pg = await newPage(r, "Table Header Deltas", "Intro\n");
  const referenceAttributes = { reference: { type: "LinkedPage", pageId: targetId } };
  const appendedRef = [{ insert: " ", attributes: referenceAttributes }, { insert: " appended" }];
  const updatedRef = [{ insert: " ", attributes: referenceAttributes }, { insert: " updated" }];

  const unbolded = await r.tool("append_block", {
    docId: pg.id,
    type: "table",
    rows: 2,
    columns: 1,
    tableData: [["Reference"], ["fallback"]],
    tableCellDeltas: [[[{ insert: "Reference" }]], [appendedRef]],
  }, undefined, "append table with explicit unbolded header delta");
  const bold = await r.tool("append_block", {
    docId: pg.id,
    type: "table",
    rows: 2,
    columns: 1,
    tableData: [["Bold Header"], ["Body"]],
    tableCellDeltas: [[[{ insert: "Bold Header", attributes: { bold: true } }]], [[{ insert: "Body" }]]],
  }, undefined, "append table with explicit bold header delta");
  const plain = await r.tool("append_block", {
    docId: pg.id,
    type: "table",
    rows: 2,
    columns: 1,
    tableData: [["Plain Header"], ["Body"]],
  }, undefined, "append table with plain tableData header");

  await r.tool("update_table_cell", {
    docId: pg.id,
    blockId: unbolded.blockId,
    row: 1,
    column: 0,
    text: updatedRef,
  }, undefined, "update row 1 LinkedPage cell");

  const readTable = async (blockId, label) => {
    const saved = await r.tool("read_doc", { docId: pg.id, blockIds: [blockId] }, undefined, label);
    return saved.blocks.find(block => block.id === blockId)?.tableCellDeltas;
  };

  const beforeRejected = await readTable(unbolded.blockId, "read unbolded table before rejected update");
  const boldDeltas = await readTable(bold.blockId, "read bold table");
  const plainDeltas = await readTable(plain.blockId, "read plain tableData table");

  const rejected = await r.call("update_table_cell", {
    docId: pg.id,
    blockId: unbolded.blockId,
    row: 1,
    column: 0,
    text: [{ insert: "Component register", attributes: referenceAttributes }],
  });
  const afterRejected = await readTable(unbolded.blockId, "read unbolded table after rejected update");

  r.output("tables", { beforeRejected, afterRejected, boldDeltas, plainDeltas, rejected: { isError: rejected.isError, payload: rejected.payload } });
  const expectedUnbolded = [[[{ insert: "Reference" }]], [updatedRef]];
  r.assert(isDeepStrictEqual(beforeRejected, expectedUnbolded), `explicit unbolded header table mismatch: ${JSON.stringify(beforeRejected)}`);
  r.assert(beforeRejected?.[1]?.[0]?.[0]?.attributes?.reference?.pageId === targetId, `pre-rejection LinkedPage pageId mismatch: ${JSON.stringify(beforeRejected)}`);
  r.assert(isDeepStrictEqual(boldDeltas, [[[{ insert: "Bold Header", attributes: { bold: true } }]], [[{ insert: "Body" }]]]), `explicit bold header mismatch: ${JSON.stringify(boldDeltas)}`);
  r.assert(isDeepStrictEqual(plainDeltas, [[[{ insert: "Plain Header", attributes: { bold: true } }]], [[{ insert: "Body" }]]]), `plain tableData header mismatch: ${JSON.stringify(plainDeltas)}`);
  r.assert(rejected.isError && /native reference sentinel/.test(JSON.stringify(rejected.payload)), `invalid LinkedPage cell update was not rejected: ${JSON.stringify(rejected.payload)}`);
  r.assert(isDeepStrictEqual(afterRejected, beforeRejected), `rejected LinkedPage update_table_cell mutated table: ${JSON.stringify(afterRejected)}`);
  r.assert(afterRejected?.[1]?.[0]?.[0]?.attributes?.reference?.pageId === targetId, `post-rejection LinkedPage pageId mismatch: ${JSON.stringify(afterRejected)}`);
});

await run.check("W68-linked-row-reference-title-update", "AEK-427: writing a linked row's own LinkedPage reference delta back in cells.Title succeeds through update_database_row and update_database_rows without altering the reference or linked doc title, while empty titles and mismatched LinkedPage references are refused with nothing written", async r => {
  const host = await newPage(r, "AEK-427 Linked Row Host", "Host page.\n");
  const target = await r.tool("create_doc", { title: "AEK-427 Target Title", content: "" }, undefined, "create linked target doc");
  const otherTarget = await r.tool("create_doc", { title: "AEK-427 Other Target", content: "" }, undefined, "create alternate target doc");
  const db = await r.tool("compose_database_from_intent", {
    docId: host.id,
    intent: "table",
    title: "AEK-427 DB",
    columns: [{ name: "Notes", type: "rich-text" }],
  }, undefined, "create database for linked-row title checks");

  const linkedTitleDelta = [{ insert: " ", attributes: { reference: { type: "LinkedPage", pageId: target.docId } } }];
  const mismatchedTitleDelta = [{ insert: " ", attributes: { reference: { type: "LinkedPage", pageId: otherTarget.docId } } }];
  const added = await r.tool("add_database_row", {
    docId: host.id,
    databaseBlockId: db.databaseBlockId,
    cells: { Title: linkedTitleDelta, Notes: "initial" },
  }, undefined, "add linked row");

  const readState = async label => {
    const cellsRes = await r.tool("read_database_cells", {
      docId: host.id,
      databaseBlockId: db.databaseBlockId,
      rowBlockIds: [added.rowBlockId],
    }, undefined, `read row (${label})`);
    const targetDoc = await r.tool("read_doc", { docId: target.docId }, undefined, `read target doc (${label})`);
    return { row: cellsRes.rows[0], targetTitle: targetDoc.title };
  };

  const singleRes = await r.call("update_database_row", {
    docId: host.id,
    databaseBlockId: db.databaseBlockId,
    rowBlockId: added.rowBlockId,
    cells: { Title: linkedTitleDelta, Notes: "single-updated" },
  });
  const afterSingle = await readState("after single update");

  const batchRes = await r.call("update_database_rows", {
    docId: host.id,
    databaseBlockId: db.databaseBlockId,
    rows: [{ rowBlockId: added.rowBlockId, cells: { Title: linkedTitleDelta, Notes: "batch-updated" } }],
  });
  const afterBatch = await readState("after batch update");

  const emptyRes = await r.call("update_database_row", {
    docId: host.id,
    databaseBlockId: db.databaseBlockId,
    rowBlockId: added.rowBlockId,
    cells: { Title: "", Notes: "should-not-write-empty" },
  });
  const spacesRes = await r.call("update_database_row", {
    docId: host.id,
    databaseBlockId: db.databaseBlockId,
    rowBlockId: added.rowBlockId,
    cells: { Title: "   ", Notes: "should-not-write-spaces" },
  });
  const mismatchedRes = await r.call("update_database_row", {
    docId: host.id,
    databaseBlockId: db.databaseBlockId,
    rowBlockId: added.rowBlockId,
    cells: { Title: mismatchedTitleDelta, Notes: "should-not-relink" },
  });
  const afterRejected = await readState("after rejected updates");

  r.output("aek427", {
    targetDocId: target.docId,
    single: { isError: singleRes.isError, payload: singleRes.payload, afterSingle },
    batch: { isError: batchRes.isError, payload: batchRes.payload, afterBatch },
    rejected: {
      empty: { isError: emptyRes.isError, payload: emptyRes.payload },
      spaces: { isError: spacesRes.isError, payload: spacesRes.payload },
      mismatched: { isError: mismatchedRes.isError, payload: mismatchedRes.payload },
      afterRejected,
    },
  });

  r.assert(!singleRes.isError, `update_database_row rejected own LinkedPage title delta: ${JSON.stringify(singleRes.payload)}`);
  r.assert(afterSingle.row?.linkedDocId === target.docId, `linkedDocId changed after single update: ${JSON.stringify(afterSingle.row)}`);
  r.assert(isDeepStrictEqual(afterSingle.row?.titleDeltas, linkedTitleDelta), `titleDeltas changed after single update: ${JSON.stringify(afterSingle.row?.titleDeltas)}`);
  r.assert(afterSingle.row?.cells?.Notes?.value === "single-updated", `Notes not updated on single update: ${JSON.stringify(afterSingle.row?.cells)}`);
  r.assert(afterSingle.targetTitle === "AEK-427 Target Title", `linked doc title changed after single update: ${JSON.stringify(afterSingle.targetTitle)}`);

  r.assert(!batchRes.isError, `update_database_rows rejected own LinkedPage title delta: ${JSON.stringify(batchRes.payload)}`);
  r.assert(afterBatch.row?.linkedDocId === target.docId, `linkedDocId changed after batch update: ${JSON.stringify(afterBatch.row)}`);
  r.assert(isDeepStrictEqual(afterBatch.row?.titleDeltas, linkedTitleDelta), `titleDeltas changed after batch update: ${JSON.stringify(afterBatch.row?.titleDeltas)}`);
  r.assert(afterBatch.row?.cells?.Notes?.value === "batch-updated", `Notes not updated on batch update: ${JSON.stringify(afterBatch.row?.cells)}`);
  r.assert(afterBatch.targetTitle === "AEK-427 Target Title", `linked doc title changed after batch update: ${JSON.stringify(afterBatch.targetTitle)}`);

  r.assert(emptyRes.isError && /cannot be empty; nothing was written/.test(JSON.stringify(emptyRes.payload)), `empty title was not refused: ${JSON.stringify(emptyRes.payload)}`);
  r.assert(spacesRes.isError && /cannot be empty; nothing was written/.test(JSON.stringify(spacesRes.payload)), `whitespace title was not refused: ${JSON.stringify(spacesRes.payload)}`);
  r.assert(mismatchedRes.isError && /pass linkedDocId to relink/.test(JSON.stringify(mismatchedRes.payload)), `mismatched LinkedPage title was not refused: ${JSON.stringify(mismatchedRes.payload)}`);
  r.assert(afterRejected.row?.linkedDocId === target.docId, `linkedDocId mutated by rejected updates: ${JSON.stringify(afterRejected.row)}`);
  r.assert(isDeepStrictEqual(afterRejected.row?.titleDeltas, linkedTitleDelta), `titleDeltas mutated by rejected updates: ${JSON.stringify(afterRejected.row?.titleDeltas)}`);
  r.assert(afterRejected.row?.cells?.Notes?.value === "batch-updated", `rejected updates mutated Notes: ${JSON.stringify(afterRejected.row?.cells)}`);
  r.assert(afterRejected.targetTitle === "AEK-427 Target Title", `rejected updates mutated target doc title: ${JSON.stringify(afterRejected.targetTitle)}`);
});

process.exit(await run.finish({ workspaceId }));
