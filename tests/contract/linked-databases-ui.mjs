#!/usr/bin/env node
// AEK-416 Playwright browser verification on AFFiNE 0.27.5.
// Starts at signed-out base URL, signs in, opens the hub pages built by linked-databases.mjs,
// verifies inline placement, relation mentions + click navigation (including repaired target X),
// Attachment column + row page image/PDF, and all 3 Creative Briefs views before and after reload.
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

await run.check("KU01-inline-placement", "Converted Client & Persona Brain hub renders inline databases in exact source order after reload", async (r) => {
  r.need(signedIn, "signed-in session");
  await openDoc(ids.hubs.personaHubId);
  await p.reload();
  await p.locator("affine-database").first().waitFor({ timeout: 60000 });
  await p.waitForTimeout(2500);
  await dismissAppBanner();
  await shot("02-persona-hub-placement");
  const domOrder = await p.evaluate(() => {
    const note = document.querySelector("affine-note");
    if (!note) return [];
    const items = [];
    for (const el of note.querySelectorAll("affine-paragraph, affine-database")) {
      if (el.closest("affine-database") && el.tagName !== "AFFINE-DATABASE") continue;
      if (el.tagName === "AFFINE-DATABASE") {
        items.push(`DB:${el.getAttribute("data-block-id")}`);
      } else {
        const rich = el.querySelector("rich-text");
        const txt = (rich?.textContent ?? "").replace(/[\u200b-\u200d\ufeff]/g, "").trim();
        if (txt) items.push(txt);
      }
    }
    return items;
  });
  const want = [
    "Intro overview.",
    "Research Evidence & Signals",
    "Evidence anchor paragraph.",
    `DB:${blockOf(ids.databases.evidence.database_id)}`,
    "Persona Library",
    "Persona anchor paragraph.",
    `DB:${blockOf(ids.databases.persona.database_id)}`,
    "Creative Reference Library",
    "Reference anchor paragraph.",
    `DB:${blockOf(ids.databases.reference.database_id)}`,
    "Supporting Tables",
    "Support anchor paragraph.",
    `DB:${blockOf(ids.databases.patterns.database_id)}`,
    `DB:${blockOf(ids.databases.plans.database_id)}`,
    "Footer must keep its block ID.",
  ];
  r.output("dom_order", domOrder);
  r.assert(same(domOrder, want), `DOM order mismatch: got ${JSON.stringify(domOrder)}, want ${JSON.stringify(want)}`);
});

await run.check("KU02-relations-and-repair-click", "Persona Library shows repaired relation links in exact order and clicking Evidence X navigates to its row page", async (r) => {
  r.need(signedIn, "signed-in session");
  await dismissAppBanner();
  const personaLoc = p.locator(dbSel(ids.databases.persona.database_id));
  await personaLoc.scrollIntoViewIfNeeded();
  await p.waitForTimeout(1000);
  await personaLoc.screenshot({ path: path.join(OUT, "03-persona-relations.png") });
  // Scroll any horizontal overflow container inside Persona Library all the way right so Research Evidence & Signals is visible.
  await personaLoc.evaluate((db) => {
    for (const el of [db, ...db.querySelectorAll("*")]) {
      if (el.scrollWidth > el.clientWidth + 20) el.scrollLeft = el.scrollWidth;
    }
  });
  await p.waitForTimeout(600);
  await personaLoc.screenshot({ path: path.join(OUT, "03b-persona-relations-repaired-column.png") });

  // Verify Persona Two's specific Research Evidence & Signals cell holds [Evidence B, Evidence X (repaired), Evidence A] in exact order!
  const p2CellRefs = await personaLoc.evaluate((db) => {
    const strip = (s) => (s ?? "").replace(/[\u200b-\u200d\ufeff]/g, "").trim();
    const heads = [...db.querySelectorAll("affine-database-header-column")].map((h) =>
      strip(h.querySelector(".affine-database-column-text-content")?.textContent),
    );
    const evColIdx = heads.indexOf("Research Evidence & Signals");
    const rows = [...db.querySelectorAll("data-view-table-row")];
    const p2Row = rows.find((row) => strip(row.innerText).includes("Persona Two (Deferred Link)"));
    if (!p2Row) return { evColIdx, cellRefs: [], rowFound: false };
    const cells = [...p2Row.querySelectorAll("dv-table-view-cell-container")];
    const targetCell = evColIdx >= 0 ? cells[evColIdx] : null;
    const cellRefs = targetCell
      ? [...targetCell.querySelectorAll("affine-reference")].map((el) => strip(el.innerText))
      : [];
    return { evColIdx, cellRefs, rowFound: true };
  });
  r.output("persona_two_evidence_cell", p2CellRefs);
  r.assert(p2CellRefs.rowFound && p2CellRefs.evColIdx >= 0, `could not locate Persona Two row/column: ${JSON.stringify(p2CellRefs)}`);
  r.assert(
    same(p2CellRefs.cellRefs, ["Evidence B (second)", "Evidence X (repaired)", "Evidence A (first)"]),
    `Persona Two Evidence cell mention order broken: ${JSON.stringify(p2CellRefs.cellRefs)}`,
  );

  // Click the repaired "Evidence X (repaired)" mention and confirm navigation!
  await personaLoc.locator('affine-reference:has-text("Evidence X (repaired)")').first().click();
  await p.waitForTimeout(2500);
  await shot("04-relation-click-repaired-target");
  const landedUrl = p.url();
  r.output("landed_url", landedUrl);
  r.assert(landedUrl.includes(ids.rows.evX), `clicking repaired link landed on ${landedUrl}, expected ${ids.rows.evX}`);
});

await run.check("KU03-attachment-column-and-row-page", "Reference Image opens from row page and renders thumbnail in native Attachment column on AFFiNE 0.27.5", async (r) => {
  r.need(signedIn, "signed-in session");
  // Open the Creative Reference Library row page first (verifying embedded image + PDF on row page, and loading blob into local store on 0.27.5).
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
  r.assert(
    rowMedia.imgs.some((i) => i.w === 32 && i.h === 24),
    `row page image did not render 32x24: ${JSON.stringify(rowMedia)}`,
  );
  r.assert(rowMedia.hasPdfText, "row page missing creative-spec.pdf attachment");

  // Return to hub page and verify the native Attachment column renders the 32x24 PNG thumbnail!
  await openDoc(ids.hubs.personaHubId);
  const refLoc = p.locator(dbSel(ids.databases.reference.database_id));
  await refLoc.scrollIntoViewIfNeeded();
  await p.waitForTimeout(3000);
  await refLoc.screenshot({ path: path.join(OUT, "06-reference-attachment-column.png") });
  const cellImgs = await refLoc.locator("img").evaluateAll((imgs) =>
    imgs.map((i) => ({ alt: i.alt, w: i.naturalWidth, h: i.naturalHeight, complete: i.complete })),
  );
  const cellFileIcons = await refLoc.locator('dv-table-view-cell-container svg').count();
  r.output("attachment_column", { cellImgs, cellFileIcons });
  r.assert(
    cellImgs.some((i) => i.alt === "reference-hero.png" && i.w === 32 && i.h === 24),
    `Attachment column did not render reference-hero.png thumbnail: ${JSON.stringify(cellImgs)}`,
  );
});

await run.check("KU04-creative-briefs-three-views-reload", "Creative Briefs keeps all 3 views (Default view, In Progress, Completed) with columns, hidden Notes, nested filters, grouping, and matching rows after reload", async (r) => {
  r.need(signedIn, "signed-in session");
  await openDoc(ids.hubs.creativeHubId);
  const briefsBlock = blockOf(ids.databases.briefs.database_id);

  async function readAllViews(tag) {
    const out = {};
    for (const viewName of ["Default view", "In Progress", "Completed"]) {
      // Switch view tab only when it is not already selected (clicking a selected tab opens Edit View menu).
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
        const activeView = strip(db?.querySelector("data-view-header-views .database-view-button.selected .name")?.textContent);
        const heads = [...(db?.querySelectorAll("affine-database-header-column") ?? [])].map((h) =>
          strip(h.querySelector(".affine-database-column-text-content")?.textContent),
        );
        const uniqueHeads = [...new Set(heads)];
        // Read row titles directly in actual rendered DOM order (proving sort order, not fixture order!).
        const rows = [...(db?.querySelectorAll("data-view-table-row") ?? [])]
          .map((row) => {
            const firstCell = row.querySelector("dv-table-view-cell-container");
            return strip(firstCell?.innerText ?? "");
          })
          .filter(Boolean);
        const groupEls = [...(db?.querySelectorAll("affine-data-view-table-group") ?? [])];
        const groups = groupEls.map((g) => {
          const title = strip(g.querySelector("affine-data-view-group-title, .group-title-text, .affine-database-select-cell-container")?.textContent || g.innerText.split("\n")[0]);
          const rowCount = g.querySelectorAll("data-view-table-row").length;
          return `${title} (${rowCount})`;
        });
        return { activeView, heads: uniqueHeads, rows, groups };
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
  const afterReload = await readAllViews("after-reload");
  r.output("before_reload", first);
  r.output("after_reload", afterReload);

  for (const [label, snap] of [["before_reload", first], ["after_reload", afterReload]]) {
    r.assert(snap["Default view"].activeView === "Default view", `${label} Default tab mismatch`);
    r.assert(snap["Default view"].rows.length === 6, `${label} Default rows=${JSON.stringify(snap["Default view"].rows)}`);
    r.assert(!snap["Default view"].heads.includes("Notes"), `${label} Default view failed to hide Notes`);
    r.assert(
      same(snap["Default view"].heads.slice(0, 4), ["Brief", "Launch State", "Brief Status", "Persona"]),
      `${label} Default column order=${JSON.stringify(snap["Default view"].heads)}`,
    );

    r.assert(snap["In Progress"].activeView === "In Progress", `${label} In Progress tab mismatch`);
    r.assert(
      same([...snap["In Progress"].rows].sort(), ["B1 NotLaunched Draft", "B2 Empty InReview", "B5 Empty Empty"]),
      `${label} In Progress rows=${JSON.stringify(snap["In Progress"].rows)}`,
    );
    r.assert(!snap["In Progress"].heads.includes("Notes"), `${label} In Progress failed to hide Notes`);
    r.assert(
      same(snap["In Progress"].heads.slice(0, 3), ["Brief", "Brief Status", "Launch State"]),
      `${label} In Progress column order=${JSON.stringify(snap["In Progress"].heads)}`,
    );
    // hide_empty: false must render ALL groups including empty Approved (0) and Archived (0)!
    for (const g of ["No Brief Status (1)", "Draft (1)", "In Review (1)", "Approved (0)", "Archived (0)"]) {
      r.assert(
        snap["In Progress"].groups.includes(g),
        `${label} In Progress missing group "${g}", got ${JSON.stringify(snap["In Progress"].groups)}`,
      );
    }

    r.assert(snap["Completed"].activeView === "Completed", `${label} Completed tab mismatch`);
    r.assert(
      same(snap["Completed"].rows, ["B3 Live Draft", "B4 NotLaunched Archived", "B6 Complete Approved"]),
      `${label} Completed rows=${JSON.stringify(snap["Completed"].rows)}`,
    );
    r.assert(!snap["Completed"].heads.includes("Notes"), `${label} Completed failed to hide Notes`);
  }
});

await context.close();
const video = await p.video()?.path();
await browser.close();
console.log(`screenshots ${OUT}`);
console.log(`video ${video}`);
process.exit(await run.finish({ workspaceId: ids.workspace_id }));
