// Cross-language check, step 1: dump a library-built redeem transaction and the Li.Fi
// transaction it wraps, so the Python validator (swap_engine._load_session_context)
// can be shown to decode exactly what api-ts emits. No chain calls except one Li.Fi quote.
import { generatePrivateKey, privateKeyToAccount, sign } from "viem/accounts";
import * as L from "../../../api-ts/src/lib/sessionDelegation";
import { serializeStoredDelegation } from "../../../api-ts/src/lib/agentSessionSetup";
const ownerKey = generatePrivateKey(), OWNER = privateKeyToAccount(ownerKey).address, SESSION = privateKeyToAccount(generatePrivateKey()).address;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amt = 500000000000000n, CHAIN = 8453;
const lifiRes = await fetch(`https://li.quest/v1/quote?fromChain=8453&toChain=8453&fromToken=0x0000000000000000000000000000000000000000&toToken=${USDC}&fromAmount=${amt}&fromAddress=${OWNER}&toAddress=${OWNER}&slippage=0.03`, { headers: { "user-agent": "sim/1" } });
if (!lifiRes.ok) throw new Error(`Li.Fi quote failed: HTTP ${lifiRes.status} ${await lifiRes.text()}`);
const q: any = await lifiRes.json();
const lifi = { to: q.transactionRequest.to, data: q.transactionRequest.data, value: BigInt(q.transactionRequest.value) };
const caveats = L.buildSwapCaveats({ chainId: CHAIN, owner: OWNER, perTxCapWei: 10n ** 15n, dailyCapWei: 2n * 10n ** 15n, periodStart: Math.floor(Date.now() / 1000) - 60, expiresAt: Math.floor(Date.now() / 1000) + 30 * 86400 });
const unsigned = L.buildDelegation({ chainId: CHAIN, owner: OWNER, session: SESSION, caveats, salt: 7n });
const sig = await sign({ hash: L.hashDelegationForSigning(unsigned, CHAIN), privateKey: ownerKey });
const signed = L.attachSignature(unsigned, { r: sig.r, s: sig.s, yParity: sig.yParity });
const tx = L.buildRedeemSwapTx({ chainId: CHAIN, signedDelegation: signed, lifiTx: lifi });
console.log(JSON.stringify({ owner: OWNER, session: SESSION, stored: serializeStoredDelegation(signed), redeem: { to: tx.to, data: tx.data, value: String(tx.value ?? 0n) }, lifi: { to: lifi.to, data: lifi.data, value: q.transactionRequest.value } }));
