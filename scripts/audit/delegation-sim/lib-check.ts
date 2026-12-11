// Library check: proves api-ts/src/lib/sessionDelegation.ts == MetaMask SDK byte-for-byte and
// that, built ONLY from the library, the delegation behaves on-chain (eth_simulateV1, Base).
import { getSmartAccountsEnvironment, signDelegation, createExecution, ExecutionMode, ROOT_AUTHORITY as SDK_ROOT } from "@metamask/smart-accounts-kit";
import { createCaveatBuilder, encodeDelegations, hashDelegation, decodeRevertData, encodeSingleExecution } from "@metamask/smart-accounts-kit/utils";
import { generatePrivateKey, privateKeyToAddress, sign } from "viem/accounts";
import { encodeFunctionData, parseAbi, decodeErrorResult, parseEther, toHex, pad, getAddress, toFunctionSelector, type Hex, type Address } from "viem";
import * as L from "../../../api-ts/src/lib/sessionDelegation";

const RPCS = ["https://mainnet.base.org", "https://base-rpc.publicnode.com", "https://base.drpc.org"];
const CHAIN = 8453;
const C = L.getDelegationContracts(CHAIN);
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
let rpcUsed = RPCS[0];
async function rpc(method: string, params: any[], preferred?: string): Promise<any> {
  const order = preferred ? [preferred, ...RPCS.filter((r) => r !== preferred)] : RPCS;
  let lastErr = "";
  for (const url of order) for (let a = 0; a < 2; a++) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const j: any = await r.json();
      if (j.error) { lastErr = `${url}: ${JSON.stringify(j.error)}`; await Bun.sleep(500); continue; }
      rpcUsed = url; return j.result;
    } catch (e: any) { lastErr = `${url}: ${e.message}`; }
  }
  throw new Error(`rpc ${method} failed: ${lastErr}`);
}

const failures: string[] = [];
const lines: string[] = [];
const cross: { name: string; ok: boolean }[] = [];
function xcheck(name: string, a: string, b: string) {
  const ok = a.toLowerCase() === b.toLowerCase();
  cross.push({ name, ok });
  console.log(`[${ok ? "MATCH" : "MISMATCH"}] ${name}\n   lib=${a.slice(0, 90)}\n   sdk=${b.slice(0, 90)}`);
  if (!ok) failures.push(`cross-check ${name}`);
}

// ---- keys
const ownerKey = generatePrivateKey(), sessionKey = generatePrivateKey(), attackerKey = generatePrivateKey();
const OWNER = privateKeyToAddress(ownerKey), SESSION = privateKeyToAddress(sessionKey), ATTACKER = privateKeyToAddress(attackerKey);

// ---- addresses (library table vs SDK env, plus code present)
const env = getSmartAccountsEnvironment(CHAIN);
const ce = env.caveatEnforcers as Record<string, Address>;
const addrPairs: [string, Address, Address][] = [
  ["DelegationManager", C.delegationManager, env.DelegationManager], ["EIP7702StatelessDeleGator", C.eip7702StatelessDeleGator, env.implementations.EIP7702StatelessDeleGatorImpl],
  ["AllowedTargets", C.enforcers.allowedTargets, ce.AllowedTargetsEnforcer], ["AllowedMethods", C.enforcers.allowedMethods, ce.AllowedMethodsEnforcer],
  ["AllowedCalldata", C.enforcers.allowedCalldata, ce.AllowedCalldataEnforcer], ["ValueLte", C.enforcers.valueLte, ce.ValueLteEnforcer],
  ["NativeTokenPeriodTransfer", C.enforcers.nativeTokenPeriodTransfer, ce.NativeTokenPeriodTransferEnforcer], ["ExactCalldata", C.enforcers.exactCalldata, ce.ExactCalldataEnforcer],
  ["Timestamp", C.enforcers.timestamp, ce.TimestampEnforcer],
];
for (const [n, a, b] of addrPairs) xcheck(`address ${n}`, a, b);
const codeRows: string[] = [];
for (const [n, a] of [...addrPairs.map(([n, a]) => [n, a] as [string, Address]), ["LiFiDiamond", C.lifiDiamond] as [string, Address]]) {
  const code: string = await rpc("eth_getCode", [a, "latest"]);
  const bytes = (code.length - 2) / 2; codeRows.push(`${n}=${bytes}B`);
  if (bytes === 0) failures.push(`no code at ${n}`);
}
console.log("eth_getCode:", codeRows.join(" "));

// ---- EIP-712 domain from chain vs library
const dom: string = await rpc("eth_call", [{ to: C.delegationManager, data: "0x84b0196e" }, "latest"]);
const td0 = L.delegationTypedData({ delegate: SESSION, delegator: OWNER, authority: L.ROOT_AUTHORITY, caveats: [], salt: 0n }, CHAIN);
const { decodeAbiParameters } = await import("viem");
const [, dname, dver, dchain, dvc] = decodeAbiParameters([{ type: "bytes1" }, { type: "string" }, { type: "string" }, { type: "uint256" }, { type: "address" }, { type: "bytes32" }, { type: "uint256[]" }], dom as Hex);
xcheck("eip712Domain() on-chain vs library", JSON.stringify([dname, dver, Number(dchain), dvc]), JSON.stringify([td0.domain.name, td0.domain.version, td0.domain.chainId, td0.domain.verifyingContract]));
xcheck("ROOT_AUTHORITY", L.ROOT_AUTHORITY, SDK_ROOT as string);

// ---- caveats vs SDK
const now = Math.floor(Date.now() / 1000), periodStart = now - 3600;
const perTx = parseEther("0.001"), daily = parseEther("0.0015");
const expiresAt = now + 30 * 86400;
const swapCav = L.buildSwapCaveats({ chainId: CHAIN, owner: OWNER, perTxCapWei: perTx, dailyCapWei: daily, periodStart, expiresAt });
const sdkSwapCav = createCaveatBuilder(env)
  .addCaveat("allowedTargets", { targets: [C.lifiDiamond] })
  .addCaveat("allowedMethods", { selectors: [...L.LIFI_NATIVE_IN_SELECTORS] })
  .addCaveat("allowedCalldata", { startIndex: L.LIFI_RECEIVER_CALLDATA_OFFSET, value: pad(OWNER, { size: 32 }) })
  .addCaveat("valueLte", { maxValue: perTx })
  .addCaveat("nativeTokenPeriodTransfer", { periodAmount: daily, periodDuration: 86400, startDate: periodStart })
  .addCaveat("timestamp", { afterThreshold: 0, beforeThreshold: expiresAt }).build();
const names = ["AllowedTargets", "AllowedMethods", "AllowedCalldata", "ValueLte", "NativeTokenPeriodTransfer", "Timestamp"];
xcheck("timestamp terms == abi.encodePacked(uint128 0, uint128 expiresAt) (32 bytes)", swapCav[5].terms, `0x${"0".repeat(32)}${expiresAt.toString(16).padStart(32, "0")}`);
xcheck("delegationExpiry(swap) decodes expiresAt", String(L.delegationExpiry({ caveats: swapCav })), String(expiresAt));
xcheck("delegationExpiry(no timestamp caveat) == null", String(L.delegationExpiry({ caveats: swapCav.slice(0, 5) })), "null");
swapCav.forEach((c, i) => { xcheck(`swap caveat[${i}] ${names[i]} enforcer`, c.enforcer, sdkSwapCav[i].enforcer); xcheck(`swap caveat[${i}] ${names[i]} terms`, c.terms, sdkSwapCav[i].terms); xcheck(`swap caveat[${i}] ${names[i]} args`, c.args, sdkSwapCav[i].args); });
xcheck("swap caveat count", String(swapCav.length), String(sdkSwapCav.length));

const topPer = parseEther("0.001"), topDaily = parseEther("0.002");
const topCav = L.buildGasTopUpCaveats({ chainId: CHAIN, session: SESSION, perTopUpWei: topPer, dailyTopUpWei: topDaily, periodStart, expiresAt });
const sdkTopCav = createCaveatBuilder(env).addCaveat("allowedTargets", { targets: [SESSION] }).addCaveat("exactCalldata", { calldata: "0x" }).addCaveat("valueLte", { maxValue: topPer })
  .addCaveat("nativeTokenPeriodTransfer", { periodAmount: topDaily, periodDuration: 86400, startDate: periodStart })
  .addCaveat("timestamp", { afterThreshold: 0, beforeThreshold: expiresAt }).build();
xcheck("topup caveat count", String(topCav.length), String(sdkTopCav.length));
topCav.forEach((c, i) => { xcheck(`topup caveat[${i}] enforcer`, c.enforcer, sdkTopCav[i].enforcer); xcheck(`topup caveat[${i}] terms`, c.terms === "0x" ? "0x(empty)" : c.terms, sdkTopCav[i].terms === "0x" ? "0x(empty)" : sdkTopCav[i].terms); });
xcheck("selector Multiple (live-quote 0x736eac0b)", L.LIFI_NATIVE_IN_SELECTORS[1], "0x736eac0b");

// ---- delegation, digest, signature, hash
const salt = BigInt(Math.floor(Math.random() * 1e9));
const unsigned = L.buildDelegation({ chainId: CHAIN, owner: OWNER, session: SESSION, caveats: swapCav, salt });
const digest = L.hashDelegationForSigning(unsigned, CHAIN);
const sig = await sign({ hash: digest, privateKey: ownerKey }); // raw 32-byte digest, no prefix (== Turnkey signRawPayload)
const signed = L.attachSignature(unsigned, { r: sig.r, s: sig.s, yParity: sig.yParity });
const sdkDel = { delegate: SESSION, delegator: OWNER, authority: SDK_ROOT as Hex, caveats: sdkSwapCav, salt: toHex(salt, { size: 32 }), signature: "0x" as Hex };
const sdkSig = await signDelegation({ privateKey: ownerKey, delegation: sdkDel, delegationManager: C.delegationManager, chainId: CHAIN });
xcheck("digest (lib raw-sign over lib digest) == SDK signDelegation signature", signed.signature, sdkSig);
sdkDel.signature = sdkSig;
xcheck("delegation hash (SDK hashDelegation of lib struct vs SDK struct)", hashDelegation({ ...signed, salt: toHex(signed.salt, { size: 32 }) } as any), hashDelegation(sdkDel as any));
const sigV: Hex = L.attachSignature(unsigned, { r: sig.r, s: sig.s, v: sig.yParity + 27 }).signature;
xcheck("delegationHash (lib) == SDK hashDelegation", L.delegationHash(signed, CHAIN), hashDelegation(sdkDel as any));
xcheck("attachSignature v=27/28 == yParity", sigV, signed.signature);

const redeemAbi = parseAbi(["function redeemDelegations(bytes[] _permissionContexts, bytes32[] _modes, bytes[] _executionCallDatas)"]);
const sdkRedeem = (d: any, ex: { target: Address; value: bigint; callData: Hex }) => encodeFunctionData({ abi: redeemAbi, functionName: "redeemDelegations", args: [[encodeDelegations([d])], [ExecutionMode.SingleDefault], [encodeSingleExecution(createExecution(ex))]] });

// ---- quotes (Li.Fi, native in)
async function quote(eth: bigint, to: Address) {
  const u = `https://li.quest/v1/quote?fromChain=8453&toChain=8453&fromToken=0x0000000000000000000000000000000000000000&toToken=${USDC}&fromAmount=${eth}&fromAddress=${OWNER}&toAddress=${to}&slippage=0.03`;
  for (let i = 0; i < 3; i++) {
    const j: any = await (await fetch(u, { headers: { "user-agent": "Mozilla/5.0 (compatible; delegation-sim)" } })).json();
    if (j.transactionRequest) { const t = j.transactionRequest; return { to: getAddress(t.to) as Address, data: t.data as Hex, value: BigInt(t.value) }; }
    console.log("quote retry:", JSON.stringify(j).slice(0, 200)); await Bun.sleep(1500);
  }
  throw new Error("no quote");
}
const e5 = parseEther("0.0005");
const qOwner = await quote(e5, OWNER), qAtt = await quote(e5, ATTACKER), qBig = await quote(parseEther("0.0015"), OWNER), q1m = await quote(perTx, OWNER);
console.log("quote selector", qOwner.data.slice(0, 10), "allowlisted:", L.LIFI_NATIVE_IN_SELECTORS.includes(qOwner.data.slice(0, 10) as Hex));
if (!L.LIFI_NATIVE_IN_SELECTORS.includes(qOwner.data.slice(0, 10) as Hex)) failures.push("live quote selector not in library allowlist");

const swapTx = L.buildRedeemSwapTx({ chainId: CHAIN, signedDelegation: signed, lifiTx: qOwner });
xcheck("redeemDelegations calldata (swap)", swapTx.data, sdkRedeem(sdkDel, { target: qOwner.to, value: qOwner.value, callData: qOwner.data }));
xcheck("redeem tx.to == DelegationManager, value 0", `${swapTx.to}/${swapTx.value}`, `${env.DelegationManager}/0`);

// ---- gas top-up delegation
const unsignedTop = L.buildDelegation({ chainId: CHAIN, owner: OWNER, session: SESSION, caveats: topCav, salt: salt + 1n });
const sigTop = await sign({ hash: L.hashDelegationForSigning(unsignedTop, CHAIN), privateKey: ownerKey });
const signedTop = L.attachSignature(unsignedTop, { r: sigTop.r, s: sigTop.s, yParity: sigTop.yParity });
const sdkTop = { delegate: SESSION, delegator: OWNER, authority: SDK_ROOT as Hex, caveats: sdkTopCav, salt: toHex(salt + 1n, { size: 32 }), signature: "0x" as Hex };
sdkTop.signature = await signDelegation({ privateKey: ownerKey, delegation: sdkTop, delegationManager: C.delegationManager, chainId: CHAIN });
xcheck("top-up delegation signature", signedTop.signature, sdkTop.signature);
const topTx = L.buildRedeemGasTopUpTx({ chainId: CHAIN, signedDelegation: signedTop, amountWei: parseEther("0.0005") });
xcheck("redeemDelegations calldata (top-up)", topTx.data, sdkRedeem(sdkTop, { target: SESSION, value: parseEther("0.0005"), callData: "0x" }));

// ---- 7702 helpers
const authDigest = L.authorizationDigest({ chainId: CHAIN, delegator: C.eip7702StatelessDeleGator, nonce: 7 });
const { keccak256, concat, toRlp } = await import("viem");
xcheck("authorizationDigest == keccak(0x05||rlp([chainId,addr,nonce]))", authDigest, keccak256(concat(["0x05", toRlp([toHex(CHAIN), C.eip7702StatelessDeleGator, toHex(7)])])));

// ---- local refusals
function expectThrow(name: string, code: string, fn: () => unknown) {
  try { fn(); lines.push(`| local | ${name} | refused (${code}) | NOT REFUSED | **FAIL** |`); failures.push(`local ${name}`); console.log(`[FAIL] local ${name} not refused`); }
  catch (e: any) { const ok = e?.code === code; lines.push(`| local | ${name} | refused (${code}) | ${e?.code ?? e?.message} | ${ok ? "PASS" : "**FAIL**"} |`); console.log(`[${ok ? "PASS" : "FAIL"}] local ${name}: ${e?.message}`); if (!ok) failures.push(`local ${name}`); }
}
const att = { ...qOwner, data: qAtt.data, value: qAtt.value } as L.TxRequest;
expectThrow("redirected recipient (quote toAddress=ATTACKER)", "RECEIVER_NOT_OWNER", () => L.buildRedeemSwapTx({ chainId: CHAIN, signedDelegation: signed, lifiTx: att }));
expectThrow("wrong target (plain ETH to ATTACKER)", "TARGET_NOT_ALLOWED", () => L.buildRedeemSwapTx({ chainId: CHAIN, signedDelegation: signed, lifiTx: { to: ATTACKER, data: "0x", value: e5 } }));
const badSel = toFunctionSelector("swapTokensSingleV3ERC20ToNative(bytes32,string,string,address,uint256,(address,address,address,address,uint256,bytes,bool))");
const badSelTx: L.TxRequest = { ...qOwner, data: (badSel + qOwner.data.slice(10)) as Hex };
expectThrow("selector outside allowlist", "SELECTOR_NOT_ALLOWED", () => L.buildRedeemSwapTx({ chainId: CHAIN, signedDelegation: signed, lifiTx: badSelTx }));
expectThrow("unknown chain", "UNSUPPORTED_CHAIN", () => L.getDelegationContracts(1));
expectThrow("perTx > daily", "INVALID_CAP", () => L.buildSwapCaveats({ chainId: CHAIN, owner: OWNER, perTxCapWei: daily + 1n, dailyCapWei: daily, periodStart, expiresAt }));
expectThrow("expiry in the past", "INVALID_EXPIRY", () => L.buildSwapCaveats({ chainId: CHAIN, owner: OWNER, perTxCapWei: perTx, dailyCapWei: daily, periodStart, expiresAt: now - 1 }));
expectThrow("expiry > 90 days", "INVALID_EXPIRY", () => L.buildSwapCaveats({ chainId: CHAIN, owner: OWNER, perTxCapWei: perTx, dailyCapWei: daily, periodStart, expiresAt: now + 91 * 86400 }));
expectThrow("top-up expiry in the past", "INVALID_EXPIRY", () => L.buildGasTopUpCaveats({ chainId: CHAIN, session: SESSION, perTopUpWei: topPer, dailyTopUpWei: topDaily, periodStart, expiresAt: now }));
expectThrow("non-checksummed owner", "INVALID_ADDRESS", () => L.buildSwapCaveats({ chainId: CHAIN, owner: OWNER.toLowerCase() as Address, perTxCapWei: perTx, dailyCapWei: daily, periodStart, expiresAt }));
expectThrow("zero cap", "INVALID_CAP", () => L.buildSwapCaveats({ chainId: CHAIN, owner: OWNER, perTxCapWei: 0n, dailyCapWei: daily, periodStart, expiresAt }));

// ---- simulation
const DESIGNATOR = ("0xef0100" + C.eip7702StatelessDeleGator.slice(2).toLowerCase()) as Hex;
const delegatorAbi = parseAbi(["function delegationManager() view returns (address)"]);
const ownerOv = (code: Hex) => ({ [OWNER]: { balance: toHex(parseEther("1")), code }, [SESSION]: { balance: toHex(parseEther("0.01")) }, [ATTACKER]: { balance: toHex(1n) } });
async function simRaw(calls: any[], code: Hex, preferred?: string, blockOverrides?: any) {
  const res = await rpc("eth_simulateV1", [{ blockStateCalls: [{ ...(blockOverrides ? { blockOverrides } : {}), stateOverrides: ownerOv(code), calls }], validation: false, traceTransfers: false }, "latest"], preferred);
  return res[0];
}
let ownerCode: Hex = DESIGNATOR, codeMethod = "";
for (const url of RPCS) {
  try {
    const b = await simRaw([{ from: SESSION, to: OWNER, data: encodeFunctionData({ abi: delegatorAbi, functionName: "delegationManager" }) }], DESIGNATOR, url);
    const c = b.calls[0];
    if (c.status === "0x1" && c.returnData?.length === 66 && getAddress("0x" + c.returnData.slice(26)) === C.delegationManager) { codeMethod = `EIP-7702 designator override honoured by ${url}`; rpcUsed = url; break; }
  } catch {}
}
if (!codeMethod) { ownerCode = await rpc("eth_getCode", [C.eip7702StatelessDeleGator, "latest"]); codeMethod = "FALLBACK: implementation runtime bytecode override (designator not honoured)"; }
console.log(codeMethod);
const PREF = rpcUsed;

const knownErrs = parseAbi(["error Error(string)", "error Panic(uint256)"]);
function decodeRevert(c: any): string {
  const data: Hex | undefined = c.error?.data ?? c.returnData; let out = c.error?.message ?? "";
  if (data && data !== "0x") {
    try { const d = decodeErrorResult({ abi: knownErrs, data }); out = `${d.errorName}(${d.args.join(",")})`; }
    catch { try { const d = decodeRevertData(data); out = d ? `${d.errorName}: ${d.message}` : `selector ${data.slice(0, 10)}`; } catch { out = `selector ${data.slice(0, 10)}`; } }
  }
  return out || "(no data)";
}
function usdcToOwner(c: any) {
  const names: Record<string, string> = { [OWNER.toLowerCase()]: "OWNER", [ATTACKER.toLowerCase()]: "ATTACKER", [SESSION.toLowerCase()]: "SESSION" };
  return (c.logs ?? []).filter((l: any) => l.address.toLowerCase() === USDC.toLowerCase() && l.topics[0] === TRANSFER_TOPIC).map((l: any) => names[("0x" + l.topics[2].slice(26)).toLowerCase()]).filter(Boolean) as string[];
}
const asCall = (t: L.TxRequest, from = SESSION, gas = 3_000_000) => ({ from, to: t.to, data: t.data, value: toHex(t.value), gas: toHex(gas) });

async function run(id: string, desc: string, expect: "success" | "revert", match: RegExp | null, calls: any[], idx: number, paid?: (to: string[]) => boolean, blockOverrides?: any) {
  let c: any;
  try { c = (await simRaw(calls, ownerCode, PREF, blockOverrides)).calls[idx]; } catch (e: any) { lines.push(`| ${id} | ${desc} | ${expect} | RPC-ERROR ${e.message.slice(0, 80)} | **FAIL** |`); failures.push(id); return; }
  const ok = c.status === "0x1"; const reason = ok ? "-" : decodeRevert(c); const to = usdcToOwner(c);
  let pass = (expect === "success") === ok;
  if (pass && expect === "revert" && match && !match.test(reason)) pass = false;
  if (pass && paid && !paid(to)) pass = false;
  lines.push(`| ${id} | ${desc} | ${expect}${match ? ` (${match.source.replace(/\\/g, "\\\\").replace(/\|/g, "\\|")})` : ""} | ${ok ? "success" : "revert"}: ${reason.replace(/\|/g, "/")}${to.length ? ` ; USDC -> ${to.join(",")}` : ""} | ${pass ? "PASS" : "**FAIL**"} |`);
  console.log(`[${pass ? "PASS" : "FAIL"}] ${id} ${desc}\n   status=${c.status} reason=${reason} usdc->${to.join(",") || "none"}`);
  if (!pass) failures.push(id);
}
const unchecked = (d: L.Delegation, exec: L.TxRequest) => L.encodeRedeemUnchecked(CHAIN, d, exec);

// delegation for daily-cap case: same caveats, different salt
const mk = async (caveats: L.Caveat[], s: bigint) => { const u = L.buildDelegation({ chainId: CHAIN, owner: OWNER, session: SESSION, caveats, salt: s }); const sg = await sign({ hash: L.hashDelegationForSigning(u, CHAIN), privateKey: ownerKey }); return L.attachSignature(u, { r: sg.r, s: sg.s, v: sg.v }); };
const dDaily = await mk(swapCav, salt + 10n);
const dDis = await mk(swapCav, salt + 11n);

await run("L1", "In-limit swap 0.0005 ETH, receiver OWNER", "success", null, [asCall(swapTx)], 0, (t) => t.includes("OWNER") && !t.includes("ATTACKER"));
await run("L2", "Over per-tx cap (0.0015 ETH > 0.001)", "revert", /ValueLteEnforcer/i, [asCall(L.buildRedeemSwapTx({ chainId: CHAIN, signedDelegation: signed, lifiTx: qBig }))], 0);
await run("L3", "Wrong target: plain ETH transfer to ATTACKER (local check bypassed)", "revert", /AllowedTargetsEnforcer/i, [asCall(unchecked(signed, { to: ATTACKER, data: "0x", value: e5 }))], 0);
await run("L4", "Redirected recipient ATTACKER (local check bypassed)", "revert", /AllowedCalldataEnforcer/i, [asCall(unchecked(signed, att))], 0);
await run("L5", "Selector outside allowlist (ERC20ToNative selector, local check bypassed)", "revert", /AllowedMethodsEnforcer/i, [asCall(unchecked(signed, badSelTx))], 0);
const d1 = L.buildRedeemSwapTx({ chainId: CHAIN, signedDelegation: dDaily, lifiTx: q1m });
await run("L6", "Daily cap 0.0015: 2nd 0.001 ETH swap (this row = 2nd)", "revert", /NativeTokenPeriodTransferEnforcer/i, [asCall(d1), asCall(d1)], 1);
await run("L6-first", "Daily cap: 1st 0.001 ETH swap succeeds", "success", null, [asCall(d1), asCall(d1)], 0, (t) => t.includes("OWNER"));
const sessBal = async () => 0;
await run("L7", "Gas top-up 0.0005 ETH to SESSION within caps", "success", null, [asCall(topTx)], 0);
await run("L8", "Gas top-up of 0.0005 ETH to ATTACKER (bypass)", "revert", /AllowedTargetsEnforcer/i, [asCall(unchecked(signedTop, { to: ATTACKER, data: "0x", value: parseEther("0.0005") }))], 0);
await run("L9", "Gas top-up above per-top-up cap (0.0015 > 0.001)", "revert", /ValueLteEnforcer/i, [asCall(L.buildRedeemGasTopUpTx({ chainId: CHAIN, signedDelegation: signedTop, amountWei: parseEther("0.0015") }))], 0);
await run("L10", "Gas top-up with non-empty calldata to SESSION (bypass)", "revert", /ExactCalldataEnforcer/i, [asCall(unchecked(signedTop, { to: SESSION, data: "0x1234", value: parseEther("0.0005") }))], 0);
const dis = L.buildDisableDelegationCall(CHAIN, dDis);
await run("L11", "disableDelegation by OWNER then redeem (this row = redeem)", "revert", /disabled|invalid-delegation/i, [asCall(dis, OWNER, 1_000_000), asCall(L.buildRedeemSwapTx({ chainId: CHAIN, signedDelegation: dDis, lifiTx: qOwner }))], 1);
await run("L11-ctl", "Control: same delegation without disable succeeds", "success", null, [asCall(L.buildRedeemSwapTx({ chainId: CHAIN, signedDelegation: dDis, lifiTx: qOwner }))], 0);

// expiry: delegation expiring in 1h; simulate at now+30s (ok) and now+2h (must revert with the TimestampEnforcer error)
const expSoon = now + 3600;
const dExp = await mk(L.buildSwapCaveats({ chainId: CHAIN, owner: OWNER, perTxCapWei: perTx, dailyCapWei: daily, periodStart, expiresAt: expSoon }), salt + 12n);
const expTx = L.buildRedeemSwapTx({ chainId: CHAIN, signedDelegation: dExp, lifiTx: qOwner });
const headTime = Number(BigInt((await rpc("eth_getBlockByNumber", ["latest", false])).timestamp));
await run("L12", "Redeem BEFORE expiry (block.time override = head+30s < expiry)", "success", null, [asCall(expTx)], 0, (t) => t.includes("OWNER"), { time: toHex(Math.min(headTime + 30, expSoon - 60)) });
await run("L13", "Redeem AFTER expiry (block.time override = expiry+1h)", "revert", /TimestampEnforcer/i, [asCall(expTx)], 0, undefined, { time: toHex(expSoon + 3600) });
const dExpTop = await mk(L.buildGasTopUpCaveats({ chainId: CHAIN, session: SESSION, perTopUpWei: topPer, dailyTopUpWei: topDaily, periodStart, expiresAt: expSoon }), salt + 13n);
await run("L14", "Gas top-up redeem AFTER expiry", "revert", /TimestampEnforcer/i, [asCall(L.buildRedeemGasTopUpTx({ chainId: CHAIN, signedDelegation: dExpTop, amountWei: parseEther("0.0005") }))], 0, undefined, { time: toHex(expSoon + 3600) });

// ---- report
const crossOk = cross.every((c) => c.ok);
const ok = failures.length === 0;
const md = `
## Library check (api-ts/src/lib/sessionDelegation.ts)

Generated by \`bun run lib-check.ts\` (${new Date().toISOString()}). Code override: ${codeMethod}. Node: ${rpcUsed}. OWNER=${OWNER} SESSION=${SESSION} ATTACKER=${ATTACKER} (fresh keys). Owner signature = raw secp256k1 signature over the library's 32-byte digest, no prefix (as Turnkey signRawPayload).

**Result: ${ok ? "ALL PASS" : "FAILURES: " + failures.join("; ")}**

### Cross-check vs @metamask/smart-accounts-kit (${cross.filter((c) => c.ok).length}/${cross.length} byte-identical)

| Comparison | Identical |
|---|---|
${cross.map((c) => `| ${c.name} | ${c.ok ? "yes" : "**NO**"} |`).join("\n")}

### Simulation (library-built caveats/delegation/redeem txs only)

| Case | Description | Expected | Observed | Pass |
|---|---|---|---|---|
${lines.join("\n")}

Addresses with code on Base: ${codeRows.join(", ")}. Gas top-up uses ExactCalldataEnforcer (terms 0x) at ${C.enforcers.exactCalldata}.
Caveat \`args\` are written as 0x00 to match the SDK byte-for-byte (args are not part of the signed hash).
Still NOT proven: real type-4 setup transaction, mined execution, ERC-20 input path, Single-variant selector against a live quote.
`;
const path = new URL("./RESULTS.md", import.meta.url).pathname;
const prev = await Bun.file(path).text();
const idx = prev.indexOf("\n## Library check");
await Bun.write(path, (idx >= 0 ? prev.slice(0, idx) : prev.trimEnd() + "\n") + md);
console.log(`cross-check ${cross.filter((c) => c.ok).length}/${cross.length}; ${ok ? "ALL PASS" : "FAILURES: " + failures.join("; ")}`);
process.exit(ok ? 0 : 1);
