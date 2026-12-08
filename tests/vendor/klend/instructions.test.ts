import { PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";

import { makeRefreshObligationIx } from "~/vendor/klend";

const pk = (seed: number) => new PublicKey(Buffer.alloc(32, seed));

describe("makeRefreshObligationIx", () => {
  it("passes the reserve writable, as klend's refresh_obligation loads it mutably", () => {
    const reserve = pk(3);
    const ix = makeRefreshObligationIx(pk(1), pk(2), reserve);

    const reserveMeta = ix.keys.find((k) => k.pubkey.equals(reserve));
    expect(reserveMeta).toEqual({ pubkey: reserve, isSigner: false, isWritable: true });
  });
});
