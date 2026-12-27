#!/usr/bin/env node
// Notion migration UI check (AEK-415). Opens the two databases notion-migration.mjs built, the
// migrated one and the repaired legacy copy, in the AFFiNE web app. It starts at the signed-out base
// URL, signs in, opens each database page and reloads it. Then it compares what the table shows with
// the expected state in notion-migration-ids.json: the view name, the one title column and the row's
// linked title, the column order, the hidden columns, and the color of every option in each select
// and multi-select picker. One receipt per check; screenshots and a video go to OUT.
//
//   set -a; . /path/to/affine.env; set +a
//   AFFINE_MCP_ENTRY=dist/index.js RECEIPTS_DIR=/tmp/receipts node tests/contract/notion-migration.mjs
//   AFFINE_MCP_ENTRY=dist/index.js RECEIPTS_DIR=/tmp/receipts OUT=/tmp/ui node tests/contract/notion-migration-ui.mjs
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";
import { config, createRun } from "./harness.mjs";

const OUT = path.resolve(process.env.OUT || path.join(tmpdir(), "notion-migration-ui"));
const IDS = path.resolve(process.env.IDS || path.join(process.env.RECEIPTS_DIR ? path.resolve(process.env.RECEIPTS_DIR) : tmpdir(), "notion-migration-ids.json"));
const ids = JSON.parse(readFileSync(IDS, "utf8"));
mkdirSync(OUT, { recursive: true });

const run = createRun("notion-migration-ui");
const VIEWPORT = { width: 1600, height: 1000 };
const browser = await chromium.launch({ headless: true, channel: "chrome" });
const context = await browser.newContext({ viewport: VIEWPORT, recordVideo: { dir: path.join(OUT, "video"), size: VIEWPORT } });
const p = await context.newPage();
const shot = name => p.screenshot({ path: path.join(OUT, `${name}.png`) });
const slug = text => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const dbSelector = blockId => `affine-database[data-block-id="${blockId}"]`;
let signedIn = null;

// Reads the column heads, view tab and first row title as the page renders them. (Receipts redact
// any key named "headers", so the field is "heads".)
const readTable = blockId => p.evaluate(selector => {
  const strip = text => (text ?? "").replace(/[\u200b-\u200d\ufeff]/g, "").trim();
  const root = document.querySelector(selector);
  if (!root) return null;
  const heads = [...root.querySelectorAll("affine-database-header-column")].map(h => {
    const label = h.querySelector(".affine-database-column-text");
    return { id: h.dataset.columnId, name: strip(h.querySelector(".affine-database-column-text-content")?.textContent), type: [...(label?.classList ?? [])].find(c => c !== "affine-database-column-text") ?? null };
  });
  const titleCell = root.querySelector('data-view-header-area-text[data-testid="title"]');
  return {
    view: strip(root.querySelector("data-view-header-views .database-view-button.selected .name")?.textContent),
    heads,
    row_title: strip(titleCell?.textContent),
    row_reference: titleCell?.querySelector(".affine-reference-title") ? strip(titleCell.querySelector(".affine-reference-title").textContent) : null,
  };
}, dbSelector(blockId));

async function openDatabase(db) {
  await p.goto(`${config.baseUrl}/workspace/${ids.workspace_id}/${db.doc_id}`);
  await p.locator(`${dbSelector(db.block_id)} affine-database-header-column`).first().waitFor({ timeout: 60000 });
  await p.reload();
  await p.locator(`${dbSelector(db.block_id)} affine-database-header-column`).first().waitFor({ timeout: 60000 });
  await p.waitForTimeout(2000);
}

// Opens the option picker on the row's cell and returns each option's rendered color next to the
// color the AFFiNE tag variable for its expected tag resolves to in the same place.
async function optionColors(db, columnId, expected) {
  const cell = p.locator(`${dbSelector(db.block_id)} dv-table-view-cell-container[data-column-id="${columnId}"]`).first();
  await cell.scrollIntoViewIfNeeded();
  const rowChips = await cell.evaluate(node => [...node.querySelectorAll('[data-testid="tag-selected"]')].map(chip => ({ name: chip.textContent.trim(), color: getComputedStyle(chip).backgroundColor })));
  await cell.click();
  await p.keyboard.press("Enter");
  const popup = p.locator("affine-multi-tag-select").last();
  await popup.locator('[data-testid="tag-option-list"]').first().waitFor({ timeout: 10000 });
  const read = await popup.evaluate((node, tags) => {
    const probe = document.createElement("div");
    node.appendChild(probe);
    const resolve = tag => {
      probe.style.backgroundColor = "";
      probe.style.backgroundColor = `var(--affine-tag-${tag})`;
      return getComputedStyle(probe).backgroundColor;
    };
    const want = Object.fromEntries(tags.map(t => [t.name, { tag: t.tag, color: resolve(t.tag) }]));
    probe.remove();
    const shown = [...node.querySelectorAll('[data-testid="tag-option-list"] [data-testid="tag-name"]')]
      .map(n => ({ name: n.textContent.trim(), color: getComputedStyle(n.parentElement).backgroundColor, style: n.parentElement.getAttribute("style") }));
    return { want, shown };
  }, expected);
  return { ...read, rowChips };
}
const closePicker = async () => {
  await p.keyboard.press("Escape");
  await p.keyboard.press("Escape");
  await p.waitForTimeout(300);
};

await run.check("U00-sign-in", "the signed-out base URL loads, then the admin account signs in", async r => {
  await p.goto(config.baseUrl);
  await p.waitForLoadState("domcontentloaded");
  await p.waitForTimeout(3000);
  r.output("signed_out_url", p.url());
  await shot("00-base-signed-out");
  await p.goto(`${config.baseUrl}/sign-in`);
  await p.locator('input[type="email"], input[name="email"], input[placeholder*="email"]').first().fill(config.email);
  await p.locator('button:has-text("Continue with email"), button:has-text("Continue"), button[type="submit"]').first().click();
  await p.locator('input[type="password"], input[name="password"]').first().fill(config.password);
  await p.locator('button:has-text("Sign in"), button:has-text("Log in"), button[type="submit"]').first().click();
  await p.waitForURL(url => !url.toString().includes("/sign-in"), { timeout: 30000 });
  await p.waitForTimeout(2000);
  await shot("01-signed-in");
  signedIn = true;
});

for (const [index, db] of ids.databases.entries()) {
  const n = String(index + 2).padStart(2, "0");
  let table = null;
  await run.check(`U01-${db.label}-open`, `the ${db.label} database page opens and renders its table after a reload`, async r => {
    r.need(signedIn, "signed-in session");
    await openDatabase(db);
    table = await readTable(db.block_id);
    r.output("table", table);
    await shot(`${n}-${db.label}-table`);
    r.assert(table, `no affine-database block ${db.block_id} on the page`);
  });

  await run.check(`U02-${db.label}-view-name`, `the ${db.label} view tab reads "${db.view_name}"`, async r => {
    const t = r.need(table, "rendered table");
    r.output("view", t.view);
    r.assert(t.view === db.view_name, `view tab reads ${JSON.stringify(t.view)}, expected ${JSON.stringify(db.view_name)}`);
  });

  await run.check(`U03-${db.label}-title-column`, `the ${db.label} table has one title column, ${db.title_column}, first, and the row title is a link to its page`, async r => {
    const t = r.need(table, "rendered table");
    const titles = t.heads.filter(h => h.type === "title").map(h => h.name);
    r.output("title_columns", titles);
    r.output("row", { text: t.row_title, reference: t.row_reference });
    const problems = [
      !same(titles, [db.title_column]) && `title columns are ${JSON.stringify(titles)}`,
      t.heads[0]?.name !== db.title_column && `first column is ${JSON.stringify(t.heads[0]?.name)}`,
      t.row_reference !== db.row_title && `row title link reads ${JSON.stringify(t.row_reference)}, expected ${JSON.stringify(db.row_title)}`,
    ].filter(Boolean);
    r.assert(!problems.length, problems.join("; "));
  });

  await run.check(`U04-${db.label}-column-order`, `the ${db.label} table shows the visible columns in the expected order`, async r => {
    const t = r.need(table, "rendered table");
    const shown = t.heads.map(h => h.name), want = db.columns.filter(c => !db.hidden.includes(c));
    r.output("shown", shown);
    r.assert(same(shown, want), `columns read ${JSON.stringify(shown)}, expected ${JSON.stringify(want)}`);
  });

  await run.check(`U05-${db.label}-hidden`, `the ${db.label} table hides exactly ${JSON.stringify(db.hidden)}`, async r => {
    const t = r.need(table, "rendered table");
    const shown = t.heads.map(h => h.name);
    const hidden = db.columns.filter(c => !shown.includes(c));
    r.output("hidden", hidden);
    r.assert(same(hidden, db.hidden), `hidden columns are ${JSON.stringify(hidden)}, expected ${JSON.stringify(db.hidden)}`);
  });

  await run.check(`U06-${db.label}-option-colors`, `every option chip in the ${db.label} table shows its AFFiNE tag color`, async r => {
    const t = r.need(table, "rendered table");
    const problems = [], seen = {};
    for (const [property, options] of Object.entries(db.options)) {
      const column = t.heads.find(h => h.name === property);
      if (!column) { problems.push(`${property} is not shown`); continue; }
      try {
        const { want, shown, rowChips } = await optionColors(db, column.id, options);
        seen[property] = { want, shown, rowChips };
        await shot(`${n}-${db.label}-options-${slug(property)}`);
        if (!same(shown.map(o => o.name), options.map(o => o.name))) problems.push(`${property} lists ${JSON.stringify(shown.map(o => o.name))}`);
        for (const o of shown)
          if (want[o.name] && o.color !== want[o.name].color) problems.push(`${property}.${o.name} shows ${o.color} (${o.style}), expected --affine-tag-${want[o.name].tag} ${want[o.name].color}`);
        for (const chip of rowChips)
          if (want[chip.name] && chip.color !== want[chip.name].color) problems.push(`row chip ${property}.${chip.name} shows ${chip.color}`);
      } finally {
        await closePicker();
      }
    }
    r.output("options", seen);
    r.assert(!problems.length, `${problems.length} color problems: ${problems.slice(0, 6).join("; ")}`);
  });
}

await context.close();
const video = await p.video()?.path();
await browser.close();
console.log(`screenshots ${OUT}`);
console.log(`video ${video}`);
process.exit(await run.finish({ workspaceId: ids.workspace_id }));
