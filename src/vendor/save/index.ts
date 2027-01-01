import {
  AccountRole,
  address,
  getAddressDecoder,
  getAddressEncoder,
  getArrayDecoder,
  getProgramDerivedAddress,
  getStructDecoder,
  getStructEncoder,
  getU128Decoder,
  getU64Decoder,
  getU64Encoder,
  getU8Decoder,
  getU8Encoder,
  padLeftDecoder,
  padRightDecoder,
  parseBase64RpcAccount,
  type AccountSignerMeta,
  type Address,
  type Base58EncodedBytes,
  type GetAccountInfoApi,
  type GetMultipleAccountsApi,
  type GetProgramAccountsApi,
  type Instruction,
  type ReadonlyUint8Array,
  type Rpc,
  type TransactionSigner,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { BigNumber } from "bignumber.js";

import { chunkedGetRawMultipleAccountInfoOrderedWithNulls, toBigNumber } from "~/utils";

/** Save (formerly Solend) lending program. */
export const SAVE_PROGRAM_ADDRESS = address("So1endDq2YkqhipRh3WViPa8hdiSpxWy6z3Z6tMCpAo");

/** Lookup table with the main pool's accounts, to fit its instructions in a v0 transaction. */
export const SAVE_MAIN_POOL_LUT_ADDRESS = address("89ig7Cu6Roi9mJMqpY8sBkPYL2cnqzpgP16sJxSUbvct");

const OBLIGATION_SIZE = 1300;
const RESERVE_SIZE = 619;
const OBLIGATION_OWNER_OFFSET = 42n;
const U64_MAX = (1n << 64n) - 1n;
const WAD = new BigNumber(10).pow(18);

const REFRESH_RESERVE = 3;
const REFRESH_OBLIGATION = 7;
const REPAY_OBLIGATION_LIQUIDITY = 11;
const WITHDRAW_OBLIGATION_COLLATERAL_AND_REDEEM = 15;

export interface SaveObligationDeposit {
  reserve: Address;
  /** cTokens, native units */
  collateralAmount: bigint;
}

export interface SaveObligationBorrow {
  reserve: Address;
  /** Native units times 1e18, as of `cumulativeBorrowRateWads` */
  borrowedAmountWads: bigint;
  cumulativeBorrowRateWads: bigint;
}

/** A wallet's position in one Save pool. */
export interface SaveObligation {
  address: Address;
  lendingMarket: Address;
  owner: Address;
  deposits: SaveObligationDeposit[];
  borrows: SaveObligationBorrow[];
}

/** A token's market in one Save pool. */
export interface SaveReserve {
  address: Address;
  lendingMarket: Address;
  liquidityMint: Address;
  liquidityMintDecimals: number;
  liquiditySupply: Address;
  pythOracle: Address;
  switchboardOracle: Address;
  extraOracle: Address;
  /** Native units not lent out */
  availableAmount: bigint;
  borrowedAmountWads: bigint;
  cumulativeBorrowRateWads: bigint;
  accumulatedProtocolFeesWads: bigint;
  /** USD per token times 1e18, as of the reserve's last refresh */
  marketPriceWads: bigint;
  collateralMint: Address;
  collateralMintSupply: bigint;
  collateralSupply: Address;
}

// Fields the SDK doesn't read are skipped as padding
const obligationHeaderDecoder = getStructDecoder([
  ["lendingMarket", padLeftDecoder(getAddressDecoder(), 10)],
  ["owner", getAddressDecoder()],
  ["depositsLen", padLeftDecoder(getU8Decoder(), 128)],
  ["borrowsLen", getU8Decoder()],
]);
const obligationDepositDecoder = padRightDecoder(
  getStructDecoder([
    ["reserve", getAddressDecoder()],
    ["collateralAmount", getU64Decoder()],
  ]),
  48
);
const obligationBorrowDecoder = padRightDecoder(
  getStructDecoder([
    ["reserve", getAddressDecoder()],
    ["cumulativeBorrowRateWads", getU128Decoder()],
    ["borrowedAmountWads", getU128Decoder()],
  ]),
  48
);

const reserveDecoder = getStructDecoder([
  ["lendingMarket", padLeftDecoder(getAddressDecoder(), 10)],
  ["liquidityMint", getAddressDecoder()],
  ["liquidityMintDecimals", getU8Decoder()],
  ["liquiditySupply", getAddressDecoder()],
  ["pythOracle", getAddressDecoder()],
  ["switchboardOracle", getAddressDecoder()],
  ["availableAmount", getU64Decoder()],
  ["borrowedAmountWads", getU128Decoder()],
  ["cumulativeBorrowRateWads", getU128Decoder()],
  ["marketPriceWads", getU128Decoder()],
  ["collateralMint", getAddressDecoder()],
  ["collateralMintSupply", getU64Decoder()],
  ["collateralSupply", getAddressDecoder()],
  ["accumulatedProtocolFeesWads", padLeftDecoder(getU128Decoder(), 74)],
  ["extraOracle", padLeftDecoder(getAddressDecoder(), 100)],
]);

const marketDecoder = getStructDecoder([
  ["maxOutflow", padLeftDecoder(getU64Decoder(), 162)],
  ["windowDuration", getU64Decoder()],
  ["previousOutflowWads", getU128Decoder()],
  ["windowStart", getU64Decoder()],
  ["currentOutflowWads", getU128Decoder()],
]);

const amountInstructionEncoder = getStructEncoder([
  ["instruction", getU8Encoder()],
  ["amount", getU64Encoder()],
]);

/**
 * Decodes a Save obligation account.
 * @throws if `data` isn't the size of an obligation
 */
export function decodeSaveObligation(
  obligation: Address,
  data: ReadonlyUint8Array
): SaveObligation {
  if (data.length !== OBLIGATION_SIZE) {
    throw new Error(`Invalid Save obligation account size: ${data.length}`);
  }
  const [header, depositsOffset] = obligationHeaderDecoder.read(data, 0);
  const [deposits, borrowsOffset] = getArrayDecoder(obligationDepositDecoder, {
    size: header.depositsLen,
  }).read(data, depositsOffset);
  const borrows = getArrayDecoder(obligationBorrowDecoder, { size: header.borrowsLen }).decode(
    data,
    borrowsOffset
  );
  return {
    address: obligation,
    lendingMarket: header.lendingMarket,
    owner: header.owner,
    deposits,
    borrows,
  };
}

/**
 * Decodes a Save reserve account.
 * @throws if `data` isn't the size of a reserve
 */
export function decodeSaveReserve(reserve: Address, data: ReadonlyUint8Array): SaveReserve {
  if (data.length !== RESERVE_SIZE) {
    throw new Error(`Invalid Save reserve account size: ${data.length}`);
  }
  return { address: reserve, ...reserveDecoder.decode(data) };
}

const reserveAddresses = ({ deposits, borrows }: SaveObligation) => [
  ...new Set([...deposits, ...borrows].map(({ reserve }) => reserve)),
];

/** Fetches `owner`'s Save obligations that hold a deposit or a borrow, across all pools. */
export async function fetchSaveObligations(
  rpc: Rpc<GetProgramAccountsApi>,
  owner: Address
): Promise<SaveObligation[]> {
  const accounts = await rpc
    .getProgramAccounts(SAVE_PROGRAM_ADDRESS, {
      encoding: "base64",
      filters: [
        { dataSize: BigInt(OBLIGATION_SIZE) },
        {
          memcmp: {
            offset: OBLIGATION_OWNER_OFFSET,
            bytes: owner as string as Base58EncodedBytes,
            encoding: "base58",
          },
        },
      ],
    })
    .send();
  return accounts
    .map(({ pubkey, account }) =>
      decodeSaveObligation(pubkey, parseBase64RpcAccount(pubkey, account).data)
    )
    .filter(({ deposits, borrows }) => deposits.length > 0 || borrows.length > 0);
}

/**
 * Fetches the reserves `obligation` deposits in or borrows from, keyed by address.
 * @throws if one of the reserves doesn't exist
 */
export async function fetchSaveReserves(
  rpc: Rpc<GetMultipleAccountsApi>,
  obligation: SaveObligation
): Promise<Map<Address, SaveReserve>> {
  const addresses = reserveAddresses(obligation);
  const accounts = await chunkedGetRawMultipleAccountInfoOrderedWithNulls(rpc, addresses);
  return new Map(
    accounts.map((account, i) => {
      if (!account) throw new Error(`Save reserve ${addresses[i]} not found`);
      return [account.address, decodeSaveReserve(account.address, account.data)];
    })
  );
}

/**
 * USD that can still leave a Save pool now, or `undefined` if the pool has no limit. The limit is
 * shared by all of the pool's users and refills over a sliding window. Save doesn't reject a
 * withdrawal over it but withdraws less, so a transaction that spends the full amount fails, or
 * takes the rest from the wallet if it holds enough of the token.
 * @throws if the pool doesn't exist
 */
export async function fetchSaveRemainingOutflow(
  rpc: Rpc<GetAccountInfoApi>,
  lendingMarket: Address
): Promise<BigNumber | undefined> {
  const {
    context: { slot },
    value,
  } = await rpc.getAccountInfo(lendingMarket, { encoding: "base64" }).send();
  if (!value) throw new Error(`Save pool ${lendingMarket} not found`);
  const limiter = marketDecoder.decode(parseBase64RpcAccount(lendingMarket, value).data);
  const { windowDuration, windowStart } = limiter;
  if (windowDuration === 0n) return undefined;

  const currentWindowStart = (slot / windowDuration) * windowDuration;
  let previousWads = 0n;
  let currentWads = 0n;
  if (currentWindowStart < windowStart + windowDuration) {
    previousWads = limiter.previousOutflowWads;
    currentWads = limiter.currentOutflowWads;
  } else if (currentWindowStart === windowStart + windowDuration) {
    previousWads = limiter.currentOutflowWads;
  }
  // The previous window counts for the part of it the sliding window still covers
  const slotsLeft = windowDuration - (slot - currentWindowStart + 1n);
  const outflow = toBigNumber(previousWads)
    .times(slotsLeft.toString())
    .div(windowDuration.toString())
    .plus(currentWads.toString())
    .div(WAD);
  return BigNumber.max(toBigNumber(limiter.maxOutflow).minus(outflow), 0);
}

/** Native tokens per native cToken, as of the reserve's last refresh. It never decreases. */
export function computeSaveCollateralExchangeRate(reserve: SaveReserve): BigNumber {
  const borrowedNetOfFees = toBigNumber(reserve.borrowedAmountWads)
    .minus(reserve.accumulatedProtocolFeesWads.toString())
    .div(WAD);
  return borrowedNetOfFees
    .plus(reserve.availableAmount.toString())
    .div(reserve.collateralMintSupply.toString());
}

/** USD value of a deposit, as of the reserve's last refresh. */
export function computeSaveDepositUsd(
  deposit: SaveObligationDeposit,
  reserve: SaveReserve
): BigNumber {
  return computeSaveCollateralExchangeRate(reserve)
    .times(toBigNumber(deposit.collateralAmount))
    .times(toBigNumber(reserve.marketPriceWads))
    .shiftedBy(-18 - reserve.liquidityMintDecimals);
}

/** Debt in native units, with interest up to the reserve's last refresh. */
export function computeSaveDebt(borrow: SaveObligationBorrow, reserve: SaveReserve): BigNumber {
  return toBigNumber(borrow.borrowedAmountWads)
    .times(reserve.cumulativeBorrowRateWads.toString())
    .div(borrow.cumulativeBorrowRateWads.toString())
    .div(WAD);
}

const signerMeta = (signer: TransactionSigner): AccountSignerMeta => ({
  address: signer.address,
  role: AccountRole.READONLY_SIGNER,
  signer,
});
const writable = (account: Address) => ({ address: account, role: AccountRole.WRITABLE });
const readonly = (account: Address) => ({ address: account, role: AccountRole.READONLY });

/** Accrues a reserve's interest and updates its price. Permissionless. */
export function makeSaveRefreshReserveIx(reserve: SaveReserve): Instruction {
  return {
    programAddress: SAVE_PROGRAM_ADDRESS,
    accounts: [
      writable(reserve.address),
      readonly(reserve.pythOracle),
      readonly(reserve.switchboardOracle),
      readonly(reserve.extraOracle),
    ],
    data: new Uint8Array([REFRESH_RESERVE]),
  };
}

/**
 * Refreshes an obligation and all its reserves, which a withdrawal needs in the same transaction.
 * Empty without debt: Save only checks freshness while there is some. Permissionless.
 * @throws if `reserves` misses one of the obligation's reserves
 */
export function makeSaveRefreshObligationIxs(
  obligation: SaveObligation,
  reserves: Map<Address, SaveReserve>
): Instruction[] {
  if (obligation.borrows.length === 0) return [];
  return [
    ...reserveAddresses(obligation).map((reserveAddress) => {
      const reserve = reserves.get(reserveAddress);
      if (!reserve) throw new Error(`Save reserve ${reserveAddress} is missing from reserves`);
      return makeSaveRefreshReserveIx(reserve);
    }),
    {
      programAddress: SAVE_PROGRAM_ADDRESS,
      accounts: [
        writable(obligation.address),
        ...obligation.deposits.map(({ reserve }) => writable(reserve)),
        ...obligation.borrows.map(({ reserve }) => writable(reserve)),
      ],
      data: new Uint8Array([REFRESH_OBLIGATION]),
    },
  ];
}

/** Repays an obligation's whole debt in `reserve` from `sourceTokenAccount`. */
export function makeSaveRepayAllIx({
  obligation,
  reserve,
  sourceTokenAccount,
  authority,
}: {
  obligation: SaveObligation;
  reserve: SaveReserve;
  sourceTokenAccount: Address;
  /** Owns `sourceTokenAccount`; signs. */
  authority: TransactionSigner;
}): Instruction {
  return {
    programAddress: SAVE_PROGRAM_ADDRESS,
    accounts: [
      writable(sourceTokenAccount),
      writable(reserve.liquiditySupply),
      writable(reserve.address),
      writable(obligation.address),
      readonly(reserve.lendingMarket),
      signerMeta(authority),
      readonly(TOKEN_PROGRAM_ADDRESS),
    ],
    data: amountInstructionEncoder.encode({
      instruction: REPAY_OBLIGATION_LIQUIDITY,
      amount: U64_MAX,
    }),
  };
}

/**
 * Withdraws `collateralAmount` cTokens (native units; all of them when omitted) of `reserve` from an
 * obligation and redeems them into `destinationTokenAccount`. Put
 * {@link makeSaveRefreshObligationIxs} before it.
 */
export async function makeSaveWithdrawIx({
  obligation,
  reserve,
  collateralAmount = U64_MAX,
  collateralTokenAccount,
  destinationTokenAccount,
  authority,
}: {
  obligation: SaveObligation;
  reserve: SaveReserve;
  collateralAmount?: bigint;
  /** The owner's cToken account, which the cTokens pass through */
  collateralTokenAccount: Address;
  destinationTokenAccount: Address;
  /** The obligation's owner; signs. */
  authority: TransactionSigner;
}): Promise<Instruction> {
  const [lendingMarketAuthority] = await getProgramDerivedAddress({
    programAddress: SAVE_PROGRAM_ADDRESS,
    seeds: [getAddressEncoder().encode(reserve.lendingMarket)],
  });
  return {
    programAddress: SAVE_PROGRAM_ADDRESS,
    accounts: [
      writable(reserve.collateralSupply),
      writable(collateralTokenAccount),
      writable(reserve.address),
      writable(obligation.address),
      writable(reserve.lendingMarket),
      readonly(lendingMarketAuthority),
      writable(destinationTokenAccount),
      writable(reserve.collateralMint),
      writable(reserve.liquiditySupply),
      signerMeta(authority),
      signerMeta(authority),
      readonly(TOKEN_PROGRAM_ADDRESS),
      ...obligation.deposits.map((deposit) => writable(deposit.reserve)),
    ],
    data: amountInstructionEncoder.encode({
      instruction: WITHDRAW_OBLIGATION_COLLATERAL_AND_REDEEM,
      amount: collateralAmount,
    }),
  };
}
