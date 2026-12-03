import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { flyClientIp } from "../src/server/flyClientIp.js";

interface Vector {
  name: string;
  peer?: string;
  header?: string | string[];
  expect: string;
}

const vectors = JSON.parse(
  readFileSync(new URL("./fixtures/flyClientIp.vectors.json", import.meta.url), "utf8"),
) as Vector[];

describe("flyClientIp matches the shared helper's vectors", () => {
  it.each(vectors)("$name", (vector) => {
    const req = {
      socket: { remoteAddress: vector.peer },
      headers: vector.header === undefined ? {} : { "fly-client-ip": vector.header },
    } as unknown as IncomingMessage;
    expect(flyClientIp(req)).toBe(vector.expect);
  });

  it("covers the whole vector file", () => {
    expect(vectors.length).toBeGreaterThanOrEqual(20);
  });
});
