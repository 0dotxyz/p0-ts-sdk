/**
 * Example: Migrate a wallet's Save (formerly Solend) positions to a new P0 account (SIMULATION MODE)
 *
 * For each Save position: repay every debt with the largest deposit, then move the deposits.
 *
 * Run: WALLET_ADDRESS=<wallet> tsx 19-migrate-save.ts
 *
 * Note: This runs in SIMULATION mode - no actual transactions are sent.
 */

import {
  compileTransaction,
  createNoopSigner,
  fetchAddressesForLookupTables,
  type Address,
} from "@solana/kit";

import {
  isStandardDepositable,
  makeCreateAccountTxWithProjection,
  makeMigrateSaveDepositTx,
  makeRepaySaveWithCollateralTx,
  Project0Client,
  simulateBundle,
  type SolanaTransaction,
} from "../src";
import {
  computeSaveDepositUsd,
  fetchSaveObligations,
  fetchSaveRemainingOutflow,
  fetchSaveReserves,
  SAVE_MAIN_POOL_LUT_ADDRESS,
  type SaveObligationDeposit,
} from "../src/vendor";

import { getMarginfiConfig, getRpc, getSwapConfig, getWalletAddress } from "./config";

const MAX_BUNDLE_SIZE = 5;

async function migrateSaveExample() {
  const authority = createNoopSigner(getWalletAddress());
  const { rpc, rpcEndpoint } = getRpc();
  const client = await Project0Client.initialize({ rpc, rpcEndpoint }, getMarginfiConfig());
  const txFormat = {
    version: 0 as const,
    luts: {
      ...client.addressLookupTables,
      ...(await fetchAddressesForLookupTables([SAVE_MAIN_POOL_LUT_ADDRESS], rpc)),
    },
  };

  for (let obligation of await fetchSaveObligations(rpc, authority.address)) {
    const [outflow, reserves] = await Promise.all([
      fetchSaveRemainingOutflow(rpc, obligation.lendingMarket),
      fetchSaveReserves(rpc, obligation),
    ]);
    console.log(`\nSave position ${obligation.address}`);
    console.log(`Pool can still release: ${outflow ? `$${outflow.toFixed(0)}` : "no limit"}`);

    const reserveOf = (reserveAddress: Address) => {
      const reserve = reserves.get(reserveAddress);
      if (!reserve) throw new Error(`Reserve ${reserveAddress} not found`);
      return reserve;
    };
    const bankOf = (reserveAddress: Address) => {
      const { liquidityMint } = reserveOf(reserveAddress);
      const bank = client.banks.find((b) => b.mint === liquidityMint && isStandardDepositable(b));
      if (!bank) throw new Error(`P0 has no bank for ${liquidityMint}`);
      return bank;
    };
    const marketPriceOf = (reserveAddress: Address) => {
      const { liquidityMint } = reserveOf(reserveAddress);
      const bank = client.banks.find(({ mint }) => mint === liquidityMint);
      const price = bank && client.oraclePriceByBank.get(bank.address);
      if (!price) throw new Error(`P0 has no price for ${liquidityMint}`);
      return price.priceRealtime.price.toNumber();
    };
    const depositUsd = (deposit: SaveObligationDeposit) =>
      computeSaveDepositUsd(deposit, reserveOf(deposit.reserve)).toNumber();

    const { account, tx: createAccountTx } = await makeCreateAccountTxWithProjection({
      programAddress: client.programAddress,
      group: client.group.address,
      authority,
      rpc,
      txFormat,
    });
    const common = {
      programAddress: client.programAddress,
      marginfiAccount: account,
      authority,
      rpc,
      bankMap: client.bankMap,
      bankMetadataMap: client.bankIntegrationMap,
      txFormat,
      reserves,
    };
    const transactions: SolanaTransaction[] = [createAccountTx];

    for (const borrow of obligation.borrows) {
      const [largestDeposit] = [...obligation.deposits].sort(
        (a, b) => depositUsd(b) - depositUsd(a)
      );
      const repay = await makeRepaySaveWithCollateralTx({
        ...common,
        assetShareValueMultiplierByBank: client.assetShareValueMultiplierByBank,
        obligation,
        borrowReserve: borrow.reserve,
        debtMarketPrice: marketPriceOf(borrow.reserve),
        collateralReserve: largestDeposit.reserve,
        collateralMarketPrice: marketPriceOf(largestDeposit.reserve),
        collateralBank: bankOf(largestDeposit.reserve),
        swapOpts: { swapConfig: getSwapConfig() },
      });
      console.log(`Repay a debt by selling ${repay.collateralSold} collateral tokens`);
      transactions.push(...repay.transactions);
      obligation = repay.obligation;
    }

    const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
    for (const deposit of obligation.deposits) {
      const migration = await makeMigrateSaveDepositTx({
        ...common,
        obligation,
        reserve: deposit.reserve,
        bank: bankOf(deposit.reserve),
        latestBlockhash,
      });
      console.log(
        `Move $${depositUsd(deposit).toFixed(2)} into ${bankOf(deposit.reserve).address}`
      );
      transactions.push(migration.transaction);
      obligation = migration.obligation;
    }

    const results = await simulateBundle(
      rpcEndpoint,
      transactions.slice(0, MAX_BUNDLE_SIZE).map((tx) => compileTransaction(tx.message))
    );
    results.forEach(({ err }, i) =>
      console.log(`  ${transactions[i].type}: ${err ? `❌ ${JSON.stringify(err)}` : "✅"}`)
    );
  }
}

migrateSaveExample()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("\n❌ Error:", error);
    process.exit(1);
  });
