// Real Notion Client Brain linked-database schemas, option colors, and view layouts
// (Persona Library: 18 columns, VibeGate Creative Reference Library: 21 columns, Creative Briefs: 19 columns).
const option = (...names) => names.map((name) => ({ name }));

export const PERSONA_DEFAULT_ORDER = [
  "Persona",
  "Ad-Entry Moment",
  "Argument Status",
  "Awareness",
  "Core Argument",
  "Core Problem",
  "Creative Patterns & Concepts",
  "Customer State",
  "Evidence Status",
  "Last Reviewed",
  "Offer / Scope",
  "Primary Desire",
  "Research Evidence & Signals",
  "Sophistication",
  "Source Count",
  "Status",
  "Ad Concepts",
  "Market Research Plans",
];

export const REFERENCE_DEFAULT_ORDER = [
  "Creative Pattern / Reference",
  "One-Frame Argument",
  "Destination",
  "Test Hypothesis",
  "Reference Image",
  "Confidence",
  "Reference URL",
  "Record Type",
  "Priority",
  "Persona",
  "Creative Briefs",
  "Why It Fits",
  "Format",
  "Pain Point",
  "Pattern Type",
  "Research Evidence",
  "Last Reviewed",
  "Result / Learning",
  "Performance Evidence",
  "Status",
  "Source / Creator",
];

export const BRIEFS_ALL_COLUMNS = [
  "Creative Brief",
  "Originating Concept",
  "Approval Decision",
  "Status",
  "Primary Text & Headlines",
  "VibeGate References",
  "Destination",
  "Asset Link",
  "Brief Status",
  "Launch State",
  "Stable Creative ID",
  "Verified Learnings",
  "Learning",
  "Format",
  "Brief Objective",
  "Performance Result",
  "Next Action",
  "Market Research Plans",
  "Write the Script",
];

export const BRIEFS_DEFAULT_VISIBLE = [
  "Creative Brief",
  "Brief Objective",
  "Format",
  "Market Research Plans",
  "Next Action",
  "Originating Concept",
  "Status",
  "VibeGate References",
  "Write the Script",
];

export const BRIEFS_IN_PROGRESS_VISIBLE = [
  "Creative Brief",
  "Stable Creative ID",
  "Brief Status",
  "Approval Decision",
  "Format",
  "Asset Link",
  "Destination",
  "Launch State",
];

export const BRIEFS_COMPLETED_VISIBLE = [
  "Creative Brief",
  "Stable Creative ID",
  "Format",
  "Asset Link",
  "Launch State",
  "Performance Result",
  "Learning",
];

export const BRIEF_STATUS_MANUAL_ORDER = [
  "Idea",
  "Upcoming",
  "Briefing Shared",
  "Creatives Made",
  "Needs Review",
  "Approved",
  "Archived",
  null,
];

export function viewPropertiesFor(allColumns, visibleOrder) {
  const visSet = new Set(visibleOrder);
  return [
    ...visibleOrder.map((name) => ({ property_id: name, visible: true })),
    ...allColumns.filter((name) => !visSet.has(name)).map((name) => ({ property_id: name, visible: false })),
  ];
}

export function expectedViewLayout(allColumns, visibleOrder) {
  const visSet = new Set(visibleOrder);
  return [
    ...visibleOrder.map((name) => ({ name, visible: true })),
    ...allColumns.filter((name) => !visSet.has(name)).map((name) => ({ name, visible: false })),
  ];
}

export function personaBaseProperties({ plansId, conceptsId, evidenceId }) {
  return {
    Persona: { type: "title" },
    "Last Reviewed": { type: "date" },
    "Source Count": { type: "number" },
    "Primary Desire": { type: "rich_text" },
    "Customer State": { type: "rich_text" },
    "Ad-Entry Moment": { type: "rich_text" },
    "Core Problem": { type: "rich_text" },
    "Offer / Scope": { type: "rich_text" },
    "Core Argument": { type: "rich_text" },
    "Market Research Plans": { type: "relation", relation: { data_source_id: plansId } },
    "Ad Concepts": { type: "relation", relation: { data_source_id: conceptsId } },
    "Research Evidence & Signals": {
      type: "relation",
      relation: { data_source_id: evidenceId, dual_property_name: "Personas" },
    },
    Sophistication: { type: "select", options: option("Stage 1", "Stage 2", "Stage 3", "Stage 4", "Stage 5") },
    "Argument Status": { type: "select", options: option("Not Started", "Under Review", "Approved", "Needs Work") },
    Status: { type: "select", options: option("Draft", "Active", "Retired") },
    "Evidence Status": { type: "select", options: option("Insufficient", "Signal-backed", "Validated") },
    Awareness: {
      type: "select",
      options: option("Problem Unaware", "Problem Aware", "Solution Aware", "Product Aware", "Most Aware"),
    },
  };
}

export function referenceBaseProperties({ personaId, evidenceId }) {
  return {
    "Creative Pattern / Reference": { type: "title" },
    "One-Frame Argument": { type: "rich_text" },
    Destination: { type: "url" },
    "Test Hypothesis": { type: "rich_text" },
    "Reference Image": { type: "files" },
    Confidence: { type: "select", options: option("Low", "Medium", "High") },
    "Reference URL": { type: "url" },
    "Record Type": { type: "select", options: option("Ad", "Pattern", "Landing Page") },
    Priority: { type: "select", options: option("High", "Medium", "Low") },
    Persona: {
      type: "relation",
      relation: { data_source_id: personaId, dual_property_name: "Creative Patterns & Concepts" },
    },
    "Why It Fits": { type: "rich_text" },
    Format: {
      type: "select",
      options: [
        { name: "Video", color: "purple" },
        { name: "Static", color: "blue" },
        { name: "Copy", color: "green" },
      ],
    },
    "Pain Point": { type: "rich_text" },
    "Pattern Type": { type: "multi_select", options: option("Hook", "Social Proof", "UGC") },
    "Research Evidence": { type: "relation", relation: { data_source_id: evidenceId } },
    "Last Reviewed": { type: "date" },
    "Result / Learning": { type: "rich_text" },
    "Performance Evidence": { type: "select", options: option("Strong", "Moderate", "Early") },
    Status: {
      type: "select",
      options: [
        { name: "Active", color: "green" },
        { name: "Testing", color: "yellow" },
        { name: "Learning Captured", color: "brown" },
      ],
    },
    "Source / Creator": { type: "rich_text" },
  };
}

export function briefsProperties({ conceptsId, primaryTextId, referenceId, learningsId, plansId }) {
  return {
    "Creative Brief": { type: "title" },
    "Originating Concept": { type: "relation", relation: { data_source_id: conceptsId } },
    "Approval Decision": {
      type: "select",
      options: [
        { name: "Not Submitted", color: "gray" },
        { name: "Awaiting Review", color: "yellow" },
        { name: "Approved", color: "green" },
        { name: "Approved with Changes", color: "blue" },
        { name: "Hold", color: "orange" },
        { name: "Rejected", color: "red" },
      ],
    },
    Status: {
      type: "select",
      options: [
        { name: "Draft", color: "gray" },
        { name: "Ready for Script", color: "blue" },
        { name: "Script in Progress", color: "yellow" },
        { name: "Complete", color: "green" },
      ],
    },
    "Primary Text & Headlines": { type: "relation", relation: { data_source_id: primaryTextId } },
    "VibeGate References": {
      type: "relation",
      relation: { data_source_id: referenceId, dual_property_name: "Creative Briefs" },
    },
    Destination: { type: "url" },
    "Asset Link": { type: "url" },
    "Brief Status": {
      type: "select",
      options: [
        { name: "Idea", color: "red" },
        { name: "Upcoming", color: "blue" },
        { name: "Briefing Shared", color: "yellow" },
        { name: "Creatives Made", color: "purple" },
        { name: "Needs Review", color: "orange" },
        { name: "Approved", color: "green" },
        { name: "Archived", color: "pink" },
      ],
    },
    "Launch State": {
      type: "select",
      options: [
        { name: "Not Launched", color: "gray" },
        { name: "Live", color: "green" },
        { name: "Paused", color: "yellow" },
        { name: "Complete", color: "blue" },
      ],
    },
    "Stable Creative ID": { type: "rich_text" },
    "Verified Learnings": { type: "relation", relation: { data_source_id: learningsId } },
    Learning: { type: "rich_text" },
    Format: {
      type: "select",
      options: [
        { name: "Video", color: "purple" },
        { name: "Static", color: "blue" },
        { name: "Copy", color: "green" },
      ],
    },
    "Brief Objective": { type: "rich_text" },
    "Performance Result": {
      type: "select",
      options: [
        { name: "Untested", color: "gray" },
        { name: "Testing", color: "yellow" },
        { name: "Winner", color: "green" },
        { name: "Loser", color: "red" },
        { name: "Inconclusive", color: "blue" },
      ],
    },
    "Next Action": {
      type: "select",
      options: [
        { name: "Write the Script", color: "blue" },
        { name: "Review Brief", color: "yellow" },
        { name: "Complete", color: "green" },
      ],
    },
    "Market Research Plans": { type: "relation", relation: { data_source_id: plansId } },
    "Write the Script": { type: "rich_text" },
  };
}

// Verifies every expected property's type and option names/colors (accounting for Notion brown -> AFFiNE gray fallback).
export function assertSchemaParity(r, label, actualProps, expectedSpecs) {
  const actualNames = Object.keys(actualProps);
  const expectedNames = Object.keys(expectedSpecs);
  r.assert(
    actualNames.length === expectedNames.length && expectedNames.every((n) => Object.hasOwn(actualProps, n)),
    `${label} column mismatch: got ${JSON.stringify(actualNames)}, want ${JSON.stringify(expectedNames)}`,
  );
  for (const [name, spec] of Object.entries(expectedSpecs)) {
    const actual = actualProps[name];
    r.assert(actual.type === spec.type, `${label}.${name} type=${actual.type}, want ${spec.type}`);
    if (Array.isArray(spec.options)) {
      const wantOpts = spec.options.map((o) => ({
        name: o.name,
        color: o.color === "brown" ? "gray" : (o.color ?? "default"),
      }));
      const gotOpts = (actual.options ?? []).map((o) => ({ name: o.name, color: o.color }));
      r.assert(
        JSON.stringify(gotOpts) === JSON.stringify(wantOpts),
        `${label}.${name} options mismatch: got ${JSON.stringify(gotOpts)}, want ${JSON.stringify(wantOpts)}`,
      );
    }
  }
}
