import * as Y from "yjs";
import { nativeTextState, markdownBlockMarker } from "./nativeState.js";
import { isDeepStrictEqual as same } from "node:util";
import { inlineMarkdownAttributes as inlineProps, type MarkdownSpan } from "./markdown.js";

export type Operation = () => void;
type TextCharacter = { insert: any; attributes: Record<string, any> };

const MAX_EDIT_DISTANCE = 10_000;
const MAX_GAP_CELLS = 16_384;
const GAP_BAND = 64;

export const normalized = (node: MarkdownSpan): string => {
  if (node.opaque) return node.flavour + "\n" + (node.key ?? node.id);
  let own = node.flavour.startsWith("contract:") ? "" : node.ownMarkdown || node.markdown;
  if (node.flavour === "affine:list" && !own.startsWith("<details>"))
    own = own.trimStart().replace(/^\d+\.(?= )/, "1.");
  return node.flavour + "\n" + own + "\n" + node.children.map(normalized).join("\n");
};

// Myers' forward and reverse frontiers meet on a shortest edit path. Only the frontiers are stored.
function myersSplit<T>(
  old: T[],
  next: T[],
  equal: (a: T, b: T) => boolean,
  a: number,
  endA: number,
  b: number,
  endB: number,
  maxDistance: number,
): [number, number] | undefined {
  const n = endA - a,
    m = endB - b,
    delta = n - m;
  if (Math.abs(delta) > maxDistance) return;
  const limit = Math.min(Math.ceil((n + m) / 2), maxDistance / 2);
  const offset = limit + 1,
    size = 2 * limit + 3;
  const forward = new Int32Array(size).fill(-1),
    reverse = new Int32Array(size).fill(-1);
  forward[offset + 1] = reverse[offset + 1] = 0;
  const odd = delta % 2 !== 0;
  for (let d = 0; d <= limit; d++) {
    for (let k = -d; k <= d; k += 2) {
      const p = offset + k;
      let x = k === -d || (k !== d && forward[p - 1] < forward[p + 1]) ? forward[p + 1] : forward[p - 1] + 1;
      let y = x - k;
      while (x < n && y < m && x >= 0 && y >= 0 && equal(old[a + x], next[b + y])) {
        x++;
        y++;
      }
      forward[p] = x;
      const opposite = offset + delta - k;
      if (
        x <= n &&
        y <= m &&
        x >= 0 &&
        y >= 0 &&
        odd &&
        opposite >= 0 &&
        opposite < size &&
        reverse[opposite] >= 0 &&
        x + reverse[opposite] >= n
      )
        return [a + x, b + y];
    }
    for (let k = -d; k <= d; k += 2) {
      const p = offset + k;
      let x = k === -d || (k !== d && reverse[p - 1] < reverse[p + 1]) ? reverse[p + 1] : reverse[p - 1] + 1;
      let y = x - k;
      while (x < n && y < m && x >= 0 && y >= 0 && equal(old[endA - x - 1], next[endB - y - 1])) {
        x++;
        y++;
      }
      reverse[p] = x;
      const opposite = offset + delta - k;
      if (
        x <= n &&
        y <= m &&
        x >= 0 &&
        y >= 0 &&
        !odd &&
        opposite >= 0 &&
        opposite < size &&
        forward[opposite] >= 0 &&
        forward[opposite] + x >= n
      ) {
        const left = forward[opposite];
        return [a + left, b + left - (delta - k)];
      }
    }
  }
}

function orderedMatches<T>(
  old: T[],
  next: T[],
  equal: (a: T, b: T) => boolean,
  maxDistance = MAX_EDIT_DISTANCE,
): [number, number][] {
  const matches: [number, number][] = [];
  const visit = (a: number, endA: number, b: number, endB: number) => {
    let tail = 0;
    // Prefer surviving suffixes when repeated headings make both common edges compete for the same block.
    while (a < endA && b < endB && equal(old[endA - 1], next[endB - 1])) {
      endA--;
      endB--;
      tail++;
    }
    while (a < endA && b < endB && equal(old[a], next[b])) matches.push([a++, b++]);
    if (a < endA && b < endB) {
      const split = myersSplit(old, next, equal, a, endA, b, endB, maxDistance);
      if (split && (split[0] !== a || split[1] !== b) && (split[0] !== endA || split[1] !== endB)) {
        visit(a, split[0], b, split[1]);
        visit(split[0], endA, split[1], endB);
      }
    }
    for (let i = 0; i < tail; i++) matches.push([endA + i, endB + i]);
  };
  visit(0, old.length, 0, next.length);
  return matches;
}

const count = (values: string[]) => values.reduce((n, v) => n.set(v, (n.get(v) ?? 0) + 1), new Map<string, number>());

/**
 * Pairs new sibling blocks with old ones. With `stateful`, a block that carries native state and whose text
 * and neighbour repeat keeps a partner only where its place is certain; `ambiguous` lists those left without
 * one, whose state the caller reports.
 */
export function siblingMatches(old: MarkdownSpan[], nodes: MarkdownSpan[], stateful?: (node: MarkdownSpan) => boolean) {
  const matches = new Map<number, MarkdownSpan>();
  const oldValues = old.map(normalized),
    newValues = nodes.map(normalized);
  const oldCount = count(oldValues),
    newCount = count(newValues);
  const repeated = (value: string) => (oldCount.get(value) ?? 0) > 1 || (newCount.get(value) ?? 0) > 1;
  // A repeated block is told apart by its section: a heading by the block it leads, others by the block before.
  const keyed = (values: string[]) =>
    values.map((v, i) => (repeated(v) ? v + "\0" + (values[/^affine:paragraph\n#{1,6} /.test(v) ? i + 1 : i - 1] ?? "") : v));
  const oldKeys = keyed(oldValues),
    newKeys = keyed(newValues);
  // Myers gives an LCS within the shared distance bound; over-bound middles have no exact anchors.
  const anchors = orderedMatches(oldKeys, newKeys, (a, b) => a === b);
  const anchoredOld = new Set(anchors.map(([i]) => i)),
    anchoredNew = new Set(anchors.map(([, j]) => j));
  const freeOld = count(oldValues.filter((_, i) => !anchoredOld.has(i))),
    freeNew = count(newValues.filter((_, j) => !anchoredNew.has(j)));
  // Outside anchors a repeated block pairs only with the one unanchored block of the same content on each side.
  const pairable = (i: number, j: number) =>
    !(repeated(oldValues[i]) || repeated(newValues[j])) ||
    (oldValues[i] === newValues[j] && freeOld.get(oldValues[i]) === 1 && freeNew.get(newValues[j]) === 1);
  const bigrams = new Map<MarkdownSpan, { keys: Uint32Array; counts: Uint32Array }>();
  const pairs = (node: MarkdownSpan) => {
    let result = bigrams.get(node);
    if (!result) {
      const text = "\0" + node.ownMarkdown + "\0";
      // A pair of UTF-16 units fits in uint32. Sorted counts avoid hashing every comparison.
      const keys = Uint32Array.from(
        { length: text.length - 1 },
        (_, i) => text.charCodeAt(i) * 65536 + text.charCodeAt(i + 1),
      ).sort();
      const counts = new Uint32Array(keys.length);
      let size = 0;
      for (const pair of keys) {
        if (size && keys[size - 1] === pair) counts[size - 1]++;
        else {
          keys[size] = pair;
          counts[size++] = 1;
        }
      }
      result = { keys: keys.subarray(0, size), counts: counts.subarray(0, size) };
      bigrams.set(node, result);
    }
    return result;
  };
  const similarity = (a: MarkdownSpan, b: MarkdownSpan) => {
    if (a.opaque || b.opaque || a.flavour !== b.flavour) return 0;
    if (a.ownMarkdown === b.ownMarkdown) return 1;
    const left = pairs(a),
      right = pairs(b);
    let shared = 0;
    let i = 0,
      j = 0;
    while (i < left.keys.length && j < right.keys.length) {
      if (left.keys[i] === right.keys[j]) shared += Math.min(left.counts[i++], right.counts[j++]);
      else if (left.keys[i] < right.keys[j]) i++;
      else j++;
    }
    const score = (2 * shared) / (a.ownMarkdown.length + b.ownMarkdown.length + 2);
    const contained =
      a.ownMarkdown &&
      b.ownMarkdown &&
      (a.ownMarkdown.startsWith(b.ownMarkdown) || b.ownMarkdown.startsWith(a.ownMarkdown));
    // Prefix extensions must beat unrelated prose so a short block keeps its ID when text is appended.
    return contained ? Math.max(0.5, score) : score;
  };
  let oldStart = 0,
    nextStart = 0;
  for (const [oldAnchor, nextAnchor] of [...anchors, [old.length, nodes.length]]) {
    const n = oldAnchor - oldStart,
      m = nextAnchor - nextStart;
    // A lone same-flavour pair has no better candidate, so it always keeps its ID; the similarity floor only
    // guards ambiguous multi-block gaps.
    if (
      n === 1 &&
      m === 1 &&
      !old[oldStart].opaque &&
      !nodes[nextStart].opaque &&
      old[oldStart].flavour === nodes[nextStart].flavour
    ) {
      matches.set(nextStart, old[oldStart]);
    } else if (n && m) {
      const band = n * m <= MAX_GAP_CELLS ? Math.max(n, m) : GAP_BAND;
      // Coarse content anchors locate insertions outside the band, including large prefixes and appends.
      const coarseKey = (node: MarkdownSpan) =>
        node.flavour +
        "\n" +
        node.ownMarkdown.trimStart().replace(markdownBlockMarker, "").split(/\s+/).slice(0, 2).join(" ");
      const coarse =
        band === GAP_BAND
          ? orderedMatches(
              old.slice(oldStart, oldAnchor).map(coarseKey),
              nodes.slice(nextStart, nextAnchor).map(coarseKey),
              (a, b) => a === b,
            )
          : [];
      let coarseIndex = 0;
      const centerAt = (i: number) => {
        if (!coarse.length) return Math.round((i * m) / n);
        while (coarseIndex + 1 < coarse.length && coarse[coarseIndex + 1][0] < i) coarseIndex++;
        const [a, b] = coarse[coarseIndex];
        return Math.max(1, Math.min(m, b + 1 + i - (a + 1)));
      };
      const width = Math.min(m + 1, 2 * band + 1);
      // Each row stores its band; omitted columns represent skipped insertions.
      const directions = new Uint8Array((n + 1) * width);
      const starts = new Int32Array(n + 1),
        ends = new Int32Array(n + 1);
      let previous = new Float64Array(m + 1),
        current = new Float64Array(m + 1);
      ends[0] = m;
      for (let i = 1; i <= n; i++) {
        const center = centerAt(i);
        const lo = (starts[i] = Math.max(1, center - band));
        const hi = (ends[i] = Math.min(m, center + band));
        // Insertions can move the next band past this row. Skipped columns retain its last score.
        const previousScore = (j: number) => (j < starts[i - 1] ? 0 : previous[Math.min(j, ends[i - 1])]);
        current[lo - 1] = previousScore(lo - 1);
        for (let j = lo; j <= hi; j++) {
          const up = previousScore(j);
          const diagonal = previousScore(j - 1);
          const score = pairable(oldStart + i - 1, nextStart + j - 1)
            ? similarity(old[oldStart + i - 1], nodes[nextStart + j - 1])
            : 0;
          let best = up,
            direction = 1;
          if (current[j - 1] > best) {
            best = current[j - 1];
            direction = 2;
          }
          // A 0.2 floor retains IDs across the contract's full prose rewrites, while unrelated blocks remain unpaired.
          if (score >= 0.2 && diagonal + score >= best) {
            best = diagonal + score;
            direction = 3;
          }
          current[j] = best;
          directions[i * width + j - lo] = direction;
        }
        [previous, current] = [current, previous];
      }
      const paired: [number, number][] = [];
      let i = n,
        j = ends[n];
      while (i > 0 && j > 0 && j >= starts[i]) {
        j = Math.min(j, ends[i]);
        const direction = directions[i * width + j - starts[i]];
        if (direction === 3) {
          paired.push([oldStart + --i, nextStart + --j]);
        } else if (direction === 1) i--;
        else if (direction === 2) j--;
        else break;
      }
      for (const [i, j] of paired.reverse()) matches.set(j, old[i]);
    }
    if (oldAnchor < old.length) matches.set(nextAnchor, old[oldAnchor]);
    oldStart = oldAnchor + 1;
    nextStart = nextAnchor + 1;
  }
  const ambiguous = stateful
    ? placeAmbiguousState(old, nodes, { oldValues, newValues, oldKeys, newKeys, oldCount, newCount }, matches, stateful)
    : [];
  return { matches, ambiguous };
}

/**
 * Any finite context can repeat, so a block with native state whose key (text plus neighbour) repeats keeps
 * a partner only where its place is certain. A landmark is a block whose text is unique on both sides, or the
 * list start. The certain place is the same offset after the block's nearest preceding landmark across an
 * identical run, or the one copy of its text between that landmark and the next on both sides. Sections run
 * forward from a heading, so a place is never measured from the end, where an inserted heading can sit
 * between. A block that
 * another copy took its place from moves there. One without a certain place gets no partner and is returned.
 * Unannotated copies stay matched freely, and a copy displaced here takes a free copy of the same text.
 */
function placeAmbiguousState(
  old: MarkdownSpan[],
  nodes: MarkdownSpan[],
  values: {
    oldValues: string[];
    newValues: string[];
    oldKeys: string[];
    newKeys: string[];
    oldCount: Map<string, number>;
    newCount: Map<string, number>;
  },
  matches: Map<number, MarkdownSpan>,
  stateful: (node: MarkdownSpan) => boolean,
): MarkdownSpan[] {
  const { oldValues, newValues, oldKeys, newKeys, oldCount, newCount } = values;
  const oldKeyCount = count(oldKeys),
    newKeyCount = count(newKeys);
  const repeatedKey = (key: string) => (oldKeyCount.get(key) ?? 0) > 1 || (newKeyCount.get(key) ?? 0) > 1;
  const index = new Map(old.map((node, i) => [node, i]));
  const partner = new Map<number, number>();
  for (const [j, node] of matches) partner.set(index.get(node)!, j);
  const risky = old
    .map((_, i) => i)
    .filter((i) => {
      const j = partner.get(i);
      return (repeatedKey(oldKeys[i]) || (j !== undefined && repeatedKey(newKeys[j]))) && stateful(old[i]);
    });
  if (!risky.length) return [];

  const unique = (value: string) => oldCount.get(value) === 1 && newCount.get(value) === 1;
  const landmarks = (list: string[]) => {
    const result = new Int32Array(list.length);
    let last = -1;
    list.forEach((value, i) => {
      result[i] = last;
      if (unique(value)) last = i;
    });
    return result;
  };
  const oldLandmark = landmarks(oldValues),
    newLandmark = landmarks(newValues);
  const newAt = new Map<string, number>();
  newValues.forEach((value, j) => unique(value) && newAt.set(value, j));
  const image = (landmark: number) => (landmark < 0 ? -1 : newAt.get(oldValues[landmark])!);
  // The identical run after each landmark, up to the next one. Every region is scanned once.
  const runs = new Map<number, number>();
  const runAfter = (landmark: number) => {
    let length = runs.get(landmark);
    if (length === undefined) {
      const at = image(landmark);
      length = 0;
      for (let i = landmark + 1, j = at + 1; i < oldValues.length && j < newValues.length; i++, j++) {
        if (oldValues[i] !== newValues[j] || unique(oldValues[i])) break;
        length++;
      }
      runs.set(landmark, length);
    }
    return length;
  };
  const place = (o: number) => {
    const landmark = oldLandmark[o],
      t = image(landmark) + o - landmark;
    return runAfter(landmark) >= o - landmark - 1 && t < newValues.length ? t : -1;
  };
  const sections = (list: string[], marks: Int32Array) => {
    const counts = new Map<string, number>(),
      at = new Map<string, number>();
    list.forEach((value, i) => {
      const key = marks[i] + "\0" + value;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      at.set(key, i);
    });
    return { counts, at };
  };
  const oldSections = sections(oldValues, oldLandmark),
    newSections = sections(newValues, newLandmark);
  // Copies of the block's text in its section on each side, and where the last new one is.
  const copies = (o: number) => {
    const landmark = oldLandmark[o],
      key = image(landmark) + "\0" + oldValues[o];
    return {
      before: oldSections.counts.get(landmark + "\0" + oldValues[o])!,
      after: newSections.counts.get(key) ?? 0,
      at: newSections.at.get(key)!,
    };
  };
  // The one copy of the block's text in its section on the new side: -1 for none, -2 for several or a repeat on the old side.
  const sectionCopy = (o: number) => {
    const { before, after, at } = copies(o);
    return before !== 1 ? -2 : after === 0 ? -1 : after === 1 ? at : -2;
  };
  // j holds o's text or, where a copy of that text left o's section, text of the same kind the old side lacks.
  const editOf = (o: number, j: number) => {
    if (newValues[j] === oldValues[o]) return true;
    const { before, after } = copies(o);
    return after < before && !oldCount.has(newValues[j]) && nodes[j].flavour === old[o].flavour && !nodes[j].opaque && !old[o].opaque;
  };
  const certain = (o: number, j: number) =>
    editOf(o, j) && (j === place(o) || (newLandmark[j] === image(oldLandmark[o]) && [-1, j].includes(sectionCopy(o))));
  const target = (o: number) => {
    const t = place(o);
    return t >= 0 && editOf(o, t) ? t : sectionCopy(o);
  };

  const claimed = new Set<number>(),
    unsettled: number[] = [];
  for (const o of risky) {
    const j = partner.get(o);
    if (j !== undefined && certain(o, j)) claimed.add(j);
    else unsettled.push(o);
  }
  for (const o of unsettled) if (partner.has(o)) matches.delete(partner.get(o)!);
  const ambiguous: MarkdownSpan[] = [];
  for (const o of unsettled) {
    const t = target(o),
      holder = t >= 0 ? matches.get(t) : undefined;
    if (t < 0 || claimed.has(t) || (holder && stateful(holder))) ambiguous.push(old[o]);
    else {
      matches.set(t, old[o]);
      claimed.add(t);
    }
  }
  // Unannotated blocks of the moved texts that lost or never had a partner take a free copy of their text.
  const touched = new Set(unsettled.map((o) => oldValues[o])),
    matched = new Set(matches.values()),
    skipped = new Set(ambiguous);
  const spare = new Map<string, number[]>();
  for (let i = old.length - 1; i >= 0; i--)
    if (touched.has(oldValues[i]) && !matched.has(old[i]) && !skipped.has(old[i]) && !stateful(old[i])) {
      const free = spare.get(oldValues[i]) ?? [];
      free.push(i);
      spare.set(oldValues[i], free);
    }
  newValues.forEach((value, j) => {
    const free = matches.has(j) ? undefined : spare.get(value);
    if (free?.length) matches.set(j, old[free.pop()!]);
  });
  return ambiguous;
}

export function trimmableText(delta: { insert?: any; attributes?: Record<string, any> }) {
  return (
    typeof delta.insert === "string" &&
    !delta.attributes?.reference &&
    !delta.attributes?.latex &&
    Object.keys(delta.attributes ?? {}).every((key) => inlineProps.has(key))
  );
}

function textCharacters(text: Y.Text): TextCharacter[] {
  return text.toDelta().flatMap((delta: any) =>
    (typeof delta.insert === "string" ? Array.from(delta.insert) : [delta.insert]).map((insert: any) => ({
      insert,
      attributes: delta.attributes ?? {},
    })),
  );
}

export function textOperations(
  target: Y.Text,
  from: Y.Text,
  { trim = false, baseline = target }: { trim?: boolean; baseline?: Y.Text } = {},
): { operations: Operation[]; lostState: string[] } {
  const old = textCharacters(target);
  let desired = textCharacters(from),
    before = textCharacters(baseline);
  if (trim) {
    let start = 0,
      end = old.length;
    while (start < end && trimmableText(old[start]) && /\s/.test(old[start].insert)) start++;
    while (end > start && trimmableText(old[end - 1]) && /\s/.test(old[end - 1].insert)) end--;
    // concat, not spread arguments: a spread call throws RangeError past about 100k characters.
    desired = old.slice(0, start).concat(desired, old.slice(end));
    before = old.slice(0, start).concat(before, old.slice(end));
  }
  const equal = (a: TextCharacter, b: TextCharacter) =>
    a.insert === b.insert || (typeof a.insert !== "string" && typeof b.insert !== "string" && same(a.insert, b.insert));
  const projected =
    old.length === before.length && old.every((char, i) => equal(char, before[i]))
      ? new Map(old.map((_, i) => [i, i]))
      : new Map(orderedMatches(old, before, equal));
  // Plain text has no native attributes to retain. Trim common edges once, then bulk-replace the middle.
  const matches = orderedMatches(old, desired, equal, nativeTextState(old).length ? MAX_EDIT_DISTANCE : 0);
  const lostState = new Set<string>();
  const offsets = (characters: TextCharacter[]) => {
    const result = [0];
    for (const char of characters)
      result.push(result.at(-1)! + (typeof char.insert === "string" ? char.insert.length : 1));
    return result;
  };
  const oldOffsets = offsets(old),
    nextOffsets = offsets(desired);
  const delta: { insert?: any; delete?: number; retain?: number; attributes?: Record<string, any> }[] = [];
  let oldStart = 0,
    nextStart = 0;
  for (const [i, j] of [...matches, [old.length, desired.length]]) {
    const deleted = old.slice(oldStart, i);
    for (const state of nativeTextState(deleted)) lostState.add(state);
    const inserted = desired.slice(nextStart, j);
    for (let k = 0; k < inserted.length;) {
      const char = inserted[k];
      if (typeof char.insert !== "string") {
        delta.push({ insert: char.insert, attributes: char.attributes });
        k++;
        continue;
      }
      let run = char.insert;
      for (k++; k < inserted.length; k++) {
        const following = inserted[k];
        if (typeof following.insert !== "string" || !same(following.attributes, char.attributes)) break;
        run += following.insert;
      }
      delta.push({ insert: run, attributes: char.attributes });
    }
    const length = oldOffsets[i] - oldOffsets[oldStart];
    // Inserting before deleting keeps concurrent typing at the old range's end after the replacement.
    if (length) delta.push({ delete: length });
    if (i < old.length) {
      const attributes: Record<string, any> = {};
      for (const key of inlineProps) {
        const previous = (before[projected.get(i) ?? -1] ?? old[i]).attributes[key],
          value = desired[j].attributes[key];
        if (!same(previous ?? null, value ?? null)) {
          const reference = old[i].attributes.reference;
          if (
            key === "reference" &&
            reference &&
            value &&
            reference.type === value.type &&
            reference.pageId === value.pageId
          )
            attributes[key] = {
              ...reference,
              ...value,
              ...(Object.hasOwn(reference, "title") ? { title: value.contractLabel ?? value.pageId } : {}),
            };
          else {
            if (key === "reference")
              for (const state of nativeTextState([{ insert: old[i].insert, attributes: { reference } }]))
                lostState.add(state);
            attributes[key] = value ?? null;
          }
        }
      }
      const retain = nextOffsets[j + 1] - nextOffsets[j],
        previous = delta.at(-1);
      if (previous?.retain && same(previous.attributes ?? {}, attributes)) previous.retain += retain;
      else delta.push({ retain, ...(Object.keys(attributes).length ? { attributes } : {}) });
    }
    oldStart = i + 1;
    nextStart = j + 1;
  }
  return { operations: [() => target.applyDelta(delta, { sanitize: false })], lostState: [...lostState] };
}
