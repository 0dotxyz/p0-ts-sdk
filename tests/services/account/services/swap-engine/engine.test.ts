import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import BN from "bn.js";

import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
} from "~/vendor/spl";

import { SwapProvider } from "~/services/account/types";
import type {
  ProviderSwapRoute,
  SwapEngineRequest,
} from "~/services/account/services/swap-engine/types";

// Shared store the mocked registry reads from. `vi.hoisted` runs before the
// mock factory so the reference is available when `vi.mock` is hoisted.
const store = vi.hoisted(() => ({
  routes: new Map<string, ProviderSwapRoute[]>(),
  requestedSlippageBps: [] as (number | undefined)[],
}));

// Mock the precheck so "fits" is decided purely by the candidate's swap-ix byte
// size: a route fits when its total ix bytes are <= FIT_THRESHOLD.
const FIT_THRESHOLD = 100;
vi.mock("~/services/account/utils/flashloan-size.utils", () => ({
  compileFlashloanPrecheck: ({ allIxs }: { allIxs: { data: Uint8Array }[] }) => {
    const bytes = allIxs.reduce((n, ix) => n + ix.data.length, 0);
    return {
      fullTxSize: bytes,
      overshoot: bytes - FIT_THRESHOLD,
      writableAccounts: 5,
      totalAccounts: 10,
    };
  },
}));

vi.mock("~/services/account/services/swap-engine/adapters/registry", () => ({
  getSwapAdapter: (provider: string) => {
    const routes = store.routes.get(provider);
    if (!routes) return undefined;
    return {
      name: provider,
      supportsBuild: true,
      buildCandidates: async (req: SwapEngineRequest) => {
        store.requestedSlippageBps.push(req.slippageBps);
        return routes;
      },
    };
  },
}));

// Imported after the mocks are declared.
import { runSwapEngine } from "~/services/account/services/swap-engine/swap-engine.service";

function makeRoute(
  provider: SwapProvider,
  outAmount: number,
  sizeBytes: number,
  label?: string
): ProviderSwapRoute {
  const threshold = Math.floor(outAmount * 0.99);
  return {
    provider,
    swapInstructions: [
      { programId: PublicKey.default, keys: [], data: Buffer.alloc(sizeBytes) } as any,
    ],
    setupInstructions: [],
    luts: [],
    outAmountNative: new BN(outAmount),
    otherAmountThresholdNative: new BN(threshold),
    quoteResult: {
      inAmount: "0",
      outAmount: String(outAmount),
      otherAmountThreshold: String(threshold),
      slippageBps: 50,
      provider,
    },
    label,
  };
}

// The ixs Titan's raw routes (and Jupiter with wrapAndUnwrapSol=true) put around a SOL swap:
// fund the taker's wSOL ATA from lamports, sync it, swap, close it back to lamports.
const TAKER = PublicKey.unique();
const TAKER_WSOL_ATA = getAssociatedTokenAddressSync(NATIVE_MINT, TAKER, true);
const SWAP_PROGRAM = PublicKey.unique();
const wrapTransferIx = SystemProgram.transfer({
  fromPubkey: TAKER,
  toPubkey: TAKER_WSOL_ATA,
  lamports: 5,
});
const syncNativeIx = new TransactionInstruction({
  programId: TOKEN_PROGRAM_ID,
  keys: [{ pubkey: TAKER_WSOL_ATA, isSigner: false, isWritable: true }],
  data: Buffer.from([17]),
});
const closeWsolIx = new TransactionInstruction({
  programId: TOKEN_PROGRAM_ID,
  keys: [
    { pubkey: TAKER_WSOL_ATA, isSigner: false, isWritable: true },
    { pubkey: TAKER, isSigner: false, isWritable: true },
    { pubkey: TAKER, isSigner: true, isWritable: false },
  ],
  data: Buffer.from([9]),
});
const swapIx = new TransactionInstruction({
  programId: SWAP_PROGRAM,
  keys: [{ pubkey: TAKER_WSOL_ATA, isSigner: false, isWritable: true }],
  data: Buffer.from([1, 2]),
});

function makeRequest(): SwapEngineRequest {
  return {
    inputMint: PublicKey.default.toBase58(),
    outputMint: PublicKey.default.toBase58(),
    amountNative: 1000,
    inputDecimals: 6,
    outputDecimals: 6,
    // makeRoute's thresholds are 1% under the output
    slippageBps: 100,
    taker: PublicKey.default,
    destinationTokenAccount: PublicKey.default,
    connection: {} as unknown as Connection,
    footprint: {
      instructions: [],
      luts: [],
      payer: PublicKey.default,
      sizeConstraint: 1000,
      maxSwapTotalAccounts: 50,
    },
    providers: [{ provider: SwapProvider.TITAN }, { provider: SwapProvider.JUPITER }],
  };
}

const withThreshold = (route: ProviderSwapRoute, threshold: number): ProviderSwapRoute => ({
  ...route,
  otherAmountThresholdNative: new BN(threshold),
  quoteResult: { ...route.quoteResult, otherAmountThreshold: String(threshold) },
});

describe("runSwapEngine slippage", () => {
  beforeEach(() => {
    store.routes.clear();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  const requestAt = (slippageBps: number) => ({ ...makeRequest(), slippageBps });

  it("rejects a route with a zero minimum output", async () => {
    store.routes.set(SwapProvider.TITAN, [
      withThreshold(makeRoute(SwapProvider.TITAN, 1000, 20), 0),
    ]);
    store.routes.set(SwapProvider.JUPITER, []);

    await expect(runSwapEngine(requestAt(50))).rejects.toThrow(/slippage/);
  });

  it("rejects a route looser than the requested slippage, choosing a compliant one", async () => {
    // 200 bps under its output, against 50 requested
    store.routes.set(SwapProvider.TITAN, [
      withThreshold(makeRoute(SwapProvider.TITAN, 1200, 20), 1176),
    ]);
    store.routes.set(SwapProvider.JUPITER, [
      withThreshold(makeRoute(SwapProvider.JUPITER, 1000, 20), 995),
    ]);

    expect((await runSwapEngine(requestAt(50))).provider).toBe(SwapProvider.JUPITER);
  });

  it("ranks by minimum output, so a higher expected output with a lower minimum loses", async () => {
    store.routes.set(SwapProvider.TITAN, [
      withThreshold(makeRoute(SwapProvider.TITAN, 1200, 20), 1190),
    ]);
    store.routes.set(SwapProvider.JUPITER, [
      withThreshold(makeRoute(SwapProvider.JUPITER, 1195, 20), 1194),
    ]);

    const result = await runSwapEngine(requestAt(100));
    expect(result.provider).toBe(SwapProvider.JUPITER);
    expect(result.outputAmountNative.toNumber()).toBe(1194);
  });

  it("accepts a minimum at exactly the requested fractional bps, within one native unit", async () => {
    // 0.5 bps of 1,000,000 is 50: the floor is 999,950
    const at = async (threshold: number) => {
      store.routes.set(SwapProvider.TITAN, [
        withThreshold(makeRoute(SwapProvider.TITAN, 1_000_000, 20), threshold),
      ]);
      store.routes.set(SwapProvider.JUPITER, []);
      return runSwapEngine(requestAt(0.5));
    };

    expect((await at(999_950)).outputAmountNative.toNumber()).toBe(999_950);
    expect((await at(999_949)).outputAmountNative.toNumber()).toBe(999_949);
    await expect(at(999_948)).rejects.toThrow(/slippage/);
  });

  it("holds a request without slippage to the 50 bps it asks the providers for", async () => {
    store.requestedSlippageBps = [];
    store.routes.set(SwapProvider.TITAN, [
      withThreshold(makeRoute(SwapProvider.TITAN, 1000, 20), 990),
    ]);
    store.routes.set(SwapProvider.JUPITER, [
      withThreshold(makeRoute(SwapProvider.JUPITER, 1000, 20), 995),
    ]);

    const result = await runSwapEngine({ ...makeRequest(), slippageBps: undefined });
    expect(result.provider).toBe(SwapProvider.JUPITER);
    expect(store.requestedSlippageBps).toEqual([50, 50]);
  });
});

describe("runSwapEngine selection", () => {
  beforeEach(() => {
    store.routes.clear();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("picks the highest expected output among fitting routes", async () => {
    store.routes.set(SwapProvider.TITAN, [makeRoute(SwapProvider.TITAN, 1000, 20, "titan")]);
    store.routes.set(SwapProvider.JUPITER, [makeRoute(SwapProvider.JUPITER, 1200, 20, "jup")]);

    const result = await runSwapEngine(makeRequest());

    expect(result.provider).toBe(SwapProvider.JUPITER);
    // returns the minimum guaranteed output (otherAmountThreshold), not outAmount
    expect(result.outputAmountNative.eq(new BN(Math.floor(1200 * 0.99)))).toBe(true);
  });

  it("ignores a higher-output route that does not fit, choosing the best that does", async () => {
    // Titan has the better price but its ix is too big to fit.
    store.routes.set(SwapProvider.TITAN, [makeRoute(SwapProvider.TITAN, 5000, 500, "titan-big")]);
    store.routes.set(SwapProvider.JUPITER, [makeRoute(SwapProvider.JUPITER, 1100, 20, "jup-fits")]);

    const result = await runSwapEngine(makeRequest());

    expect(result.provider).toBe(SwapProvider.JUPITER);
  });

  it("considers multiple rungs from one provider and picks the best fitting", async () => {
    store.routes.set(SwapProvider.JUPITER, [
      makeRoute(SwapProvider.JUPITER, 5000, 500, "rung-big-best-price"), // doesn't fit
      makeRoute(SwapProvider.JUPITER, 1300, 30, "rung-mid"), // fits
      makeRoute(SwapProvider.JUPITER, 1200, 20, "rung-small"), // fits, worse price
    ]);
    store.routes.set(SwapProvider.TITAN, []);

    const result = await runSwapEngine(makeRequest());
    expect(result.outputAmountNative.eq(new BN(Math.floor(1300 * 0.99)))).toBe(true);
  });

  it("throws when no route fits", async () => {
    store.routes.set(SwapProvider.TITAN, [makeRoute(SwapProvider.TITAN, 5000, 500)]);
    store.routes.set(SwapProvider.JUPITER, [makeRoute(SwapProvider.JUPITER, 4000, 800)]);

    await expect(runSwapEngine(makeRequest())).rejects.toThrow();
  });

  it("throws when no provider returns a route", async () => {
    store.routes.set(SwapProvider.TITAN, []);
    store.routes.set(SwapProvider.JUPITER, []);
    await expect(runSwapEngine(makeRequest())).rejects.toThrow();
  });

  it("survives one provider returning nothing and selects from the other", async () => {
    store.routes.set(SwapProvider.JUPITER, [makeRoute(SwapProvider.JUPITER, 900, 20, "jup")]);
    store.routes.set(SwapProvider.TITAN, []);

    const result = await runSwapEngine(makeRequest());
    expect(result.provider).toBe(SwapProvider.JUPITER);
  });

  it("ignores a fitting route that yields zero output", async () => {
    // A degenerate provider route (instructions present, outAmount 0) must never win.
    store.routes.set(SwapProvider.TITAN, [makeRoute(SwapProvider.TITAN, 0, 20, "titan-zero")]);
    store.routes.set(SwapProvider.JUPITER, [makeRoute(SwapProvider.JUPITER, 1000, 20, "jup")]);

    const result = await runSwapEngine(makeRequest());
    expect(result.provider).toBe(SwapProvider.JUPITER);
  });

  it("throws when the only fitting route yields zero output", async () => {
    store.routes.set(SwapProvider.TITAN, [makeRoute(SwapProvider.TITAN, 0, 20, "titan-zero")]);
    store.routes.set(SwapProvider.JUPITER, []);

    await expect(runSwapEngine(makeRequest())).rejects.toThrow();
  });

  it("drops provider SOL wrap/unwrap ixs around the swap so our flows own wSOL handling", async () => {
    const route = makeRoute(SwapProvider.TITAN, 1000, 10, "titan-raw");
    route.swapInstructions = [wrapTransferIx, syncNativeIx, swapIx, closeWsolIx];
    route.setupInstructions = [wrapTransferIx, syncNativeIx];
    store.routes.set(SwapProvider.TITAN, [route]);
    store.routes.set(SwapProvider.JUPITER, []);

    const result = await runSwapEngine({ ...makeRequest(), taker: TAKER });

    expect(result.swapInstructions).toEqual([swapIx]);
    expect(result.setupInstructions).toEqual([]);
  });

  it("keeps system/token ixs that are not the taker's wSOL wrap or unwrap", async () => {
    const otherAta = PublicKey.unique();
    const transferElsewhere = SystemProgram.transfer({
      fromPubkey: TAKER,
      toPubkey: otherAta,
      lamports: 5,
    });
    const syncOther = new TransactionInstruction({
      programId: TOKEN_PROGRAM_ID,
      keys: [{ pubkey: otherAta, isSigner: false, isWritable: true }],
      data: Buffer.from([17]),
    });
    const closeOther = new TransactionInstruction({
      programId: TOKEN_PROGRAM_ID,
      keys: [
        { pubkey: otherAta, isSigner: false, isWritable: true },
        { pubkey: TAKER, isSigner: false, isWritable: true },
        { pubkey: TAKER, isSigner: true, isWritable: false },
      ],
      data: Buffer.from([9]),
    });
    const route = makeRoute(SwapProvider.JUPITER, 1000, 10, "jup");
    route.swapInstructions = [transferElsewhere, syncOther, swapIx, closeOther];
    store.routes.set(SwapProvider.JUPITER, [route]);
    store.routes.set(SwapProvider.TITAN, []);

    const result = await runSwapEngine({ ...makeRequest(), taker: TAKER });

    expect(result.swapInstructions).toEqual([transferElsewhere, syncOther, swapIx, closeOther]);
  });
});

describe("runSwapEngine with inline setup", () => {
  beforeEach(() => {
    store.routes.clear();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  const OWNED_MINT = PublicKey.unique();
  const OTHER_MINT = PublicKey.unique();
  const ataCreate = (mint: PublicKey) =>
    createAssociatedTokenAccountIdempotentInstruction(
      TAKER,
      getAssociatedTokenAddressSync(mint, TAKER, true),
      TAKER,
      mint
    );
  const inlineRequest = (): SwapEngineRequest => {
    const req = makeRequest();
    return {
      ...req,
      footprint: req.footprint && {
        ...req.footprint,
        inlineSetup: { ownedAtaMints: [OWNED_MINT] },
      },
    };
  };

  it("prefers a smaller fitting route over one that only overflows with its setup counted", async () => {
    const bigSetup = makeRoute(SwapProvider.TITAN, 5000, 60, "titan-big-setup");
    bigSetup.setupInstructions = [
      new TransactionInstruction({ programId: SWAP_PROGRAM, keys: [], data: Buffer.alloc(60) }),
    ];
    store.routes.set(SwapProvider.TITAN, [bigSetup]);
    store.routes.set(SwapProvider.JUPITER, [makeRoute(SwapProvider.JUPITER, 1100, 20, "jup")]);

    expect((await runSwapEngine(makeRequest())).provider).toBe(SwapProvider.TITAN);
    expect((await runSwapEngine(inlineRequest())).provider).toBe(SwapProvider.JUPITER);
  });

  it("drops compute-budget ixs and ATA creates the flow owns from the setup it returns", async () => {
    const route = makeRoute(SwapProvider.JUPITER, 1000, 10, "jup");
    const otherAtaCreate = ataCreate(OTHER_MINT);
    route.setupInstructions = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      ataCreate(OWNED_MINT),
      otherAtaCreate,
    ];
    store.routes.set(SwapProvider.JUPITER, [route]);
    store.routes.set(SwapProvider.TITAN, []);

    expect((await runSwapEngine(makeRequest())).setupInstructions).toHaveLength(3);
    expect((await runSwapEngine(inlineRequest())).setupInstructions).toEqual([otherAtaCreate]);
  });
});
