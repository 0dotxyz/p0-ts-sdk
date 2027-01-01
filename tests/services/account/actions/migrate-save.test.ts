import { createNoopSigner, type Address } from "@solana/kit";
import { BigNumber } from "bignumber.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { key } from "../../../helpers/addresses";
import { makeAccount, makeBalance } from "../../../helpers/factories";
import { findMarginfiIxs, isMarginfiIx } from "../../../helpers/ix";
import { mainnetBankMap, mainnetBanks } from "../../../helpers/mainnet";
import { stubRpcFetch, stubbedRpc } from "../../../helpers/rpc";

import { MARGINFI_PROGRAM } from "~/constants";
import { TransactionBuildingErrorCode } from "~/errors";
import { MarginfiInstruction } from "~/instructions";
import {
  makeMigrateSaveDepositTx,
  makeRepaySaveWithCollateralTx,
} from "~/services/account/actions/migrate-save";
import type { SwapEngineRunner } from "~/services/account/services/swap-engine";
import { SwapProvider } from "~/services/account/types";
import type { SolanaTransaction } from "~/services/transaction";
import { SAVE_PROGRAM_ADDRESS, type SaveObligation, type SaveReserve } from "~/vendor/save";

const WAD = 10n ** 18n;
const bank = mainnetBanks.default;
const collateralMint = bank.mint;
const swapProgram = key(200);

// 1 cToken = 1.2 tokens; the collateral trades at $100 and the debt at $1
const reserve = (fill: number, liquidityMint: Address, decimals: number, price: bigint) =>
  ({
    address: key(fill),
    lendingMarket: key(10),
    liquidityMint,
    liquidityMintDecimals: decimals,
    liquiditySupply: key(fill + 1),
    pythOracle: key(fill + 2),
    switchboardOracle: key(fill + 3),
    extraOracle: key(fill + 4),
    availableAmount: 1_200_000n,
    borrowedAmountWads: 0n,
    cumulativeBorrowRateWads: WAD,
    accumulatedProtocolFeesWads: 0n,
    marketPriceWads: price * WAD,
    collateralMint: key(fill + 5),
    collateralMintSupply: 1_000_000n,
    collateralSupply: key(fill + 6),
  }) satisfies SaveReserve;
const collateralReserve = reserve(20, collateralMint, bank.mintDecimals, 100n);
const debtReserve = reserve(30, key(31), 6, 1n);
const reserves = new Map<Address, SaveReserve>([
  [collateralReserve.address, collateralReserve],
  [debtReserve.address, debtReserve],
]);

const account = makeAccount([]);
const obligation: SaveObligation = {
  address: key(11),
  lendingMarket: key(10),
  owner: account.authority,
  deposits: [{ reserve: collateralReserve.address, collateralAmount: 10_000_000_000n }],
  borrows: [
    {
      reserve: debtReserve.address,
      borrowedAmountWads: 100_000_000n * WAD,
      cumulativeBorrowRateWads: WAD,
    },
  ],
};
const common = {
  programAddress: MARGINFI_PROGRAM,
  marginfiAccount: account,
  authority: createNoopSigner(account.authority),
  rpc: stubbedRpc,
  bankMap: mainnetBankMap,
  bankMetadataMap: {},
  txFormat: { version: 0 as const, luts: {} },
  reserves,
};

const saveIxTags = (tx: SolanaTransaction) =>
  tx.message.instructions
    .filter((ix) => ix.programAddress === SAVE_PROGRAM_ADDRESS)
    .map((ix) => ix.data?.[0]);
const withdrawnCTokens = (tx: SolanaTransaction) => {
  const data = tx.message.instructions.find(
    (ix) => ix.programAddress === SAVE_PROGRAM_ADDRESS && ix.data?.[0] === 15
  )?.data;
  return data && new DataView(Uint8Array.from(data).buffer).getBigUint64(1, true);
};

describe("makeMigrateSaveDepositTx", () => {
  beforeEach(stubRpcFetch);
  const lendOnly = { ...obligation, borrows: [] };
  const migrate = (overrides = {}) =>
    makeMigrateSaveDepositTx({
      ...common,
      obligation: lendOnly,
      reserve: collateralReserve.address,
      bank,
      ...overrides,
    });

  it("deposits what the withdrawn cTokens redeem for, without refreshing a debt-free obligation", async () => {
    const { transaction, obligation: after } = await migrate();

    expect(saveIxTags(transaction)).toEqual([15]);
    const [deposit] = findMarginfiIxs(MarginfiInstruction.LendingAccountDeposit, transaction);
    expect(deposit.data.amount).toBe(12_000_000_000n);
    expect(after.deposits).toEqual([]);
  });

  it("refreshes an obligation that still has debt", async () => {
    const { transaction } = await migrate({ obligation });
    expect(saveIxTags(transaction)).toEqual([3, 3, 7, 15]);
  });

  it("moves part of a deposit", async () => {
    const { transaction, obligation: after } = await migrate({ collateralAmount: 4_000_000_000n });
    expect(withdrawnCTokens(transaction)).toBe(4_000_000_000n);
    expect(after.deposits[0].collateralAmount).toBe(6_000_000_000n);
  });

  it("rejects moving more than the deposit", async () => {
    await expect(migrate({ collateralAmount: 10_000_000_001n })).rejects.toThrow("Save deposit");
  });
});

describe("makeRepaySaveWithCollateralTx", () => {
  beforeEach(stubRpcFetch);
  const swapRunner = (outputAmountNative: bigint) =>
    vi.fn<SwapEngineRunner>(async ({ amountNative }) => ({
      swapInstructions: [{ programAddress: swapProgram, accounts: [], data: new Uint8Array([1]) }],
      setupInstructions: [],
      swapLuts: {},
      quoteResponse: {
        inAmount: String(amountNative),
        outAmount: String(outputAmountNative),
        otherAmountThreshold: String(outputAmountNative),
        slippageBps: 50,
      },
      outputAmountNative,
      provider: SwapProvider.JUPITER,
    }));
  const repay = (overrides = {}) =>
    makeRepaySaveWithCollateralTx({
      ...common,
      assetShareValueMultiplierByBank: new Map<string, BigNumber>(),
      obligation,
      borrowReserve: debtReserve.address,
      debtMarketPrice: 1,
      collateralReserve: collateralReserve.address,
      collateralMarketPrice: 100,
      collateralBank: bank,
      swapOpts: {},
      swapEngineRunner: swapRunner(101_000_000n),
      ...overrides,
    });

  it("flashloans the collateral, swaps it, repays Save and withdraws enough to repay P0", async () => {
    const result = await repay();
    const flashloan = result.transactions[result.actionTxIndex];

    const [borrow] = findMarginfiIxs(MarginfiInstruction.LendingAccountBorrow, flashloan);
    const [repayIx] = findMarginfiIxs(MarginfiInstruction.LendingAccountRepay, flashloan);
    expect(repayIx.data.repayAll).toEqual({ __option: "Some", value: true });
    expect(saveIxTags(flashloan)).toEqual([3, 11, 15]);

    const cTokens = withdrawnCTokens(flashloan) ?? 0n;
    expect((cTokens * 12n) / 10n).toBeGreaterThan(borrow.data.amount);
    expect(result.obligation.borrows).toEqual([]);
    expect(result.obligation.deposits[0].collateralAmount).toBe(10_000_000_000n - cTokens);
  });

  it("sizes the swap with the given market prices, not the ones Save stored", async () => {
    const { collateralSold } = await repay();
    const atTwiceThePrice = await repay({ collateralMarketPrice: 200 });
    expect(atTwiceThePrice.collateralSold).toBeCloseTo(collateralSold / 2, 6);
    const dearerDebt = await repay({ debtMarketPrice: 1.1 });
    expect(dearerDebt.collateralSold).toBeCloseTo(collateralSold * 1.1, 6);
  });

  it("refreshes the obligation after the repay when another debt remains", async () => {
    const otherDebt = { ...obligation.borrows[0], reserve: collateralReserve.address };
    const result = await repay({
      obligation: { ...obligation, borrows: [...obligation.borrows, otherDebt] },
      // Too large for v0 without lookup tables
      txFormat: { version: 1 },
    });
    expect(saveIxTags(result.transactions[result.actionTxIndex])).toEqual([3, 11, 3, 7, 15]);
  });

  it("rejects a swap whose guaranteed output doesn't cover the debt", async () => {
    await expect(repay({ swapEngineRunner: swapRunner(99_000_000n) })).rejects.toThrow(
      "doesn't cover the debt"
    );
  });

  it("rejects a deposit too small to repay the debt", async () => {
    const deposits = [{ reserve: collateralReserve.address, collateralAmount: 100n }];
    await expect(repay({ obligation: { ...obligation, deposits } })).rejects.toThrow(
      "exceeds the Save deposit"
    );
  });

  it("rejects an account that already has a position in the flashloan's bank", async () => {
    await expect(
      repay({ marginfiAccount: makeAccount([makeBalance(bank, "asset", 1)]) })
    ).rejects.toThrow("already has a position");
  });

  it("passes the account's other banks to the borrow, which the program checks", async () => {
    const otherBank = [...mainnetBankMap.values()].find((b) => b.address !== bank.address);
    if (!otherBank) throw new Error("no other bank in the fixtures");
    const result = await repay({
      marginfiAccount: makeAccount([makeBalance(otherBank, "asset", 1)]),
      txFormat: { version: 1 },
    });
    const flashloan = result.transactions[result.actionTxIndex];
    const borrow = flashloan.message.instructions.find(
      isMarginfiIx(MarginfiInstruction.LendingAccountBorrow)
    );
    expect(borrow?.accounts?.map(({ address }) => address)).toContain(otherBank.address);
  });

  it("rejects a debt the obligation doesn't have", async () => {
    await expect(repay({ obligation: { ...obligation, borrows: [] } })).rejects.toMatchObject({
      code: TransactionBuildingErrorCode.SAVE_MIGRATION_INVALID,
    });
  });
});
