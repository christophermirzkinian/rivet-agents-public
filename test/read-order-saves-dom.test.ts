// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditEntry } from "../src/shared/command.js";
import type { Job, JobsResponse } from "../src/shared/jobs.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const job = (name: string, state: Job["state"] = "active"): Job => ({
  id: "j-aaaaaaaa", name, state, words: "Check the app", kind: "check",
  check: { probe: "up", app: "notes-app", where: "mac", onRed: "card" },
  when: { every: "day", at: "07:00" }, cards: "red", createdAt: "2026-11-01T00:00:00.000Z", activeSince: "2026-11-01T00:00:00.000Z",
  whenText: "Daily 7:00am", nextRun: null, lastRun: null, runs: [], redStreak: 1, owned: false,
});
const jobs = (name: string, state: Job["state"] = "active"): JobsResponse => ({ at: "2026-11-26T00:00:00.000Z", jobs: [job(name, state)], limits: { active: state === "active" ? 1 : 0, maxActive: 10, tasksToday: 0, maxTasksToday: 6 } });
const cleanup: (() => void)[] = [];

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("{}", { status: 404, headers: { "content-type": "application/json" } }))));
  document.body.replaceChildren();
});
afterEach(() => {
  cleanup.splice(0).reverse().forEach((stop) => stop());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});


describe("header search", () => {
  // The workers, Ops and the timeline stay out: their failed reads are named in the status line (search-unread-dom).
  beforeEach(async () => {
    const api = await import("../web/src/api.js");
    const out = () => new Promise<never>(() => {});
    vi.spyOn(api, "getWorkers").mockImplementation(out);
    vi.spyOn(api, "getOps").mockImplementation(out);
    vi.spyOn(api, "getTimeline").mockImplementation(out);
  });

  it("a history search that fails says so with Try again, never \"No matches.\"", async () => {
    vi.useFakeTimers();
    cleanup.push(() => vi.useRealTimers());
    const api = await import("../web/src/api.js");
    const history = vi.spyOn(api, "searchHistory").mockRejectedValueOnce(new api.ApiError(503, "down")).mockResolvedValue({ results: [] });
    // As the app loads them: Ops first, whose imports register their search sources.
    await import("../web/src/views/ops.js");
    const search = await import("../web/src/views/search.js");
    // Chat's own history search reads the server too; here it finds nothing.
    search.registerSearchSource("chat-history", () => []);
    const root = document.createElement("div");
    document.body.append(root);
    cleanup.push(search.unmount);
    search.mount(root);
    const input = root.querySelector<HTMLInputElement>(".srch-input")!;
    const status = () => root.querySelector(".srch-status")!.textContent;
    const retry = () => root.querySelector<HTMLButtonElement>('[data-use="search.retry"]')!;
    input.value = "zzqx";
    input.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(300);
    expect(status()).toBe("Couldn't search history.");
    expect(retry().hidden).toBe(false);
    retry().click();
    // Hidden while it runs, so a second press can't start another search.
    expect(retry().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(history).toHaveBeenCalledTimes(2);
    expect(status()).toBe("No matches.");
    expect(retry().hidden).toBe(true);
    // Typing hides it at once too: it never shows for words not yet searched.
    history.mockRejectedValueOnce(new api.ApiError(503, "down"));
    input.value = "zzqxy";
    input.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(300);
    expect(retry().hidden).toBe(false);
    input.value = "zzqx";
    input.dispatchEvent(new Event("input"));
    expect(retry().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(history).toHaveBeenCalledTimes(4);
    expect(status()).toBe("No matches.");
    expect(retry().hidden).toBe(true);
  });

  it("a source whose server read fails (Chat's history) says so too, under the matches the others found", async () => {
    vi.useFakeTimers();
    cleanup.push(() => vi.useRealTimers());
    const api = await import("../web/src/api.js");
    vi.spyOn(api, "searchHistory").mockResolvedValue({ results: [] });
    await import("../web/src/views/ops.js");
    const search = await import("../web/src/views/search.js");
    search.registerSearchSource("chat-history", () => Promise.reject(new api.ApiError(503, "down")));
    search.registerSearchSource("fixture", () => [{ kind: "card", key: "card:zzqx", title: "zzqx card", detail: "", open: { type: "tab", tab: "feed" } }] as never);
    const root = document.createElement("div");
    document.body.append(root);
    cleanup.push(search.unmount);
    search.mount(root);
    const input = root.querySelector<HTMLInputElement>(".srch-input")!;
    input.value = "zzqx";
    input.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(300);
    expect(root.querySelector(".srch-status")!.textContent).toBe("1 match. Couldn't search history.");
    expect(root.querySelector<HTMLButtonElement>('[data-use="search.retry"]')!.hidden).toBe(false);
    expect(root.querySelectorAll(".srch-hit")).toHaveLength(1);
  });

  it("a source that reads only memory and throws is left out, never called a failed history search", async () => {
    vi.useFakeTimers();
    cleanup.push(() => vi.useRealTimers());
    const api = await import("../web/src/api.js");
    vi.spyOn(api, "searchHistory").mockResolvedValue({ results: [] });
    await import("../web/src/views/ops.js");
    const search = await import("../web/src/views/search.js");
    search.registerSearchSource("chat-history", () => []);
    search.registerSearchSource("fixture", () => {
      throw new Error("bad row");
    });
    const root = document.createElement("div");
    document.body.append(root);
    cleanup.push(search.unmount);
    search.mount(root);
    const input = root.querySelector<HTMLInputElement>(".srch-input")!;
    input.value = "zzqx";
    input.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(300);
    expect(root.querySelector(".srch-status")!.textContent).toBe("No matches.");
    expect(root.querySelector<HTMLButtonElement>('[data-use="search.retry"]')!.hidden).toBe(true);
  });
});

async function jobsHarness() {
  const view = await import("../web/src/views/scheduled.js");
  const sheet = await import("../web/src/views/sheet.js");
  cleanup.push(sheet.closeSheet);
  const reads: ReturnType<typeof deferred<JobsResponse>>[] = [];
  vi.spyOn(view.jobsApi, "get").mockImplementation(() => {
    const read = deferred<JobsResponse>();
    reads.push(read);
    return read.promise;
  });
  return { view, reads };
}

describe("job read ordering", () => {
  it.each(["success", "failure"])("ignores an older %s after a newer load", async (outcome) => {
    const { view, reads } = await jobsHarness();
    const first = view.loadJobs();
    const second = view.loadJobs();
    reads[1]!.resolve(jobs("New reading"));
    await second;
    if (outcome === "success") reads[0]!.resolve(jobs("Old reading"));
    else reads[0]!.reject(new Error("old read failed"));
    await first;
    expect(view.redJobsEl().textContent).toContain("New reading");
    expect(view.redJobsEl().textContent).not.toContain("Couldn't read the jobs again.");
  });

  it("invalidates polls started before a pause completes", async () => {
    const { view, reads } = await jobsHarness();
    const cmd = await import("../web/src/command-api.js");
    let complete!: (entry: AuditEntry) => void;
    vi.spyOn(cmd, "followAction").mockImplementation((_id, next) => { complete = next; return () => {}; });
    const entry: AuditEntry = { id: "action-pause", clientId: "pause-test", kind: "job", at: "2026-11-26T00:00:00.000Z", updatedAt: "2026-11-26T00:00:00.000Z", status: "queued" };
    vi.spyOn(view.jobsApi, "change").mockResolvedValue(entry);
    view.openRedJobs();
    reads[0]!.resolve(jobs("Check app"));
    await flush();
    document.querySelector<HTMLButtonElement>('[data-use="scheduled.pause"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-use="scheduled.confirm"]')!.click();
    await flush();
    // Reopening the sheet and acknowledging the command both read before completion.
    expect(reads).toHaveLength(3);
    complete({ ...entry, status: "succeeded" });
    expect(reads).toHaveLength(4);
    reads[3]!.resolve(jobs("Check app", "paused"));
    await flush();
    reads[1]!.resolve(jobs("Check app"));
    reads[2]!.reject(new Error("old poll failed"));
    await flush();
    expect(view.jobsView()!.jobs[0]!.state).toBe("paused");
    expect(document.body.textContent).toContain("No job is red now.");
    expect(document.body.textContent).not.toContain("Couldn't read the jobs again.");
  });
});
