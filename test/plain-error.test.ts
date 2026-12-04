// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { ApiError, NoPlan } from "../web/src/api.js";
import { describe as describeError, ownerWords, SOMETHING_WENT_WRONG } from "../web/src/dom.js";

// A failed action shows a sentence the server meant for the owner, never api's generic "Request failed (N)" or
// the server's raw internals.
describe("describe: a failure in plain words", () => {
  it("keeps a sentence the server sent on purpose, as a sentence", () => {
    expect(describeError(new ApiError(503, "the Mac bridge is offline"))).toBe("The Mac bridge is offline.");
    expect(describeError(new ApiError(409, "that card is answered already: make a new card"))).toBe("That card is answered already: make a new card.");
    expect(describeError(new ApiError(413, "Those photos come to more than 40 MB together. Send some of them in another message."))).toBe(
      "Those photos come to more than 40 MB together. Send some of them in another message.",
    );
  });

  it("gives the fallback for api's generic words and the server's catch-all", () => {
    expect(describeError(new ApiError(500, "Request failed (500)"))).toBe(SOMETHING_WENT_WRONG);
    expect(describeError(new ApiError(502, "Request failed (502)"), "Not saved. Try again.")).toBe("Not saved. Try again.");
    expect(describeError(new ApiError(500, "internal error"))).toBe(SOMETHING_WENT_WRONG);
  });

  it("gives the fallback for raw internals", () => {
    for (const raw of [
      "SQLITE_BUSY: database is locked",
      "connect ECONNREFUSED 127.0.0.1:8787",
      "bridge_offline",
      "invalid_item",
      "invalid cursor",
      "bad key",
      "TypeError: Cannot read properties of undefined (reading 'id')",
      '{"error":"boom"}',
      "<html><body>Bad Gateway</body></html>",
      "boom\n    at handle (/app/dist/server/http.js:12:3)",
      "",
    ]) {
      expect(describeError(new ApiError(500, raw), "Plain."), raw).toBe("Plain.");
    }
  });

  it("keeps a long refusal whole", () => {
    const long = `This text file holds values that look like secrets. Remove them and send it again. Found at ${Array.from({ length: 8 }, (_, at) => `line ${at + 1} (a value named as a secret)`).join(", ")}.`;
    expect(long.length).toBeGreaterThan(300);
    expect(describeError(new ApiError(422, long))).toBe(long);
  });

  it("keeps api's own words for a request it gave up on", () => {
    expect(describeError(new ApiError(0, "Can't reach the server. Check your connection."))).toBe("Can't reach the server. Check your connection.");
  });

  it("keeps the no-plan lock line", () => {
    const locked = new NoPlan();
    expect(describeError(locked)).toBe(locked.message);
  });

  it("keeps an Error this app threw on purpose, but not a JavaScript error", () => {
    expect(describeError(new Error("Could not save the notification setting. Try again."))).toBe("Could not save the notification setting. Try again.");
    expect(describeError(new TypeError("Failed to fetch"), "Plain.")).toBe("Plain.");
    expect(describeError(new RangeError("Invalid time value"), "Plain.")).toBe("Plain.");
  });

  it("gives the fallback for something that is not an Error", () => {
    expect(describeError("boom")).toBe(SOMETHING_WENT_WRONG);
    expect(describeError(undefined, "Plain.")).toBe("Plain.");
  });

  it("keeps the Mac's own reason, but not one carrying a raw error", () => {
    expect(ownerWords("could not switch it: the runner is busy", "It did not change.")).toBe("Could not switch it: the runner is busy.");
    expect(ownerWords("The Mac could not do it: ENOENT: no such file or directory, open '~/Library/LaunchAgents/x.plist'", "The Mac did not do it.")).toBe("The Mac did not do it.");
    expect(ownerWords("could not switch it: spawn_failed", "It did not change.")).toBe("It did not change.");
    expect(ownerWords("It did not move; CI_RUNNER reads the old runner now.", "It did not change.")).toBe("It did not move; CI_RUNNER reads the old runner now.");
    expect(ownerWords("The Mac could not do it: SQLITE_BUSY: database is locked", "The Mac did not do it.")).toBe("The Mac did not do it.");
    expect(ownerWords(undefined, "Not delivered.")).toBe("Not delivered.");
  });

  it("names the browser's refusal", () => {
    expect(describeError(new DOMException("denied", "NotAllowedError"))).toBe("Your browser didn't allow that.");
  });
});
