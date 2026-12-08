---
"@0dotxyz/p0-ts-sdk": patch
---

A SOL repay-all wraps what its debt can accrue before landing, instead of a fixed buffer:

- `makeRepayIx` wraps a SOL repay-all's debt plus the interest and variable borrow premium it can accrue before landing: at twice the sum of the bank's borrow rate and the balance's premium rate, from the bank's `lastUpdate` until two minutes from now. It wrapped only the fixed 10_000 lamports every wrap adds, about 4 seconds of interest on a 1,000 SOL debt at 8% APR, so a large SOL repay-all could come up short of wSOL. On a 1,000 SOL debt at 5% APR it now wraps about 0.0004 SOL more.
- `makeBulkRepayTx` sizes its SOL repays the same way instead of wrapping 0.1% over each debt, so the wallet no longer needs 0.1% more SOL than it owes (1 SOL on a 1,000 SOL debt).
- `makeRepayTx` closes the wSOL account after a SOL repay-all it wraps for, returning what it wrapped over the debt as SOL. It left that surplus as wSOL. Closing also unwraps any wSOL the wallet already held in that account, as `makeBulkRepayTx` already did.
