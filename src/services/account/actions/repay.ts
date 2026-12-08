import {
  getTransactionMessageSizeLimit,
  type AddressesByLookupTableAddress,
  type BlockhashLifetimeConstraint,
  type Instruction,
} from "@solana/kit";
import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from "@solana-program/compute-budget";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, findAssociatedTokenPda } from "@solana-program/token";
import { BigNumber } from "bignumber.js";

import {
  runSwapEngine,
  swapEngineProvidersFromOpts,
  swapEngineQuoteFieldsFromOpts,
} from "../services/swap-engine";
import {
  MakeRepayIxParams,
  MakeRepayTxParams,
  MakeRepayWithCollatTxParams,
  MarginfiAccountType,
  SwapQuoteResult,
} from "../types";
import {
  isWholePosition,
  computeFlashloanSwapConstraints,
  compileFlashloanPrecheck,
  getBalance,
} from "../utils";

import { appendPremiumRefresh, makeCreateMissingAtaIxs } from "./account-lifecycle";
import { makeFlashLoanTx } from "./flash-loan";
import { makeOrderChangesTx, prependOrderCloses } from "./orders";
import { makeWithdrawIx } from "./withdraw";

import { MAX_ACCOUNT_LOCKS, WSOL_MINT } from "~/constants";
import { TransactionBuildingError } from "~/errors";
import instructions from "~/instructions";
import {
  AssetTag,
  BankType,
  computeInterestRates,
  EXECUTION_HEADROOM_SECONDS,
  SECONDS_PER_YEAR,
} from "~/services/bank";
import { makeRefreshIntegrationBanksIxs } from "~/services/price";
import {
  getTotalAccountKeys,
  getTxSize,
  makePreludeTxs,
  makeTransactionMessage,
  makeUnwrapSolIx,
  makeWrapSolIxs,
  selectLutsForBanks,
  SolanaTransaction,
  TransactionType,
  withLookupTables,
} from "~/services/transaction";
import { nativeToUi, uiToNative } from "~/utils";

// The rate can rise before the repay lands: utilization past the curve's kink, the group program
// fee `computeInterestRates` leaves out, a premium refresh
const REPAY_ALL_RATE_SAFETY_FACTOR = 2;

// Repay-all repays the debt as of execution. Past the bank snapshot `amount` was sized from, the debt
// accrues interest and premium until the tx lands, within its blockhash's 150 slots (~60s at 400ms
// slots): EXECUTION_HEADROOM_SECONDS covers that twice over.
function computeRepayAllAccrual(
  bank: BankType,
  marginfiAccount: MarginfiAccountType,
  amount: BigNumber
): BigNumber {
  const { premiumRate } = getBalance(bank.address, marginfiAccount.balances);
  const rate = computeInterestRates(bank).borrowingRate.plus(bank.premiumActive ? premiumRate : 0);
  const seconds = Math.max(0, Date.now() / 1000 - bank.lastUpdate) + EXECUTION_HEADROOM_SECONDS;
  return amount
    .times(rate)
    .times(REPAY_ALL_RATE_SAFETY_FACTOR)
    .times(seconds)
    .div(SECONDS_PER_YEAR);
}

/**
 * Repays `amount` (UI units of the bank's mint) of `bank`'s liability; `repayAll` closes the
 * balance. A wSOL repay first wraps native SOL, net of `opts.wSolBalanceUi`, unless
 * `opts.wrapSol` is false. A repay-all wraps on top what the debt can accrue before it lands: at
 * twice the sum of the bank's borrow rate and the balance's premium rate, from the bank's
 * `lastUpdate` until two minutes from now.
 */
export async function makeRepayIx({
  programAddress,
  bank,
  tokenProgram,
  amount,
  marginfiAccount,
  authority,
  repayAll = false,
  opts = {},
}: MakeRepayIxParams): Promise<Instruction[]> {
  const repayIxs: Instruction[] = [];

  if (bank.mint === WSOL_MINT && (opts.wrapSol ?? true)) {
    const debt = new BigNumber(amount);
    const accrual = repayAll ? computeRepayAllAccrual(bank, marginfiAccount, debt) : 0;
    repayIxs.push(
      ...(await makeWrapSolIxs(authority, debt.plus(accrual).minus(opts.wSolBalanceUi ?? 0)))
    );
  }

  const [signerTokenAccount] = await findAssociatedTokenPda({
    mint: bank.mint,
    owner: authority.address,
    tokenProgram,
  });

  repayIxs.push(
    await instructions.makeRepayIx(programAddress, {
      group: marginfiAccount.group,
      marginfiAccount: marginfiAccount.address,
      authority,
      bank: bank.address,
      signerTokenAccount,
      liquidityVault: bank.liquidityVault,
      mint: bank.mint,
      tokenProgram,
      amount: uiToNative(amount, bank.mintDecimals),
      repayAll,
    })
  );

  return repayIxs;
}

/**
 * Builds a repay transaction around {@link makeRepayIx}. The authority pays and signs;
 * `latestBlockhash` is fetched when omitted. A repay-all that wraps SOL then closes the wSOL
 * account, returning the SOL wrapped over the debt along with any wSOL it already held.
 * @throws TransactionBuildingError (ORDER_CLOSES_DONT_FIT) if `ordersToClose` don't fit next to
 * the action
 */
export async function makeRepayTx(params: MakeRepayTxParams): Promise<SolanaTransaction> {
  const { rpc, txFormat, latestBlockhash, ...repayIxParams } = params;

  const repayIxs = await makeRepayIx(repayIxParams);
  if (params.repayAll && params.bank.mint === WSOL_MINT && (params.opts?.wrapSol ?? true)) {
    repayIxs.push(await makeUnwrapSolIx(params.authority));
  }
  const actionIxs = await prependOrderCloses({
    ...params,
    actionIxs: repayIxs,
    txFormat: selectLutsForBanks(txFormat, [params.bank]),
  });
  const { instructions: txIxs, txFormat: selectedFormat } = await appendPremiumRefresh({
    ...params,
    actionIxs,
    mandatoryBanks: [],
    excludedBanks: params.repayAll ? [params.bank.address] : [],
  });

  return {
    message: makeTransactionMessage({
      instructions: txIxs,
      feePayer: params.authority,
      latestBlockhash:
        latestBlockhash ?? (await rpc.getLatestBlockhash({ commitment: "confirmed" }).send()).value,
      txFormat: selectedFormat,
    }),
    type: TransactionType.REPAY,
  };
}

/**
 * Repays `repayOpts.repayBank`'s liability with collateral in one flash loan: withdraws
 * `withdrawOpts.withdrawAmount` (UI units) from `withdrawOpts.withdrawBank`, swaps it into the
 * repay mint when the mints differ, and repays the swap's minimum output (the withdrawn amount
 * when no swap is needed), or the whole liability when the quoted output covers
 * `repayOpts.totalPositionAmount`. ATA creation and integration-bank refreshes go in
 * transactions before the flash loan and `ordersToClose` in one after it, which must land in the
 * same bundle when `mustBeAtomicBundle` is set.
 * @throws TransactionBuildingError if the swap has no route, the flash loan transaction exceeds
 * the size or account-lock limits, or the withdraw bank's venue state is missing
 */
export async function makeRepayWithCollatTx(params: MakeRepayWithCollatTxParams) {
  const {
    marginfiAccount,
    authority,
    bankMap,
    withdrawOpts,
    repayOpts,
    bankMetadataMap,
    txFormat,
    rpc,
  } = params;

  const { value: latestBlockhash } = await rpc
    .getLatestBlockhash({ commitment: "confirmed" })
    .send();

  const setupIxs = await makeCreateMissingAtaIxs({
    rpc,
    authority,
    tokens: [
      {
        mint: repayOpts.repayBank.mint,
        tokenProgram: repayOpts.tokenProgram,
      },
      {
        mint: withdrawOpts.withdrawBank.mint,
        tokenProgram: withdrawOpts.tokenProgram,
      },
    ],
  });

  const refreshIntegrationIxs = await makeRefreshIntegrationBanksIxs(
    marginfiAccount,
    bankMap,
    [withdrawOpts.withdrawBank.address],
    bankMetadataMap,
    [withdrawOpts.withdrawBank.address, repayOpts.repayBank.address]
  );

  const { flashloanTx, setupInstructions, swapQuote, amountToRepay } =
    await buildRepayWithCollatFlashloanTx({
      ...params,
      latestBlockhash,
    });

  const jupiterSetupInstructions = setupInstructions.filter((ix) => {
    if (ix.programAddress === COMPUTE_BUDGET_PROGRAM_ADDRESS) {
      return false;
    }

    if (ix.programAddress === ASSOCIATED_TOKEN_PROGRAM_ADDRESS) {
      // key 3 is always mint in create ata
      const mintKey = ix.accounts?.[3]?.address;

      if (mintKey === withdrawOpts.withdrawBank.mint || mintKey === repayOpts.repayBank.mint) {
        return false;
      }
    }

    return true;
  });

  setupIxs.push(...jupiterSetupInstructions);

  const additionalTxs = makePreludeTxs(setupIxs, refreshIntegrationIxs, {
    latestBlockhash,
    feePayer: authority,
    txFormat,
  });

  const orderTx = await makeOrderChangesTx({ ...params, latestBlockhash });

  const transactions = [...additionalTxs, flashloanTx, orderTx].filter((tx) => tx !== undefined);
  return {
    transactions,
    swapQuote,
    amountToRepay,
    mustBeAtomicBundle: transactions.length > 1,
  };
}

async function buildRepayWithCollatFlashloanTx({
  programAddress,
  marginfiAccount,
  authority,
  bankMap,
  withdrawOpts,
  repayOpts,
  bankMetadataMap,
  assetShareValueMultiplierByBank,
  txFormat,
  rpc,
  swapOpts,
  latestBlockhash,
  swapEngineRunner,
}: MakeRepayWithCollatTxParams & { latestBlockhash: BlockhashLifetimeConstraint }) {
  const cuRequestIxs = [
    getSetComputeUnitLimitInstruction({ units: 1_200_000 }),
    getSetComputeUnitPriceInstruction({ microLamports: 1 }),
  ];

  // Deferred-swap: when a swap is needed, withdraw token A is swapped (ExactIn) into
  // the repay token; the repay amount comes from the swap output. The input here is
  // the known withdraw amount, so no ExactOut estimate is needed. The engine call is
  // deferred until after the withdraw ixs exist (they form part of the footprint).
  const swapNeeded = repayOpts.repayBank.mint !== withdrawOpts.withdrawBank.mint;
  let amountToRepay = swapNeeded ? 0 : withdrawOpts.withdrawAmount;
  let repayAll =
    !swapNeeded &&
    isWholePosition(
      { amount: repayOpts.totalPositionAmount, isLending: false },
      withdrawOpts.withdrawAmount,
      repayOpts.repayBank.mintDecimals
    );
  let swapInstructions: Instruction[] = [];
  let setupInstructions: Instruction[] = [];
  let swapLookupTables: AddressesByLookupTableAddress = {};
  let swapQuote: SwapQuoteResult | undefined;
  let sizeConstraintUsed = 0;

  const withdrawAll = isWholePosition(
    {
      amount: withdrawOpts.totalPositionAmount,
      isLending: true,
    },
    withdrawOpts.withdrawAmount,
    withdrawOpts.withdrawBank.mintDecimals
  );
  // Kamino withdraws are sized in cTokens; the conversion can be off by a few basis points, so pad
  // it to be sure the withdraw covers the swap input.
  const kaminoMultiplier =
    assetShareValueMultiplierByBank.get(withdrawOpts.withdrawBank.address) ?? new BigNumber(1);
  const withdrawIxs = await makeWithdrawIx({
    programAddress,
    bank: withdrawOpts.withdrawBank,
    bankMap,
    tokenProgram: withdrawOpts.tokenProgram,
    amount:
      withdrawOpts.withdrawBank.config.assetTag === AssetTag.KAMINO
        ? {
            value: new BigNumber(withdrawOpts.withdrawAmount)
              .div(kaminoMultiplier)
              .times(1.0001)
              .toNumber(),
            type: "cToken",
          }
        : withdrawOpts.withdrawAmount,
    marginfiAccount,
    authority,
    bankMetadataMap,
    withdrawAll,
    opts: {
      createAta: false,
      unwrapSol: false,
    },
  });

  const repayParams = {
    programAddress,
    bank: repayOpts.repayBank,
    tokenProgram: repayOpts.tokenProgram,
    marginfiAccount,
    authority,
    opts: { wrapSol: false },
  };

  if (swapNeeded) {
    const [destinationTokenAccount] = await findAssociatedTokenPda({
      mint: repayOpts.repayBank.mint,
      owner: authority.address,
      tokenProgram: repayOpts.tokenProgram,
    });

    const swapConstraints = await computeFlashloanSwapConstraints({
      programAddress,
      marginfiAccount,
      bankMap,
      bankMetadataMap,
      txFormat,
      primaryIx: {
        type: "withdraw",
        bank: withdrawOpts.withdrawBank,
        tokenProgram: withdrawOpts.tokenProgram,
      },
      secondaryIx: {
        type: "repay",
        bank: repayOpts.repayBank,
        tokenProgram: repayOpts.tokenProgram,
      },
    });
    sizeConstraintUsed = swapConstraints.sizeConstraint;

    // Placeholder repay ix for the engine footprint (its size is amount-independent);
    // the real repay ix below uses the swap-derived amountToRepay.
    const footprintRepayIxs = await makeRepayIx({
      ...repayParams,
      amount: withdrawOpts.withdrawAmount,
    });

    const runEngine = swapEngineRunner ?? runSwapEngine;
    const engineResult = await runEngine({
      inputMint: withdrawOpts.withdrawBank.mint,
      outputMint: repayOpts.repayBank.mint,
      amountNative: Number(
        uiToNative(withdrawOpts.withdrawAmount, withdrawOpts.withdrawBank.mintDecimals)
      ),
      inputDecimals: withdrawOpts.withdrawBank.mintDecimals,
      outputDecimals: repayOpts.repayBank.mintDecimals,
      ...swapEngineQuoteFieldsFromOpts(swapOpts),
      taker: authority.address,
      destinationTokenAccount,
      rpc,
      footprint: {
        instructions: [...cuRequestIxs, ...withdrawIxs, ...footprintRepayIxs],
        txFormat,
        payer: authority.address,
        sizeConstraint: swapConstraints.sizeConstraint,
        maxSwapTotalAccounts: swapConstraints.maxSwapTotalAccounts,
      },
      providers: swapEngineProvidersFromOpts(swapOpts),
    });

    const outAmount = nativeToUi(
      engineResult.quoteResponse.outAmount,
      repayOpts.repayBank.mintDecimals
    );
    const outAmountThreshold = nativeToUi(
      engineResult.quoteResponse.otherAmountThreshold,
      repayOpts.repayBank.mintDecimals
    );
    repayAll = outAmount > repayOpts.totalPositionAmount;
    amountToRepay = repayAll ? repayOpts.totalPositionAmount : outAmountThreshold;
    swapInstructions = engineResult.swapInstructions;
    setupInstructions = engineResult.setupInstructions;
    swapLookupTables = engineResult.swapLuts;
    swapQuote = engineResult.quoteResponse;
  }

  const repayIxs = await makeRepayIx({ ...repayParams, amount: amountToRepay, repayAll });

  const flashloanFormat = withLookupTables(txFormat, swapLookupTables);

  const allNonFlIxs = [...cuRequestIxs, ...withdrawIxs, ...swapInstructions, ...repayIxs];

  if (swapInstructions.length > 0) {
    compileFlashloanPrecheck({
      allIxs: allNonFlIxs,
      payer: authority.address,
      txFormat: flashloanFormat,
      sizeConstraint: sizeConstraintUsed,
      swapIxCount: swapInstructions.length,
      swapLutCount: Object.keys(swapLookupTables).length,
    });
  }

  // if cuRequestIxs are not present, priority fee ix is needed
  // wallets add a priority fee ix by default breaking the flashloan tx so we need to add a placeholder priority fee ix
  // docs: https://docs.phantom.app/developer-powertools/solana-priority-fees
  // Solflare requires you to also include the set compute unit price to avoid transaction rejection on flashloans.
  const flashloanTx = await makeFlashLoanTx({
    programAddress,
    marginfiAccount,
    authority,
    bankMap,
    txFormat: flashloanFormat,
    latestBlockhash,
    ixs: allNonFlIxs,
  });

  const txSize = getTxSize(flashloanTx.message);
  const totalKeys = getTotalAccountKeys(flashloanTx.message);

  if (
    txSize > getTransactionMessageSizeLimit(flashloanTx.message) ||
    totalKeys > MAX_ACCOUNT_LOCKS
  ) {
    throw TransactionBuildingError.swapSizeExceededRepay(
      txSize,
      totalKeys,
      swapOpts.swapConfig?.provider
    );
  }

  return {
    flashloanTx,
    setupInstructions,
    swapQuote,
    withdrawIxs,
    repayIxs,
    amountToRepay,
  };
}
