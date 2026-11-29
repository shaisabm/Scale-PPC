import { describe, expect, it } from "vitest";
import { matchesProductSets, normalizeProductSet, parseProductSetFilter } from "../../server/ads/zero-sales.js";

describe("product set filter", () => {
  it("does not treat a single selected ASIN as matching a multi-asin row", () => {
    const pair = normalizeProductSet("B0GV9B5Z8H,B0GWFSPMYQ");
    expect(matchesProductSets(pair, parseProductSetFilter("B0GV9B5Z8H"))).toBe(false);
    expect(matchesProductSets("B0GV9B5Z8H", parseProductSetFilter("B0GV9B5Z8H"))).toBe(true);
    expect(matchesProductSets(pair, parseProductSetFilter(pair))).toBe(true);
  });
});