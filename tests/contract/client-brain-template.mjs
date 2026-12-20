// The Client Brain template from docs/notion-contract.md, as data. Every value is invented sample
// content; nothing here comes from a real client.
//
// Row values are plain (a string for select, {start,end} for date, row keys for relation); the
// acceptance builder turns them into typed contract values with harness.writeValue.

export const SAMPLE_CLIENT = "Lumen Pantry Sample";

const option = (...names) => names.map(name => ({ name }));

export function clientBrainTemplate(client = SAMPLE_CLIENT) {
  return {
    root: {
      title: `${client} Client Brain`,
      markdown: [
        '<callout icon="💡" color="blue">This Client Brain holds invented sample data for contract acceptance tests.</callout>',
        "",
        "## Client Info",
        "",
        "| Field | Value |",
        "| --- | --- |",
        `| Client | ${client} |`,
        "| Industry | Specialty pantry goods (sample) |",
        "| Website | https://example.com |",
        "| Primary contact | Sam Example, sam@example.com |",
        "",
      ].join("\n"),
    },

    // Six hubs. The last two are placeholders until St. Paul confirms their names.
    hubs: [
      {
        key: "owner_hq",
        title: "Owner HQ",
        markdown: [
          "## Weekly priorities",
          "",
          "- [ ] Review new research evidence",
          "- [ ] Approve the next creative brief",
          "",
          "## Key links",
          "",
          "Working databases live on each hub page.",
          "",
        ].join("\n"),
      },
      { key: "persona_brain", title: "Client & Persona Brain", markdown: "Personas, evidence, references, offers and research plans. The databases below are inline.\n" },
      { key: "creative", title: "Creative Briefs & Outputs", markdown: "Ad concepts and creative briefs. Briefs move from Not started to Completed.\n" },
      { key: "learnings", title: "Verified Learnings", markdown: "Learnings that held up in testing, ranked by confidence.\n" },
      { key: "placeholder_5", title: "Placeholder Hub 5 (name pending St. Paul)", placeholder: true, markdown: "Placeholder hub. St. Paul has not confirmed this hub's name yet.\n" },
      { key: "placeholder_6", title: "Placeholder Hub 6 (name pending St. Paul)", placeholder: true, markdown: "Placeholder hub. St. Paul has not confirmed this hub's name yet.\n" },
    ],

    // Created in order, so a relation target always exists before the database that points to it.
    databases: [
      {
        key: "personas",
        hub: "persona_brain",
        title: "Persona Library",
        properties: {
          Persona: { type: "title" },
          Segment: { type: "select", options: option("Busy Families", "Home Cooks", "Gift Buyers") },
          "Pain Points": { type: "rich_text" },
          Priority: { type: "number" },
        },
        rows: [
          { key: "busy_parent", values: { Persona: "Busy Parent Pat", Segment: "Busy Families", "Pain Points": "No time to plan weeknight meals.", Priority: 1 } },
          { key: "weekend_cook", values: { Persona: "Weekend Cook Robin", Segment: "Home Cooks", "Pain Points": "Wants pantry staples that feel special.", Priority: 2 } },
        ],
      },
      {
        key: "evidence",
        hub: "persona_brain",
        title: "Research Evidence & Signals",
        // Covers every writable contract property type, plus the three read-only system types.
        properties: {
          Signal: { type: "title" },
          Summary: { type: "rich_text" },
          Strength: { type: "number" },
          Type: { type: "select", options: option("Sales Call", "Customer Interview", "Review Mining", "Survey") },
          Themes: { type: "multi_select", options: option("Price", "Speed", "Trust", "Taste") },
          "Review Status": { type: "status", options: option("Not started", "In Progress", "Verified") },
          Observed: { type: "date" },
          Actionable: { type: "checkbox" },
          "Source URL": { type: "url" },
          "Contact Email": { type: "email" },
          "Contact Phone": { type: "phone" },
          Owner: { type: "people" },
          Persona: { type: "relation", relationTo: "personas" },
          Attachments: { type: "files" },
          Created: { type: "created_time" },
          "Last Edited": { type: "last_edited_time" },
          "Signal ID": { type: "unique_id" },
        },
        rows: [
          {
            key: "review_mining",
            values: {
              Signal: "Reviews praise resealable jars",
              Summary: "Twelve sample reviews mention the jar lid keeps spices fresh.",
              Strength: 6,
              Type: "Review Mining",
              Themes: ["Trust", "Taste"],
              "Review Status": "Verified",
              Observed: { start: "2026-10-05", end: null },
              Actionable: true,
              Persona: ["weekend_cook"],
            },
          },
          {
            key: "survey",
            values: {
              Signal: "Survey: delivery speed beats price",
              Summary: "Sample survey of 40 invented respondents ranks two-day delivery first.",
              Strength: 7,
              Type: "Survey",
              Themes: ["Speed"],
              "Review Status": "In Progress",
              Observed: { start: "2026-10-20", end: "2026-10-27" },
              Actionable: false,
              Persona: ["busy_parent"],
            },
          },
        ],
      },
      {
        key: "references",
        hub: "persona_brain",
        title: "Creative Reference Library",
        properties: {
          Reference: { type: "title" },
          Format: { type: "select", options: option("Static", "Video", "Carousel") },
          Link: { type: "url" },
          Notes: { type: "rich_text" },
        },
        rows: [{ key: "ref_unboxing", values: { Reference: "Sample unboxing reel", Format: "Video", Link: "https://example.com/reference/unboxing", Notes: "Warm kitchen light, hands only." } }],
      },
      {
        key: "offers",
        hub: "persona_brain",
        title: "Offer One-Sheets",
        properties: {
          Offer: { type: "title" },
          Price: { type: "number" },
          Status: { type: "status", options: option("Draft", "Approved") },
          Notes: { type: "rich_text" },
        },
        rows: [{ key: "starter_bundle", values: { Offer: "Starter Spice Bundle", Price: 39, Status: "Draft", Notes: "Six jars, free shipping over the sample threshold." } }],
      },
      {
        key: "research_plans",
        hub: "persona_brain",
        title: "Market Research Plans",
        properties: {
          Plan: { type: "title" },
          Question: { type: "rich_text" },
          Due: { type: "date" },
          Status: { type: "status", options: option("Planned", "Running", "Done") },
        },
        rows: [{ key: "gift_plan", values: { Plan: "Holiday gifting interviews", Question: "Who buys pantry gifts, and when?", Due: { start: "2026-11-30", end: null }, Status: "Planned" } }],
      },
      {
        key: "ad_concepts",
        hub: "creative",
        title: "Ad Concepts",
        properties: {
          Concept: { type: "title" },
          Angle: { type: "select", options: option("Price", "Convenience", "Taste") },
          Status: { type: "status", options: option("Idea", "Testing", "Winner") },
          Hook: { type: "rich_text" },
        },
        rows: [{ key: "concept_speed", values: { Concept: "Dinner in 15", Angle: "Convenience", Status: "Testing", Hook: "Your pantry already knows tonight's dinner." } }],
      },
      {
        key: "briefs",
        hub: "creative",
        title: "Creative Briefs",
        properties: {
          Brief: { type: "title" },
          Status: { type: "status", options: option("Not started", "In Progress", "Completed") },
          Channel: { type: "select", options: option("Meta", "TikTok", "Email") },
          Due: { type: "date" },
        },
        initialView: { name: "Default", type: "table" },
        views: [
          { name: "In Progress", type: "table", filter: { property: "Status", status: { equals: "In Progress" } } },
          { name: "Completed", type: "table", filter: { property: "Status", status: { equals: "Completed" } } },
        ],
        rows: [
          { key: "brief_q1", values: { Brief: "Q1 pantry reset brief", Status: "Not started", Channel: "Meta", Due: { start: "2027-01-10", end: null } } },
          { key: "brief_gift", values: { Brief: "Holiday gift guide brief", Status: "In Progress", Channel: "Email", Due: { start: "2026-12-01", end: null } } },
          { key: "brief_launch", values: { Brief: "Spice launch brief", Status: "Completed", Channel: "TikTok", Due: { start: "2026-10-15", end: null } } },
        ],
      },
      {
        key: "learnings",
        hub: "learnings",
        title: "Verified Learnings",
        properties: {
          Learning: { type: "title" },
          Rank: { type: "number" },
          Evidence: { type: "rich_text" },
          Verified: { type: "checkbox" },
        },
        views: [{ name: "By Rank", type: "table", sorts: [{ property: "Rank", direction: "ascending" }] }],
        // Inserted out of rank order so the sorted view has something to prove.
        rows: [
          { key: "learning_b", values: { Learning: "Speed claims beat discount claims", Rank: 2, Evidence: "Survey sample.", Verified: true } },
          { key: "learning_c", values: { Learning: "Jar close-ups lift saves", Rank: 3, Evidence: "Reference reel sample.", Verified: false } },
          { key: "learning_a", values: { Learning: "Busy parents respond to time saved", Rank: 1, Evidence: "Interview sample.", Verified: true } },
        ],
      },
    ],
  };
}

// The Sales Call row that acceptance step 3 writes, with a full Markdown body in the contract's
// canonical block forms.
export function salesCallRow({ ownerId, personaId, attachment }) {
  return {
    values: {
      Signal: "Sales call: retailer asks for faster restock",
      Summary: "A sample buyer from an invented grocery chain wants weekly restock.",
      Strength: 8,
      Type: "Sales Call",
      Themes: ["Speed", "Trust"],
      "Review Status": "Not started",
      Observed: { start: "2026-11-03", end: "2026-11-04" },
      Actionable: true,
      "Source URL": "https://example.com/calls/sample-0001",
      "Contact Email": "buyer@example.com",
      "Contact Phone": "+1 555 0100",
      Owner: [ownerId],
      Persona: [personaId],
      Attachments: [attachment],
    },
    markdown: [
      "# Call notes",
      "",
      "## Context",
      "",
      "PLACEHOLDER_SUMMARY",
      "",
      "### Attendees",
      "",
      "- Sam Example",
      "- Buyer from the sample chain",
      "  - Category manager",
      "",
      "1. Restock cadence",
      "2. Shelf placement",
      "",
      "- [ ] Send weekly restock proposal",
      "- [x] Share sample price sheet",
      "",
      "<details><summary>Raw transcript excerpt</summary>",
      "",
      "Buyer said weekly restock matters more than a lower unit price.",
      "",
      "</details>",
      "",
      '<callout icon="📞" color="yellow">Follow up within two business days.</callout>',
      "",
      "---",
      "",
      "| Metric | Value |",
      "| --- | --- |",
      "| Stores | 12 |",
      "",
      "```json",
      '{ "restock": "weekly" }',
      "```",
      "",
      "> Faster restock wins the shelf.",
      "",
    ].join("\n"),
    // Fragments that must survive a fetch of the row page.
    fragments: [
      "# Call notes",
      "## Context",
      "### Attendees",
      "- Sam Example",
      "Category manager",
      "1. Restock cadence",
      "- [ ] Send weekly restock proposal",
      "- [x] Share sample price sheet",
      "<details>",
      "<summary>Raw transcript excerpt</summary>",
      "<callout",
      "Follow up within two business days.",
      "---",
      "| Stores | 12 |",
      "```json",
      "> Faster restock wins the shelf.",
    ],
  };
}
