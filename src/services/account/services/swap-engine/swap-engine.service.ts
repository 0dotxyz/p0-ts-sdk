import { getU32Decoder, Instruction } from "@solana/kit";
import { SYSTEM_PROGRAM_ADDRESS, SystemInstruction } from "@solana-program/system";
import {
  findAssociatedTokenPda,
  TOKEN_PROGRAM_ADDRESS,
  TokenInstruction,
} from "@solana-program/token";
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

import { MAX_ACCOUNT_LOCKS, WSOL_MINT } from "~/constants";
import { TransactionBuildingError } from "~/errors";
import { SwapApiConfig } from "~/services/account/types";
import { compileFlashloanPrecheck } from "~/services/account/utils/flashloan-size.utils";
import { filterRouteSetupIxs } from "~/services/account/utils/swap.utils";
import { withLookupTables } from "~/services/transaction";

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
 * keeps only routes that fit the remaining flashloan budget and guarantee their
 * output within the requested slippage (`slippageBps`, 50 when unset), and returns
 * the one with the highest guaranteed minimum output (ExactIn). The returned shape matches the
 * flashloan finalize seam so callers splice + patch + wrap unchanged.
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

  const settled = await Promise.allSettled(
    adapters.map(({ adapter, apiConfig }) => adapter.buildCandidates(req, apiConfig))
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
  const [wsolAta] = await findAssociatedTokenPda({
    owner: req.taker,
    mint: WSOL_MINT,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  const isProviderSolWrapIx = (ix: Instruction) =>
    (ix.programAddress === SYSTEM_PROGRAM_ADDRESS &&
      ix.data !== undefined &&
      ix.data.length >= 12 &&
      getU32Decoder().decode(ix.data) === SystemInstruction.TransferSol &&
      ix.accounts?.[0]?.address === req.taker &&
      ix.accounts?.[1]?.address === wsolAta) ||
    (ix.programAddress === TOKEN_PROGRAM_ADDRESS &&
      (ix.data?.[0] === TokenInstruction.SyncNative ||
        ix.data?.[0] === TokenInstruction.CloseAccount) &&
      ix.accounts?.[0]?.address === wsolAta);

  const inlineSetup = req.footprint?.inlineSetup;
  const candidates = routes.map((route) => {
    const setupInstructions = route.setupInstructions.filter((ix) => !isProviderSolWrapIx(ix));
    return annotateFit(
      {
        ...route,
        swapInstructions: route.swapInstructions.filter((ix) => !isProviderSolWrapIx(ix)),
        // Prelude flows filter their setup when building the prelude
        setupInstructions: inlineSetup
          ? filterRouteSetupIxs(setupInstructions, inlineSetup.coveredAtaMints)
          : setupInstructions,
      },
      req
    );
  });
  // A route must both fit the budget AND actually yield output — providers can
  // occasionally return a degenerate route (instructions present, outAmount 0);
  // selecting one would patch the deposit to ~0 and produce a broken tx.
  const fitting = candidates.filter((c) => c.fits && c.outAmountNative > 0n);

  if (fitting.length === 0) {
    // Report the closest-to-fitting candidate for diagnostics.
    const closest = candidates.reduce((best, c) => (c.fullTxSize < best.fullTxSize ? c : best));
    throw TransactionBuildingError.swapSizeExceededLoop(
      closest.fullTxSize,
      closest.totalAccounts,
      closest.provider
    );
  }

  // Each provider sets its own threshold (Titan from the route's slippage), so hold every route to
  // the requested slippage, less a native unit for a provider rounding the same bound differently
  const slippageBps = req.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const honorsSlippage = (c: SwapCandidate) => {
    const bound = new BigNumber(c.outAmountNative.toString())
      .times(new BigNumber(10_000).minus(slippageBps))
      .div(10_000)
      .integerValue(BigNumber.ROUND_FLOOR);
    return (
      c.otherAmountThresholdNative > 0n &&
      c.otherAmountThresholdNative >= BigInt(bound.toFixed()) - 1n
    );
  };
  const guaranteed = fitting.filter(honorsSlippage);

  if (guaranteed.length === 0) {
    throw TransactionBuildingError.swapQuoteFailed(
      req.providers[0]?.provider ?? "Swap",
      req.inputMint,
      req.outputMint,
      `no fitting route guarantees its output within the requested ${slippageBps} bps slippage`
    );
  }

  // Highest guaranteed output wins: it's what the flows patch downstream amounts with
  const winner = guaranteed.reduce((best, c) =>
    c.otherAmountThresholdNative > best.otherAmountThresholdNative ? c : best
  );

  console.log("[swap-engine] selected", {
    provider: winner.provider,
    label: winner.label,
    outAmount: winner.outAmountNative.toString(),
    minOut: winner.otherAmountThresholdNative.toString(),
    fullTxSize: winner.fullTxSize,
    totalAccounts: winner.totalAccounts,
    candidates: candidates.map((c) => ({
      provider: c.provider,
      label: c.label,
      out: c.outAmountNative.toString(),
      minOut: c.otherAmountThresholdNative.toString(),
      fits: c.fits,
      honorsSlippage: honorsSlippage(c),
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

/** Compile the full inner tx (footprint + this route's swap) to verify it fits. */
function annotateFit(route: ProviderSwapRoute, req: SwapEngineRequest): SwapCandidate {
  const { footprint } = req;
  if (!footprint) throw new Error("runSwapEngine requires a footprint");
  const allIxs = [
    ...footprint.instructions,
    ...(footprint.inlineSetup ? route.setupInstructions : []),
    ...route.swapInstructions,
  ];

  const precheck = compileFlashloanPrecheck({
    allIxs,
    payer: footprint.payer,
    txFormat: withLookupTables(footprint.txFormat, route.luts),
    sizeConstraint: footprint.sizeConstraint,
    swapIxCount: route.swapInstructions.length,
    swapLutCount: Object.keys(route.luts).length,
  });

  const fits = precheck.overshoot <= 0 && precheck.totalAccounts <= MAX_ACCOUNT_LOCKS;

  return {
    ...route,
    fullTxSize: precheck.fullTxSize,
    totalAccounts: precheck.totalAccounts,
    fits,
  };
}
