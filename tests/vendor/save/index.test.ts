import { getAddressEncoder, type Address, type GetAccountInfoApi, type Rpc } from "@solana/kit";
import { describe, expect, it } from "vitest";

import { key } from "../../helpers/addresses";

import {
  computeSaveCollateralExchangeRate,
  computeSaveDebt,
  computeSaveDepositUsd,
  decodeSaveObligation,
  decodeSaveReserve,
  fetchSaveRemainingOutflow,
} from "~/vendor/save";

const WAD = 10n ** 18n;

function account(
  size: number,
  fields: [offset: number, value: Address | bigint, bytes?: number][]
) {
  const data = new Uint8Array(size);
  for (const [offset, value, bytes = 8] of fields) {
    if (typeof value === "string") data.set(getAddressEncoder().encode(value), offset);
    else for (let i = 0; i < bytes; i++) data[offset + i] = Number((value >> BigInt(8 * i)) & 255n);
  }
  return data;
}

describe("decodeSaveObligation", () => {
  it("reads the deposits, then the borrows that follow them", () => {
    const data = account(1300, [
      [10, key(1)],
      [42, key(2)],
      [202, 1n, 1],
      [203, 1n, 1],
      [204, key(3)],
      [236, 500n],
      [292, key(4)],
      [324, 2n * WAD, 16],
      [340, 100n * WAD, 16],
    ]);

    expect(decodeSaveObligation(key(9), data)).toEqual({
      address: key(9),
      lendingMarket: key(1),
      owner: key(2),
      deposits: [{ reserve: key(3), collateralAmount: 500n }],
      borrows: [
        { reserve: key(4), cumulativeBorrowRateWads: 2n * WAD, borrowedAmountWads: 100n * WAD },
      ],
    });
  });

  it("rejects an account of another size", () => {
    expect(() => decodeSaveObligation(key(9), new Uint8Array(619))).toThrow("obligation");
  });
});

describe("decodeSaveReserve", () => {
  const reserve = decodeSaveReserve(
    key(9),
    account(619, [
      [10, key(1)],
      [42, key(2)],
      [74, 6n, 1],
      [75, key(3)],
      [107, key(4)],
      [139, key(5)],
      [171, 700n],
      [179, 520n * WAD, 16],
      [195, 3n * WAD, 16],
      [211, WAD, 16],
      [227, key(6)],
      [259, 1000n],
      [267, key(7)],
      [373, 20n * WAD, 16],
      [489, key(8)],
    ])
  );

  it("reads the accounts the instructions need", () => {
    expect(reserve).toMatchObject({
      lendingMarket: key(1),
      liquidityMint: key(2),
      liquidityMintDecimals: 6,
      liquiditySupply: key(3),
      pythOracle: key(4),
      switchboardOracle: key(5),
      collateralMint: key(6),
      collateralSupply: key(7),
      extraOracle: key(8),
    });
  });

  it("prices cTokens net of protocol fees", () => {
    expect(computeSaveCollateralExchangeRate(reserve).toNumber()).toBe(1.2);
  });

  it("values a deposit in USD", () => {
    const deposit = { reserve: key(9), collateralAmount: 5_000_000n };
    expect(computeSaveDepositUsd(deposit, reserve).toNumber()).toBe(6);
  });

  it("grows a debt by the reserve's rate since it was last updated", () => {
    const borrow = {
      reserve: key(9),
      borrowedAmountWads: 100n * WAD,
      cumulativeBorrowRateWads: 2n * WAD,
    };
    expect(computeSaveDebt(borrow, reserve).toNumber()).toBe(150);
  });
});

describe("fetchSaveRemainingOutflow", () => {
  const remaining = async (slot: bigint, windowDuration = 100n) => {
    const data = account(290, [
      [162, 1000n],
      [170, windowDuration],
      [178, 400n * WAD, 16],
      [194, 100n],
      [202, 300n * WAD, 16],
    ]);
    const rpc = {
      getAccountInfo: () => ({
        send: async () => ({
          context: { slot },
          value: { data: [Buffer.from(data).toString("base64"), "base64"] },
        }),
      }),
    } as unknown as Rpc<GetAccountInfoApi>;
    return (await fetchSaveRemainingOutflow(rpc, key(1)))?.toNumber();
  };

  it("counts the current window and the part of the previous one that still applies", async () => {
    expect(await remaining(149n)).toBe(1000 - 300 - 200);
  });

  it("rolls the current window over into the previous one", async () => {
    expect(await remaining(249n)).toBe(1000 - 150);
  });

  it("is full once both windows have passed", async () => {
    expect(await remaining(350n)).toBe(1000);
  });

  it("is undefined for a pool without a limit", async () => {
    expect(await remaining(149n, 0n)).toBeUndefined();
  });
});
