import { describe, expect, it } from "vitest";
import { machineText, macReason, ownerRunLine } from "../src/shared/machine-text.js";
import { machineText as webMachineText } from "../web/src/dom.js";

describe("the Mac's reason as the server keeps it", () => {
  it.each([
    "The Mac could not do it: ENOENT: no such file or directory, open '/x/job.plist'",
    "could not switch it: Error: spawn launchctl EACCES",
    "SQLITE_BUSY: database is locked",
    "TypeError: fetch failed",
    "could not move it: at run (/x/y.mjs:1:2)",
    "The Mac could not do it: ENOSPC: no space left on device, open '/x/job.plist'",
    "The Mac could not do it: EROFS: read-only file system",
    "could not switch it: open ~/Library/job.plist failed",
    "The Mac could not do it: launchctl exit 5",
    "merge failed: Unexpected end of JSON input",
    "The Mac could not do it: EIO: i/o error, write",
    "could not switch it: open ~/Library/x/job.plist",
    "could not switch it: cwd:/tmp/x",
    "could not switch it: file:///tmp/x/job.plist",
    "The Mac could not do it: launchctl exit ? SIGKILL",
    "merge failed: gh exit ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    "Merged, but not deployed: Unterminated string in JSON at position 4096",
    "merge failed: Unexpected non-whitespace character after JSON at position 3",
    'merge failed: "undefined" is not valid JSON',
    "The Mac could not do it: Cannot read properties of undefined (reading 'when')",
    "could not switch it: run is not a function",
    "merge failed: getaddrinfo EAI_AGAIN api.github.com",
    'merge failed: gh timed out: Post "https://api.github.com/graphql": context deadline exceeded',
    "could not switch it: open /Applications/x.app failed",
  ])("leaves out a reason carrying a raw error: %s", (reason) => {
    expect(machineText(reason)).toBe(true);
    expect(macReason(reason, "the fallback")).toBe("the fallback");
  });

  it("keeps a sentence, trimmed, and says the fallback for one missing, blank or not a string", () => {
    expect(macReason("  The Mac could not do it: launchctl refused it.  ", "x")).toBe("The Mac could not do it: launchctl refused it.");
    expect(macReason("the head changed since you looked: it is now ccccccc", "x")).toBe("the head changed since you looked: it is now ccccccc");
    expect(macReason("Merged, but the deploy timed out: try again from the board", "x")).toBe("Merged, but the deploy timed out: try again from the board");
    expect(macReason("Press Exit 2 times to leave", "x")).toBe("Press Exit 2 times to leave");
    const alarm = "PR #1 is on hold: all work stopped until the owner clears ~/.hold/STOP";
    expect(macReason(alarm, "x")).toBe(alarm);
    expect(macReason(undefined, "x")).toBe("x");
    expect(macReason("   ", "x")).toBe("x");
    expect(macReason(42, "x")).toBe("x");
  });

  it("gives the owner a job run's line whole when it is a sentence, else a plain line for its result, never a part", () => {
    const red = (line: string | null | undefined) => ownerRunLine({ line, result: "red" });
    expect(red("The check could not run: ENOENT: no such file or directory, open '/x/package.json'")).toBe("It failed.");
    // A part cut before the error could read green on a red run.
    expect(red("Sign-in works. The save button throws TypeError. Uploads are blocked.")).toBe("It failed.");
    expect(red("All uploads finished (except batch_id 42, still pending)")).toBe("It failed.");
    expect(red("Did not finish in 30 min, so it was stopped. The look into it: the chat never reported (claude exited 1: Error: boom).")).toBe("It failed.");
    expect(red('{"code":1}')).toBe("It failed.");
    // A red the server reads as money says so (its view's money flag), so a money red never reads as any red.
    expect(ownerRunLine({ line: "Failed: sync_job EBADF", result: "red" }, true)).toBe("It failed, and it is about money.");
    expect(ownerRunLine({ line: "Failed: sync_job EBADF", result: "skipped" }, true)).toBe("It was skipped.");
    expect(ownerRunLine({ line: "Failed: 2 of 9 sims out of range.", result: "red" }, true)).toBe("Failed: 2 of 9 sims out of range.");
    for (const line of ["The check could not run.", "Failed with exit code 1.", "Failed: 2 of 9 sims out of range.", "app is down: https://app.example answered 503."]) expect(red(line)).toBe(line);
    expect(red(undefined)).toBe("It failed.");
    expect(ownerRunLine({ line: "  ", result: "missed" })).toBe("It did not run.");
    expect(ownerRunLine({ line: "Passed: TypeError: x", result: "green" })).toBe("It passed.");
    expect(ownerRunLine({ line: "skipped: SQLITE_BUSY: database is locked", result: "skipped" })).toBe("It was skipped.");
  });

  it("is the same rule the app's screens use", () => {
    expect(webMachineText).toBe(machineText);
  });
});
