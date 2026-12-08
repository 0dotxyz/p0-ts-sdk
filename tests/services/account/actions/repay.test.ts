import { BN } from "@coral-xyz/anchor";
import {
  PublicKey,
  SystemInstruction,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import { describe, expect, it } from "vitest";

import {
  account,
  balance,
  bank,
  marginfiIxArgs,
  program,
  txBuildingConnection,
} from "../../../helpers/marginfi";

import { makeRepayIx, makeRepayWithCollatTx, SwapProvider } from "~/services/account";
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from "~/vendor/spl";

async function wrappedLamports(repayAll: boolean): Promise<bigint> {
  const { instructions } = await makeRepayIx({
    program,
    bank: { ...bank(), mint: NATIVE_MINT },
    tokenProgram: TOKEN_PROGRAM_ID,
    amount: 1000,
    authority: PublicKey.unique(),
    accountAddress: PublicKey.unique(),
    repayAll,
  });
  const transfer = instructions.find((ix) => ix.programId.equals(SystemProgram.programId));
  if (!transfer) throw new Error("no SOL transfer");
  return SystemInstruction.decodeTransfer(transfer).lamports;
}

describe("makeRepayIx SOL wrapping", () => {
  it("wraps 0.1% over the debt for a repay-all, which repays the debt accrued by execution", async () => {
    expect(await wrappedLamports(true)).toBe(1_001_000_000_000n + 10_000n);
  });

  it("wraps the amount for a partial repay", async () => {
    expect(await wrappedLamports(false)).toBe(1_000_000_000_000n + 10_000n);
  });
});

describe("makeRepayWithCollatTx repay sizing", () => {
  const collateral = bank();
  const debt = bank();
  const bankMap = new Map([collateral, debt].map((b) => [b.address.toBase58(), b]));
  const marginfiAccount = account([
    balance(collateral, "asset", 1_000e9),
    balance(debt, "liability", 123_456_789),
  ]);

  async function repayArgs(outAmount: string, otherAmountThreshold: string) {
    const { transactions } = await makeRepayWithCollatTx({
      program,
      marginfiAccount,
      connection: txBuildingConnection,
      bankMap,
      oraclePrices: new Map(),
      assetShareValueMultiplierByBank: new Map(),
      bankMetadataMap: {},
      withdrawOpts: {
        totalPositionAmount: 1_000,
        withdrawAmount: 1,
        withdrawBank: collateral,
        tokenProgram: TOKEN_PROGRAM_ID,
      },
      // 0.123456789123: whole native units round it down to 0.123456789 and up to 0.12345679
      repayOpts: {
        repayBank: debt,
        tokenProgram: TOKEN_PROGRAM_ID,
        totalPositionAmount: 0.123456789123,
      },
      swapOpts: {},
      overrideInferAccounts: { group: marginfiAccount.group },
      swapEngineRunner: async () => ({
        swapInstructions: [
          new TransactionInstruction({
            programId: PublicKey.unique(),
            keys: [],
            data: Buffer.from([1]),
          }),
        ],
        setupInstructions: [],
        swapLuts: [],
        quoteResponse: { inAmount: "1000000000", outAmount, otherAmountThreshold, slippageBps: 50 },
        outputAmountNative: new BN(otherAmountThreshold),
        provider: SwapProvider.JUPITER,
      }),
    });
    // No setup or order transactions here: the flash loan is the only one
    return marginfiIxArgs<{ amount: BN; repayAll: boolean | null }>(
      transactions[transactions.length - 1],
      "lendingAccountRepay"
    );
  }

  it("repays all when the expected output covers the debt rounded up", async () => {
    expect((await repayArgs("123456790", "123400000")).repayAll).toBe(true);
  });

  it("leaves a liability share when the expected output falls short of the debt", async () => {
    // The debt rounded down: repaying all would take a unit from the wallet, and repaying exactly
    // this would leave 0.123 native units, under the share a partial repay must leave
    const repay = await repayArgs("123456789", "123456789");
    expect(repay.repayAll).toBeFalsy();
    expect(repay.amount.toString()).toBe("123456788");
  });
});
