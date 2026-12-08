import type { Address, AddressesByLookupTableAddress, Instruction } from "@solana/kit";
import { COMPUTE_BUDGET_PROGRAM_ADDRESS } from "@solana-program/compute-budget";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { BigNumber } from "bignumber.js";

import { SwapOpts, SwapQuoteResult } from "../types";

import { computeClosePositionTokenAmount } from "./balance.utils";

import { EMPTY_BALANCE_THRESHOLD } from "~/constants";
import { BankType } from "~/services/bank";
import { nativeToUi, uiToNative, uiToNativeBigNumber } from "~/utils";

/** The canonical shape a resolved pinned route yields — mirrors an engine-selected route. */
export interface ResolvedPinnedSwapRoute {
  swapInstructions: Instruction[];
  setupInstructions: Instruction[];
  swapLuts: AddressesByLookupTableAddress;
  quoteResponse: SwapQuoteResult;
  /** The route's guaranteed min-out (native) — what sizes the follow-up amount (deposit patch). */
  outputAmountNative: bigint;
}

/**
 * Resolve a caller-pinned swap route (`swapOpts.swapIxs`) into the engine-result shape, validating
 * the quote so a pinned route can never silently size a zero follow-up amount:
 *
 * - `otherAmountThreshold` (min-out) must be a positive integer — it becomes the loop's deposit
 *   byte-patch, exactly like an engine-selected route's min-out.
 * - `inAmount` must equal `expectedInAmountNative`, the flow's swap input (e.g. the loop's borrow,
 *   native units) — a mismatch means the route was quoted for a different size than the flow will
 *   actually swap. Omit it when the route's input sets the swap's size, as in a debt swap, which
 *   borrows what the route takes in.
 *
 * Throws plain `Error`s (not `TransactionBuildingError`) so caller-input mistakes are never
 * classified as decomposable swap failures (which would wrongly engage the bridged fallback).
 */
export function resolvePinnedSwapRoute(
  swapIxs: NonNullable<SwapOpts["swapIxs"]>,
  expectedInAmountNative?: bigint | number
): ResolvedPinnedSwapRoute {
  const { quoteResponse } = swapIxs;

  let minOut: bigint;
  try {
    minOut = BigInt(quoteResponse.otherAmountThreshold);
  } catch {
    minOut = 0n;
  }
  if (minOut <= 0n) {
    throw new Error(
      `Pinned swap route (swapOpts.swapIxs) has no usable min-out: quoteResponse.otherAmountThreshold ` +
        `is "${quoteResponse.otherAmountThreshold}". The min-out sizes the follow-up amount (e.g. the ` +
        `loop's deposit) — without it the flow would deposit zero collateral and fail init health.`
    );
  }

  const pinnedIn = BigInt(quoteResponse.inAmount);
  if (expectedInAmountNative !== undefined && pinnedIn !== BigInt(expectedInAmountNative)) {
    throw new Error(
      `Pinned swap route (swapOpts.swapIxs) was quoted for a different input amount than the flow ` +
        `will swap: quote inAmount=${pinnedIn.toString()}, flow swap input=${expectedInAmountNative.toString()} ` +
        `(native units). Re-quote the pinned route for the exact flow amount.`
    );
  }

  return {
    swapInstructions: swapIxs.instructions,
    setupInstructions: [],
    swapLuts: swapIxs.lookupTables,
    quoteResponse,
    outputAmountNative: minOut,
  };
}

/**
 * A swap route's setup instructions without its compute-budget instructions and its ATA creates
 * for `mints`, which the flow's own prelude already handles.
 */
export function filterRouteSetupIxs(setupIxs: Instruction[], mints: Address[]): Instruction[] {
  return setupIxs.filter((ix) => {
    if (ix.programAddress === COMPUTE_BUDGET_PROGRAM_ADDRESS) return false;
    if (ix.programAddress !== ASSOCIATED_TOKEN_PROGRAM_ADDRESS) return true;
    // Account 3 of an ATA create is the mint
    const mint = ix.accounts?.[3]?.address;
    return !(mint && mints.includes(mint));
  });
}

/**
 * How a flash-loan swap into `bank`'s mint repays its debt of `totalPositionAmount` (UI units):
 * all of it when the caller asked for the whole position and the route's expected output covers
 * the debt rounded up to whole native units; otherwise the route's guaranteed output, capped to
 * leave at least one liability share, the least a partial repay may leave.
 *
 * Repay-all keys on the expected output on purpose: callers pad the swap input by the slippage,
 * so the guaranteed output sits just under the debt and would leave dust. A route landing between
 * the two takes the gap from the wallet, or the repay reverts.
 * @returns `repayAll`, and the `amount` to repay in UI units
 */
export function computeSwapRepay(params: {
  bank: BankType;
  totalPositionAmount: number;
  quote: Pick<SwapQuoteResult, "outAmount" | "otherAmountThreshold">;
  wholePositionRequested: boolean;
}): { repayAll: boolean; amount: number } {
  const { bank, totalPositionAmount, quote, wholePositionRequested } = params;
  const debt = computeClosePositionTokenAmount(
    { amount: totalPositionAmount, isLending: false },
    bank.mintDecimals
  );
  if (wholePositionRequested && BigInt(quote.outAmount) >= uiToNative(debt, bank.mintDecimals)) {
    return { repayAll: true, amount: totalPositionAmount };
  }
  const leavingOneShare = uiToNativeBigNumber(totalPositionAmount, bank.mintDecimals)
    .minus(bank.liabilityShareValue.times(EMPTY_BALANCE_THRESHOLD))
    .integerValue(BigNumber.ROUND_FLOOR);
  return {
    repayAll: false,
    amount: nativeToUi(
      BigNumber.min(quote.otherAmountThreshold, leavingOneShare),
      bank.mintDecimals
    ),
  };
}
