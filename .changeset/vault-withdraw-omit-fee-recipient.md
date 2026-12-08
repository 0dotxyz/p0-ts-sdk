---
"@0dotxyz/p0-ts-sdk": patch
---

`makeVaultWithdrawIx` (and `makeVaultWithdrawTx`) leave the optional `fee_recipient_account` out when the vault's fees are off, instead of filling it with the default address's ATA for the vault's asset mint. Anyone can close that ATA, and once the wSOL one was closed every withdraw from SOL vaults failed with `AccountNotInitialized` (3012) on `fee_recipient_account`.
