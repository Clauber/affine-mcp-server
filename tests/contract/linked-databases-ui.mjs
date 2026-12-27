#!/usr/bin/env node
// AEK-416 Playwright browser verification on AFFiNE 0.27.5.
// Starts at signed-out base URL, signs in, opens the mirrored real Client Brain hubs built by linked-databases.mjs,
// verifies:
//   - KU01: Exact Notion placement on BOTH mirrored hubs (callout, headings, linked-doc cards, inline DBs, trailing blocks) after reload
//   - KU02: Real 18-column Persona Library Default view column order, repaired relation order in Persona Two's cell, and click navigation to Evidence X
//   - KU03: Real 21-column VibeGate Creative Reference Library Default view column order, row-page media, and Attachment column thumbnail
//   - KU04: Real 19-column Creative Briefs 3 views (Default view, In Progress [hide_empty:true + manual Brief Status order], Completed [4-way OR via is_one_of]),
//           exact Creative hub DOM order, visible columns, manual groups, and matching rows before and after reload
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";
import { config, createRun } from "./harness.mjs";

const OUT = path.resolve(process.env.OUT || path.join(tmpdir(), "linked-databases-ui"));
const IDS = path.resolve(
  process.env.IDS ||
    path.join(process.env.RECEIPTS_DIR ? path.resolve(process.env.RECEIPTS_DIR) : tmpdir(), "linked-databases-ids.json"),
);
const ids = JSON.parse(readFileSync(IDS, "utf8"));
mkdirSync(OUT, { recursive: true });

const run = createRun("linked-databases-ui");
const VIEWPORT = { width: 1600, height: 1000 };
const browser = await chromium.launch({ headless: true, channel: "chrome" });
const context = await browser.newContext({
  viewport: VIEWPORT,
  recordVideo: { dir: path.join(OUT, "video"), size: VIEWPORT },
});
const p = await context.newPage();
const shot = (name) => p.screenshot({ path: path.join(OUT, `${name}.png`) });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const blockOf = (dbId) => dbId.split(":")[1];
const dbSel = (dbId) => `affine-database[data-block-id="${blockOf(dbId)}"]`;
let signedIn = false;

async function dismissAppBanner() {
  const dismiss = p.getByRole("button", { name: "Dismiss" });
  if (await dismiss.isVisible().catch(() => false)) {
    const remember = p.getByText("Remember choice");
    if (await remember.isVisible().catch(() => false)) {
      await remember.click({ timeout: 2000 }).catch(() => {});
    }
    await dismiss.click({ timeout: 2000 }).catch(() => {});
    await p.waitForTimeout(300);
  }
}

async function openDoc(docId, waitSelector = "affine-database") {
  await p.goto(`${config.baseUrl}/workspace/${ids.workspace_id}/${docId}`);
  await p.locator(waitSelector).first().waitFor({ timeout: 60000 });
  await p.waitForTimeout(2500);
  await dismissAppBanner();
}

async function readHubDomOrder() {
  return p.evaluate(() => {
    const strip = (s) => (s ?? "").replace(/[\u200b-\u200d\ufeff]/g, "").trim();
    const note = document.querySelector("affine-note");
    if (!note) return [];
    const items = [];
    for (const el of note.querySelectorAll("affine-callout, affine-paragraph, affine-database, affine-embed-linked-doc-block")) {
      if (el.closest("affine-database") && el.tagName !== "AFFINE-DATABASE") continue;
      if (el.closest("affine-callout") && el.tagName !== "AFFINE-CALLOUT") continue;
      if (el.closest("affine-embed-linked-doc-block") && el.tagName !== "AFFINE-EMBED-LINKED-DOC-BLOCK") continue;
      if (el.tagName === "AFFINE-DATABASE") {
        items.push(`DB:${el.getAttribute("data-block-id")}`);
      } else if (el.tagName === "AFFINE-EMBED-LINKED-DOC-BLOCK") {
        items.push(`CARD:${el.getAttribute("data-block-id")}`);
      } else if (el.tagName === "AFFINE-CALLOUT") {
        const rich = el.querySelector("rich-text");
        items.push(`CALLOUT:${strip(rich?.textContent)}`);
      } else {
        const rich = el.querySelector("rich-text");
        const txt = strip(rich?.textContent);
        if (txt) items.push(txt);
      }
    }
    return items;
  });
}

await run.check("KU00-sign-in", "Signed-out base URL loads, then admin signs in", async (r) => {
  await p.goto(config.baseUrl);
  await p.waitForLoadState("domcontentloaded");
  await p.waitForTimeout(2500);
  r.output("signed_out_url", p.url());
  await shot("00-base-signed-out");
  await p.goto(`${config.baseUrl}/sign-in`);
  await p.locator('input[type="email"], input[name="email"]').first().fill(config.email);
  await p.locator('button:has-text("Continue with email"), button:has-text("Continue"), button[type="submit"]').first().click();
  await p.locator('input[type="password"], input[name="password"]').first().fill(config.password);
  await p.locator('button:has-text("Sign in"), button:has-text("Log in"), button[type="submit"]').first().click();
  await p.waitForURL((u) => !u.toString().includes("/sign-in"), { timeout: 30000 });
  await p.waitForTimeout(2000);
  await shot("01-signed-in");
  signedIn = true;
});

await run.check("KU01-inline-placement", "Mirrored Client & Persona Brain and Creative Briefs & Outputs hubs render callouts, cards, and inline databases in exact Notion order after reload", async (r) => {
  r.need(signedIn, "signed-in session");
  await openDoc(ids.hubs.personaHubId);
  await p.reload();
  await p.locator("affine-database").first().waitFor({ timeout: 60000 });
  await p.waitForTimeout(2500);
  await dismissAppBanner();
  await shot("02-persona-hub-placement");
  const personaDom = await readHubDomOrder();
  const wantPersona = [
    "CALLOUT:Client & Persona Brain hub overview.",
    "Evidence standard",
    "Offer boundary",
    "Client, Services & Offer Truth",
    `DB:${blockOf(ids.databases.persona.database_id)}`,
    `DB:${blockOf(ids.databases.evidence.database_id)}`,
    `DB:${blockOf(ids.databases.reference.database_id)}`,
    `CARD:${blockOf(ids.cards.personaCardId)}`,
    `CARD:${blockOf(ids.cards.evidenceCardId)}`,
    `CARD:${blockOf(ids.cards.referenceCardId)}`,
    "The rest of Client & Persona Brain.",
  ];
  r.output("persona_dom_order", personaDom);
  r.assert(same(personaDom, wantPersona), `Persona hub DOM order mismatch: got ${JSON.stringify(personaDom)}, want ${JSON.stringify(wantPersona)}`);
});

await run.check("KU02-relations-and-repair-click", "Real 18-column Persona Library shows exact column order, repaired relation links in Persona Two's cell, and clicking Evidence X navigates to its row page", async (r) => {
  r.need(signedIn, "signed-in session");
  await dismissAppBanner();
  const personaLoc = p.locator(dbSel(ids.databases.persona.database_id));
  await personaLoc.scrollIntoViewIfNeeded();
  await p.waitForTimeout(1000);
  await personaLoc.screenshot({ path: path.join(OUT, "03-persona-relations.png") });

  // Verify exact 18-column Default view order AND Persona Two's specific Research Evidence & Signals cell mention order!
  const p2Info = await personaLoc.evaluate((db) => {
    const strip = (s) => (s ?? "").replace(/[\u200b-\u200d\ufeff]/g, "").trim();
    const heads = [...db.querySelectorAll("affine-database-header-column")]
      .map((h) => strip(h.querySelector(".affine-database-column-text-content")?.textContent))
      .filter(Boolean);
    const evColIdx = heads.indexOf("Research Evidence & Signals");
    const rows = [...db.querySelectorAll("data-view-table-row")];
    const p2Row = rows.find((row) => strip(row.innerText).includes("Persona Two (Deferred Link)"));
    if (!p2Row) return { heads, evColIdx, cellRefs: [], rowFound: false };
    const cells = [...p2Row.querySelectorAll("dv-table-view-cell-container")];
    const targetCell = evColIdx >= 0 ? cells[evColIdx] : null;
    const cellRefs = targetCell
      ? [...targetCell.querySelectorAll("affine-reference")].map((el) => strip(el.innerText))
      : [];
    return { heads, evColIdx, cellRefs, rowFound: true };
  });
  r.output("persona_table", p2Info);
  r.assert(
    same(p2Info.heads, ids.expected.personaDefaultOrder),
    `Persona Library 18-column order mismatch: got ${JSON.stringify(p2Info.heads)}`,
  );
  r.assert(p2Info.rowFound && p2Info.evColIdx >= 0, `could not locate Persona Two row/column: ${JSON.stringify(p2Info)}`);
  r.assert(
    same(p2Info.cellRefs, ["Evidence B (second)", "Evidence X (repaired)", "Evidence A (first)"]),
    `Persona Two Evidence cell mention order broken: ${JSON.stringify(p2Info.cellRefs)}`,
  );

  // Scroll horizontally to Research Evidence & Signals column and capture repaired links screenshot.
  await personaLoc.evaluate((db) => {
    const refEl = [...db.querySelectorAll("affine-reference")].find((el) => el.innerText.includes("Evidence X (repaired)"));
    refEl?.scrollIntoView({ inline: "center", block: "nearest" });
  });
  await p.waitForTimeout(600);
  await personaLoc.screenshot({ path: path.join(OUT, "03b-persona-relations-repaired-column.png") });

  // Click repaired "Evidence X (repaired)" mention and confirm navigation!
  await personaLoc.locator('affine-reference:has-text("Evidence X (repaired)")').first().click();
  await p.waitForTimeout(2500);
  await shot("04-relation-click-repaired-target");
  const landedUrl = p.url();
  r.output("landed_url", landedUrl);
  r.assert(landedUrl.includes(ids.rows.evX), `clicking repaired link landed on ${landedUrl}, expected ${ids.rows.evX}`);
});

await run.check("KU03-attachment-column-and-row-page", "Real 21-column VibeGate Creative Reference Library shows exact column order, row-page media, and Attachment column thumbnail on AFFiNE 0.27.5", async (r) => {
  r.need(signedIn, "signed-in session");
  await openDoc(ids.rows.ref1, "affine-image");
  await p.waitForTimeout(2500);
  await shot("05-reference-row-page-media");
  const rowMedia = await p.evaluate(() => ({
    imgs: [...document.querySelectorAll("affine-image img")].map((i) => ({
      w: i.naturalWidth,
      h: i.naturalHeight,
      complete: i.complete,
    })),
    hasPdfText: document.body.innerText.includes("creative-spec.pdf"),
  }));
  r.output("row_media", rowMedia);
  r.assert(rowMedia.imgs.some((i) => i.w === 32 && i.h === 24), `row page image did not render 32x24: ${JSON.stringify(rowMedia)}`);
  r.assert(rowMedia.hasPdfText, "row page missing creative-spec.pdf attachment");

  // Return to hub and check exact 21-column order + Reference Image thumbnail in Attachment column.
  await openDoc(ids.hubs.personaHubId);
  const refLoc = p.locator(dbSel(ids.databases.reference.database_id));
  await refLoc.scrollIntoViewIfNeeded();
  await p.waitForTimeout(3000);
  await refLoc.evaluate((db) => {
    const img = db.querySelector("img");
    img?.scrollIntoView({ inline: "center", block: "nearest" });
  });
  await p.waitForTimeout(600);
  await refLoc.screenshot({ path: path.join(OUT, "06-reference-attachment-column.png") });
  const refCheck = await refLoc.evaluate((db) => {
    const strip = (s) => (s ?? "").replace(/[\u200b-\u200d\ufeff]/g, "").trim();
    const heads = [...db.querySelectorAll("affine-database-header-column")]
      .map((h) => strip(h.querySelector(".affine-database-column-text-content")?.textContent))
      .filter(Boolean);
    const cellImgs = [...db.querySelectorAll("img")].map((i) => ({
      alt: i.alt,
      w: i.naturalWidth,
      h: i.naturalHeight,
      complete: i.complete,
    }));
    return { heads, cellImgs };
  });
  r.output("reference_library", refCheck);
  r.assert(
    same(refCheck.heads, ids.expected.referenceDefaultOrder),
    `Creative Reference Library 21-column order mismatch: got ${JSON.stringify(refCheck.heads)}`,
  );
  r.assert(
    refCheck.cellImgs.some((i) => i.alt === "reference-hero.png" && i.w === 32 && i.h === 24),
    `Attachment column did not render reference-hero.png thumbnail: ${JSON.stringify(refCheck.cellImgs)}`,
  );
});

await run.check("KU04-creative-briefs-three-views-reload", "Mirrored Creative Briefs & Outputs hub and real 19-column Creative Briefs keep exact placement, all 3 views (Default view, In Progress [hide_empty:true + manual order], Completed [4-way OR]), visible columns, and matching rows before and after reload", async (r) => {
  r.need(signedIn, "signed-in session");
  await openDoc(ids.hubs.creativeHubId);
  const briefsBlock = blockOf(ids.databases.briefs.database_id);

  // Verify exact Creative Briefs & Outputs hub placement first!
  const creativeDom = await readHubDomOrder();
  const wantCreative = [
    "CALLOUT:Creative Briefs & Outputs workflow.",
    "Flow: Ad Concepts -> Creative Briefs -> Scripts -> Launch -> Learnings.",
    `DB:${blockOf(ids.databases.concepts.database_id)}`,
    `DB:${blockOf(ids.databases.briefs.database_id)}`,
    `CARD:${blockOf(ids.cards.briefsCardId)}`,
    `CARD:${blockOf(ids.cards.nurtureCardId)}`,
  ];
  r.output("creative_dom_order", creativeDom);
  r.assert(same(creativeDom, wantCreative), `Creative hub DOM order mismatch: got ${JSON.stringify(creativeDom)}, want ${JSON.stringify(wantCreative)}`);

  async function readAllViews(tag) {
    const out = {};
    for (const viewName of ["Default view", "In Progress", "Completed"]) {
      const clicked = await p.evaluate(({ blockId, name }) => {
        const db = document.querySelector(`affine-database[data-block-id="${blockId}"]`);
        if (!db) return { ok: false, reason: "no db" };
        db.scrollIntoView({ block: "start" });
        const btns = [...db.querySelectorAll(".database-view-button")];
        const target = btns.find((b) => (b.querySelector(".name")?.textContent ?? b.textContent ?? "").trim() === name);
        if (!target) return { ok: false, reason: `tab "${name}" not found` };
        if (!target.classList.contains("selected")) target.click();
        return { ok: true };
      }, { blockId: briefsBlock, name: viewName });
      r.assert(clicked.ok, `failed to switch to "${viewName}": ${clicked.reason}`);
      await p.waitForTimeout(2000);
      await dismissAppBanner();

      const snapshot = await p.evaluate((blockId) => {
        const strip = (s) => (s ?? "").replace(/[\u200b-\u200d\ufeff]/g, "").trim();
        const db = document.querySelector(`affine-database[data-block-id="${blockId}"]`);
        const tabs = [...(db?.querySelectorAll("data-view-header-views .database-view-button .name") ?? [])]
          .map((n) => strip(n.textContent))
          .filter(Boolean);
        const activeView = strip(db?.querySelector("data-view-header-views .database-view-button.selected .name")?.textContent);
        const firstGroup = db?.querySelector("affine-data-view-table-group");
        const headerScope = firstGroup ?? db;
        const heads = [...(headerScope?.querySelectorAll("affine-database-header-column") ?? [])]
          .map((h) => strip(h.querySelector(".affine-database-column-text-content")?.textContent))
          .filter(Boolean);
        const rows = [...(db?.querySelectorAll("data-view-table-row") ?? [])]
          .map((row) => strip(row.querySelector("dv-table-view-cell-container")?.innerText ?? ""))
          .filter(Boolean);
        const groupEls = [...(db?.querySelectorAll("affine-data-view-table-group") ?? [])];
        const groups = groupEls.map((g) => {
          const title = strip(g.querySelector("affine-data-view-group-title, .group-title-text, .affine-database-select-cell-container")?.textContent || g.innerText.split("\n")[0]);
          const rowCount = g.querySelectorAll("data-view-table-row").length;
          return `${title} (${rowCount})`;
        });
        return { tabs, activeView, heads, rows, groups };
      }, briefsBlock);
      await p.locator(dbSel(ids.databases.briefs.database_id)).screenshot({
        path: path.join(OUT, `07-${tag}-${viewName.toLowerCase().replace(/\s+/g, "-")}.png`),
      });
      out[viewName] = snapshot;
    }
    return out;
  }

  const first = await readAllViews("before-reload");
  await p.reload();
  await p.locator(dbSel(ids.databases.briefs.database_id)).first().waitFor({ timeout: 60000 });
  await p.waitForTimeout(2500);
  await dismissAppBanner();
  const creativeDomAfter = await readHubDomOrder();
  r.output("creative_dom_order_after_reload", creativeDomAfter);
  r.assert(
    same(creativeDomAfter, wantCreative),
    `Creative hub DOM order mismatch after reload: got ${JSON.stringify(creativeDomAfter)}, want ${JSON.stringify(wantCreative)}`,
  );
  const afterReload = await readAllViews("after-reload");
  r.output("before_reload", first);
  r.output("after_reload", afterReload);

  const wantInProgressRows = [
    "CB1 NotLaunched Approved",
    "CB2 Empty Idea",
    "CB3 NotLaunched Upcoming",
    "CB4 NotLaunched BriefingShared",
    "CB5 Empty Empty",
  ];
  const wantCompletedRows = [
    "CB6 Live Approved",
    "CB7 Paused BriefingShared",
    "CB8 Complete Approved",
    "CB9 NotLaunched Archived",
  ];
  // Exact manual order with hide_empty: true (Creatives Made, Needs Review, Archived are hidden!).
  const wantInProgressGroups = [
    "Idea (1)",
    "Upcoming (1)",
    "Briefing Shared (1)",
    "Approved (1)",
    "No Brief Status (1)",
  ];

  for (const [label, snap] of [["before_reload", first], ["after_reload", afterReload]]) {
    // 1. Default view
    r.assert(same(snap["Default view"].tabs, ["Default view", "In Progress", "Completed"]), `${label} tabs=${JSON.stringify(snap["Default view"].tabs)}`);
    r.assert(snap["Default view"].activeView === "Default view", `${label} Default tab mismatch`);
    r.assert(snap["Default view"].rows.length === 9, `${label} Default rows=${JSON.stringify(snap["Default view"].rows)}`);
    r.assert(
      same(snap["Default view"].heads, ids.expected.briefsDefaultVisible),
      `${label} Default columns mismatch: got ${JSON.stringify(snap["Default view"].heads)}, want ${JSON.stringify(ids.expected.briefsDefaultVisible)}`,
    );

    // 2. In Progress (exact 8 visible columns, 5 matching rows, exact manual group order, empty groups hidden!)
    r.assert(snap["In Progress"].activeView === "In Progress", `${label} In Progress tab mismatch`);
    r.assert(
      same(snap["In Progress"].heads, ids.expected.briefsInProgressVisible),
      `${label} In Progress columns mismatch: got ${JSON.stringify(snap["In Progress"].heads)}, want ${JSON.stringify(ids.expected.briefsInProgressVisible)}`,
    );
    r.assert(
      same([...snap["In Progress"].rows].sort(), wantInProgressRows),
      `${label} In Progress rows=${JSON.stringify(snap["In Progress"].rows)}`,
    );
    r.assert(
      same(snap["In Progress"].groups, wantInProgressGroups),
      `${label} In Progress manual groups / hide_empty mismatch: got ${JSON.stringify(snap["In Progress"].groups)}, want ${JSON.stringify(wantInProgressGroups)}`,
    );

    // 3. Completed (exact 7 visible columns, 4 matching rows, no grouping!)
    r.assert(snap["Completed"].activeView === "Completed", `${label} Completed tab mismatch`);
    r.assert(
      same(snap["Completed"].heads, ids.expected.briefsCompletedVisible),
      `${label} Completed columns mismatch: got ${JSON.stringify(snap["Completed"].heads)}, want ${JSON.stringify(ids.expected.briefsCompletedVisible)}`,
    );
    r.assert(
      same([...snap["Completed"].rows].sort(), wantCompletedRows),
      `${label} Completed rows=${JSON.stringify(snap["Completed"].rows)}`,
    );
  }
});

await context.close();
const video = await p.video()?.path();
await browser.close();
console.log(`screenshots ${OUT}`);
console.log(`video ${video}`);
process.exit(await run.finish({ workspaceId: ids.workspace_id }));
