import { describe, expect, it } from "vitest";

import { buildSwapQuoteResult } from "~/vendor/titan";

// Above 2^53, where a float can't hold every integer
describe("buildSwapQuoteResult", () => {
  it("floors an ExactIn minimum output exactly, with fractional bps", () => {
    const quote = buildSwapQuoteResult(
      { inAmount: 1n, outAmount: 9_007_199_254_740_994n, slippageBps: 0.5 },
      "ExactIn"
    );
    expect(quote.otherAmountThreshold).toBe("9006748894778256");
  });

  it("ceils an ExactOut maximum input exactly, with fractional bps", () => {
    const quote = buildSwapQuoteResult(
      { inAmount: 9_007_199_254_740_993n, outAmount: 1n, slippageBps: 0.5 },
      "ExactOut"
    );
    expect(quote.otherAmountThreshold).toBe("9007649614703731");
  });
});
