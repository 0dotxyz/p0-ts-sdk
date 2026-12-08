import { BigNumber } from "bignumber.js";
import { describe, expect, it, vi } from "vitest";

import { bank } from "../../helpers/marginfi";

import { BankType, RiskTier } from "~/services/bank";
import { fetchOracleData } from "~/services/price";

// Every fetched price is 7
vi.mock("~/services/price/services/pyth-oracle.service", () => ({
  fetchPythOracleData: async (banks: BankType[]) => ({
    bankOraclePriceMap: new Map(
      banks.map((b) => [
        b.address.toBase58(),
        { priceRealtime: { price: new BigNumber(7) }, priceWeighted: { price: new BigNumber(7) } },
      ])
    ),
  }),
}));
vi.mock("~/services/price/services/scope-oracle.service", () => ({
  fetchScopeOracleData: async () => ({ bankOraclePriceMap: new Map() }),
}));
vi.mock("~/services/price/services/oracle-multiplier.service", () => ({
  fetchOracleMultipliers: async () => ({}),
}));

const isolated = (): BankType => {
  const b = bank();
  return { ...b, config: { ...b.config, riskTier: RiskTier.Isolated } };
};

async function priceOf(
  b: BankType,
  isolatedBanksOpts?: { fetchPrices: boolean; staticPricesByBank?: Record<string, number> }
) {
  const { bankOraclePriceMap } = await fetchOracleData([b], {
    pythOpts: {} as never,
    isolatedBanksOpts,
  });
  return bankOraclePriceMap.get(b.address.toBase58())?.priceRealtime.price.toNumber();
}

describe("fetchOracleData isolated banks", () => {
  it("prices an isolated bank at its static price when prices aren't fetched", async () => {
    const b = isolated();
    expect(
      await priceOf(b, { fetchPrices: false, staticPricesByBank: { [b.address.toBase58()]: 2.5 } })
    ).toBe(2.5);
  });

  it("gives an isolated bank without a static price no entry", async () => {
    const b = isolated();
    expect(await priceOf(b)).toBeUndefined();
    expect(await priceOf(b, { fetchPrices: false, staticPricesByBank: {} })).toBeUndefined();
  });

  it("fetches an isolated bank's price when asked, whatever its static price", async () => {
    const b = isolated();
    expect(
      await priceOf(b, { fetchPrices: true, staticPricesByBank: { [b.address.toBase58()]: 2.5 } })
    ).toBe(7);
  });
});
