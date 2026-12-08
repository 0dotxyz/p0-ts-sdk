import { BN } from "@coral-xyz/anchor";
import { PublicKey, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import { BigNumber } from "bignumber.js";
import { describe, expect, it } from "vitest";

import {
  account,
  balance,
  bank,
  instructionsOf,
  marginfiIxArgs,
  program,
  txBuildingConnection,
} from "../../../helpers/marginfi";

import { TransactionBuildingError } from "~/errors";
import {
  makeBridgedSwapDebtTx,
  makeSwapDebtTx,
  SwapEngineRunner,
  SwapOpts,
  SwapProvider,
} from "~/services/account";
import { BankType, OperationalState } from "~/services/bank";
import { TOKEN_PROGRAM_ID } from "~/vendor/spl";

const collateral = bank();
const oldDebt = bank();
const newDebt = bank();
const bankMap = new Map([collateral, oldDebt, newDebt].map((b) => [b.address.toBase58(), b]));
const marginfiAccount = account([
  balance(collateral, "asset", 1_000e9),
  balance(oldDebt, "liability", 123_456_789),
]);

const swapProgram = PublicKey.unique();
const runner =
  (outAmount: string, otherAmountThreshold: string): SwapEngineRunner =>
  async () => ({
    swapInstructions: [
      new TransactionInstruction({ programId: swapProgram, keys: [], data: Buffer.from([1]) }),
    ],
    setupInstructions: [],
    swapLuts: [],
    quoteResponse: { inAmount: "18700000", outAmount, otherAmountThreshold, slippageBps: 50 },
    outputAmountNative: new BN(otherAmountThreshold),
    provider: SwapProvider.JUPITER,
  });

async function swapDebtTx(opts: {
  swapEngineRunner: SwapEngineRunner;
  swapOpts?: SwapOpts;
  repayAmount?: number;
}) {
  const { transactions, actionTxIndex } = await makeSwapDebtTx({
    program,
    marginfiAccount,
    connection: txBuildingConnection,
    bankMap,
    oraclePrices: new Map(),
    bankMetadataMap: {},
    assetShareValueMultiplierByBank: new Map(),
    // 0.123456789123: whole native units round it down to 0.123456789 and up to 0.12345679
    repayOpts: {
      repayBank: oldDebt,
      tokenProgram: TOKEN_PROGRAM_ID,
      totalPositionAmount: 0.123456789123,
      repayAmount: opts.repayAmount,
      marketPrice: 150,
    },
    borrowOpts: { borrowBank: newDebt, tokenProgram: TOKEN_PROGRAM_ID, marketPrice: 1 },
    swapOpts: opts.swapOpts ?? {},
    overrideInferAccounts: { group: marginfiAccount.group },
    swapEngineRunner: opts.swapEngineRunner,
  });
  return transactions[actionTxIndex];
}

type RepayArgs = { amount: BN; repayAll: boolean | null };

describe("makeSwapDebtTx", () => {
  it("repays all when the expected output covers the debt rounded up, though the minimum doesn't", async () => {
    const tx = await swapDebtTx({ swapEngineRunner: runner("123456790", "123400000") });
    expect(marginfiIxArgs<RepayArgs>(tx, "lendingAccountRepay").repayAll).toBe(true);
  });

  it("repays the minimum output, not all, for a partial request whose output tops the debt", async () => {
    const tx = await swapDebtTx({
      swapEngineRunner: runner("124000000", "100000000"),
      repayAmount: 0.1,
    });
    const repay = marginfiIxArgs<RepayArgs>(tx, "lendingAccountRepay");
    expect(repay.repayAll).toBeFalsy();
    expect(repay.amount.toString()).toBe("100000000");
  });

  it("leaves a liability share when the expected output falls short of the debt", async () => {
    // 123456789 would leave 0.123 native units, under the share a partial repay must leave
    const tx = await swapDebtTx({ swapEngineRunner: runner("123456789", "123456789") });
    const repay = marginfiIxArgs<RepayArgs>(tx, "lendingAccountRepay");
    expect(repay.repayAll).toBeFalsy();
    expect(repay.amount.toString()).toBe("123456788");
  });

  it("borrows what a pinned route takes in and repays its minimum output", async () => {
    let engineCalled = false;
    const tx = await swapDebtTx({
      swapEngineRunner: async () => {
        engineCalled = true;
        throw new Error("the swap engine shouldn't run");
      },
      swapOpts: {
        swapIxs: {
          instructions: [
            new TransactionInstruction({
              programId: swapProgram,
              keys: [],
              data: Buffer.from([7]),
            }),
          ],
          lookupTables: [],
          quoteResponse: {
            inAmount: "15000000",
            outAmount: "100000000",
            otherAmountThreshold: "99000000",
            slippageBps: 50,
          },
        },
      },
    });

    expect(engineCalled).toBe(false);
    expect(instructionsOf(tx)).toContainEqual({ programId: swapProgram, data: Buffer.from([7]) });
    expect(marginfiIxArgs(tx, "lendingAccountBorrow").amount.toString()).toBe("15000000");
    const repay = marginfiIxArgs<RepayArgs>(tx, "lendingAccountRepay");
    expect(repay.amount.toString()).toBe("99000000");
    expect(repay.repayAll).toBeFalsy();
  });
});

describe("makeBridgedSwapDebtTx", () => {
  it("repays only the guaranteed output of a bridge the account already owed a little of", async () => {
    const borrowable = (b: BankType): BankType => ({
      ...b,
      config: {
        ...b.config,
        operationalState: OperationalState.Operational,
        borrowLimit: new BigNumber(1e18),
      },
    });
    const source = bank();
    const bridge = borrowable(bank());
    const destination = borrowable(bank());
    const banks = new Map(
      [collateral, source, bridge, destination].map((b) => [b.address.toBase58(), b])
    );
    // 10 of the source debt, and 0.001 of the bridge already owed
    const owing = account([
      balance(collateral, "asset", 1_000e9),
      balance(source, "liability", 10e9),
      balance(bridge, "liability", 1e6),
    ]);
    const quote = (inAmount: string, outAmount: string, otherAmountThreshold: string) => ({
      swapInstructions: [
        new TransactionInstruction({ programId: swapProgram, keys: [], data: Buffer.from([1]) }),
      ],
      setupInstructions: [],
      swapLuts: [],
      quoteResponse: { inAmount, outAmount, otherAmountThreshold, slippageBps: 50 },
      outputAmountNative: new BN(otherAmountThreshold),
      provider: SwapProvider.JUPITER,
    });
    const priced = { priceRealtime: { price: new BigNumber(1) } };

    const result = await makeBridgedSwapDebtTx({
      program,
      marginfiAccount: owing,
      connection: txBuildingConnection,
      bankMap: banks,
      oraclePrices: new Map(
        [source, bridge, destination].map((b) => [b.address.toBase58(), priced])
      ) as never,
      bankMetadataMap: {},
      assetShareValueMultiplierByBank: new Map(),
      repayOpts: {
        repayBank: source,
        tokenProgram: TOKEN_PROGRAM_ID,
        totalPositionAmount: 10,
        marketPrice: 1,
      },
      borrowOpts: { borrowBank: destination, tokenProgram: TOKEN_PROGRAM_ID, marketPrice: 1 },
      swapOpts: {},
      overrideInferAccounts: { group: owing.group },
      bridgeOpts: {
        bridgeCandidateMints: [bridge.mint],
        tokenProgramByMint: new Map([[bridge.mint.toBase58(), TOKEN_PROGRAM_ID]]),
      },
      swapEngineRunner: async (request) => {
        if (request.outputMint === source.mint.toBase58()) {
          if (request.inputMint === destination.mint.toBase58()) {
            throw TransactionBuildingError.swapQuoteFailed("test", "", "", "no direct route");
          }
          // Open leg: 0.07 of the bridge into all of the source debt
          return quote("70000000", "10100000000", "10100000000");
        }
        // Close leg: expected 0.0715 tops the 0.071 bridge debt, guaranteed 0.0698 doesn't
        return quote("75000000", "71500000", "69800000");
      },
    });

    expect(result.bridgeMint?.equals(bridge.mint)).toBe(true);
    const bridgeRepay = marginfiIxArgs<RepayArgs>(
      result.transactions[result.actionTxIndex] as VersionedTransaction,
      "lendingAccountRepay"
    );
    expect(bridgeRepay.repayAll).toBeFalsy();
    expect(bridgeRepay.amount.toString()).toBe("69800000");
  });
});
