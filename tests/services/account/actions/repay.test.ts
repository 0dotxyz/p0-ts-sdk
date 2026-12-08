import { PublicKey, SystemInstruction, SystemProgram } from "@solana/web3.js";
import { describe, expect, it } from "vitest";

import { bank, program } from "../../../helpers/marginfi";

import { makeRepayIx } from "~/services/account";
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
