import { getTransactionMessageSizeLimit, type Address } from "@solana/kit";
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from "@solana-program/compute-budget";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { BigNumber } from "bignumber.js";

import {
  computeBorrowEstimateForRepay,
  runSwapEngine,
  swapEngineProvidersFromOpts,
  swapEngineQuoteFieldsFromOpts,
  type SwapEngineResult,
} from "../services/swap-engine";
import { MakeDepositTxParams, SwapFlowTxParams, SwapFlowTxResult, SwapOpts } from "../types";
import { computeFlashLoanNonSwapBudget, filterRouteSetupIxs } from "../utils";

import { makeCreateMissingAtaIxs } from "./account-lifecycle";
import { makeBorrowIx } from "./borrow";
import { makeDepositTx } from "./deposit";
import { makeFlashLoanTx } from "./flash-loan";
import { makeOrderChangesTx } from "./orders";
import { makeRepayIx } from "./repay";

import { MAX_ACCOUNT_LOCKS } from "~/constants";
import { TransactionBuildingError } from "~/errors";
import { BankType } from "~/services/bank";
import { makeRefreshIntegrationBanksIxs } from "~/services/price";
import {
  getTotalAccountKeys,
  getTxSize,
  makePreludeTxs,
  SolanaTransaction,
  withLookupTables,
} from "~/services/transaction";
import { nativeToUi } from "~/utils";
import {
  computeSaveCollateralExchangeRate,
  computeSaveDebt,
  makeSaveRefreshObligationIxs,
  makeSaveRefreshReserveIx,
  makeSaveRepayAllIx,
  makeSaveWithdrawIx,
  type SaveObligation,
  type SaveReserve,
} from "~/vendor/save";

// Covers the interest a debt accrues between the reserve's last refresh and execution
const DEBT_INTEREST_BUFFER = 1.0005;
// Native units bought on top, so rounding can't leave a dust debt uncovered
const DUST_BUFFER_NATIVE = 100;

function requireReserve(reserves: Map<Address, SaveReserve>, address: Address): SaveReserve {
  const reserve = reserves.get(address);
  if (!reserve) {
    throw TransactionBuildingError.saveMigrationInvalid(`reserves misses reserve ${address}`);
  }
  return reserve;
}

function withdrawFromDeposits(obligation: SaveObligation, reserve: Address, amount: bigint) {
  return obligation.deposits
    .map((deposit) =>
      deposit.reserve === reserve
        ? { ...deposit, collateralAmount: deposit.collateralAmount - amount }
        : deposit
    )
    .filter(({ collateralAmount }) => collateralAmount > 0n);
}

export interface MakeMigrateSaveDepositTxParams extends Omit<
  MakeDepositTxParams,
  "amount" | "tokenProgram" | "opts"
> {
  obligation: SaveObligation;
  /** Every reserve of `obligation` (see `fetchSaveReserves`). */
  reserves: Map<Address, SaveReserve>;
  /** The deposit to move. `bank` must have the same mint. */
  reserve: Address;
  /** cTokens to move (native units), when not the whole deposit. */
  collateralAmount?: bigint;
}

export interface MigrateSaveDepositTxResult {
  transaction: SolanaTransaction;
  /** `obligation` after the transaction, to build the next one against. */
  obligation: SaveObligation;
}

/**
 * Moves one Save deposit into `bank` in one transaction: withdraws it from `obligation` and
 * deposits it into `marginfiAccount`. Interest accrued since `reserves` was fetched stays in the
 * wallet. Move an obligation's deposits one at a time, passing each result's `obligation` on.
 * Save rejects the withdrawal if the remaining deposits no longer cover the obligation's debt; repay
 * that first with {@link makeRepaySaveWithCollateralTx}. The transaction fails if the withdrawal
 * exceeds `fetchSaveRemainingOutflow`; move a large deposit in parts with `collateralAmount`.
 * @throws TransactionBuildingError (INVALID_AMOUNT) if `obligation` doesn't hold the amount
 * in `reserve` or it is worth less than one native unit
 * @throws TransactionBuildingError (SAVE_MIGRATION_INVALID) if `reserves` misses `reserve`
 * @throws see {@link makeDepositTx}
 */
export async function makeMigrateSaveDepositTx({
  obligation,
  reserves,
  reserve: reserveAddress,
  collateralAmount: requestedCollateralAmount,
  prependedIxs = [],
  ...depositParams
}: MakeMigrateSaveDepositTxParams): Promise<MigrateSaveDepositTxResult> {
  const { authority } = depositParams;
  const reserve = requireReserve(reserves, reserveAddress);
  const depositedAmount =
    obligation.deposits.find((deposit) => deposit.reserve === reserveAddress)?.collateralAmount ??
    0n;
  const collateralAmount = requestedCollateralAmount ?? depositedAmount;
  const amountNative = computeSaveCollateralExchangeRate(reserve)
    .times(collateralAmount.toString())
    .integerValue(BigNumber.ROUND_FLOOR);
  if (amountNative.lte(0) || collateralAmount > depositedAmount) {
    throw TransactionBuildingError.invalidAmount(
      amountNative.toNumber(),
      "not in the Save deposit"
    );
  }

  const mints = [reserve.collateralMint, reserve.liquidityMint];
  const [[collateralTokenAccount], [destinationTokenAccount]] = await Promise.all(
    mints.map((mint) =>
      findAssociatedTokenPda({
        mint,
        owner: authority.address,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      })
    )
  );
  const createAtaIxs = mints.map((mint, i) =>
    getCreateAssociatedTokenIdempotentInstruction({
      payer: authority,
      ata: [collateralTokenAccount, destinationTokenAccount][i],
      owner: authority.address,
      mint,
    })
  );

  const transaction = await makeDepositTx({
    ...depositParams,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
    amount: amountNative.shiftedBy(-reserve.liquidityMintDecimals),
    opts: { wrapSol: false },
    prependedIxs: [
      ...prependedIxs,
      ...createAtaIxs,
      ...makeSaveRefreshObligationIxs(obligation, reserves),
      await makeSaveWithdrawIx({
        obligation,
        reserve,
        collateralAmount,
        collateralTokenAccount,
        destinationTokenAccount,
        authority,
      }),
    ],
  });

  return {
    transaction,
    obligation: {
      ...obligation,
      deposits: withdrawFromDeposits(obligation, reserveAddress, collateralAmount),
    },
  };
}

export interface MakeRepaySaveWithCollateralTxParams extends Omit<SwapFlowTxParams, "swapOpts"> {
  swapOpts: Omit<SwapOpts, "swapIxs">;
  obligation: SaveObligation;
  /** Every reserve of `obligation` (see `fetchSaveReserves`). */
  reserves: Map<Address, SaveReserve>;
  /** The debt to repay in full. */
  borrowReserve: Address;
  /**
   * Live market price of the debt token (USD per token, UI units), which sizes the swap. Not
   * `marketPriceWads`: Save stores it on a reserve's last refresh, and below market for some LSTs.
   */
  debtMarketPrice: number;
  /** The deposit to repay it with. */
  collateralReserve: Address;
  /** Live market price of the collateral token (USD per token, UI units), which sizes the swap. */
  collateralMarketPrice: number;
  /** Bank of the collateral's mint, which the flashloan borrows from. */
  collateralBank: BankType;
}

export interface RepaySaveWithCollateralTxResult extends SwapFlowTxResult {
  /** `obligation` after the transactions, to build the next step against. */
  obligation: SaveObligation;
  /** Collateral sold, in UI units of its mint. */
  collateralSold: number;
}

/**
 * Repays one Save debt in full with one of the obligation's own deposits, in one flashloan: borrows
 * the collateral token from `collateralBank`, swaps it into the debt token (unless both are the same
 * token), repays Save, withdraws the borrowed amount from Save and repays `collateralBank` with it.
 * It needs liquidity in the collateral's bank, not in the debt's, and leaves no position on
 * `marginfiAccount`. The swap's output beyond the debt stays in the wallet. Move the remaining
 * deposits with {@link makeMigrateSaveDepositTx}. The withdrawal counts towards
 * `fetchSaveRemainingOutflow`, and the flashloan fails if it exceeds it.
 * With v0, add `SAVE_MAIN_POOL_LUT_ADDRESS` to `txFormat` or the flashloan rarely fits.
 * @throws TransactionBuildingError (INVALID_AMOUNT) if the deposit is too small to repay the debt
 * @throws TransactionBuildingError (SAVE_MIGRATION_INVALID) if `obligation` has no such debt or
 * deposit, `reserves` misses one, or `marginfiAccount` has a position in `collateralBank`
 * @throws TransactionBuildingError (SWAP_QUOTE_FAILED) if no provider can quote the swap, or its
 * guaranteed output doesn't cover the debt
 * @throws TransactionBuildingError (SWAP_SIZE_EXCEEDED_REPAY) if the flashloan doesn't fit one
 * transaction
 */
export async function makeRepaySaveWithCollateralTx(
  params: MakeRepaySaveWithCollateralTxParams
): Promise<RepaySaveWithCollateralTxResult> {
  const {
    programAddress,
    marginfiAccount,
    authority,
    rpc,
    bankMap,
    bankMetadataMap,
    obligation,
    reserves,
    collateralBank,
    swapOpts,
    swapEngineRunner,
    txFormat,
  } = params;
  const debtReserve = requireReserve(reserves, params.borrowReserve);
  const collateralReserve = requireReserve(reserves, params.collateralReserve);
  const borrow = obligation.borrows.find(({ reserve }) => reserve === debtReserve.address);
  const deposit = obligation.deposits.find(({ reserve }) => reserve === collateralReserve.address);
  if (!borrow || !deposit) {
    throw TransactionBuildingError.saveMigrationInvalid(
      "the obligation has no such debt or deposit"
    );
  }

  // Balances in the flashloan's bank would be netted against the flashloan
  if (marginfiAccount.balances.some((b) => b.active && b.bankPk === collateralBank.address)) {
    throw TransactionBuildingError.saveMigrationInvalid(
      `the account already has a position in ${collateralBank.address}; use another account`
    );
  }

  const debtNative = computeSaveDebt(borrow, debtReserve)
    .times(DEBT_INTEREST_BUFFER)
    .integerValue(BigNumber.ROUND_CEIL);
  const swapNeeded = debtReserve.liquidityMint !== collateralReserve.liquidityMint;
  const collateralNative = swapNeeded
    ? new BigNumber(
        computeBorrowEstimateForRepay({
          repayTargetUi: nativeToUi(
            debtNative.plus(DUST_BUFFER_NATIVE),
            debtReserve.liquidityMintDecimals
          ),
          repayMarketPrice: params.debtMarketPrice,
          borrowMarketPrice: params.collateralMarketPrice,
          slippageBps: swapOpts.swapConfig?.slippageBps,
          isRepayAll: true,
        })
      )
        .shiftedBy(collateralReserve.liquidityMintDecimals)
        .integerValue(BigNumber.ROUND_CEIL)
    : debtNative;
  const collateralSold = nativeToUi(collateralNative, collateralReserve.liquidityMintDecimals);

  // cTokens worth the flashloan, its origination fee and a unit for rounding
  const collateralToWithdraw = BigInt(
    collateralNative
      .times(collateralBank.config.interestRateConfig.protocolOriginationFee.plus(1))
      .plus(1)
      .div(computeSaveCollateralExchangeRate(collateralReserve))
      .integerValue(BigNumber.ROUND_CEIL)
      .plus(1)
      .toFixed()
  );
  if (collateralToWithdraw > deposit.collateralAmount) {
    throw TransactionBuildingError.invalidAmount(
      collateralSold,
      "exceeds the Save deposit it is taken from"
    );
  }

  const mints = [
    debtReserve.liquidityMint,
    collateralReserve.liquidityMint,
    collateralReserve.collateralMint,
  ];
  const [[debtTokenAccount], [collateralTokenAccount], [cTokenAccount]] = await Promise.all(
    mints.map((mint) =>
      findAssociatedTokenPda({
        mint,
        owner: authority.address,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      })
    )
  );

  const flashloanBankParams = {
    programAddress,
    bank: collateralBank,
    bankMap,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
    amount: collateralSold,
    marginfiAccount,
    authority,
  };
  const obligationAfterRepay = {
    ...obligation,
    borrows: obligation.borrows.filter(({ reserve }) => reserve !== debtReserve.address),
  };
  const beforeSwapIxs = [
    getSetComputeUnitLimitInstruction({ units: 1_400_000 }),
    getSetComputeUnitPriceInstruction({ microLamports: 1 }),
    ...(await makeBorrowIx({
      ...flashloanBankParams,
      opts: { createAta: false, unwrapSol: false },
    })),
  ];
  const afterSwapIxs = [
    makeSaveRefreshReserveIx(debtReserve),
    makeSaveRepayAllIx({
      obligation,
      reserve: debtReserve,
      sourceTokenAccount: debtTokenAccount,
      authority,
    }),
    ...makeSaveRefreshObligationIxs(obligationAfterRepay, reserves),
    await makeSaveWithdrawIx({
      obligation: obligationAfterRepay,
      reserve: collateralReserve,
      collateralAmount: collateralToWithdraw,
      collateralTokenAccount: cTokenAccount,
      destinationTokenAccount: collateralTokenAccount,
      authority,
    }),
    ...(await makeRepayIx({ ...flashloanBankParams, repayAll: true, opts: { wrapSol: false } })),
  ];

  let swap: SwapEngineResult | undefined;
  if (swapNeeded) {
    const footprintIxs = [...beforeSwapIxs, ...afterSwapIxs];
    const budget = await computeFlashLoanNonSwapBudget({
      programAddress,
      marginfiAccount,
      ixs: footprintIxs,
      bankMap,
      txFormat,
    });
    swap = await (swapEngineRunner ?? runSwapEngine)({
      inputMint: collateralReserve.liquidityMint,
      outputMint: debtReserve.liquidityMint,
      amountNative: collateralNative.toNumber(),
      inputDecimals: collateralReserve.liquidityMintDecimals,
      outputDecimals: debtReserve.liquidityMintDecimals,
      ...swapEngineQuoteFieldsFromOpts(swapOpts),
      taker: authority.address,
      destinationTokenAccount: debtTokenAccount,
      rpc,
      footprint: {
        instructions: footprintIxs,
        txFormat,
        payer: authority.address,
        ...budget,
      },
      providers: swapEngineProvidersFromOpts(swapOpts),
    });
    if (debtNative.gt(swap.outputAmountNative.toString())) {
      throw TransactionBuildingError.swapQuoteFailed(
        swap.provider,
        collateralReserve.liquidityMint,
        debtReserve.liquidityMint,
        `guaranteed output ${swap.outputAmountNative} doesn't cover the debt of ${debtNative}`
      );
    }
  }

  const [{ value: latestBlockhash }, createAtaIxs, refreshIxs] = await Promise.all([
    rpc.getLatestBlockhash({ commitment: "confirmed" }).send(),
    makeCreateMissingAtaIxs({
      rpc,
      authority,
      tokens: mints.map((mint) => ({ mint, tokenProgram: TOKEN_PROGRAM_ADDRESS })),
    }),
    makeRefreshIntegrationBanksIxs(marginfiAccount, bankMap, [], bankMetadataMap),
  ]);
  const flashloanTx = await makeFlashLoanTx({
    programAddress,
    marginfiAccount,
    authority,
    bankMap,
    latestBlockhash,
    txFormat: withLookupTables(txFormat, swap?.swapLuts ?? {}),
    ixs: [...beforeSwapIxs, ...(swap?.swapInstructions ?? []), ...afterSwapIxs],
  });
  const txSize = getTxSize(flashloanTx.message);
  const totalKeys = getTotalAccountKeys(flashloanTx.message);
  if (
    txSize > getTransactionMessageSizeLimit(flashloanTx.message) ||
    totalKeys > MAX_ACCOUNT_LOCKS
  ) {
    throw TransactionBuildingError.swapSizeExceededRepay(txSize, totalKeys, swap?.provider);
  }

  const setupIxs = [...createAtaIxs, ...filterRouteSetupIxs(swap?.setupInstructions ?? [], mints)];
  const preludeTxs = makePreludeTxs(setupIxs, refreshIxs, {
    latestBlockhash,
    feePayer: authority,
    txFormat,
  });
  const orderTx = await makeOrderChangesTx({ ...params, latestBlockhash });
  const transactions = [...preludeTxs, flashloanTx, orderTx].filter((tx) => tx !== undefined);

  return {
    transactions,
    actionTxIndex: preludeTxs.length,
    quoteResponse: swap?.quoteResponse,
    mustBeAtomicBundle: transactions.length > 1,
    collateralSold,
    obligation: {
      ...obligationAfterRepay,
      deposits: withdrawFromDeposits(obligation, collateralReserve.address, collateralToWithdraw),
    },
  };
}
