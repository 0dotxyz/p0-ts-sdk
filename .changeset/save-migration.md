---
"@0dotxyz/p0-ts-sdk": minor
---

Migration from Save (formerly Solend). `makeMigrateSaveDepositTx` moves a Save deposit, or part of one, into a P0 bank in one transaction. `makeRepaySaveWithCollateralTx` repays a Save debt with one of the position's own deposits in a flashloan of the collateral token, so it needs no liquidity in the debt's bank. Both return the Save position as it will be afterwards, to build the next step against. `vendor` gains the Save readers they need: `fetchSaveObligations`, `fetchSaveReserves`, `computeSaveDepositUsd` and `fetchSaveRemainingOutflow`, the USD that can still leave a pool under its shared withdrawal limit. New error code: `SAVE_MIGRATION_INVALID`.
