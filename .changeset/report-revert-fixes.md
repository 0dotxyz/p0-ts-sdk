---
"@0dotxyz/p0-ts-sdk": patch
---

Fixes for transactions the program rejected:

- `makeAddPermissionlessStakedBankIx` passes the pool's on-ramp as the fourth oracle account, which the program requires; it failed with `WrongNumberOfOracleAccounts`.
- `makeTransferPositionsTx` deposits a staked collateral position in LST. It deposited the SOL-equivalent amount, more than the withdraw-all moved, so every staked transfer failed.
- `computeProjectedActiveBalancesNoCpi` no longer divides a staked bank's plain deposit or partial withdraw by its SOL-per-LST multiplier. Only venue instructions that take the underlying token convert with it.
- `makeSwapDebtTx` sets `repayAll` only when the caller asks for the whole position (`repayAmount` unset or at least `totalPositionAmount`) and the swap's expected output covers the debt, so a bridged close leg (loop or debt swap) no longer sweeps bridge debt the account already owed. A partial repay, there and in `makeRepayWithCollatTx`, repays the swap's guaranteed minimum output capped to leave at least one liability share, below which the program rejects it (`IllegalBalanceState`). The new `computeSwapRepay` makes that call.
- `makeVaultDepositWithSwapTx` drops the route's compute-budget instructions (which collided with the send pipeline's priority fee) and its duplicate wSOL ATA create, and the swap engine now fits its routes with that setup counted, so it picks a route that fits instead of throwing "swap route too large". Flows opt in with the new `TxFootprint.inlineSetup`, which is also serialized for an engine run server-side.
- `makeRefreshObligationIx` marks the reserve writable, as klend requires. Transactions built by the SDK already worked, because the same transaction's reserve refresh made the reserve writable.

`computeQuantityUi` and the max-withdraw helpers still return a staked bank's amount as SOL-equivalent; their docs now say to divide by the bank's multiplier for the LST amount.
