import { MAX_COSTLY_POSITIONS } from "~/constants";

/**
 * Error codes for transaction building failures
 */
export enum TransactionBuildingErrorCode {
  SWAP_SIZE_EXCEEDED_LOOP = "SWAP_SIZE_EXCEEDED_LOOP",
  SWAP_SIZE_EXCEEDED_REPAY = "SWAP_SIZE_EXCEEDED_REPAY",
  SWAP_SIZE_EXCEEDED_POSITION_SWAP = "SWAP_SIZE_EXCEEDED_POSITION_SWAP",
  ORACLE_CRANK_FAILED = "ORACLE_CRANK_FAILED",
  KAMINO_RESERVE_NOT_FOUND = "KAMINO_RESERVE_NOT_FOUND",
  DRIFT_STATE_NOT_FOUND = "DRIFT_STATE_NOT_FOUND",
  JUPLEND_STATE_NOT_FOUND = "JUPLEND_STATE_NOT_FOUND",
  SWAP_QUOTE_FAILED = "SWAP_QUOTE_FAILED",
  TRANSFER_POSITIONS_INVALID_SELECTION = "TRANSFER_POSITIONS_INVALID_SELECTION",
  TRANSFER_POSITIONS_UNSUPPORTED_BANK = "TRANSFER_POSITIONS_UNSUPPORTED_BANK",
  TRANSFER_POSITIONS_UNSPLITTABLE = "TRANSFER_POSITIONS_UNSPLITTABLE",
  BRIDGE_CONFLICT = "BRIDGE_CONFLICT",
  ORDER_INVALID_TRIGGER = "ORDER_INVALID_TRIGGER",
  ORDER_INVALID_SLIPPAGE = "ORDER_INVALID_SLIPPAGE",
  ORDER_CLOSES_DONT_FIT = "ORDER_CLOSES_DONT_FIT",
  COSTLY_POSITION_LIMIT_EXCEEDED = "COSTLY_POSITION_LIMIT_EXCEEDED",
  ACCOUNT_DISABLED = "ACCOUNT_DISABLED",
  ACCOUNT_NOT_EMPTY = "ACCOUNT_NOT_EMPTY",
  BANK_NOT_FOUND = "BANK_NOT_FOUND",
  BULK_INVALID_SELECTION = "BULK_INVALID_SELECTION",
  FEE_STATE_NOT_FOUND = "FEE_STATE_NOT_FOUND",
  ROLL_PT_INVALID = "ROLL_PT_INVALID",
  INVALID_AMOUNT = "INVALID_AMOUNT",
  SAVE_MIGRATION_INVALID = "SAVE_MIGRATION_INVALID",
}

/**
 * Typed details for each error code
 */
export interface TransactionBuildingErrorDetails {
  [TransactionBuildingErrorCode.SWAP_SIZE_EXCEEDED_LOOP]: {
    bytes: number;
    accountKeys: number;
    provider?: string;
  };
  [TransactionBuildingErrorCode.SWAP_SIZE_EXCEEDED_REPAY]: {
    bytes: number;
    accountKeys: number;
    provider?: string;
  };
  [TransactionBuildingErrorCode.SWAP_SIZE_EXCEEDED_POSITION_SWAP]: {
    bytes: number;
    accountKeys: number;
    provider?: string;
  };
  [TransactionBuildingErrorCode.ORACLE_CRANK_FAILED]: {
    uncrankableLiabilities: Array<{
      bankAddress: string;
      mint: string;
      symbol?: string;
      reason: string;
    }>;
    uncrankableAssets: Array<{
      bankAddress: string;
      mint: string;
      symbol?: string;
      reason: string;
    }>;
  };
  [TransactionBuildingErrorCode.KAMINO_RESERVE_NOT_FOUND]: {
    bankAddress: string;
    bankMint: string;
    bankSymbol?: string;
  };
  [TransactionBuildingErrorCode.DRIFT_STATE_NOT_FOUND]: {
    bankAddress: string;
    bankMint: string;
    bankSymbol?: string;
  };
  [TransactionBuildingErrorCode.JUPLEND_STATE_NOT_FOUND]: {
    bankAddress: string;
    bankMint: string;
    bankSymbol?: string;
  };
  [TransactionBuildingErrorCode.SWAP_QUOTE_FAILED]: {
    provider: string;
    inputMint: string;
    outputMint: string;
    reason: string;
  };
  [TransactionBuildingErrorCode.TRANSFER_POSITIONS_INVALID_SELECTION]: {
    reason: string;
    bankAddresses: string[];
  };
  [TransactionBuildingErrorCode.TRANSFER_POSITIONS_UNSUPPORTED_BANK]: {
    bankAddress: string;
    assetTag: number;
    bankSymbol?: string;
  };
  [TransactionBuildingErrorCode.TRANSFER_POSITIONS_UNSPLITTABLE]: {
    reason: string;
    sizeBytes?: number;
    accountCount?: number;
  };
  [TransactionBuildingErrorCode.BRIDGE_CONFLICT]: {
    /** Bridge-token candidate banks blocked by an existing opposite-side account position. */
    conflictingBanks: Array<{
      bankAddress: string;
      mint: string;
      symbol?: string;
    }>;
    /** Whether the bridge token would have been held as collateral ("deposit") or debt ("borrow"). */
    bridgeTokenSide: "deposit" | "borrow";
  };
  [TransactionBuildingErrorCode.ORDER_INVALID_TRIGGER]: {
    reason: string;
    takeProfitUsd?: string;
    stopLossUsd?: string;
  };
  [TransactionBuildingErrorCode.ORDER_INVALID_SLIPPAGE]: {
    maxSlippagePercent: number;
    maxAllowedPercent: number;
  };
  [TransactionBuildingErrorCode.ORDER_CLOSES_DONT_FIT]: {
    orderAddresses: string[];
  };
  [TransactionBuildingErrorCode.COSTLY_POSITION_LIMIT_EXCEEDED]: {
    /** Integration/staked bank the action would open a position in */
    bankAddress: string;
    /** Max integration + staked positions per account */
    limit: number;
  };
  [TransactionBuildingErrorCode.ACCOUNT_DISABLED]: {
    accountAddress: string;
  };
  [TransactionBuildingErrorCode.ACCOUNT_NOT_EMPTY]: {
    accountAddress: string;
    activeBanks: string[];
  };
  [TransactionBuildingErrorCode.BANK_NOT_FOUND]: {
    bankAddress: string;
  };
  [TransactionBuildingErrorCode.BULK_INVALID_SELECTION]: {
    reason: string;
    bankAddresses: string[];
  };
  [TransactionBuildingErrorCode.FEE_STATE_NOT_FOUND]: {
    feeStateAddress: string;
  };
  [TransactionBuildingErrorCode.ROLL_PT_INVALID]: {
    reason: string;
  };
  [TransactionBuildingErrorCode.INVALID_AMOUNT]: {
    amount: number;
    reason: string;
  };
  [TransactionBuildingErrorCode.SAVE_MIGRATION_INVALID]: {
    reason: string;
  };
}

/**
 * Error thrown during transaction building in the SDK.
 * Does NOT contain user-facing messages - those are handled in the app layer.
 * Use factory methods to create instances.
 */
export class TransactionBuildingError<
  T extends TransactionBuildingErrorCode = TransactionBuildingErrorCode,
> extends Error {
  readonly code: T;
  readonly details: TransactionBuildingErrorDetails[T];

  private constructor(code: T, message: string, details: TransactionBuildingErrorDetails[T]) {
    super(message);
    this.name = "TransactionBuildingError";
    this.code = code;
    this.details = details;

    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, TransactionBuildingError);
    }
  }

  static swapSizeExceededLoop(
    bytes: number,
    accountKeys: number,
    provider?: string
  ): TransactionBuildingError<TransactionBuildingErrorCode.SWAP_SIZE_EXCEEDED_LOOP> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.SWAP_SIZE_EXCEEDED_LOOP,
      `${provider ?? "Swap"} instruction size exceeds available transaction size`,
      { bytes, accountKeys, provider }
    );
  }

  static swapSizeExceededRepay(
    bytes: number,
    accountKeys: number,
    provider?: string
  ): TransactionBuildingError<TransactionBuildingErrorCode.SWAP_SIZE_EXCEEDED_REPAY> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.SWAP_SIZE_EXCEEDED_REPAY,
      `${provider ?? "Swap"} instruction size exceeds available transaction size`,
      { bytes, accountKeys, provider }
    );
  }

  static swapSizeExceededPositionSwap(
    bytes: number,
    accountKeys: number,
    provider?: string
  ): TransactionBuildingError<TransactionBuildingErrorCode.SWAP_SIZE_EXCEEDED_POSITION_SWAP> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.SWAP_SIZE_EXCEEDED_POSITION_SWAP,
      `${provider ?? "Swap"} instruction size exceeds available transaction size`,
      { bytes, accountKeys, provider }
    );
  }

  /**
   * Failed to crank oracles for one or more banks
   */
  static oracleCrankFailed(
    uncrankableLiabilities: Array<{
      bankAddress: string;
      mint: string;
      symbol?: string;
      reason: string;
    }>,
    uncrankableAssets: Array<{
      bankAddress: string;
      mint: string;
      symbol?: string;
      reason: string;
    }>
  ): TransactionBuildingError<TransactionBuildingErrorCode.ORACLE_CRANK_FAILED> {
    const banksList = uncrankableLiabilities
      .concat(uncrankableAssets)
      .map((b) => b.symbol)
      .join(", ");
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.ORACLE_CRANK_FAILED,
      `Failed to crank oracles for: ${banksList}`,
      { uncrankableLiabilities, uncrankableAssets }
    );
  }

  /**
   * Failed to refresh reserves for a bank
   */
  static kaminoReserveNotFound(
    bankAddress: string,
    bankMint: string,
    bankSymbol?: string
  ): TransactionBuildingError<TransactionBuildingErrorCode.KAMINO_RESERVE_NOT_FOUND> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.KAMINO_RESERVE_NOT_FOUND,
      `Kamino reserve not found for ${bankSymbol ?? bankMint}`,
      { bankAddress, bankMint, bankSymbol }
    );
  }

  /**
   * Failed to find drift state for a bank
   */
  static driftStateNotFound(
    bankAddress: string,
    bankMint: string,
    bankSymbol?: string
  ): TransactionBuildingError<TransactionBuildingErrorCode.DRIFT_STATE_NOT_FOUND> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.DRIFT_STATE_NOT_FOUND,
      `Drift state not found for ${bankSymbol ?? bankMint}`,
      { bankAddress, bankMint, bankSymbol }
    );
  }

  /**
   * Failed to find JupLend state for a bank
   */
  static jupLendStateNotFound(
    bankAddress: string,
    bankMint: string,
    bankSymbol?: string
  ): TransactionBuildingError<TransactionBuildingErrorCode.JUPLEND_STATE_NOT_FOUND> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.JUPLEND_STATE_NOT_FOUND,
      `JupLend state not found for ${bankSymbol ?? bankMint}`,
      { bankAddress, bankMint, bankSymbol }
    );
  }

  /**
   * Failed to get a swap quote from any provider
   */
  static swapQuoteFailed(
    provider: string,
    inputMint: string,
    outputMint: string,
    reason: string
  ): TransactionBuildingError<TransactionBuildingErrorCode.SWAP_QUOTE_FAILED> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.SWAP_QUOTE_FAILED,
      `${provider} swap quote failed for ${inputMint} → ${outputMint}: ${reason}`,
      { provider, inputMint, outputMint, reason }
    );
  }

  /**
   * The requested set of positions to transfer is invalid (inactive bank on the source,
   * destination overlap, capacity/slot conflict, group/authority mismatch, etc.).
   */
  static transferPositionsInvalidSelection(
    reason: string,
    bankAddresses: string[]
  ): TransactionBuildingError<TransactionBuildingErrorCode.TRANSFER_POSITIONS_INVALID_SELECTION> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.TRANSFER_POSITIONS_INVALID_SELECTION,
      `Invalid transfer-positions selection: ${reason}`,
      { reason, bankAddresses }
    );
  }

  /**
   * A selected position lives in a bank whose asset tag is not supported by transfer-positions
   * (v1 supports DEFAULT and STAKED only).
   */
  static transferPositionsUnsupportedBank(
    bankAddress: string,
    assetTag: number,
    bankSymbol?: string
  ): TransactionBuildingError<TransactionBuildingErrorCode.TRANSFER_POSITIONS_UNSUPPORTED_BANK> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.TRANSFER_POSITIONS_UNSUPPORTED_BANK,
      `Bank ${bankSymbol ?? bankAddress} (asset tag ${assetTag}) is not supported by transfer-positions`,
      { bankAddress, assetTag, bankSymbol }
    );
  }

  /**
   * The built transfer transaction exceeds the size / account-lock limits even at the position
   * cap (most likely several integration positions whose reserve accounts overflow the 64-lock cap).
   * Retry with fewer positions in the selection.
   */
  static transferPositionsUnsplittable(
    reason: string,
    sizeBytes?: number,
    accountCount?: number
  ): TransactionBuildingError<TransactionBuildingErrorCode.TRANSFER_POSITIONS_UNSPLITTABLE> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.TRANSFER_POSITIONS_UNSPLITTABLE,
      `Transfer does not fit one transaction: ${reason}`,
      { reason, sizeBytes, accountCount }
    );
  }

  /**
   * A bridged (double-hop) swap could not route because every bridge-token candidate bank
   * conflicts with an existing opposite-side position on the account (marginfi forbids holding an
   * asset and a liability on the same bank).
   */
  static bridgeConflict(
    conflictingBanks: Array<{ bankAddress: string; mint: string; symbol?: string }>,
    bridgeTokenSide: "deposit" | "borrow"
  ): TransactionBuildingError<TransactionBuildingErrorCode.BRIDGE_CONFLICT> {
    const banksList = conflictingBanks.map((c) => c.symbol ?? c.mint).join(", ");
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.BRIDGE_CONFLICT,
      `Every bridge-token candidate conflicts with an existing opposite-side position: ${banksList}`,
      { conflictingBanks, bridgeTokenSide }
    );
  }

  /**
   * The order trigger can't be placed: no threshold set, a threshold not above 0, or take-profit
   * at or below stop-loss (the program rejects all three with `InvalidOrderTakeProfitOrStopLoss`).
   */
  static orderInvalidTrigger(
    reason: string,
    takeProfitUsd?: string,
    stopLossUsd?: string
  ): TransactionBuildingError<TransactionBuildingErrorCode.ORDER_INVALID_TRIGGER> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.ORDER_INVALID_TRIGGER,
      `Invalid order trigger: ${reason}`,
      { reason, takeProfitUsd, stopLossUsd }
    );
  }

  /**
   * The order's max slippage is outside (0, cap]. The program accepts 0, but a keeper can't
   * execute an order that allows no slippage, so the SDK rejects it.
   */
  static orderInvalidSlippage(
    maxSlippagePercent: number,
    maxAllowedPercent: number
  ): TransactionBuildingError<TransactionBuildingErrorCode.ORDER_INVALID_SLIPPAGE> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.ORDER_INVALID_SLIPPAGE,
      `Max slippage percent must be in (0, ${maxAllowedPercent}], got ${maxSlippagePercent}`,
      { maxSlippagePercent, maxAllowedPercent }
    );
  }

  /**
   * Closing the orders an action touches doesn't fit in one transaction: next to the action, or in
   * the one order transaction after a multi-transaction action. Builders throw rather than leave the
   * closes out, since an order on a changed position can still fire: close the orders on their own
   * first, then retry the action.
   */
  static orderClosesDontFit(
    orderAddresses: string[]
  ): TransactionBuildingError<TransactionBuildingErrorCode.ORDER_CLOSES_DONT_FIT> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.ORDER_CLOSES_DONT_FIT,
      `Closing ${orderAddresses.length} order(s) doesn't fit in one transaction`,
      { orderAddresses }
    );
  }

  /**
   * The action would open an integration (Kamino, Drift, Solend, JupLend) or staked position
   * beyond the per-account limit on such positions.
   */
  static costlyPositionLimitExceeded(
    bankAddress: string
  ): TransactionBuildingError<TransactionBuildingErrorCode.COSTLY_POSITION_LIMIT_EXCEEDED> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.COSTLY_POSITION_LIMIT_EXCEEDED,
      `An account can hold at most ${MAX_COSTLY_POSITIONS} integration and staked positions`,
      { bankAddress, limit: MAX_COSTLY_POSITIONS }
    );
  }

  /**
   * The marginfi account is disabled (e.g. already transferred to a new account), so it can't act.
   */
  static accountDisabled(
    accountAddress: string
  ): TransactionBuildingError<TransactionBuildingErrorCode.ACCOUNT_DISABLED> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.ACCOUNT_DISABLED,
      `Account ${accountAddress} is disabled`,
      { accountAddress }
    );
  }

  /**
   * The marginfi account still has active balances, so it can't be closed.
   */
  static accountNotEmpty(
    accountAddress: string,
    activeBanks: string[]
  ): TransactionBuildingError<TransactionBuildingErrorCode.ACCOUNT_NOT_EMPTY> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.ACCOUNT_NOT_EMPTY,
      `Account ${accountAddress} has ${activeBanks.length} active balances`,
      { accountAddress, activeBanks }
    );
  }

  /**
   * A bank the transaction needs (e.g. one of the account's active banks) isn't in `bankMap`.
   */
  static bankNotFound(
    bankAddress: string
  ): TransactionBuildingError<TransactionBuildingErrorCode.BANK_NOT_FOUND> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.BANK_NOT_FOUND,
      `Bank ${bankAddress} not found in bankMap`,
      { bankAddress }
    );
  }

  /**
   * The banks passed to a bulk withdraw or repay can't all be acted on (none given, a repeat, or one
   * without the position).
   */
  static bulkInvalidSelection(
    reason: string,
    bankAddresses: string[]
  ): TransactionBuildingError<TransactionBuildingErrorCode.BULK_INVALID_SELECTION> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.BULK_INVALID_SELECTION,
      `Invalid bulk selection: ${reason}`,
      { reason, bankAddresses }
    );
  }

  /**
   * The program's fee state account doesn't exist, so the global fee wallet that order placement
   * and account transfers pay can't be read.
   */
  static feeStateNotFound(
    feeStateAddress: string
  ): TransactionBuildingError<TransactionBuildingErrorCode.FEE_STATE_NOT_FOUND> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.FEE_STATE_NOT_FOUND,
      `Fee state ${feeStateAddress} not found`,
      { feeStateAddress }
    );
  }

  /**
   * A PT roll can't be built from its inputs: no matured market or vault given, or a matured vault
   * that would redeem no SY.
   */
  static rollPtInvalid(
    reason: string
  ): TransactionBuildingError<TransactionBuildingErrorCode.ROLL_PT_INVALID> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.ROLL_PT_INVALID,
      `Invalid PT roll: ${reason}`,
      { reason }
    );
  }

  /**
   * An amount passed to a builder can't be used: not positive, or not usable for the bank.
   */
  static invalidAmount(
    amount: number,
    reason = "must be greater than 0"
  ): TransactionBuildingError<TransactionBuildingErrorCode.INVALID_AMOUNT> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.INVALID_AMOUNT,
      `Invalid amount ${amount}: ${reason}`,
      { amount, reason }
    );
  }

  /**
   * A step of a Save migration can't be built from its inputs: a reserve, debt or deposit is missing,
   * or the P0 account can't be used for it.
   */
  static saveMigrationInvalid(
    reason: string
  ): TransactionBuildingError<TransactionBuildingErrorCode.SAVE_MIGRATION_INVALID> {
    return new TransactionBuildingError(
      TransactionBuildingErrorCode.SAVE_MIGRATION_INVALID,
      `Invalid Save migration: ${reason}`,
      { reason }
    );
  }

  /**
   * Generic escape hatch for custom errors
   */
  static custom<T extends TransactionBuildingErrorCode>(
    code: T,
    message: string,
    details: TransactionBuildingErrorDetails[T]
  ): TransactionBuildingError<T> {
    return new TransactionBuildingError(code, message, details);
  }
}

/** Error codes that mean a single-route swap couldn't be built directly but can be decomposed. */
const DECOMPOSABLE_SWAP_ERROR_CODES = new Set<TransactionBuildingErrorCode>([
  TransactionBuildingErrorCode.SWAP_SIZE_EXCEEDED_LOOP,
  TransactionBuildingErrorCode.SWAP_SIZE_EXCEEDED_REPAY,
  TransactionBuildingErrorCode.SWAP_SIZE_EXCEEDED_POSITION_SWAP,
  TransactionBuildingErrorCode.SWAP_QUOTE_FAILED,
]);

/**
 * Whether a build failure is a *decomposable* swap failure — i.e. the single-route swap couldn't be
 * built (no route/quote, or the route doesn't fit the per-tx size/account limits), but the swap
 * could still succeed when split into two legs through a bridge token (a double-hop).
 *
 * This is the predicate a caller's catch→retry uses to decide whether to attempt a bridged swap
 * (see `makeBridgedTx`). Size overflows surface as `SWAP_SIZE_EXCEEDED_*` and no-route /
 * unquotable failures as `SWAP_QUOTE_FAILED`; the swap engine also classifies an oversized route
 * (which would otherwise throw a raw serialization `RangeError`) as `SWAP_SIZE_EXCEEDED_LOOP`.
 */
export function isDecomposableSwapError(e: unknown): e is TransactionBuildingError {
  return e instanceof TransactionBuildingError && DECOMPOSABLE_SWAP_ERROR_CODES.has(e.code);
}

/**
 * Whether a build failure is a bridged-swap conflict: the direct build failed AND every
 * bridge-token candidate was blocked by an existing opposite-side position on the account.
 * Narrows to the typed details (`conflictingBanks`, `bridgeTokenSide`) so callers can surface a
 * "close that position or pick a different pair" message.
 */
export function isBridgeConflictError(
  e: unknown
): e is TransactionBuildingError<TransactionBuildingErrorCode.BRIDGE_CONFLICT> {
  return (
    e instanceof TransactionBuildingError && e.code === TransactionBuildingErrorCode.BRIDGE_CONFLICT
  );
}
