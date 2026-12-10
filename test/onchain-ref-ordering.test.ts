import { describe, expect, it } from "vitest";
import { Engine, PoolRuntime } from "../src/engine/engine.js";
import { OnchainAccountRef } from "../src/refs/onchain-account.js";
import { aggregateRefs } from "../src/refs/aggregate.js";
import { statusOf } from "../src/refs/types.js";
import { evalMidDeviation } from "../src/engine/detectors/mid-deviation.js";

// Same layout as config.example.json: u64 mid at offset 424, scale 1e-10, unit "ui".
const REF_KEY = "hKH9LFREBm3TxTx5Ex6D1nHTKEA8ii3CWfhEkB9s21u";
const OFFSET = 424;
const SCALE = 1e-10;

function oracleBytes(price: number): Uint8Array {
  const buf = new Uint8Array(OFFSET + 8);
  new DataView(buf.buffer).setBigUint64(OFFSET, BigInt(Math.round(price / SCALE)), true);
  return buf;
}

function makeEngine() {
  const ref = new OnchainAccountRef(REF_KEY, OFFSET, SCALE, "ui", false, 30_000);
  // Only the fields onAccountUpdate touches for an onchain-ref pubkey.
  const pool = {
    configPda: "cfg", oraclePda: "orc", vaultX: "vx", vaultY: "vy",
    onchainRefs: new Map([[REF_KEY, ref]]),
    refSources: [ref],
    accountSlots: new Map<string, number>(),
  } as unknown as PoolRuntime;
  const engine = new Engine([pool], {} as never, {} as never, {} as never);
  return { engine, ref };
}

describe("onchain reference: slot ordering (index.ts reconcile invariant)", () => {
  it("a lagging reconcile read must not overwrite a fresher stream value", () => {
    const { engine, ref } = makeEngine();

    // gRPC stream: venue oracle moved to 1.0030 at slot 1000
    engine.onAccountUpdate(REF_KEY, oracleBytes(1.003), 1000, "stream");
    expect(ref.latest()!.price).toBeCloseTo(1.003, 9);

    // periodic reconcile: RPC read lags the stream, context slot 997, old bytes
    engine.onAccountUpdate(REF_KEY, oracleBytes(1.0), 997, "reconcile:periodic");

    // Pool accounts are protected by accountSlots; onchain refs are not.
    // Expected (per the comment in index.ts): still 1.003. Actual: reverted.
    expect(ref.latest()!.price).toBeCloseTo(1.003, 9);
  });

  it("consequence: a healthy pool reads as off-market and gets a pause verdict", () => {
    const { engine, ref } = makeEngine();
    engine.onAccountUpdate(REF_KEY, oracleBytes(1.003), 1000, "stream");
    engine.onAccountUpdate(REF_KEY, oracleBytes(1.0), 997, "reconcile:periodic");

    // README starting point for LST ratio pairs: quorum 1, maxBps 20
    const agg = aggregateRefs([ref], Date.now(), 1, 20);
    const r = evalMidDeviation(
      { pushedUi: 1.003, refMid: agg.mid, refOk: agg.quality === "ok" },
      { maxBps: 20 },
    );
    // Pool quotes exactly the live market (1.003): no verdict should fire.
    expect(r.verdicts.filter((v) => v.level === "pause")).toHaveLength(0);
  });
});

describe("onchain reference: freshness measures observation, not data age", () => {
  it("bytes unchanged for 10 minutes still count as fresh after a reconcile", () => {
    const ref = new OnchainAccountRef(REF_KEY, OFFSET, SCALE, "ui", false, 30_000);
    const t0 = 1_700_000_000_000;
    ref.update(oracleBytes(1.0), t0); // last real change
    const tenMin = t0 + 10 * 60_000;
    ref.update(oracleBytes(1.0), tenMin); // reconcile re-reads identical bytes
    // Documents current behaviour: a halted venue oracle is indistinguishable
    // from a stable one, so staleMs never trips while reconcile keeps running.
    expect(statusOf(ref, tenMin + 1_000).fresh).toBe(true);
  });
});
