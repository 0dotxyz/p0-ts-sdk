import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { BigNumber } from "bignumber.js";
import BN from "bn.js";
import { describe, expect, it } from "vitest";

import { account, balance, bank, program } from "../../helpers/marginfi";

import { computeProjectedActiveBalancesNoCpi, MarginfiAccountType } from "~/services/account";
import { AssetTag, BankType } from "~/services/bank";
import syncInstructions from "~/sync-instructions";

const lst = (n: number) => new BN(new BigNumber(n).times(1e9).toFixed());

function stakedBank(): BankType {
  const b = bank();
  return { ...b, config: { ...b.config, assetTag: AssetTag.STAKED } } as BankType;
}

function projectedShares(
  b: BankType,
  acc: MarginfiAccountType,
  ix: TransactionInstruction
): BigNumber {
  const { projectedBalances } = computeProjectedActiveBalancesNoCpi({
    account: acc,
    instructions: [ix],
    program,
    banksMap: new Map([[b.address.toBase58(), b]]),
    // SOL per LST
    assetShareValueMultiplierByBank: new Map([[b.address.toBase58(), new BigNumber(1.15)]]),
  });
  const projected = projectedBalances.find((p) => p.bankPk.equals(b.address));
  return projected?.assetShares ?? new BigNumber(0);
}

const common = (b: BankType, acc: MarginfiAccountType) => ({
  group: PublicKey.unique(),
  marginfiAccount: acc.address,
  authority: acc.authority,
  bank: b.address,
  tokenProgram: PublicKey.unique(),
});

describe("staked-bank projection", () => {
  it("credits a staked deposit's LST amount as shares, without the SOL-per-LST multiplier", () => {
    const b = stakedBank();
    const acc = account([]);
    const ix = syncInstructions.makeDepositIx(
      program.programId,
      { ...common(b, acc), signerTokenAccount: PublicKey.unique() },
      { amount: lst(100) }
    );

    expect(projectedShares(b, acc, ix).toNumber()).toBe(100e9);
  });

  it("debits a partial staked withdraw's LST amount, without the SOL-per-LST multiplier", () => {
    const b = stakedBank();
    const acc = account([balance(b, "asset", 100e9)]);
    const ix = syncInstructions.makeWithdrawIx(
      program.programId,
      { ...common(b, acc), destinationTokenAccount: PublicKey.unique() },
      { amount: lst(90) }
    );

    expect(projectedShares(b, acc, ix).toNumber()).toBe(10e9);
  });
});
