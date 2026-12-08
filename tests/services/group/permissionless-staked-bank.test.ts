import { AnchorProvider, Program, Wallet } from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";

import { MARGINFI_IDL, MarginfiIdlType } from "~/idl";
import { makeAddPermissionlessStakedBankIx } from "~/services/group";
import type { MarginfiProgram } from "~/types";
import {
  findPoolAddress,
  findPoolMintAddress,
  findPoolOnRampAddress,
  findPoolStakeAddress,
} from "~/vendor/single-spl-pool";

const publicKey = (fill: number) => new PublicKey(new Uint8Array(32).fill(fill));

const group = publicKey(2);

// Anchor resolves `marginfi_group` from the staked settings account: discriminator, key, group
const stakedSettingsData = Buffer.concat([
  Buffer.from([157, 140, 6, 77, 89, 173, 173, 125]),
  Buffer.alloc(32),
  group.toBuffer(),
  Buffer.alloc(1024),
]);
const program = new Program<MarginfiIdlType>(
  MARGINFI_IDL,
  new AnchorProvider(
    {
      getAccountInfo: async () => ({
        data: stakedSettingsData,
        owner: new PublicKey(MARGINFI_IDL.address),
        lamports: 1,
        executable: false,
      }),
    } as unknown as Connection,
    {} as Wallet,
    {}
  )
) as unknown as MarginfiProgram;

describe("makeAddPermissionlessStakedBankIx", () => {
  it("passes the four oracle accounts the program validates: Pyth, LST mint, SOL pool, on-ramp", async () => {
    const voteAccount = publicKey(7);
    const pythOracle = publicKey(8);
    const pool = findPoolAddress(voteAccount);

    const {
      instructions: [ix],
    } = await makeAddPermissionlessStakedBankIx(
      program,
      group,
      voteAccount,
      publicKey(3),
      pythOracle
    );

    expect(ix.keys.slice(-4)).toEqual(
      [
        pythOracle,
        findPoolMintAddress(pool),
        findPoolStakeAddress(pool),
        findPoolOnRampAddress(pool),
      ].map((pubkey) => ({ pubkey, isSigner: false, isWritable: false }))
    );
  });
});
