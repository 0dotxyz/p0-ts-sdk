import type { Address } from "@solana/kit";
import { BigNumber } from "bignumber.js";

import { BalanceType, MarginfiAccountType, MarginRequirementType } from "../types";

import { getActiveBalances, getBalance } from "./balance.utils";
import {
  computeFreeCollateralFromCache,
  computeFreeCollateralFromBalances,
  computeHealthComponentsFromCache,
} from "./health.utils";
import { computeQuantity, computeQuantityUi } from "./value.utils";

import {
  ActiveEmodePair,
  AssetTag,
  BankRateLimiterType,
  BankType,
  computeAssetUsdValue,
  computeBankBorrowCapRemaining,
  computeBankProjectedAvailableLiquidity,
  computeBankDepositCapRemaining,
  computeGroupRateLimitRemainingUsd,
  computeRateLimitWindowRemainingCapacity,
  computeVenueAvailableLiquidity,
  BankVenueStates,
  EmodeImpactStatus,
  getAssetWeight,
  getLiabilityWeight,
  requireBank,
  RiskTier,
} from "~/services/bank";
import { getPrice, OraclePrice, PriceBias } from "~/services/price";
import { nativeToUi } from "~/utils";

// The program's `ZERO_AMOUNT_THRESHOLD` (native units): `BorrowOnly` tolerates drawing down
// asset dust up to it
const ZERO_AMOUNT_THRESHOLD = 0.0001;

/**
 * Configuration for computing maximum borrow amount for a bank
 */
export interface ComputeMaxBorrowForBankParams {
  /** The marginfi account to compute max borrow for */
  account: MarginfiAccountType;
  /** Map of banks by their address */
  banksMap: Map<string, BankType>;
  /** Map of oracle prices by bank address */
  oraclePricesByBank: Map<string, OraclePrice>;
  /** The bank address to compute max borrow for */
  bankAddress: Address;
  /** Asset share value multipliers by bank address (for integrated protocols like Kamino/Drift) */
  assetShareValueMultiplierByBank?: Map<string, BigNumber>;
  /** E-mode impact status (determines whether to use cache or compute from balances) */
  emodeImpactStatus?: EmodeImpactStatus;
  /** Volatility factor to apply to free collateral (default: 1) */
  volatilityFactor?: number;
  /** Active e-mode pair for applying e-mode weights */
  activePair?: ActiveEmodePair;
  /**
   * Group-level rate limiter (USD windows). When provided and enabled, the result is also clamped
   * to the group's remaining outflow capacity converted at the unbiased realtime price.
   */
  groupRateLimiter?: BankRateLimiterType;
  /**
   * Skip the bank-level clamps (remaining borrow cap, available liquidity, bank/group rate
   * limiters) and return the purely health-based amount (default: false)
   */
  ignoreBankLimits?: boolean;
}

/**
 * Calculates the maximum amount that can be borrowed from a bank.
 *
 * This function computes the borrowing capacity based on:
 * - **Free collateral**: Available collateral not backing existing liabilities
 * - **Isolated tier constraints**: Isolated assets cannot be borrowed with active debt
 * - **Existing deposit**: A bank the account deposits in can't be borrowed from (the program's
 *   `BorrowOnly` rejects drawing the deposit down)
 * - **Asset tags**: Staked and default-like positions can't share an account
 * - **E-mode weights**: Enhanced weights for assets in the same e-mode category
 * - **Oracle prices**: Conservative pricing (lowest for assets, highest for liabilities)
 * - **Bank limits**: Remaining borrow cap (`borrowLimit - totalBorrows`, interest-buffered),
 *   available liquidity (`totalDeposits - totalBorrows`), the bank's net-outflow rate limiter and
 *   (if `groupRateLimiter` is provided) the group's USD rate limiter — unless `ignoreBankLimits`
 *
 * **Isolated Asset Rules:**
 * - Cannot borrow isolated assets if other liabilities exist
 * - Cannot borrow new assets if existing debt is in isolated tier
 *
 * **Calculation Formula:**
 * ```
 * maxBorrow = fc / (price_highest * liab_weight)
 * maxBorrow = min(maxBorrow, remainingBorrowCap, availableLiquidity, rateLimitRemaining)
 * ```
 * All liability-denominated terms are divided by `(1 + protocolOriginationFee)` because the
 * program books the origination fee as additional borrowed liability.
 * Where:
 * - `fc` = free collateral (with volatility factor)
 *
 * @param params - Configuration object for max borrow computation
 * @returns Maximum amount that can be borrowed (in UI units)
 *
 * @example
 * ```typescript
 * const maxBorrow = computeMaxBorrowForBank({
 *   account,
 *   banks: client.bankMap,
 *   oraclePrices: client.oraclePriceByBank,
 *   bankAddress: usdcBankPk,
 *   volatilityFactor: 0.95, // 5% safety margin
 *   emodeImpactStatus: EmodeImpactStatus.InactiveEmode,
 * });
 * console.log(`Can borrow up to ${maxBorrow.toFixed(2)} USDC`);
 * ```
 */
export function computeMaxBorrowForBank(params: ComputeMaxBorrowForBankParams): BigNumber {
  const {
    account,
    banksMap,
    oraclePricesByBank,
    bankAddress,
    assetShareValueMultiplierByBank,
    emodeImpactStatus,
    volatilityFactor,
    activePair,
    groupRateLimiter,
    ignoreBankLimits,
  } = params;
  const bank = banksMap.get(bankAddress);

  if (!bank) throw Error(`Bank ${bankAddress} not found`);

  // Build Map of e-mode collateral banks if activePair exists
  const activeEmodeWeightsByBank =
    activePair?.collateralBanks.reduce((map, bankPk) => {
      const bank = banksMap.get(bankPk);
      if (bank) {
        map.set(bankPk, {
          assetWeightMaint: activePair.assetWeightMaint,
          assetWeightInit: activePair.assetWeightInit,
        });
      }
      return map;
    }, new Map<string, { assetWeightMaint: BigNumber; assetWeightInit: BigNumber }>()) ??
    new Map<string, { assetWeightMaint: BigNumber; assetWeightInit: BigNumber }>();

  const assetShareValueMultiplier = assetShareValueMultiplierByBank?.get(bankAddress);

  const oraclePrice = oraclePricesByBank.get(bankAddress);
  if (!oraclePrice) throw Error(`Oracle price for ${bankAddress} not found`);

  const activeBalances = getActiveBalances(account.balances);

  // The program's `BorrowOnly` rejects a borrow that draws down a deposit in the same bank (6021)
  if (
    computeQuantity(getBalance(bankAddress, activeBalances), bank).assets.gt(ZERO_AMOUNT_THRESHOLD)
  ) {
    return new BigNumber(0);
  }

  // -------------------------- //
  // isolated asset constraints //
  // -------------------------- //

  const hasLiabilitiesAlready =
    activeBalances.filter((b) => b.liabilityShares.gt(0) && b.bankPk !== bankAddress).length > 0;

  const attemptingToBorrowIsolatedAssetWithActiveDebt =
    bank.config.riskTier === RiskTier.Isolated && hasLiabilitiesAlready;

  const existingLiabilityBanks = activeBalances
    .filter((b) => b.liabilityShares.gt(0))
    .map((b) => requireBank(banksMap, b.bankPk));

  const attemptingToBorrowNewAssetWithExistingIsolatedDebt = existingLiabilityBanks.some(
    (b) => b.config.riskTier === RiskTier.Isolated && b.address !== bankAddress
  );

  if (
    attemptingToBorrowIsolatedAssetWithActiveDebt ||
    attemptingToBorrowNewAssetWithExistingIsolatedDebt
  ) {
    // Cannot borrow due to isolated tier constraints
    return new BigNumber(0);
  }

  if (mixesAssetTags(bank, activeBalances, banksMap)) return new BigNumber(0);

  // ------------- //
  // FC-based calc //
  // ------------- //

  const _volatilityFactor = volatilityFactor ?? 1;

  const useCache =
    emodeImpactStatus === EmodeImpactStatus.InactiveEmode ||
    emodeImpactStatus === EmodeImpactStatus.ExtendEmode;

  const freeCollateral = useCache
    ? computeFreeCollateralFromCache(account).times(_volatilityFactor)
    : computeFreeCollateralFromBalances({
        activeBalances,
        banksMap,
        oraclePricesByBank,
        activeEmodeWeightsByBank,
        assetShareValueMultiplierByBank,
      }).times(_volatilityFactor);

  const priceHighestBias = getPrice(oraclePrice, PriceBias.Highest, true);
  const liabWeight = getLiabilityWeight(bank.config, MarginRequirementType.Initial);

  // The program books `amount * (1 + protocol_origination_fee)` as the new liability (the fee is
  // borrowed on the user's behalf), so every liability-denominated bound is divided by it.
  const originationFeeFactor = new BigNumber(1).plus(
    bank.config.interestRateConfig.protocolOriginationFee
  );
  const liabPriceWeighted = priceHighestBias.times(liabWeight).times(originationFeeFactor);

  const healthMaxBorrow = freeCollateral.div(liabPriceWeighted);

  if (ignoreBankLimits) return healthMaxBorrow;

  // ----------------- //
  // bank-level clamps //
  // ----------------- //

  // borrow cap: total_liabilities + amount * (1 + fee) < borrow_limit
  const borrowCapRemaining = new BigNumber(computeBankBorrowCapRemaining(bank)).div(
    originationFeeFactor
  );
  // utilization: total_assets >= total_liabilities + amount * (1 + fee) (after interest accrual)
  const availableLiquidity = computeBankProjectedAvailableLiquidity(
    bank,
    assetShareValueMultiplier
  ).div(originationFeeFactor);
  // rate limiters record the pre-fee `amount` only
  const rateLimitRemaining = computeOutflowRateLimitRemaining(
    bank,
    oraclePrice,
    groupRateLimiter,
    assetShareValueMultiplier
  );

  return BigNumber.max(
    0,
    BigNumber.min(healthMaxBorrow, borrowCapRemaining, availableLiquidity, rateLimitRemaining)
  );
}

/**
 * The binding window of a bank's own outflow (withdraws + borrows) rate limiter.
 */
export interface BankOutflowRateLimit {
  window: "hourly" | "daily";
  /** Remaining outflow in underlying UI units, clamped at 0 */
  remaining: BigNumber;
}

/**
 * The tighter of a bank's hourly and daily outflow windows, in the underlying UI units that
 * {@link computeMaxWithdrawForBank} and {@link computeMaxBorrowForBank} clamp to.
 *
 * Every venue's withdraw records the underlying token amount on the bank limiter (Kamino and
 * Solend the redeemed liquidity, Drift `token_amount`, JupLend `native_outflow`), except STAKED
 * banks, which record the LST amount — multiplied here by the LST→SOL rate to reach the SDK's
 * SOL-equivalent space.
 *
 * @returns The window with the least remaining capacity, or `null` when the bank has no rate
 * limiter enabled
 */
export function computeBankOutflowRateLimit(
  bank: BankType,
  assetShareValueMultiplier?: BigNumber
): BankOutflowRateLimit | null {
  if (!bank.rateLimiter) return null;
  const nowSeconds = Date.now() / 1000;
  const limiterToUnderlying =
    bank.config.assetTag === AssetTag.STAKED && assetShareValueMultiplier?.gt(0)
      ? assetShareValueMultiplier
      : new BigNumber(1);

  let tightest: BankOutflowRateLimit | null = null;
  for (const window of ["hourly", "daily"] as const) {
    const remainingNative = computeRateLimitWindowRemainingCapacity(
      bank.rateLimiter[window],
      nowSeconds
    );
    if (!remainingNative) continue;
    const remaining = BigNumber.max(0, nativeToUi(remainingNative, bank.mintDecimals)).times(
      limiterToUnderlying
    );
    if (!tightest || remaining.lt(tightest.remaining)) tightest = { window, remaining };
  }
  return tightest;
}

// The program's `validate_asset_tags`: staked positions can't share an account with default-like
// ones (DEFAULT and the integrations); SOL mixes with either
function mixesAssetTags(
  bank: BankType,
  balances: BalanceType[],
  banksMap: Map<string, BankType>
): boolean {
  const isStaked = (b: BankType) => b.config.assetTag === AssetTag.STAKED;
  return (
    bank.config.assetTag !== AssetTag.SOL &&
    balances.some((balance) => {
      if (!balance.active) return false;
      const held = requireBank(banksMap, balance.bankPk);
      return held.config.assetTag !== AssetTag.SOL && isStaked(held) !== isStaked(bank);
    })
  );
}

function computeOutflowRateLimitRemaining(
  bank: BankType,
  oraclePrice: OraclePrice,
  groupRateLimiter?: BankRateLimiterType,
  assetShareValueMultiplier?: BigNumber
): BigNumber {
  let remaining =
    computeBankOutflowRateLimit(bank, assetShareValueMultiplier)?.remaining ??
    new BigNumber(Infinity);

  // Borrow values the group outflow at the unbiased realtime price and withdraw at the low-biased
  // one, so unbiased is exact for borrows and slightly conservative for withdraws.
  const groupRemainingUsd = computeGroupRateLimitRemainingUsd(groupRateLimiter);
  if (groupRemainingUsd !== null) {
    const price = getPrice(oraclePrice, PriceBias.None, false);
    if (price.gt(0)) remaining = BigNumber.min(remaining, groupRemainingUsd.div(price));
  }

  return remaining;
}

/**
 * Configuration for computing maximum withdraw amount for a bank
 */
export interface ComputeMaxWithdrawForBankParams {
  /** The marginfi account to compute max withdraw for */
  account: MarginfiAccountType;
  /** Map of banks by their address */
  banksMap: Map<string, BankType>;
  /** Map of oracle prices by bank address */
  oraclePricesByBank: Map<string, OraclePrice>;
  /** Asset share value multipliers by bank address (for integrated protocols like Kamino/Drift) */
  assetShareValueMultiplierByBank?: Map<string, BigNumber>;
  /** The bank address to compute max withdraw for */
  bankAddress: Address;
  /** Volatility factor to apply to free collateral (default: 1) */
  volatilityFactor?: number;
  /** Active e-mode pair for applying e-mode weights */
  activePair?: ActiveEmodePair;
  /**
   * Group-level rate limiter (USD windows). When provided and enabled, the result is also clamped
   * to the group's remaining outflow capacity converted at the unbiased realtime price.
   */
  groupRateLimiter?: BankRateLimiterType;
  /**
   * Venue-side account states for integrated banks (Kamino/Drift/JupLend), e.g.
   * `client.bankIntegrationMap[bankAddress]`. When provided, the result is also clamped to the
   * venue's own idle liquidity — the marginfi-level totals only describe what marginfi has
   * delegated, so a fully utilized venue reserve correctly reports 0 withdrawable.
   */
  venueStates?: BankVenueStates;
  /**
   * Skip the bank-level clamps (available liquidity, venue liquidity, bank/group rate limiters)
   * and return the purely health-based amount (default: false)
   */
  ignoreBankLimits?: boolean;
}

/**
 * Calculates the maximum amount that can be withdrawn from a bank.
 *
 * This function computes the withdrawal capacity based on:
 * - **Free collateral**: Available collateral after maintaining required margins
 * - **Asset weights**: Risk-adjusted value of deposits (Initial and Maintenance)
 * - **E-mode weights**: Enhanced weights for assets in the same e-mode category
 * - **Oracle prices**: Conservative pricing to ensure safe withdrawals
 * - **Bank limits**: Result is clamped to available liquidity (`totalDeposits - totalBorrows`),
 *   the bank's net-outflow rate limiter, (if `groupRateLimiter` is provided) the group's USD
 *   rate limiter and (if `venueStates` is provided) the integrated venue's idle liquidity —
 *   unless `ignoreBankLimits` is set
 *
 * **Key Differences from Max Borrow:**
 * - Uses both Initial and Maintenance asset weights
 * - No isolated tier constraints (can always withdraw your own assets)
 * - Calculates based on existing deposits, not new positions
 *
 * **Safety Mechanism:**
 * The volatility factor (default: 1.0) can be reduced to add a safety buffer,
 * preventing withdrawals that would leave the account close to liquidation.
 *
 * @param params - Configuration object for max withdraw computation
 * @returns Maximum amount that can be withdrawn (in UI units). For a STAKED bank it's
 * SOL-equivalent; divide by the bank's multiplier for the LST amount a withdraw takes.
 *
 * @example
 * ```typescript
 * const maxWithdraw = computeMaxWithdrawForBank({
 *   account,
 *   banksMap: client.bankMap,
 *   oraclePricesByBank: client.oraclePriceByBank,
 *   bankAddress: usdcBankPk,
 *   volatilityFactor: 0.98, // 2% safety margin
 *   assetShareValueMultiplierByBank: client.assetShareValueMultiplierByBank,
 * });
 * console.log(`Can withdraw up to ${maxWithdraw.toFixed(2)} USDC`);
 * ```
 */
export function computeMaxWithdrawForBank(params: ComputeMaxWithdrawForBankParams): BigNumber {
  const {
    banksMap,
    bankAddress,
    oraclePricesByBank,
    assetShareValueMultiplierByBank,
    groupRateLimiter,
    venueStates,
    ignoreBankLimits,
  } = params;
  const bank = banksMap.get(bankAddress);
  if (!bank) throw Error(`Bank ${bankAddress} not found`);

  const healthMaxWithdraw = computeHealthMaxWithdrawForBank(params);
  if (ignoreBankLimits) return healthMaxWithdraw;

  // ----------------- //
  // bank-level clamps //
  // ----------------- //

  const oraclePrice = oraclePricesByBank.get(bankAddress);
  if (!oraclePrice) throw Error(`Oracle price for ${bankAddress} not found`);

  const assetShareValueMultiplier = assetShareValueMultiplierByBank?.get(bankAddress);
  // utilization: total_assets - amount >= total_liabilities (after interest accrual)
  const availableLiquidity = computeBankProjectedAvailableLiquidity(
    bank,
    assetShareValueMultiplier
  );
  const rateLimitRemaining = computeOutflowRateLimitRemaining(
    bank,
    oraclePrice,
    groupRateLimiter,
    assetShareValueMultiplier
  );

  const clamps = [healthMaxWithdraw, availableLiquidity, rateLimitRemaining];
  const venueLiquidity = computeVenueAvailableLiquidity(bank, venueStates);
  if (venueLiquidity !== undefined) clamps.push(venueLiquidity);

  return BigNumber.max(0, BigNumber.min(...clamps));
}

/**
 * Health-based max withdraw (no bank-level clamps). See {@link computeMaxWithdrawForBank}.
 */
function computeHealthMaxWithdrawForBank(params: ComputeMaxWithdrawForBankParams): BigNumber {
  const {
    account,
    banksMap,
    oraclePricesByBank,
    assetShareValueMultiplierByBank,
    bankAddress,
    volatilityFactor,
    activePair,
  } = params;
  const opts = { volatilityFactor, activePair };

  const bank = banksMap.get(bankAddress);
  if (!bank) throw Error(`Bank ${bankAddress} not found`);

  // Build Map of e-mode collateral banks if activePair exists
  const activeEmodeWeightsByBank =
    activePair?.collateralBanks.reduce((map, bankPk) => {
      const bank = banksMap.get(bankPk);
      if (bank) {
        map.set(bankPk, {
          assetWeightMaint: activePair.assetWeightMaint,
          assetWeightInit: activePair.assetWeightInit,
        });
      }
      return map;
    }, new Map<string, { assetWeightMaint: BigNumber; assetWeightInit: BigNumber }>()) ??
    new Map<string, { assetWeightMaint: BigNumber; assetWeightInit: BigNumber }>();

  const activeEmodeWeightsForBank = activeEmodeWeightsByBank.get(bankAddress);
  const assetShareValueMultiplier = assetShareValueMultiplierByBank?.get(bankAddress);

  const oraclePrice = oraclePricesByBank.get(bankAddress);
  if (!oraclePrice) throw Error(`Oracle price for ${bankAddress} not found`);

  const _volatilityFactor = opts?.volatilityFactor ?? 1;

  // Get weights - they'll use emode weights if bank was modified
  const initAssetWeight = getAssetWeight({
    bank,
    marginRequirement: MarginRequirementType.Initial,
    oraclePrice,
    activeEmodeWeights: activeEmodeWeightsForBank,
    assetShareValueMultiplier,
    ignoreSoftLimits: false,
  });
  const activeBalances = getActiveBalances(account.balances);
  const balance = getBalance(bankAddress, activeBalances);

  // Recalculate free collateral if emode weights were applied
  const freeCollateral = opts?.activePair
    ? computeFreeCollateralFromBalances({
        activeBalances,
        banksMap,
        oraclePricesByBank,
        activeEmodeWeightsByBank,
        assetShareValueMultiplierByBank,
      })
    : computeFreeCollateralFromCache(account);

  const initCollateralForBank = computeAssetUsdValue({
    bank,
    oraclePrice,
    assetShares: balance.assetShares,
    marginRequirement: MarginRequirementType.Initial,
    priceBias: PriceBias.Lowest,
    activeEmodeWeights: activeEmodeWeightsForBank,
    assetShareValueMultiplier,
  });

  const entireBalance = computeQuantityUi(balance, bank, assetShareValueMultiplier).assets;

  const { liabilities: liabilitiesInit } = computeHealthComponentsFromCache(
    account,
    MarginRequirementType.Initial
  );

  // ---------------------------------------------- //
  // isolated bank or collateral with init weight 0 //
  // ---------------------------------------------- //

  // Withdraws only check initial health, which this collateral (retired, paused, reduce-only,
  // Kamino emergency) adds nothing to
  if (bank.config.riskTier === RiskTier.Isolated || initAssetWeight.isZero()) {
    if (freeCollateral.isZero() && !liabilitiesInit.isZero()) {
      // if account is already below init requirements and has active debt, prevent any withdrawal even if those don't count as collateral
      // inefficient, but reflective of contract which does not look at action delta, but only end state atm
      return new BigNumber(0);
    } else {
      return entireBalance;
    }
  }

  // ------------------------------------- //
  // collateral bank with positive weights //
  // ------------------------------------- //
  // bypass volatility factor if no liabilities or if all collateral is untied
  if (liabilitiesInit.isZero() || initCollateralForBank.lte(freeCollateral)) {
    return entireBalance;
  }

  // apply volatility factor to avoid failure due to price volatility / slippage
  const initUntiedCollateralForBank = freeCollateral.times(_volatilityFactor);

  const priceLowestBias = getPrice(oraclePrice, PriceBias.Lowest, true);
  const initWeightedPrice = priceLowestBias.times(initAssetWeight);
  const maxWithdraw = initUntiedCollateralForBank.div(initWeightedPrice);

  return maxWithdraw;
}

/**
 * Configuration for computing maximum deposit amount for a bank
 */
export interface ComputeMaxDepositForBankParams {
  /** The account deposited into; omit for an account that doesn't exist yet */
  account?: MarginfiAccountType;
  /** Map of banks by their address, including every bank `account` has a position in */
  banksMap: Map<string, BankType>;
  /** The bank address to compute max deposit for */
  bankAddress: Address;
  /**
   * Asset share value multipliers by bank address (for integrated protocols like Kamino/Drift and
   * staked-collateral banks). The bank's `depositLimit` is denominated in its native share units;
   * the multiplier converts the remaining capacity to underlying UI units.
   */
  assetShareValueMultiplierByBank?: Map<string, BigNumber>;
  /** Wallet token balance in UI units; if provided, the result is capped to it */
  walletBalance?: BigNumber | number;
}

/**
 * Calculates the maximum amount that can be deposited into a bank.
 *
 * Deposits are not constrained by account health, only by the bank's deposit cap
 * (`depositLimit - totalDeposits`, buffered for interest accrued since the last update)
 * and, optionally, the caller's wallet balance. It's 0 when `account` holds a position whose
 * asset tag can't mix with the bank's (staked vs default-like).
 *
 * @param params - Configuration object for max deposit computation
 * @returns Maximum amount that can be deposited (in UI units)
 *
 * @example
 * ```typescript
 * const maxDeposit = computeMaxDepositForBank({
 *   banksMap: client.bankMap,
 *   bankAddress: usdcBankPk,
 *   assetShareValueMultiplierByBank: client.assetShareValueMultiplierByBank,
 *   walletBalance: 1_000, // UI units
 * });
 * ```
 */
export function computeMaxDepositForBank(params: ComputeMaxDepositForBankParams): BigNumber {
  const { account, banksMap, bankAddress, assetShareValueMultiplierByBank, walletBalance } = params;
  const bank = banksMap.get(bankAddress);
  if (!bank) throw Error(`Bank ${bankAddress} not found`);

  if (account && mixesAssetTags(bank, account.balances, banksMap)) return new BigNumber(0);

  const assetShareValueMultiplier = assetShareValueMultiplierByBank?.get(bankAddress);
  const depositCapRemaining = new BigNumber(computeBankDepositCapRemaining(bank)).times(
    assetShareValueMultiplier ?? 1
  );
  if (walletBalance === undefined) return depositCapRemaining;

  return BigNumber.max(0, BigNumber.min(depositCapRemaining, new BigNumber(walletBalance)));
}
