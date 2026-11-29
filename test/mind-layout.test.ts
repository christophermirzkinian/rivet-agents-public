import { describe, expect, it } from "vitest";

import { layoutMind, type LayoutLink, type LayoutNode } from "../web/src/views/mind-layout.js";

// The map's fixed layout: the index in the middle, the memories it loads round it, the topics on a circle with their
// memories, notes by what they link to, and the same picture every time.

function graph(): { nodes: LayoutNode[]; links: LayoutLink[] } {
  const nodes: LayoutNode[] = [];
  const links: LayoutLink[] = [];
  const add = (id: string, kind: string, r = 4) => nodes.push({ id, kind, label: id, r });
  const link = (source: string, target: string, kind: string) => links.push({ source, target, kind });
  add("index", "context", 10);
  for (const t of ["topic-plants", "topic-books", "topic-kitchen"]) {
    add(t, "hub", 9);
    link("index", t, "loaded");
    for (let i = 0; i < 12; i++) {
      add(`${t}/m${i}`, "memory");
      link(t, `${t}/m${i}`, "hub");
    }
  }
  for (let i = 0; i < 10; i++) {
    add(`core${i}`, "memory");
    link("index", `core${i}`, "loaded");
  }
  // A memory its topic holds only by a backlink, notes by one memory, and notes linked to nothing.
  add("back", "memory");
  link("back", "topic-books", "wikilink");
  for (const id of ["note:a", "note:b", "note:c", "note:d"]) add(id, "note");
  link("note:a", "core3", "wikilink");
  link("note:b", "core3", "wikilink");
  return { nodes, links };
}
const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

describe("layoutMind", () => {
  it("places every node, the same way whatever order they come in, each in its own spot", () => {
    const { nodes, links } = graph();
    const one = layoutMind(nodes, links, 1.4);
    const two = layoutMind([...nodes].reverse(), [...links].reverse(), 1.4);
    expect(one.at.size).toBe(nodes.length);
    for (const n of nodes) expect(two.at.get(n.id)).toEqual(one.at.get(n.id));
    expect(two.groups).toEqual(one.groups);
    const spots = new Set([...one.at.values()].map((p) => `${Math.round(p.x)},${Math.round(p.y)}`));
    expect(spots.size).toBe(one.at.size);
  });

  it("puts the index in the middle, the memories it loads round it, and the topics outside them", () => {
    const { nodes, links } = graph();
    const { at } = layoutMind(nodes, links);
    const o = { x: 0, y: 0 };
    expect(at.get("index")).toEqual(o);
    const coreR = Math.max(...nodes.filter((n) => n.id.startsWith("core")).map((n) => dist(at.get(n.id)!, o)));
    for (const t of ["topic-plants", "topic-books", "topic-kitchen"]) expect(dist(at.get(t)!, o)).toBeGreaterThan(coreR);
  });

  it("keeps each topic's memories by it, a backlinked one too, and notes by what they link to", () => {
    const { nodes, links } = graph();
    const { at } = layoutMind(nodes, links);
    const topics = ["topic-plants", "topic-books", "topic-kitchen"];
    const nearest = (id: string) => topics.reduce((best, t) => (dist(at.get(id)!, at.get(t)!) < dist(at.get(id)!, at.get(best)!) ? t : best));
    for (const t of topics) for (let i = 0; i < 12; i++) expect(nearest(`${t}/m${i}`)).toBe(t);
    expect(nearest("back")).toBe("topic-books");
    for (const id of ["note:a", "note:b"]) expect(dist(at.get(id)!, at.get("core3")!)).toBeLessThan(40);
  });
});
