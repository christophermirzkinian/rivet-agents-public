import { describe, expect, it } from "vitest";

// @ts-expect-error the bridge is plain ESM without type declarations
import { boundTickets, MAX_MERGED, MAX_PRS, MAX_RUNS } from "../bridge/lib/ops/github.mjs";
// @ts-expect-error the bridge is plain ESM without type declarations
import { IMAGES_MAX } from "../bridge/lib/ops/pr-ticket.mjs";
import { OPS_MAX_BYTES } from "../src/server/ops/schema.js";
import { TICKET_LEAD_MAX, TICKET_OUTCOME_MAX, TICKET_POINT_MAX, TICKET_POINTS_MAX, TICKET_PROBLEM_MAX } from "../src/shared/ticket.js";

describe("the GitHub snapshot's tickets", () => {
  it("keep the snapshot under the server's limit with every PR at the count caps carrying a full ticket of three-byte letters", () => {
    const text = (max: number) => "€".repeat(max);
    const ticket = {
      problem: text(TICKET_PROBLEM_MAX),
      plan: { lead: text(TICKET_LEAD_MAX), points: Array.from({ length: TICKET_POINTS_MAX }, () => text(TICKET_POINT_MAX)) },
      outcome: text(TICKET_OUTCOME_MAX),
      summary: text(TICKET_OUTCOME_MAX),
      images: Array.from({ length: 6 }, (_, i) => ({ sha256: String(i).repeat(64), type: "image/png" })),
      rounds: 1000,
      visual: true,
    };
    const at = "2026-11-29T01:00:00.000Z";
    const title = "Rivet tickets: a title of the length real PR titles run to, well past the median".padEnd(120, ".");
    const prs = Array.from({ length: MAX_PRS }, (_, i) => ({
      repo: "example-org/example-repo",
      number: 9000 + i,
      title,
      url: `https://github.com/example-org/example-repo/pull/${9000 + i}`,
      draft: false,
      author: "sam",
      labels: ["ready", "tier:standard"],
      headAt: at,
      updatedAt: at,
      branch: `ticket/branch-${i}`,
      checks: { state: "pass", passed: 40, failed: 0, pending: 0, failing: [] },
      headSha: "a".repeat(40),
      ticket,
    }));
    const merged = Array.from({ length: MAX_MERGED }, (_, i) => ({
      repo: "example-org/example-repo",
      number: 8000 + i,
      title,
      url: `https://github.com/example-org/example-repo/pull/${8000 + i}`,
      mergedAt: at,
      mergeSha: "b".repeat(40),
      author: "sam",
      branch: `ticket/merged-${i}`,
      ticket,
    }));
    const runs = Array.from({ length: MAX_RUNS }, (_, i) => ({
      repo: "example-org/example-repo",
      id: 1e10 + i,
      attempt: 1,
      workflow: "CI",
      title,
      status: "completed",
      conclusion: "success",
      event: "pull_request",
      sha: "c".repeat(40),
      url: `https://github.com/example-org/example-repo/actions/runs/${1e10 + i}`,
      createdAt: at,
      updatedAt: at,
    }));
    const snapshot = boundTickets({ at, prs, runs, runners: null, queue: null, merged, closed: null, sources: {} });
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(OPS_MAX_BYTES);
    // With fewer merged PRs listed there is room, and the open PRs' tickets go first.
    const room = boundTickets({ at, prs, runs, runners: null, queue: null, merged: merged.slice(0, 100), closed: null, sources: {} });
    expect(Buffer.byteLength(JSON.stringify(room))).toBeLessThan(OPS_MAX_BYTES);
    expect(room.prs.filter((pr: { ticket?: unknown }) => pr.ticket).length).toBeGreaterThan(0);
  });

  it("stay under the limit on the body sent, after each still becomes a media ref, and with a base past the limit", () => {
    const at = "2026-11-29T01:00:00.000Z";
    const ticket = {
      problem: "€".repeat(TICKET_PROBLEM_MAX),
      imageUrls: Array.from({ length: IMAGES_MAX }, (_, i) => `https://github.com/o/r/releases/download/s/${i}.png`),
      visual: true,
    };
    const long = "😀".repeat(256);
    const merged = Array.from({ length: MAX_MERGED }, (_, i) => ({ repo: "example-org/example-repo", number: 8000 + i, title: long, url: long, mergedAt: at, author: long, branch: long, ticket }));
    const prs = Array.from({ length: MAX_PRS }, (_, i) => ({ repo: "example-org/example-repo", number: 9000 + i, title: "t".repeat(120), branch: `ticket/branch-${i}`, author: i % 2 ? "sam" : "someone", draft: i % 5 === 0, ticket }));
    const sent = boundTickets({ at, prs, runs: [], runners: null, queue: null, merged, closed: null, sources: {} });
    expect(sent.merged.length).toBeLessThan(MAX_MERGED);
    for (const pr of [...sent.prs, ...sent.merged]) {
      if (!pr.ticket?.imageUrls) continue;
      pr.ticket.images = pr.ticket.imageUrls.map((_: string, i: number) => ({ sha256: String(i % 10).repeat(64), type: "image/jpeg" }));
      delete pr.ticket.imageUrls;
    }
    expect(Buffer.byteLength(JSON.stringify(sent))).toBeLessThan(OPS_MAX_BYTES);
    expect(sent.prs.every((pr: { ticket?: { visual?: boolean } }) => pr.ticket?.visual)).toBe(true);
  });
});
