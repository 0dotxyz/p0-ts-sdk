---
"@0dotxyz/p0-ts-sdk": patch
---

Fixes for transactions the program rejected:

- Transferring staked collateral (`makeTransferPositionsTx`) now moves the LST amount. It used the SOL-equivalent amount, so the deposit leg asked for more LST than the withdraw released.
- `computeProjectedActiveBalancesNoCpi` no longer applies a staked bank's SOL-per-LST multiplier to plain deposits and withdraws, which take the LST itself. It understated deposits and overstated what's left after a partial withdraw.
- Permissionless staked-bank creation (`makeAddPermissionlessStakedBankIx`) passes the on-ramp as the fourth oracle account the program requires.
- A SOL repay-all wraps 0.1% over the debt instead of 10,000 lamports, so interest accrued by execution doesn't make it fail. The wallet needs that extra SOL.
- `makeRefreshObligationIx` passes the reserve writable, as klend loads it mutably.
- `makeSwapDebtTx` repays all only when the whole position was requested. Before, a partial `repayAmount` also repaid all whenever the swap's expected output topped the debt. Repay-all is still decided on the expected output covering the debt rounded up to native units.
- `makeSwapDebtTx` and `makeRepayWithCollatTx` cap a partial repay so it leaves at least one liability share, as 0.1.12 requires (IllegalBalanceState). `makeRepayWithCollatTx` no longer sets repay-all for a guaranteed output equal to the debt rounded down, which took the missing unit from the wallet. Both size the repay with the new `computeSwapRepay`, and `EMPTY_BALANCE_THRESHOLD` is now exported from the constants.
- The bridged loop and debt swap (`makeBridgedLoopTx`, `makeBridgedSwapDebtTx`) no longer repay all of the bridge debt on the close leg when the account already owed the bridge token. That leg repays its guaranteed output.
- Titan quotes compute `otherAmountThreshold` in decimal instead of floating point, so amounts above 2^53 and fractional bps come out exact.
- `makeVaultDepositWithSwapTx` drops the swap route's compute-budget instructions (they collided with the send pipeline's, a DuplicateInstruction) and, for a SOL input, its duplicate wSOL ATA create. The engine now counts the route's setup when checking that it fits, since this flow runs it in the same transaction. A swap-engine footprint opts into this with the new optional `inlineSetup`.
- The swap engine rejects routes whose minimum output (`otherAmountThreshold`) is zero or looser than the requested slippage, and picks the highest minimum output instead of the highest expected output. Without a requested slippage it uses 50 bps and sends that to every provider (previously each provider's own default; Titan's is 100). If no route qualifies it throws `SWAP_QUOTE_FAILED` with the slippage reason.
- `fetchOracleData` applies `isolatedBanksOpts.staticPricesByBank`: with `fetchPrices: false` (the default) an isolated bank now takes its static price, where it used to get no price at all. A bank without a static price still gets no entry. With `fetchPrices: true` isolated banks are fetched as before.
- `MakeRepayWithCollatTxParams.repayOpts.repayAmount` is marked `@deprecated`: it was documented as overriding the swap output but never read, and is still ignored.

`computeQuantityUi`, `computeMaxWithdrawForBank` and `computeMaxDepositForBank` are unchanged; their docs now state that staked amounts are SOL-equivalent (divide by the multiplier for LST).
