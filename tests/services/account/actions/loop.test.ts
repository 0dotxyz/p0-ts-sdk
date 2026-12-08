import { BN } from "@coral-xyz/anchor";
import { PublicKey, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import { BigNumber } from "bignumber.js";
import { describe, expect, it } from "vitest";

import {
  account,
  balance,
  bank,
  marginfiIxArgs,
  program,
  txBuildingConnection,
} from "../../../helpers/marginfi";

import { TransactionBuildingError } from "~/errors";
import { makeBridgedLoopTx, SwapProvider } from "~/services/account";
import { BankType, OperationalState } from "~/services/bank";
import { TOKEN_PROGRAM_ID } from "~/vendor/spl";

const borrowable = (b: BankType): BankType => ({
  ...b,
  config: {
    ...b.config,
    operationalState: OperationalState.Operational,
    borrowLimit: new BigNumber(1e18),
  },
});

const swapProgram = PublicKey.unique();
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

describe("makeBridgedLoopTx", () => {
  it("repays only the guaranteed output of a bridge the account already owed a little of", async () => {
    const deposit = bank();
    const bridge = borrowable(bank());
    const debt = borrowable(bank());
    const banks = new Map([deposit, bridge, debt].map((b) => [b.address.toBase58(), b]));
    // 0.001 of the bridge already owed
    const owing = account([balance(deposit, "asset", 1_000e9), balance(bridge, "liability", 1e6)]);
    const priced = { priceRealtime: { price: new BigNumber(1) } };

    const result = await makeBridgedLoopTx({
      program,
      marginfiAccount: owing,
      connection: txBuildingConnection,
      bankMap: banks,
      oraclePrices: new Map(
        [deposit, bridge, debt].map((b) => [b.address.toBase58(), priced])
      ) as never,
      bankMetadataMap: {},
      assetShareValueMultiplierByBank: new Map(),
      depositOpts: {
        inputDepositAmount: 0,
        depositBank: deposit,
        tokenProgram: TOKEN_PROGRAM_ID,
        loopMode: "DEPOSIT",
        marketPrice: 1,
      },
      borrowOpts: {
        borrowAmount: 0.07,
        borrowBank: debt,
        tokenProgram: TOKEN_PROGRAM_ID,
        marketPrice: 1,
      },
      swapOpts: {},
      // The loop's borrow otherwise resolves its authority on chain
      overrideInferAccounts: { group: owing.group, authority: owing.authority },
      bridgeOpts: {
        bridgeCandidateMints: [bridge.mint],
        tokenProgramByMint: new Map([[bridge.mint.toBase58(), TOKEN_PROGRAM_ID]]),
      },
      swapEngineRunner: async (request) => {
        if (request.outputMint === deposit.mint.toBase58()) {
          if (request.inputMint === debt.mint.toBase58()) {
            throw TransactionBuildingError.swapQuoteFailed("test", "", "", "no direct route");
          }
          // Open leg: the 0.07 of the bridge it borrows into the deposit
          return quote(String(request.amountNative), "69000000", "68000000");
        }
        // Close leg: expected 0.0715 tops the 0.071 bridge debt, guaranteed 0.0698 doesn't
        return quote("75000000", "71500000", "69800000");
      },
    });

    expect(result.bridgeMint?.equals(bridge.mint)).toBe(true);
    const bridgeRepay = marginfiIxArgs<{ amount: BN; repayAll: boolean | null }>(
      result.transactions[result.actionTxIndex] as VersionedTransaction,
      "lendingAccountRepay"
    );
    expect(bridgeRepay.repayAll).toBeFalsy();
    expect(bridgeRepay.amount.toString()).toBe("69800000");
  });
});
