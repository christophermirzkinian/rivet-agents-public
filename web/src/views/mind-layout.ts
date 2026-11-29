// Rivet's mind, laid out with meaning. No free physics: the same graph always lands in the same place.
//   - the middle: the index, with any other always-loaded file in one column through it;
//   - a band round that: the memories the index loads that no topic holds;
//   - a circle of topics, side by side in their group, each with its memories in a disc round it;
//   - notes and decisions in a small disc round what they link to.

export interface LayoutNode {
  id: string;
  kind: string;
  label: string;
  r: number;
}
export interface LayoutLink {
  source: string;
  target: string;
  kind: string;
}
export interface Point {
  x: number;
  y: number;
}
export interface GroupMark {
  label: string;
  x: number;
  y: number;
  /** Where the name may go, best first. */
  spots: Point[];
}

/** The topic groups round the circle, in order, and the topics each holds. A topic in none goes in the last. */
export const MIND_GROUPS: { label: string; topics: string[] }[] = [{ label: "Topics", topics: [] }];

const ASKS = "hub:asks";
const DESK_ORDER: string[] = [];
/** Room per dot in a disc, and the gaps between discs. */
const STEP = 9;
const GAP = 26;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** `ids` on a sunflower round (cx, cy), from radius `inner` out; returns the outer radius used. */
function sunflower(ids: string[], cx: number, cy: number, inner: number, at: Map<string, Point>, turn = 0): number {
  // Equal area per dot: radius² grows by STEP² per dot over the inner circle.
  let outer = inner;
  ids.forEach((id, i) => {
    const rad = Math.sqrt(inner * inner + (i + 0.5) * STEP * STEP * 1.15);
    const a = turn + i * GOLDEN;
    at.set(id, { x: cx + rad * Math.cos(a), y: cy + rad * Math.sin(a) });
    outer = rad;
  });
  return outer + STEP / 2;
}
const discRadius = (count: number, inner: number) => Math.sqrt(inner * inner + count * STEP * STEP * 1.15) + STEP / 2;

/** Where every node sits, and where each group's name goes. Deterministic: ties break on id. */
/** `stretch` draws the circle of topics taller than wide (height ÷ width of the screen, 1 to 1.6), so a phone is filled. */
export function layoutMind(nodes: LayoutNode[], links: LayoutLink[], stretch = 1): { at: Map<string, Point>; groups: GroupMark[] } {
  stretch = Math.min(1.6, Math.max(1, stretch));
  const at = new Map<string, Point>();
  const node = new Map(nodes.map((n) => [n.id, n]));
  const sorted = [...nodes].sort(byId);
  // What each node hangs off. The export keeps one link per pair, of either kind and either way round, so a topic's own
  // memory can come as a backlink (as the list reads it); hub links count first.
  const hubOf = new Map<string, string[]>();
  const isHub = (id: string) => node.get(id)?.kind === "hub" || node.get(id)?.kind === "dechub";
  const pairKey = (l: LayoutLink) => `${l.kind === "hub" ? 0 : 1}\n${l.source}\n${l.target}`;
  for (const l of [...links].sort((a, b) => byId({ id: pairKey(a) }, { id: pairKey(b) }))) {
    if (l.kind !== "hub" && l.kind !== "wikilink") continue;
    const [hub, member] = isHub(l.source) && (l.kind === "hub" || !isHub(l.target)) ? [l.source, l.target] : isHub(l.target) && !isHub(l.source) ? [l.target, l.source] : [];
    if (hub && member) hubOf.set(member, [...(hubOf.get(member) ?? []), hub]);
  }
  const neighbours = new Map<string, string[]>();
  for (const l of links) {
    neighbours.set(l.source, [...(neighbours.get(l.source) ?? []), l.target]);
    neighbours.set(l.target, [...(neighbours.get(l.target) ?? []), l.source]);
  }

  // Topics: every hub but the asks; groups in MIND_GROUPS order, then any unlisted topic in the last group.
  const topics = sorted.filter((n) => n.kind === "hub" && n.id !== ASKS);
  const groupOf = new Map<string, number>();
  MIND_GROUPS.forEach((g, i) => g.topics.forEach((t) => groupOf.set(t, i)));
  const ring = MIND_GROUPS.map((g) => g.topics.filter((t) => node.has(t)));
  const last = ring[ring.length - 1]!;
  for (const t of topics) if (!groupOf.has(t.id)) last.push(t.id);

  // A memory goes in the disc of its first topic, the archive last; one with none goes in the core band.
  const members = new Map<string, string[]>(topics.map((t) => [t.id, []]));
  const core: string[] = [];
  for (const n of sorted.filter((one) => one.kind === "memory")) {
    const hubs = (hubOf.get(n.id) ?? []).filter((h) => members.has(h));
    const home = hubs.find((h) => h !== "memory-archive-index") ?? hubs[0];
    if (home) members.get(home)!.push(n.id);
    else core.push(n.id);
  }

  // Decision hubs, when the graph has them: each beside the topic it hangs off, one with none on the circle.
  const decHubs = sorted.filter((n) => n.kind === "dechub");
  const decsOf = new Map<string, string[]>();
  for (const d of decHubs) {
    const topic = (hubOf.get(d.id) ?? []).find((h) => members.has(h)) ?? "";
    decsOf.set(topic, [...(decsOf.get(topic) ?? []), d.id]);
  }
  const notes = (hub: string) => sorted.filter((n) => n.kind === "decision" && (hubOf.get(n.id) ?? []).includes(hub)).map((n) => n.id);

  // The middle: the always-loaded files in one column, the index (the first) in the middle of it, so each name fits
  // under its dot at any zoom.
  const CENTRE = sorted.find((n) => n.kind === "context")?.id ?? "";
  const desk = DESK_ORDER.filter((id) => node.has(id) && id !== CENTRE);
  for (const n of sorted) if (n.kind === "context" && n.id !== CENTRE && !desk.includes(n.id)) desk.push(n.id);
  const column = [...desk.slice(0, Math.floor(desk.length / 2)), CENTRE, ...desk.slice(Math.floor(desk.length / 2))].filter((id) => node.has(id));
  const middle = Math.max(0, column.indexOf(CENTRE));
  // Tall enough that each name clears the next at the whole map's zoom on a 320-wide phone.
  const ROW = 200;
  column.forEach((id, i) => at.set(id, { x: 0, y: (i - middle) * ROW }));
  const deskR = Math.max(middle, column.length - 1 - middle) * ROW;
  // The asks and their chats and PRs in a band round the desk, then the core rules in a band round that.
  const askSide = sorted.filter((n) => n.kind === "ask" || n.kind === "chat" || n.kind === "pr").map((n) => n.id);
  const askOuter = askSide.length ? sunflower(askSide, 0, 0, deskR + 24, at) : deskR + 24;
  const coreInner = askOuter + 14;
  const coreOuter = core.length ? sunflower(core, 0, 0, coreInner, at, 0.3) : coreInner;

  // Unplaced decision products (no topic) take a slot on the circle like a topic.
  const loose = decsOf.get("") ?? [];
  last.push(...loose);
  const slotR = new Map<string, number>();
  for (const t of ring.flat()) {
    const own = members.get(t) ?? notes(t);
    // As wide as its own disc or the widest of its decisions' discs along the same spoke, so no two spokes' discs meet.
    const decs = (members.has(t) ? decsOf.get(t) ?? [] : []).map((d) => discRadius(notes(d).length, (node.get(d)?.r ?? 6) + 6));
    slotR.set(t, Math.max(discRadius(own.length, (node.get(t)?.r ?? 10) + 8), ...decs));
  }
  const groupGap = GAP * 2.5;
  const around = ring.flat().reduce((sum, t) => sum + 2 * slotR.get(t)! + GAP, 0) + groupGap * ring.filter((g) => g.length).length;
  const maxDisc = Math.max(0, ...slotR.values());
  const ringR = Math.max(coreOuter + maxDisc + GAP, around / (2 * Math.PI));
  const groups: GroupMark[] = [];
  let arc = 0;
  ring.forEach((g, gi) => {
    if (!g.length) return;
    const start = arc;
    for (const t of g) {
      const rt = slotR.get(t)!;
      arc += rt;
      const a = -Math.PI / 2 + arc / ringR;
      const cx = ringR * Math.cos(a);
      const cy = ringR * Math.sin(a) * stretch;
      at.set(t, { x: cx, y: cy });
      const own = members.get(t) ?? notes(t);
      sunflower(own, cx, cy, (node.get(t)?.r ?? 10) + 8, at, a);
      // This topic's decisions, each product in a disc along the same spoke: inward while the space between the core
      // band and the circle has room, then outward.
      let inner = ringR - rt - GAP / 2;
      let outer = ringR + rt + GAP / 2;
      for (const d of members.has(t) ? decsOf.get(t) ?? [] : []) {
        const list = notes(d);
        const dr = discRadius(list.length, (node.get(d)?.r ?? 6) + 6);
        let along: number;
        // Inward only where the spokes are still far enough apart for the disc (they close in toward the middle).
        if (inner - 2 * dr >= coreOuter + GAP && dr <= (rt * (inner - dr)) / ringR) {
          along = inner - dr;
          inner -= 2 * dr + GAP / 2;
        } else {
          along = outer + dr;
          outer += 2 * dr + GAP / 2;
        }
        const dx = cx + (along - ringR) * Math.cos(a);
        const dy = cy + (along - ringR) * Math.sin(a);
        at.set(d, { x: dx, y: dy });
        sunflower(list, dx, dy, (node.get(d)?.r ?? 6) + 6, at, a);
      }
      arc += rt + GAP;
    }
    // The group's name sits on the circle, in the middle of its stretch, or nearer an end where the middle is taken; on a
    // narrow phone, where the names are wide beside the map, just outside the circle.
    const fractions = [0.5, 0.3, 0.7, 0.15, 0.85];
    const spots = [1, 1.15, 1.3, 1.45, 1.6, 1.8].flatMap((out) =>
      fractions.map((f) => {
        const a = -Math.PI / 2 + (start + f * (arc - GAP - start)) / ringR;
        return { x: out * ringR * Math.cos(a), y: out * ringR * Math.sin(a) * stretch };
      }),
    );
    groups.push({ label: MIND_GROUPS[gi]!.label, ...spots[0]!, spots });
    arc += groupGap;
  });

  // Anything left (a kind added later, a note with no hub): in a small disc round the first neighbour placed; with none,
  // in a band outside the circle. Each gets its own spot.
  const near = new Map<string, string[]>();
  for (const n of sorted.filter((one) => !at.has(one.id))) {
    const anchor = [...(neighbours.get(n.id) ?? [])].sort().find((id) => at.has(id)) ?? "";
    near.set(anchor, [...(near.get(anchor) ?? []), n.id]);
  }
  for (const [anchor, ids] of [...near].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!anchor) {
      sunflower(ids, 0, 0, (ringR + maxDisc + GAP) * stretch, at);
      continue;
    }
    const p = at.get(anchor)!;
    sunflower(ids, p.x, p.y, (node.get(anchor)?.r ?? 6) + STEP, at);
  }
  return { at, groups };
}
