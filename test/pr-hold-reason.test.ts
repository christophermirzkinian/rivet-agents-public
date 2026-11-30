import { describe, expect, it } from "vitest";

import { holdReason } from "../src/shared/pr-holds.js";

describe("holdReason", () => {
  // A holds-file entry is the only hold the bridge sends from a PR's holds: its prefix goes, as a label's does.
  it("reads a holds-file entry without its prefix", () => {
    expect(holdReason("holds file: waits behind the tile PR")).toBe("waits behind the tile PR");
    expect(holdReason("holds.json: waits behind the tile PR")).toBe("waits behind the tile PR");
    expect(holdReason("label do-not-merge")).toBe("do-not-merge");
  });
});
