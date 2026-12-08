import { ComputeBudgetProgram, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { BigNumber } from "bignumber.js";

import { getSwapAdapter } from "./adapters";
import {
  ProviderSwapRoute,
  SwapAdapter,
  SwapCandidate,
  SwapEngineRequest,
  SwapEngineResult,
} from "./types";
import { DEFAULT_SLIPPAGE_BPS } from "./utils/market-estimate.utils";

import { MAX_ACCOUNT_LOCKS } from "~/constants";
import { TransactionBuildingError } from "~/errors";
import { SwapApiConfig } from "~/services/account/types";
import { compileFlashloanPrecheck } from "~/services/account/utils/flashloan-size.utils";
import { toBigNumber } from "~/utils";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  TokenInstruction,
} from "~/vendor/spl";

interface ResolvedAdapter {
  adapter: SwapAdapter;
  apiConfig?: SwapApiConfig;
}

/** Resolve configured providers to adapters that satisfy `predicate`. */
function resolveAdapters(
  req: SwapEngineRequest,
  predicate: (adapter: SwapAdapter) => boolean
): ResolvedAdapter[] {
  const resolved: ResolvedAdapter[] = [];
  for (const entry of req.providers) {
    const adapter = getSwapAdapter(entry.provider);
    if (adapter && predicate(adapter)) {
      resolved.push({ adapter, apiConfig: entry.apiConfig });
    }
  }
  return resolved;
}

/**
 * Multi-provider swap engine. Fans out to every configured provider in parallel,
 * keeps only routes within the requested slippage that fit the remaining flashloan
 * budget, and returns the one with the highest minimum output (ExactIn). The returned
 * shape matches the flashloan finalize seam so callers splice + patch + wrap unchanged.
 */
export async function runSwapEngine(req: SwapEngineRequest): Promise<SwapEngineResult> {
  const adapters = resolveAdapters(req, (a) => a.supportsBuild);

  if (adapters.length === 0) {
    throw TransactionBuildingError.swapQuoteFailed(
      req.providers[0]?.provider ?? "Swap",
      req.inputMint,
      req.outputMint,
      "No build-capable swap provider configured"
    );
  }

  // Providers get the slippage the routes are held to below, not their own server default
  const slippageBps = req.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const settled = await Promise.allSettled(
    adapters.map(({ adapter, apiConfig }) =>
      adapter.buildCandidates({ ...req, slippageBps }, apiConfig)
    )
  );

  const routes: ProviderSwapRoute[] = [];
  const failures: string[] = [];
  for (const [i, result] of settled.entries()) {
    if (result.status === "fulfilled") {
      routes.push(...result.value);
    } else {
      const provider = adapters[i].adapter.name;
      const message =
        result.reason instanceof Error ? result.reason.message : String(result.reason);
      failures.push(`${provider}: ${message}`);
      console.warn(`[swap-engine] ${provider} failed:`, message);
    }
  }

  if (routes.length === 0) {
    throw TransactionBuildingError.swapQuoteFailed(
      req.providers[0]?.provider ?? "Swap",
      req.inputMint,
      req.outputMint,
      failures.join("; ") || "No swap route available"
    );
  }

  // Our flows own SOL wrapping: the wSOL ATA is funded in-tx (borrow / withdraw / explicit wrap)
  // and its output is consumed by a following ix. A provider that wraps the input from the
  // taker's lamports (transfer + SyncNative) or unwraps the output (CloseAccount) — Titan's raw
  // routes do the former, Titan has no input-side `outputWsol` analog — would double-wrap or
  // break the consumer, so those ixs are dropped from every route.
  const wsolAta = getAssociatedTokenAddressSync(NATIVE_MINT, req.taker, true);
  const isProviderSolWrapIx = (ix: TransactionInstruction) =>
    (ix.programId.equals(SystemProgram.programId) &&
      ix.data.length >= 12 &&
      ix.data.readUInt32LE(0) === 2 &&
      ix.keys[0]?.pubkey.equals(req.taker) &&
      ix.keys[1]?.pubkey.equals(wsolAta)) ||
    (ix.programId.equals(TOKEN_PROGRAM_ID) &&
      (ix.data[0] === TokenInstruction.SyncNative ||
        ix.data[0] === TokenInstruction.CloseAccount) &&
      ix.keys[0]?.pubkey.equals(wsolAta));

  // A flow running the setup inline already has a compute budget (the send pipeline's; a second
  // one is a DuplicateInstruction) and creates the ATAs of `ownedAtaMints` itself
  const ownedAtaMints = req.footprint?.inlineSetup?.ownedAtaMints;
  const isInlineSetupDuplicate = (ix: TransactionInstruction) =>
    ownedAtaMints !== undefined &&
    (ix.programId.equals(ComputeBudgetProgram.programId) ||
      (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID) &&
        ownedAtaMints.some((mint) => ix.keys[3]?.pubkey.equals(mint))));

  // The winner's minimum output sizes the follow-up ix, so it must hold to the requested
  // slippage: a provider's threshold is its own (Titan's comes from the route's slippageBps).
  // Floored, with one native unit for the provider's rounding. A degenerate route (no output,
  // or no minimum) would patch the follow-up to ~0.
  const keptFraction = new BigNumber(10_000).minus(slippageBps).div(10_000);
  const isWithinSlippage = (route: ProviderSwapRoute) =>
    route.outAmountNative.gtn(0) &&
    route.otherAmountThresholdNative.gtn(0) &&
    toBigNumber(route.outAmountNative)
      .times(keptFraction)
      .integerValue(BigNumber.ROUND_FLOOR)
      .minus(1)
      .lte(toBigNumber(route.otherAmountThresholdNative));

  const summarize = (r: ProviderSwapRoute) =>
    `${r.label ?? r.provider} min ${r.otherAmountThresholdNative.toString()} of ${r.outAmountNative.toString()}`;
  const compliant = routes.filter(isWithinSlippage);
  const rejected = routes.filter((r) => !isWithinSlippage(r));
  if (rejected.length > 0) {
    console.warn(`[swap-engine] over ${slippageBps} bps slippage:`, rejected.map(summarize));
  }
  if (compliant.length === 0) {
    throw TransactionBuildingError.swapQuoteFailed(
      req.providers[0]?.provider ?? "Swap",
      req.inputMint,
      req.outputMint,
      `No route within the requested ${slippageBps} bps slippage (${rejected.map(summarize).join("; ")})`
    );
  }

  const candidates = compliant.map((route) =>
    annotateFit(
      {
        ...route,
        swapInstructions: route.swapInstructions.filter((ix) => !isProviderSolWrapIx(ix)),
        setupInstructions: route.setupInstructions.filter(
          (ix) => !isProviderSolWrapIx(ix) && !isInlineSetupDuplicate(ix)
        ),
      },
      req
    )
  );
  const fitting = candidates.filter((c) => c.fits);

  if (fitting.length === 0) {
    // Report the closest-to-fitting candidate for diagnostics.
    const closest = candidates.reduce((best, c) => (c.fullTxSize < best.fullTxSize ? c : best));
    throw TransactionBuildingError.swapSizeExceededLoop(
      closest.fullTxSize,
      closest.totalAccounts,
      closest.provider
    );
  }

  // Highest minimum output wins: it's what the follow-up is sized to (ExactIn, same output token)
  const winner = fitting.reduce((best, c) =>
    c.otherAmountThresholdNative.gt(best.otherAmountThresholdNative) ? c : best
  );

  console.log("[swap-engine] selected", {
    provider: winner.provider,
    label: winner.label,
    outAmount: winner.outAmountNative.toString(),
    minOutAmount: winner.otherAmountThresholdNative.toString(),
    fullTxSize: winner.fullTxSize,
    totalAccounts: winner.totalAccounts,
    candidates: candidates.map((c) => ({
      provider: c.provider,
      label: c.label,
      out: c.outAmountNative.toString(),
      minOut: c.otherAmountThresholdNative.toString(),
      fits: c.fits,
      size: c.fullTxSize,
    })),
  });

  return {
    swapInstructions: winner.swapInstructions,
    setupInstructions: winner.setupInstructions,
    swapLuts: winner.luts,
    quoteResponse: winner.quoteResult,
    // Patch the deposit to the minimum guaranteed output so the tx can't fail
    // on a deposit larger than the swap actually yields.
    outputAmountNative: winner.otherAmountThresholdNative,
    provider: winner.provider,
  };
}

// Compile the full inner tx (footprint + this route's swap, and its setup when the flow runs it
// inline) to verify it fits.
function annotateFit(route: ProviderSwapRoute, req: SwapEngineRequest): SwapCandidate {
  const { footprint } = req;
  if (!footprint) throw new Error("runSwapEngine requires a footprint");
  const allIxs = [
    ...footprint.instructions,
    ...(footprint.inlineSetup ? route.setupInstructions : []),
    ...route.swapInstructions,
  ];
  const luts = [...footprint.luts, ...route.luts];

  const precheck = compileFlashloanPrecheck({
    allIxs,
    payer: footprint.payer,
    luts,
    sizeConstraint: footprint.sizeConstraint,
    swapIxCount: route.swapInstructions.length,
    swapLutCount: route.luts.length,
  });

  const fits = precheck.overshoot <= 0 && precheck.totalAccounts <= MAX_ACCOUNT_LOCKS;

  return {
    ...route,
    fullTxSize: precheck.fullTxSize,
    totalAccounts: precheck.totalAccounts,
    fits,
  };
}
