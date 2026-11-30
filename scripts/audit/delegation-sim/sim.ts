import {
  getSmartAccountsEnvironment, signDelegation, createExecution,
  ExecutionMode, ROOT_AUTHORITY, PREFERRED_VERSION,
} from "@metamask/smart-accounts-kit";
import { createCaveatBuilder, encodeDelegations, hashDelegation, decodeRevertData, encodeSingleExecution } from "@metamask/smart-accounts-kit/utils";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import { encodeFunctionData, parseAbi, decodeAbiParameters, decodeErrorResult, formatEther, parseEther, toHex, pad, getAddress, keccak256, toFunctionSelector, type Hex, type Address } from "viem";
import pkg from "./node_modules/@metamask/smart-accounts-kit/package.json" with { type: "json" };

const RPCS = ["https://mainnet.base.org", "https://base-rpc.publicnode.com", "https://base.drpc.org"];
const DM = "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3" as Address;
const IMPL = "0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B" as Address;
const ENF = {
  AllowedTargets: "0x7F20f61b1f09b08D970938F6fa563634d65c4EeB", AllowedMethods: "0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5",
  AllowedCalldata: "0xc2b0d624c1c4319760C96503BA27C347F3260f55", ValueLte: "0x92Bf12322527cAA612fd31a0e810472BBB106A8F",
  NativeTokenPeriodTransfer: "0x9BC0FAf4Aca5AE429F4c06aEEaC517520CB16BD9",
};
const LIFI = "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE" as Address;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const env = getSmartAccountsEnvironment(8453);
const addrChecks: Record<string, string> = { DelegationManager: DM, EIP7702StatelessDeleGator: IMPL, ...Object.fromEntries(Object.entries(ENF).map(([k, v]) => [k + "Enforcer", v])), LiFiDiamond: LIFI, USDC };
if (env.DelegationManager.toLowerCase() !== DM.toLowerCase() || env.implementations.EIP7702StatelessDeleGatorImpl.toLowerCase() !== IMPL.toLowerCase()) throw new Error("SDK env mismatch");

let rpcUsed = RPCS[0];
async function rpc(method: string, params: any[], preferred?: string): Promise<any> {
  const order = preferred ? [preferred, ...RPCS.filter((r) => r !== preferred)] : RPCS;
  let lastErr = "";
  for (const url of order) {
    for (let a = 0; a < 2; a++) {
      try {
        const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
        const j: any = await r.json();
        if (j.error) { lastErr = `${url}: ${JSON.stringify(j.error)}`; await Bun.sleep(500); continue; }
        rpcUsed = url; return j.result;
      } catch (e: any) { lastErr = `${url}: ${e.message}`; }
    }
  }
  throw new Error(`rpc ${method} failed: ${lastErr}`);
}

// ---- keys (fresh, in-memory only)
const ownerKey = generatePrivateKey(), sessionKey = generatePrivateKey(), attackerKey = generatePrivateKey(), strangerKey = generatePrivateKey();
const OWNER = privateKeyToAddress(ownerKey), SESSION = privateKeyToAddress(sessionKey), ATTACKER = privateKeyToAddress(attackerKey);

// ---- address verification
const verified: { name: string; address: string; codeBytes: number }[] = [];
for (const [name, a] of Object.entries(addrChecks)) {
  const code: string = await rpc("eth_getCode", [a, "latest"]);
  const n = (code.length - 2) / 2;
  verified.push({ name, address: a, codeBytes: n });
  if (n === 0) throw new Error(`${name} ${a} has NO code`);
}
console.log("addresses verified:", verified.map((v) => `${v.name}=${v.codeBytes}B`).join(" "));

// ---- code override method
const delegatorAbi = parseAbi(["function delegationManager() view returns (address)", "function entryPoint() view returns (address)", "function execute((address target,uint256 value,bytes callData) _execution)", "function execute(bytes32 _mode, bytes _executionCalldata)"]);
const DESIGNATOR = ("0xef0100" + IMPL.slice(2).toLowerCase()) as Hex;
let codeMethod = "";
let ownerCode: Hex = DESIGNATOR;
async function simRaw(calls: any[][], overrides: any, preferred?: string) {
  const res = await rpc("eth_simulateV1", [{ blockStateCalls: calls.map((c, i) => ({ ...(i === 0 ? { stateOverrides: overrides } : {}), calls: c })), validation: false, traceTransfers: false }, "latest"], preferred);
  return res as any[];
}
const baseOv = (code: Hex) => ({
  [OWNER]: { balance: toHex(parseEther("1")), code },
  [SESSION]: { balance: toHex(parseEther("0.01")) },
});
let designatorProbe = "";
const ALLOW_FALLBACK = process.argv.includes("--allow-bytecode-fallback");
for (const url of RPCS) {
  try {
    const r = await simRaw([[{ from: SESSION, to: OWNER, data: encodeFunctionData({ abi: delegatorAbi, functionName: "delegationManager" }) }]], baseOv(DESIGNATOR), url);
    const c = r[0].calls[0];
    designatorProbe += `${url}: status=${c.status} return=${c.returnData} err=${JSON.stringify(c.error ?? null)}\n`;
    if (c.status === "0x1" && c.returnData?.length === 66 && getAddress("0x" + c.returnData.slice(26)) === DM) { codeMethod = `EIP-7702 designator override (0xef0100||impl) honoured by ${rpcUsed}`; break; }
  } catch (e: any) { designatorProbe += `${url}: ERROR ${e.message}\n`; }
}
let fallbackUsed = false;
if (!codeMethod) {
  fallbackUsed = true;
  ownerCode = await rpc("eth_getCode", [IMPL, "latest"]);
  codeMethod = "FALLBACK: OWNER code overridden with implementation RUNTIME BYTECODE (designator not followed by any RPC); NOT a delegation designator";
}
console.log(codeMethod); console.log(designatorProbe);
const PREF = rpcUsed;

// ---- helpers
type Log = { address: string; topics: string[]; data: string };
type Row = { id: string; desc: string; expect: string; status: string; reason: string; usdc: string; block: string; node: string; pass: boolean };
const rows: Row[] = [];
const erc20 = { name: "x" };
const knownErrs = parseAbi(["error Error(string)", "error Panic(uint256)"]);
function decodeRevert(c: any): string {
  const data: Hex | undefined = c.error?.data ?? c.returnData;
  let out = c.error?.message ?? "";
  if (data && data !== "0x") {
    try { const d = decodeErrorResult({ abi: knownErrs, data }); out = `${d.errorName}(${d.args.join(",")})`; }
    catch { try { const d = decodeRevertData(data); out = d ? `${d.errorName}: ${d.message}` : `selector ${data.slice(0, 10)} data=${data.slice(0, 138)}`; } catch { out = `selector ${data.slice(0, 10)} data=${data.slice(0, 138)}`; } }
  }
  return out || "(no data)";
}
function usdcMoves(logs: Log[]) {
  const names: Record<string, string> = { [OWNER.toLowerCase()]: "OWNER", [ATTACKER.toLowerCase()]: "ATTACKER", [SESSION.toLowerCase()]: "SESSION" };
  return (logs ?? []).filter((l) => l.address.toLowerCase() === USDC.toLowerCase() && l.topics[0] === TRANSFER_TOPIC).map((l) => {
    const to = ("0x" + l.topics[2].slice(26)).toLowerCase();
    return { to: names[to] ?? to, amount: BigInt(l.data) };
  }).filter((m) => m.to === "OWNER" || m.to === "ATTACKER" || m.to === "SESSION");
}
const fmtU = (m: { to: string; amount: bigint }[]) => m.length ? m.map((x) => `${(Number(x.amount) / 1e6).toFixed(6)} USDC -> ${x.to}`).join("; ") : "none";

async function quote(eth: bigint, to: Address) {
  const u = `https://li.quest/v1/quote?fromChain=8453&toChain=8453&fromToken=0x0000000000000000000000000000000000000000&toToken=${USDC}&fromAmount=${eth}&fromAddress=${OWNER}&toAddress=${to}&slippage=0.03`;
  for (let i = 0; i < 3; i++) {
    const r = await fetch(u, { headers: { "user-agent": "Mozilla/5.0 (compatible; delegation-sim)" } });
    const j: any = await r.json();
    if (j.transactionRequest) {
      const t = j.transactionRequest;
      if (getAddress(t.to) !== LIFI) throw new Error(`quote.to ${t.to} != diamond`);
      return { to: getAddress(t.to) as Address, data: t.data as Hex, value: BigInt(t.value) };
    }
    console.log("quote retry:", JSON.stringify(j).slice(0, 200)); await Bun.sleep(1500);
  }
  throw new Error("no quote");
}

const caveatsFor = (variant: "base" | "pin" | "period", pin?: { startIndex: number; value: Hex }) => {
  const b = createCaveatBuilder(env).addCaveat("allowedTargets", { targets: [LIFI] }).addCaveat("valueLte", { maxValue: parseEther("0.001") });
  if (variant === "pin") b.addCaveat("allowedCalldata", pin!);
  if (variant === "period") b.addCaveat("nativeTokenPeriodTransfer", { periodAmount: parseEther("0.0015"), periodDuration: 86400, startDate: Math.floor(Date.now() / 1000) - 3600 });
  return b.build();
};
async function makeDelegation(caveats: any[], signer: Hex = ownerKey, salt = toHex(Math.floor(Math.random() * 1e9), { size: 32 })) {
  const d = { delegate: SESSION, delegator: OWNER, authority: ROOT_AUTHORITY as Hex, caveats, salt, signature: "0x" as Hex };
  d.signature = await signDelegation({ privateKey: signer, delegation: d, delegationManager: DM, chainId: 8453 });
  return d;
}
const redeemAbi = parseAbi(["function redeemDelegations(bytes[] _permissionContexts, bytes32[] _modes, bytes[] _executionCallDatas)", "function disableDelegation((address delegate,address delegator,bytes32 authority,(address enforcer,bytes terms,bytes args)[] caveats,uint256 salt,bytes signature) _delegation)"]);
const redeemData = (d: any, ex: { target: Address; value: bigint; callData: Hex }) => encodeFunctionData({ abi: redeemAbi, functionName: "redeemDelegations", args: [[encodeDelegations([d])], [ExecutionMode.SingleDefault], [encodeSingleExecution(createExecution(ex))]] });
const redeemCall = (d: any, ex: any, from = SESSION) => ({ from, to: DM, data: redeemData(d, ex), gas: toHex(3_000_000) });

async function run(id: string, desc: string, expect: "success" | "revert", expectMatch: RegExp | null, calls: any[][], checkIdx: number, usdcExpect?: (m: ReturnType<typeof usdcMoves>) => boolean) {
  let blocks: any[];
  try { blocks = await simRaw(calls, baseOv(ownerCode), PREF); } catch (e: any) { rows.push({ id, desc, expect, status: "RPC-ERROR", reason: e.message, usdc: "-", block: "-", node: rpcUsed, pass: false }); return; }
  const blk = blocks[0], block = String(parseInt(blk.number, 16));
  const c = blocks[checkIdx >= 0 ? Math.min(checkIdx, blocks.length - 1) : 0].calls[checkIdx] ?? blk.calls[checkIdx];
  const okStatus = c.status === "0x1";
  const moves = usdcMoves(c.logs ?? []);
  const reason = okStatus ? "-" : decodeRevert(c);
  let pass = (expect === "success") === okStatus;
  if (pass && expect === "revert" && expectMatch && !expectMatch.test(reason)) pass = false;
  if (pass && usdcExpect && !usdcExpect(moves)) pass = false;
  rows.push({ id, desc, expect: expect + (expectMatch ? ` (${expectMatch.source.replace(/\\/g, "\\\\").replace(/\|/g, "\\|")})` : ""), status: okStatus ? "success" : "revert", reason, usdc: fmtU(moves), block, node: rpcUsed, pass });
  console.log(`[${pass ? "PASS" : "FAIL"}] ${id} ${desc}\n   status=${c.status} reason=${reason}\n   usdc=${fmtU(moves)} gasUsed=${c.gasUsed}`);
}

// ---- build quotes
const e5 = parseEther("0.0005");
const qOwner = await quote(e5, OWNER), qBig = await quote(parseEther("0.0015"), OWNER), qAtt = await quote(e5, ATTACKER), q1m = await quote(parseEther("0.001"), OWNER);
const selector = qOwner.data.slice(0, 10);
const SIGS = ["swapTokensSingleV3NativeToERC20(bytes32,string,string,address,uint256,(address,address,address,address,uint256,bytes,bool))", "swapTokensMultipleV3NativeToERC20(bytes32,string,string,address,uint256,(address,address,address,address,uint256,bytes,bool)[])", "swapTokensSingleV3ERC20ToNative(bytes32,string,string,address,uint256,(address,address,address,address,uint256,bytes,bool))", "swapTokensSingleV3ERC20ToERC20(bytes32,string,string,address,uint256,(address,address,address,address,uint256,bytes,bool))", "swapTokensMultipleV3ERC20ToNative(bytes32,string,string,address,uint256,(address,address,address,address,uint256,bytes,bool)[])", "swapTokensMultipleV3ERC20ToERC20(bytes32,string,string,address,uint256,(address,address,address,address,uint256,bytes,bool)[])", "swapTokensMultipleV3NativeToERC20(bytes32,string,string,address,uint256,(address,address,address,address,uint256,bytes,bool,bytes)[])"];
const sigName = SIGS.find((s) => toFunctionSelector(s) === selector) ?? "(selector not in my GenericSwapFacetV3 sig list)";
// receiver = 4th head word (address) -> word index 3 => calldata offset 4 + 32*3 = 100 ; pin the full 32-byte padded word
const RECV_OFFSET = 4 + 32 * 3;
const word = (d: Hex, off: number) => ("0x" + d.slice(2 + off * 2, 2 + (off + 32) * 2)) as Hex;
console.log(`selector ${selector} = ${sigName}; receiver word @${RECV_OFFSET} owner-quote=${word(qOwner.data, RECV_OFFSET)} attacker-quote=${word(qAtt.data, RECV_OFFSET)}`);
const recvOk = word(qOwner.data, RECV_OFFSET).toLowerCase() === pad(OWNER, { size: 32 }).toLowerCase() && word(qAtt.data, RECV_OFFSET).toLowerCase() === pad(ATTACKER, { size: 32 }).toLowerCase();
console.log("receiver-offset sanity (word@100 == recipient in both quotes):", recvOk);
const pinOwner = { startIndex: RECV_OFFSET, value: pad(OWNER, { size: 32 }) as Hex };

const ex = (q: { to: Address; data: Hex; value: bigint }) => ({ target: q.to, value: q.value, callData: q.data });
const dBase = await makeDelegation(caveatsFor("base")), dPin = await makeDelegation(caveatsFor("pin", pinOwner)), dPer = await makeDelegation(caveatsFor("period"));
console.log("delegation hashes:", hashDelegation(dBase), hashDelegation(dPin), hashDelegation(dPer));

// sanity: executing via redeem of a TOKEN-less control would be same path; run cases
await run("1", "In-limit swap 0.0005 ETH, recipient OWNER (base caveats)", "success", null, [[redeemCall(dBase, ex(qOwner))]], 0, (m) => m.some((x) => x.to === "OWNER" && x.amount > 0n) && !m.some((x) => x.to === "ATTACKER"));
await run("2", "Over per-tx cap: 0.0015 ETH", "revert", /ValueLteEnforcer/i, [[redeemCall(dBase, ex(qBig))]], 0);
await run("3", "Wrong target: plain 0.0005 ETH transfer to ATTACKER", "revert", /AllowedTargetsEnforcer/i, [[redeemCall(dBase, { target: ATTACKER, value: e5, callData: "0x" })]], 0);
await run("4a", "Redirected recipient (toAddress=ATTACKER), NO calldata pin", "success", null, [[redeemCall(dBase, ex(qAtt))]], 0, (m) => m.some((x) => x.to === "ATTACKER" && x.amount > 0n));
await run("4b", "Redirected recipient (toAddress=ATTACKER), WITH AllowedCalldata pin receiver=OWNER", "revert", /AllowedCalldataEnforcer/i, [[redeemCall(dPin, ex(qAtt))]], 0);
await run("4c", "Control: pin variant, legit recipient OWNER", "success", null, [[redeemCall(dPin, ex(qOwner))]], 0, (m) => m.some((x) => x.to === "OWNER" && x.amount > 0n));
await run("5", "Daily cap 0.0015: 2 x 0.001 ETH swaps, same block (this row = 2nd call)", "revert", /NativeTokenPeriodTransferEnforcer/i, [[redeemCall(dPer, ex(q1m)), redeemCall(dPer, ex(q1m))]], 1);
await run("5-first", "Daily cap: 1st 0.001 ETH swap (same sim as case 5)", "success", null, [[redeemCall(dPer, ex(q1m)), redeemCall(dPer, ex(q1m))]], 0, (m) => m.some((x) => x.to === "OWNER" && x.amount > 0n));
await run("6a", "No delegation: SESSION calls OWNER.execute(...) directly", "revert", null, [[{ from: SESSION, to: OWNER, gas: toHex(3_000_000), data: encodeFunctionData({ abi: delegatorAbi, functionName: "execute", args: [{ target: qOwner.to, value: qOwner.value, callData: qOwner.data }] }) }]], 0);
const dForged = await makeDelegation(caveatsFor("base"), strangerKey);
await run("6b", "Forged delegation (delegator=OWNER, signed by a stranger key)", "revert", null, [[redeemCall(dForged, ex(qOwner))]], 0);
const dUnsigned = { ...dBase, signature: "0x" as Hex };
await run("6c", "Unsigned delegation (empty signature)", "revert", null, [[redeemCall(dUnsigned, ex(qOwner))]], 0);
const dRev = await makeDelegation(caveatsFor("base"));
const disableCall = { from: OWNER, to: DM, gas: toHex(1_000_000), data: encodeFunctionData({ abi: redeemAbi, functionName: "disableDelegation", args: [{ delegate: dRev.delegate, delegator: dRev.delegator, authority: dRev.authority, caveats: dRev.caveats, salt: BigInt(dRev.salt), signature: dRev.signature }] }) };
await run("7", "Revocation: OWNER.disableDelegation then SESSION redeems (same block; this row = redeem)", "revert", /disabled|invalid-delegation/i, [[disableCall, redeemCall(dRev, ex(qOwner))]], 1);
await run("7-ctl", "Revocation control: same delegation WITHOUT disable succeeds", "success", null, [[redeemCall(dRev, ex(qOwner))]], 0);

// ---- report
const allPass = rows.every((r) => r.pass);
const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\n/g, " ");
const md = `# EIP-7702 + MetaMask Delegation Framework: no-funds simulation on Base

Generated by \`bun run sim.ts\` (${new Date().toISOString()}). Everything is \`eth_simulateV1\` state-override simulation on live Base state; nothing signed for a real wallet, nothing broadcast. All keys are fresh and in-memory.

- **SDK**: \`@metamask/smart-accounts-kit\` ${(pkg as any).version} (successor to \`@metamask/delegation-toolkit\`; SDK default environment v${PREFERRED_VERSION})
- **Code-override method**: ${codeMethod}
- **Designator probe** (OWNER code = 0xef0100||impl, call \`delegationManager()\` on OWNER):
\`\`\`
${designatorProbe.trim()}
\`\`\`
- OWNER=${OWNER} SESSION=${SESSION} ATTACKER=${ATTACKER} (fresh)
- Li.Fi selector in quotes: \`${selector}\` = \`${sigName}\`; receiver = 4th head word => calldata byte offset ${RECV_OFFSET} (4 selector + 3*32), pinned as the full 32-byte left-padded word. Offset sanity check against both quotes: ${recvOk}.
- Session key submits an ordinary tx \`from: SESSION, to: DelegationManager, data: redeemDelegations(...)\` (SingleDefault mode); no bundler/EntryPoint involved.
- Caveat variants: base = AllowedTargets[LiFi] + ValueLte 0.001 ETH; pin = base + AllowedCalldata(receiver==OWNER); period = base + NativeTokenPeriodTransfer 0.0015 ETH / 86400s.

## Results (${allPass ? "ALL EXPECTATIONS MET" : "SOME EXPECTATIONS FAILED"})

| Case | Description | Expected | Node | Block | Status | Revert reason (decoded) | USDC transfers to OWNER/ATTACKER | Pass |
|---|---|---|---|---|---|---|---|---|
${rows.map((r) => `| ${r.id} | ${esc(r.desc)} | ${esc(r.expect)} | ${r.node} | ${r.block} | ${r.status} | ${esc(r.reason)} | ${esc(r.usdc)} | ${r.pass ? "PASS" : "**FAIL**"} |`).join("\n")}

## Addresses verified with eth_getCode (Base, ${rpcUsed})

| Name | Address | Code bytes |
|---|---|---|
${verified.map((v) => `| ${v.name} | ${v.address} | ${v.codeBytes} |`).join("\n")}

Also cross-checked against the SDK's built-in v1.3.0 Base environment (DelegationManager and EIP7702StatelessDeleGatorImpl match) and the upstream Deployments.md v1.3.0 section.

## What this does NOT prove

- Not a mined transaction: simulation only (\`validation:false\`, no gas price, no nonce/sig check on the outer tx, no mempool/builder behaviour).
- A real EIP-7702 authorization (type-0x04 tx, authorization-list signature, chain-id/nonce rules) was not exercised; OWNER's delegation is injected by state override.
- ERC-20 input path (approve + swap from a token balance) is not covered; only native-ETH-in swaps.
- The AllowedCalldata pin is per Li.Fi selector (${selector}); other selectors/facets (Single vs Multiple, ERC20 variants, bridge facets) place the receiver elsewhere and would need their own pins or an AllowedMethods restriction. Without a pin, a session key can redirect output (case 4a).
- Li.Fi route/slippage/price protection beyond the quote's minAmountOut is not tested; MEV, DEX liquidity changes between simulation and inclusion are not modelled.
- ValueLte/period caveats bound native ETH sent per call/period only; they do not bound ERC-20 amounts or the number of calls (no LimitedCalls caveat used).
`;
await Bun.write(new URL("./RESULTS.md", import.meta.url).pathname, md);
if (fallbackUsed && !ALLOW_FALLBACK) {
  console.log("INVALID RESULT: the EIP-7702 designator probe failed on every RPC, so OWNER code was overridden with implementation bytecode. This did NOT test 7702 delegation. Re-run against an RPC that follows designators, or pass --allow-bytecode-fallback to accept a bytecode-only run.");
  process.exit(2);
}
console.log(allPass ? "ALL PASS" : "SOME FAILED");
process.exit(allPass ? 0 : 1);
