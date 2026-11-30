// MONEY-PATH check for the agent session setup. Uses the SAME pure builders as the service
// (api-ts/src/lib/agentSessionSetup.ts + sessionDelegation.ts) with fresh local keys standing in for
// Turnkey raw signing. Run: bun run setup-check.ts   (exit != 0 on any failed assertion)
import { generatePrivateKey, privateKeyToAddress, sign } from "viem/accounts";
import { getAddress, parseEther, parseTransaction, serializeTransaction, recoverAddress, recoverTransactionAddress, toHex, type Hex } from "viem";
import { recoverAuthorizationAddress } from "viem/utils";
import {
  attachSignature, buildSessionPlan, buildSetupTx, setupAuthorizationDigest, setupAuthorizationNonce, setupCalldata, setupDelegatorImpl, toRsy, txDigest,
} from "../../../api-ts/src/lib/agentSessionSetup";
import { buildRevokeTx } from "../../../api-ts/src/lib/agentSessionSetup";
import { encodeFunctionData, parseAbi } from "viem";
import { buildRedeemGasTopUpTx, delegationHash, getDelegationContracts } from "../../../api-ts/src/lib/sessionDelegation";

const CHAIN = 8453;
const RPCS = ["https://mainnet.base.org", "https://base-rpc.publicnode.com"];
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`); if (!ok) failed++; };

async function rpc(method: string, params: any[]) {
  let last = "";
  for (const url of RPCS) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const j: any = await r.json();
      if (!j.error) return j.result;
      last = JSON.stringify(j.error);
    } catch (e: any) { last = e.message; }
  }
  throw new Error(`${method}: ${last}`);
}

const ownerKey = generatePrivateKey(), sessionKey = generatePrivateKey();
const OWNER = getAddress(privateKeyToAddress(ownerKey)), SESSION = getAddress(privateKeyToAddress(sessionKey));
const raw = async (digest: Hex) => { const s = await sign({ hash: digest, privateKey: ownerKey }); return toRsy({ r: s.r, s: s.s, yParity: Number(s.yParity ?? (Number(s.v) - 27)) }); };

const seed = 50_000_000_000_000n;
const periodStart = Math.floor(Date.now() / 1000);
const plan = buildSessionPlan({ chainId: CHAIN, owner: OWNER, session: SESSION, perTxCapWei: parseEther("0.001"), dailyCapWei: parseEther("0.003"), periodStart, gasSeedWei: seed, expiresAt: periodStart + 30 * 86400, swapSalt: 11n, gasSalt: 22n });
const swapSig = await raw(plan.swapDigest), gasSig = await raw(plan.gasDigest);
const swapD = attachSignature(plan.swap, swapSig), gasD = attachSignature(plan.gas, gasSig);
check("swap delegation signature recovers to owner", (await recoverAddress({ hash: plan.swapDigest, signature: swapD.signature })) === OWNER);
check("gas delegation signature recovers to owner", (await recoverAddress({ hash: plan.gasDigest, signature: gasD.signature })) === OWNER);

const txNonce = 7;
const authSig = await raw(setupAuthorizationDigest(CHAIN, txNonce));
const authorization = { chainId: CHAIN, address: setupDelegatorImpl(CHAIN), nonce: setupAuthorizationNonce(txNonce), ...authSig };
check("authorization nonce is tx nonce + 1", authorization.nonce === txNonce + 1);
check("recoverAuthorizationAddress === owner", (await recoverAuthorizationAddress({ authorization })) === OWNER);

const unsigned = { chainId: CHAIN, owner: OWNER, session: SESSION, gasSeedWei: seed, txNonce, gas: 300_000n, maxFeePerGas: 1_000_000n, maxPriorityFeePerGas: 1_000n };
const tx = buildSetupTx(unsigned, authSig);
const txSig = await raw(txDigest(tx));
const serialized = serializeTransaction(tx, txSig);
check("recoverTransactionAddress === owner", (await recoverTransactionAddress({ serializedTransaction: serialized as any })) === OWNER);
const parsed: any = parseTransaction(serialized as any);
const al = parsed.authorizationList?.[0];
check("parseTransaction round-trips type + authorization list", parsed.type === "eip7702" && parsed.authorizationList?.length === 1 && al?.address.toLowerCase() === authorization.address.toLowerCase() && Number(al.nonce) === authorization.nonce && al.r === authorization.r && al.s === authorization.s && Number(al.yParity) === authorization.yParity && parsed.to?.toLowerCase() === OWNER.toLowerCase() && (parsed.value === undefined || parsed.value === 0n));
check("parsed tx data == setup calldata", parsed.data === setupCalldata(SESSION, seed));

// ---- eth_simulateV1: owner code = designator, balance overridden
const IMPL = getDelegationContracts(CHAIN).eip7702StatelessDeleGator;
const designator = ("0xef0100" + IMPL.slice(2).toLowerCase()) as Hex;
const redeem = buildRedeemGasTopUpTx({ chainId: CHAIN, signedDelegation: gasD, amountWei: seed });
const sim = await rpc("eth_simulateV1", [{
  blockStateCalls: [{
    stateOverrides: { [OWNER]: { balance: toHex(parseEther("1")), code: designator }, [SESSION]: { balance: toHex(parseEther("0.01")) } },
    calls: [
      { from: OWNER, to: OWNER, value: "0x0", data: setupCalldata(SESSION, seed), gas: "0x7a120" },
      { from: SESSION, to: redeem.to, value: "0x0", data: redeem.data, gas: "0x7a120" },
    ],
  }],
  validation: false, traceTransfers: true,
}, "latest"]);
const calls = sim[0].calls;
check("setup call (owner -> self execute seed transfer) succeeds", calls[0].status === "0x1", calls[0].error ? JSON.stringify(calls[0].error) : "");
const transferTo = (c: any, to: string, amt: bigint) => (c.logs ?? []).some((l: any) => l.topics?.[2]?.toLowerCase().endsWith(to.slice(2).toLowerCase()) && BigInt(l.data) === amt);
check("setup call credits session address with the seed", transferTo(calls[0], SESSION, seed));
check("session redeem of gas top-up delegation succeeds afterwards", calls[1].status === "0x1", calls[1].error ? JSON.stringify(calls[1].error) : "");
check("redeem moves seed owner -> session", transferTo(calls[1], SESSION, seed));

// ---- revoke: batch disableDelegation x2 (owner -> self), then redeem must be refused
const rv = buildRevokeTx({ chainId: CHAIN, owner: OWNER, nonce: 1, gas: 250_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, swap: swapD, gasDelegation: gasD });
const DM = getDelegationContracts(CHAIN).delegationManager;
const disabledAbi = parseAbi(["function disabledDelegations(bytes32) view returns (bool)"]);
const readDisabled = (d: typeof swapD) => ({ from: SESSION, to: DM, value: "0x0", data: encodeFunctionData({ abi: disabledAbi, functionName: "disabledDelegations", args: [delegationHash(d, CHAIN)] }), gas: "0x30d40" });
const sim2 = await rpc("eth_simulateV1", [{
  blockStateCalls: [{
    stateOverrides: { [OWNER]: { balance: toHex(parseEther("1")), code: designator }, [SESSION]: { balance: toHex(parseEther("0.01")) } },
    calls: [
      readDisabled(swapD), readDisabled(gasD),
      { from: OWNER, to: OWNER, value: "0x0", data: rv.data, gas: "0x7a120" },
      { from: SESSION, to: redeem.to, value: "0x0", data: redeem.data, gas: "0x7a120" },
      readDisabled(swapD), readDisabled(gasD),
    ],
  }],
  validation: false, traceTransfers: true,
}, "latest"]);
check("revoke batch (2x disableDelegation) succeeds", sim2[0].calls[2].status === "0x1", sim2[0].calls[2].error ? JSON.stringify(sim2[0].calls[2].error) : "");
check("redeem after revoke is refused", sim2[0].calls[3].status !== "0x1");
const isTrue = (c: any) => c.status === "0x1" && BigInt(c.returnData) === 1n;
const isFalse = (c: any) => c.status === "0x1" && BigInt(c.returnData) === 0n;
const cs = sim2[0].calls;
check("disabledDelegations(swap) false before revoke", isFalse(cs[0]));
check("disabledDelegations(gas) false before revoke", isFalse(cs[1]));
check("disabledDelegations(swap) true after revoke", isTrue(cs[4]));
check("disabledDelegations(gas) true after revoke", isTrue(cs[5]));

if (failed) { console.error(`${failed} assertion(s) failed`); process.exit(1); }
console.log("setup-check: ALL PASS");
