---
"@0dotxyz/p0-ts-sdk": patch
---

Fixes for transactions the program rejected:

- `makeAddPermissionlessStakedBankIx` passes the pool's on-ramp as the fourth oracle account, which the program requires; it failed with `WrongNumberOfOracleAccounts`.
- `makeTransferPositionsTx` deposits a staked collateral position in LST. It deposited the SOL-equivalent amount, more than the withdraw-all moved, so every staked transfer failed.
- `computeProjectedActiveBalancesNoCpi` no longer divides a staked bank's plain deposit or partial withdraw by its SOL-per-LST multiplier. Only venue instructions that take the underlying token convert with it.
- `makeRefreshObligationIx` marks the reserve writable, as klend requires. Transactions built by the SDK already worked, because the same transaction's reserve refresh made the reserve writable.

`computeQuantityUi` and the max-withdraw helpers still return a staked bank's amount as SOL-equivalent; their docs now say to divide by the bank's multiplier for the LST amount.
