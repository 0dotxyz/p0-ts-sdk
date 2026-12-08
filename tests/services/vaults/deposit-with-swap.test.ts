import { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import BN from "bn.js";
import { describe, expect, it, vi } from "vitest";

import { WSOL_MINT } from "~/constants";
import { SwapEngineRequest, SwapEngineRunner, SwapProvider } from "~/services/account";
import { makeVaultDepositWithSwapTx } from "~/services/vaults";
import { TOKEN_PROGRAM_ID } from "~/vendor/spl";

const vault = vi.hoisted(() => ({
  assetsMint: undefined as unknown,
  sharesMint: undefined as unknown,
  assetsAccount: undefined as unknown,
}));
vi.mock("~/services/vaults/utils", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchGammaLpVault: async () => vault,
}));

vault.assetsMint = PublicKey.unique();
vault.sharesMint = PublicKey.unique();
vault.assetsAccount = PublicKey.unique();

// The asset mint: a classic-token mint with 6 decimals (byte 44)
const mintData = Buffer.alloc(82);
mintData[44] = 6;
const connection = {
  getAccountInfo: async () => ({ owner: TOKEN_PROGRAM_ID, data: mintData }),
} as unknown as Connection;

async function footprintOf(inputMint: PublicKey): Promise<SwapEngineRequest["footprint"]> {
  let request: SwapEngineRequest | undefined;
  const runner: SwapEngineRunner = async (req) => {
    request = req;
    return {
      swapInstructions: [
        new TransactionInstruction({
          programId: PublicKey.unique(),
          keys: [],
          data: Buffer.from([1]),
        }),
      ],
      setupInstructions: [],
      swapLuts: [],
      quoteResponse: {
        inAmount: "1000000",
        outAmount: "990000",
        otherAmountThreshold: "980000",
        slippageBps: 50,
      },
      outputAmountNative: new BN(980000),
      provider: SwapProvider.JUPITER,
    };
  };

  await makeVaultDepositWithSwapTx({
    user: PublicKey.unique(),
    lpVault: PublicKey.unique(),
    connection,
    inputMint: inputMint.toBase58(),
    inputAmount: 1,
    inputDecimals: 9,
    swapOpts: {},
    swapEngineRunner: runner,
    blockhash: PublicKey.default.toBase58(),
  });
  return request?.footprint;
}

describe("makeVaultDepositWithSwapTx", () => {
  it("has the engine fit and filter the route's setup it runs inline, owning the wSOL ATA it wraps into", async () => {
    expect((await footprintOf(WSOL_MINT))?.inlineSetup).toEqual({ ownedAtaMints: [WSOL_MINT] });
  });

  it("leaves the vault asset ATA to the route, as the flow doesn't create it", async () => {
    expect((await footprintOf(PublicKey.unique()))?.inlineSetup).toEqual({ ownedAtaMints: [] });
  });
});
