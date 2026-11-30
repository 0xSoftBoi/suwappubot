/**
 * Session-key delegation library (MONEY-PATH, phase 1: pure functions, no I/O).
 *
 * Model: an agent EOA is upgraded in place with EIP-7702 to MetaMask's
 * EIP7702StatelessDeleGator. The owner signs an EIP-712 Delegation (with caveats) to a
 * SESSION key. The session key then sends an ordinary transaction to
 * `DelegationManager.redeemDelegations` (SingleDefault mode); the chain enforces the
 * caveats. Nothing in this file talks to a network or reads process.env.
 *
 * Uses viem only. Reference/cross-check: scripts/audit/delegation-sim (SDK v1.3.0).
 */
import {
  concat,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  getAddress,
  hashStruct,
  hashTypedData,
  isAddress,
  isAddressEqual,
  pad,
  parseAbi,
  serializeSignature,
  toFunctionSelector,
  toHex,
  type Address,
  type Hex,
} from "viem"
import { hashAuthorization } from "viem/utils"

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type SessionDelegationErrorCode =
  | "UNSUPPORTED_CHAIN"
  | "INVALID_ADDRESS"
  | "INVALID_CAP"
  | "INVALID_PERIOD_START"
  | "INVALID_SIGNATURE"
  | "TARGET_NOT_ALLOWED"
  | "SELECTOR_NOT_ALLOWED"
  | "RECEIVER_NOT_OWNER"
  | "CALLDATA_TOO_SHORT"
  | "VALUE_EXCEEDS_CAP"
  | "DELEGATION_MISMATCH"
  | "INVALID_EXPIRY"

/** Typed error thrown by every validator/pre-check in this module. */
export class SessionDelegationError extends Error {
  readonly _tag = "SessionDelegationError" as const
  constructor(
    readonly code: SessionDelegationErrorCode,
    message: string,
  ) {
    super(`[${code}] ${message}`)
    this.name = "SessionDelegationError"
  }
}

// ---------------------------------------------------------------------------
// Contracts (MetaMask Delegation Framework v1.3.0)
// ---------------------------------------------------------------------------

export interface DelegationContracts {
  readonly delegationManager: Address
  readonly eip7702StatelessDeleGator: Address
  readonly enforcers: {
    readonly allowedTargets: Address
    readonly allowedMethods: Address
    readonly allowedCalldata: Address
    readonly valueLte: Address
    readonly nativeTokenPeriodTransfer: Address
    /** ExactCalldataEnforcer: terms == the exact calldata allowed (empty terms => calldata must be empty). */
    readonly exactCalldata: Address
    /** TimestampEnforcer: terms = abi.encodePacked(uint128 afterThreshold, uint128 beforeThreshold); 0 = unbounded on that side. */
    readonly timestamp: Address
  }
  readonly lifiDiamond: Address
}

/**
 * Per-chain deployed addresses. Verified with eth_getCode on Base (see
 * scripts/audit/delegation-sim/RESULTS.md) and equal to the SDK v1.3.0 environment.
 * Only chains listed here are supported; there is NO default.
 */
export const DELEGATION_CONTRACTS: Readonly<Record<number, DelegationContracts>> = {
  8453: {
    delegationManager: "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3",
    eip7702StatelessDeleGator: "0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B",
    enforcers: {
      allowedTargets: "0x7F20f61b1f09b08D970938F6fa563634d65c4EeB",
      allowedMethods: "0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5",
      allowedCalldata: "0xc2b0d624c1c4319760C96503BA27C347F3260f55",
      valueLte: "0x92Bf12322527cAA612fd31a0e810472BBB106A8F",
      nativeTokenPeriodTransfer: "0x9BC0FAf4Aca5AE429F4c06aEEaC517520CB16BD9",
      exactCalldata: "0x99F2e9bF15ce5eC84685604836F71aB835DBBdED",
      timestamp: "0x1046bb45C8d673d4ea75321280DB34899413c069",
    },
    lifiDiamond: "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE",
  },
}

/** Resolve contracts for a chain or throw UNSUPPORTED_CHAIN. Never defaults. */
export function getDelegationContracts(chainId: number): DelegationContracts {
  const c = DELEGATION_CONTRACTS[chainId]
  if (!c) throw new SessionDelegationError("UNSUPPORTED_CHAIN", `no delegation contracts configured for chainId ${chainId}`)
  return c
}

/** bytes32 authority of a root delegation (type(uint256).max). */
export const ROOT_AUTHORITY: Hex = "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"

/** Seconds in the daily window used by the period caveat. */
export const DAY_SECONDS = 86400

/** A session may live at most this long (seconds). */
export const MAX_SESSION_LIFETIME_SECONDS = 90 * DAY_SECONDS

// ---------------------------------------------------------------------------
// Li.Fi selectors
// ---------------------------------------------------------------------------

const SWAP_DATA = "(address,address,address,address,uint256,bytes,bool)"

/** GenericSwapFacetV3 native-in signatures whose 4th head word is the receiver. */
export const LIFI_NATIVE_IN_SIGNATURES = [
  `swapTokensSingleV3NativeToERC20(bytes32,string,string,address,uint256,${SWAP_DATA})`,
  `swapTokensMultipleV3NativeToERC20(bytes32,string,string,address,uint256,${SWAP_DATA}[])`,
] as const

/**
 * Selectors allowed by AllowedMethods. Computed from signatures with viem.
 * (swapTokensMultipleV3NativeToERC20 = 0x736eac0b was observed in a live Li.Fi quote;
 * the Single variant's selector comes from the signature only.)
 */
export const LIFI_NATIVE_IN_SELECTORS: readonly Hex[] = LIFI_NATIVE_IN_SIGNATURES.map((s) => toFunctionSelector(s))

/**
 * Byte offset of the receiver word in calldata: 4 (selector) + 3 * 32 (bytes32, string, string
 * head words) => the 4th head word. The word is a left-padded address occupying bytes [100, 132).
 */
export const LIFI_RECEIVER_CALLDATA_OFFSET = 100

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Caveat {
  enforcer: Address
  terms: Hex
  /** Not part of the signed hash. SDK v1.3.0 writes 0x00; we match it byte-for-byte. */
  args: Hex
}

export interface Delegation {
  delegate: Address
  delegator: Address
  authority: Hex
  caveats: Caveat[]
  salt: bigint
  signature: Hex
}

export type UnsignedDelegation = Omit<Delegation, "signature"> & { signature: "0x" }

export interface TxRequest {
  to: Address
  data: Hex
  value: bigint
}

const CAVEAT_ARGS: Hex = "0x00"

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function requireChecksummed(label: string, a: string): Address {
  if (!isAddress(a, { strict: false })) throw new SessionDelegationError("INVALID_ADDRESS", `${label} is not an address: ${a}`)
  if (getAddress(a) !== a) throw new SessionDelegationError("INVALID_ADDRESS", `${label} must be EIP-55 checksummed: ${a}`)
  return a as Address
}

function requirePositive(label: string, v: bigint) {
  if (typeof v !== "bigint" || v <= 0n) throw new SessionDelegationError("INVALID_CAP", `${label} must be a bigint > 0`)
}

function requireUint256(label: string, v: bigint) {
  if (v >= 1n << 256n) throw new SessionDelegationError("INVALID_CAP", `${label} exceeds uint256`)
}

function requirePeriodStart(v: number) {
  if (!Number.isSafeInteger(v) || v < 0 || v >= 2 ** 32) throw new SessionDelegationError("INVALID_PERIOD_START", `periodStart must be unix seconds (uint32): ${v}`)
}

/** expiresAt (unix seconds) must be an integer in the future and at most 90 days ahead. */
function requireExpiry(expiresAt: number, nowSec?: number) {
  const now = nowSec ?? Math.floor(Date.now() / 1000)
  if (!Number.isSafeInteger(expiresAt)) throw new SessionDelegationError("INVALID_EXPIRY", "expiresAt must be an integer (unix seconds)")
  if (expiresAt <= now) throw new SessionDelegationError("INVALID_EXPIRY", "expiresAt must be in the future")
  if (expiresAt > now + MAX_SESSION_LIFETIME_SECONDS) throw new SessionDelegationError("INVALID_EXPIRY", "expiresAt must be at most 90 days ahead")
}

const u256 = (v: bigint): Hex => pad(toHex(v), { size: 32 })

// Caveat term encoders (mirror the enforcers' terms layouts).
const allowedTargetsTerms = (targets: Address[]): Hex => concat(targets)
const allowedMethodsTerms = (selectors: readonly Hex[]): Hex => concat(selectors)
const allowedCalldataTerms = (startIndex: number, value: Hex): Hex => concat([u256(BigInt(startIndex)), value])
const valueLteTerms = (max: bigint): Hex => u256(max)
/** afterThreshold = 0 (no lower bound); beforeThreshold = expiresAt. Mirrors the SDK's createTimestampTerms. */
const timestampTerms = (expiresAt: number): Hex => encodePacked(["uint128", "uint128"], [0n, BigInt(expiresAt)])
const periodTerms = (amount: bigint, duration: number, start: number): Hex => concat([u256(amount), u256(BigInt(duration)), u256(BigInt(start))])

// ---------------------------------------------------------------------------
// Caveat builders
// ---------------------------------------------------------------------------

export interface BuildSwapCaveatsArgs {
  chainId: number
  owner: Address
  perTxCapWei: bigint
  dailyCapWei: bigint
  /** Unix seconds when the first daily window starts (windows repeat every 86400s). */
  periodStart: number
  /** Unix seconds after which the chain refuses every redeem (TimestampEnforcer). Future, <= 90 days ahead. */
  expiresAt: number
  /** Test seam for "now" (unix seconds). */
  nowSec?: number
}

/**
 * Ordered caveats for the swap delegation. The chain enforces, per redeem:
 *  1. AllowedTargets: the call target is exactly the Li.Fi diamond.
 *  2. AllowedMethods: the selector is one of the native-in GenericSwapFacetV3 selectors.
 *  3. AllowedCalldata: calldata bytes [100,132) == left-padded OWNER (swap receiver is the owner).
 *  4. ValueLte: msg value of the inner call <= perTxCapWei.
 *  5. NativeTokenPeriodTransfer: cumulative native value per 86400s window <= dailyCapWei.
 *  6. Timestamp: block.timestamp must be before expiresAt.
 * NOT enforced: ERC-20 amounts, other Li.Fi selectors/facets (blocked by 2), other chains,
 * Solana, slippage/minAmountOut, number of calls.
 */
export function buildSwapCaveats(a: BuildSwapCaveatsArgs): Caveat[] {
  const c = getDelegationContracts(a.chainId)
  const owner = requireChecksummed("owner", a.owner)
  requirePositive("perTxCapWei", a.perTxCapWei)
  requirePositive("dailyCapWei", a.dailyCapWei)
  requireUint256("dailyCapWei", a.dailyCapWei)
  if (a.perTxCapWei > a.dailyCapWei) throw new SessionDelegationError("INVALID_CAP", "perTxCapWei must be <= dailyCapWei")
  requirePeriodStart(a.periodStart)
  requireExpiry(a.expiresAt, a.nowSec)
  return [
    { enforcer: c.enforcers.allowedTargets, terms: allowedTargetsTerms([c.lifiDiamond]), args: CAVEAT_ARGS },
    { enforcer: c.enforcers.allowedMethods, terms: allowedMethodsTerms(LIFI_NATIVE_IN_SELECTORS), args: CAVEAT_ARGS },
    { enforcer: c.enforcers.allowedCalldata, terms: allowedCalldataTerms(LIFI_RECEIVER_CALLDATA_OFFSET, pad(owner, { size: 32 })), args: CAVEAT_ARGS },
    { enforcer: c.enforcers.valueLte, terms: valueLteTerms(a.perTxCapWei), args: CAVEAT_ARGS },
    { enforcer: c.enforcers.nativeTokenPeriodTransfer, terms: periodTerms(a.dailyCapWei, DAY_SECONDS, a.periodStart), args: CAVEAT_ARGS },
    { enforcer: c.enforcers.timestamp, terms: timestampTerms(a.expiresAt), args: CAVEAT_ARGS },
  ]
}

export interface BuildGasTopUpCaveatsArgs {
  chainId: number
  session: Address
  perTopUpWei: bigint
  dailyTopUpWei: bigint
  periodStart: number
  expiresAt: number
  nowSec?: number
}

/**
 * Caveats for a SECOND, separate delegation letting the session key pull a small amount of
 * native ETH from the owner to the session address only. The chain enforces:
 *  1. AllowedTargets: target == session address.
 *  2. ExactCalldata (terms = 0x): calldata must be EMPTY (plain value transfer; the session
 *     address cannot be made to run a function with the owner's ETH). ExactCalldataEnforcer
 *     exists in v1.3.0 and is deployed on Base at the address in DELEGATION_CONTRACTS
 *     (eth_getCode verified in lib-check.ts); this is NOT omitted.
 *  3. ValueLte: value per top-up <= perTopUpWei.
 *  4. NativeTokenPeriodTransfer: cumulative value per 86400s window <= dailyTopUpWei.
 *  5. Timestamp: block.timestamp must be before expiresAt.
 * NOT enforced: how often the top-up is requested within the daily cap.
 */
export function buildGasTopUpCaveats(a: BuildGasTopUpCaveatsArgs): Caveat[] {
  const c = getDelegationContracts(a.chainId)
  const session = requireChecksummed("session", a.session)
  requirePositive("perTopUpWei", a.perTopUpWei)
  requirePositive("dailyTopUpWei", a.dailyTopUpWei)
  requireUint256("dailyTopUpWei", a.dailyTopUpWei)
  if (a.perTopUpWei > a.dailyTopUpWei) throw new SessionDelegationError("INVALID_CAP", "perTopUpWei must be <= dailyTopUpWei")
  requirePeriodStart(a.periodStart)
  requireExpiry(a.expiresAt, a.nowSec)
  return [
    { enforcer: c.enforcers.allowedTargets, terms: allowedTargetsTerms([session]), args: CAVEAT_ARGS },
    { enforcer: c.enforcers.exactCalldata, terms: "0x", args: CAVEAT_ARGS },
    { enforcer: c.enforcers.valueLte, terms: valueLteTerms(a.perTopUpWei), args: CAVEAT_ARGS },
    { enforcer: c.enforcers.nativeTokenPeriodTransfer, terms: periodTerms(a.dailyTopUpWei, DAY_SECONDS, a.periodStart), args: CAVEAT_ARGS },
    { enforcer: c.enforcers.timestamp, terms: timestampTerms(a.expiresAt), args: CAVEAT_ARGS },
  ]
}

/**
 * Expiry (unix seconds) of a delegation, decoded from its TimestampEnforcer caveat (beforeThreshold).
 * Returns null when there is no timestamp caveat, the terms are malformed, or beforeThreshold is 0
 * (unbounded). Pure; safe on stored/parsed delegations.
 */
export function delegationExpiry(delegation: { caveats?: ReadonlyArray<{ enforcer: string; terms: string }> } | null | undefined): number | null {
  if (!delegation || !Array.isArray(delegation.caveats)) return null
  const stamp = Object.values(DELEGATION_CONTRACTS).map((c) => c.enforcers.timestamp.toLowerCase())
  const cav = delegation.caveats.find((x) => typeof x?.enforcer === "string" && stamp.includes(x.enforcer.toLowerCase()))
  if (!cav || typeof cav.terms !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(cav.terms)) return null
  const before = BigInt("0x" + cav.terms.slice(2 + 32))
  if (before === 0n || before > BigInt(Number.MAX_SAFE_INTEGER)) return null
  return Number(before)
}

// ---------------------------------------------------------------------------
// Delegation struct, EIP-712, signing
// ---------------------------------------------------------------------------

export interface BuildDelegationArgs {
  chainId: number
  owner: Address
  session: Address
  caveats: Caveat[]
  salt: bigint
}

/** Unsigned root delegation owner -> session (authority = ROOT_AUTHORITY). Chain checks the owner's signature at redeem. */
export function buildDelegation(a: BuildDelegationArgs): UnsignedDelegation {
  getDelegationContracts(a.chainId)
  if (a.salt < 0n) throw new SessionDelegationError("INVALID_CAP", "salt must be >= 0")
  requireUint256("salt", a.salt)
  return {
    delegate: requireChecksummed("session", a.session),
    delegator: requireChecksummed("owner", a.owner),
    authority: ROOT_AUTHORITY,
    caveats: a.caveats,
    salt: a.salt,
    signature: "0x",
  }
}

/**
 * EIP-712 typed data. Domain {name:"DelegationManager", version:"1", chainId, verifyingContract}
 * read from DelegationManager.eip712Domain() via eth_call on Base 8453 (fields=0x0f, name
 * "DelegationManager", version "1", chainId 8453, verifyingContract 0xdb9B...7dB3, no salt/extensions).
 * The caveat `args` are intentionally not part of the signed struct (chain hashes enforcer+terms only).
 */
export function delegationTypedData(d: Pick<Delegation, "delegate" | "delegator" | "authority" | "caveats" | "salt">, chainId: number) {
  const c = getDelegationContracts(chainId)
  return {
    domain: { name: "DelegationManager", version: "1", chainId, verifyingContract: c.delegationManager },
    types: {
      Caveat: [
        { name: "enforcer", type: "address" },
        { name: "terms", type: "bytes" },
      ],
      Delegation: [
        { name: "delegate", type: "address" },
        { name: "delegator", type: "address" },
        { name: "authority", type: "bytes32" },
        { name: "caveats", type: "Caveat[]" },
        { name: "salt", type: "uint256" },
      ],
    },
    primaryType: "Delegation" as const,
    message: {
      delegate: d.delegate,
      delegator: d.delegator,
      authority: d.authority,
      caveats: d.caveats.map((x) => ({ enforcer: x.enforcer, terms: x.terms })),
      salt: d.salt,
    },
  }
}

/**
 * 32-byte EIP-712 digest (0x1901 || domainSeparator || structHash, keccak'd) the OWNER key must
 * sign RAW (e.g. Turnkey signRawPayload with no additional hashing and no EIP-191 prefix).
 */
export function hashDelegationForSigning(d: Parameters<typeof delegationTypedData>[0], chainId: number): Hex {
  return hashTypedData(delegationTypedData(d, chainId))
}

/** DelegationManager's delegation hash (EIP-712 struct hash, signature excluded) = key of disabledDelegations(). */
export function delegationHash(d: Pick<Delegation, "delegate" | "delegator" | "authority" | "caveats" | "salt">, chainId: number): Hex {
  const t = delegationTypedData(d, chainId)
  return hashStruct({ data: t.message, primaryType: "Delegation", types: t.types })
}

export interface RawSignature {
  r: Hex
  s: Hex
  /** 27/28 or 0/1 */
  v?: number | bigint
  yParity?: number
}

/** Attach an r/s/v(or yParity) signature -> signed delegation (65 bytes r||s||v, v in {27,28}). */
export function attachSignature(d: UnsignedDelegation | Delegation, sig: RawSignature): Delegation {
  const raw = sig.yParity ?? (sig.v !== undefined ? Number(sig.v) : undefined)
  if (raw === undefined) throw new SessionDelegationError("INVALID_SIGNATURE", "need v or yParity")
  const yParity = raw === 27 || raw === 28 ? raw - 27 : raw
  if (yParity !== 0 && yParity !== 1) throw new SessionDelegationError("INVALID_SIGNATURE", `bad v/yParity: ${raw}`)
  if (!/^0x[0-9a-fA-F]{64}$/.test(sig.r) || !/^0x[0-9a-fA-F]{64}$/.test(sig.s)) throw new SessionDelegationError("INVALID_SIGNATURE", "r and s must be 32-byte hex")
  return { ...d, signature: serializeSignature({ r: sig.r, s: sig.s, yParity }) }
}

// ---------------------------------------------------------------------------
// Redeem transactions (sent FROM the session key)
// ---------------------------------------------------------------------------

const delegationTuple = {
  type: "tuple[]",
  components: [
    { name: "delegate", type: "address" },
    { name: "delegator", type: "address" },
    { name: "authority", type: "bytes32" },
    {
      name: "caveats",
      type: "tuple[]",
      components: [
        { name: "enforcer", type: "address" },
        { name: "terms", type: "bytes" },
        { name: "args", type: "bytes" },
      ],
    },
    { name: "salt", type: "uint256" },
    { name: "signature", type: "bytes" },
  ],
} as const

const managerAbi = parseAbi([
  "function redeemDelegations(bytes[] _permissionContexts, bytes32[] _modes, bytes[] _executionCallDatas)",
  "function disableDelegation((address delegate,address delegator,bytes32 authority,(address enforcer,bytes terms,bytes args)[] caveats,uint256 salt,bytes signature) _delegation)",
])

/** ExecutionMode.SingleDefault = bytes32(0). */
export const MODE_SINGLE_DEFAULT: Hex = pad("0x", { size: 32 })

/**
 * Low-level redeem encoder with NO local pre-checks. Exposed only so the audit harness can prove
 * the chain itself rejects calls the local checks would refuse. Production code must use
 * buildRedeemSwapTx / buildRedeemGasTopUpTx.
 */
export function encodeRedeemUnchecked(chainId: number, d: Delegation, exec: TxRequest): TxRequest {
  const c = getDelegationContracts(chainId)
  if (d.signature === "0x") throw new SessionDelegationError("INVALID_SIGNATURE", "delegation is unsigned")
  const permissionContext = encodeAbiParameters([delegationTuple], [[d]])
  const executionCalldata = encodePacked(["address", "uint256", "bytes"], [exec.to, exec.value, exec.data])
  const data = encodeFunctionData({
    abi: managerAbi,
    functionName: "redeemDelegations",
    args: [[permissionContext], [MODE_SINGLE_DEFAULT], [executionCalldata]],
  })
  return { to: c.delegationManager, data, value: 0n }
}

/** Local mirror of what the chain checks for the swap delegation. Throws a typed error on violation. */
export function assertSwapCallAllowed(chainId: number, owner: Address, lifiTx: TxRequest, perTxCapWei?: bigint): void {
  const c = getDelegationContracts(chainId)
  if (!isAddressEqual(lifiTx.to, c.lifiDiamond)) throw new SessionDelegationError("TARGET_NOT_ALLOWED", `target ${lifiTx.to} is not the Li.Fi diamond`)
  const selector = lifiTx.data.slice(0, 10).toLowerCase() as Hex
  if (!LIFI_NATIVE_IN_SELECTORS.some((s) => s.toLowerCase() === selector)) throw new SessionDelegationError("SELECTOR_NOT_ALLOWED", `selector ${selector} not in allowlist`)
  const end = LIFI_RECEIVER_CALLDATA_OFFSET + 32
  if ((lifiTx.data.length - 2) / 2 < end) throw new SessionDelegationError("CALLDATA_TOO_SHORT", "calldata shorter than receiver word")
  const word = ("0x" + lifiTx.data.slice(2 + LIFI_RECEIVER_CALLDATA_OFFSET * 2, 2 + end * 2)).toLowerCase()
  if (word !== pad(owner, { size: 32 }).toLowerCase()) throw new SessionDelegationError("RECEIVER_NOT_OWNER", `receiver word ${word} is not the owner`)
  if (perTxCapWei !== undefined && lifiTx.value > perTxCapWei) throw new SessionDelegationError("VALUE_EXCEEDS_CAP", `value ${lifiTx.value} > per-tx cap ${perTxCapWei}`)
}

/**
 * Tx (from the session key) redeeming the swap delegation for a Li.Fi call. Refuses locally
 * (typed error) if to != diamond, selector not allowlisted, or receiver word != delegator, so we
 * never broadcast a tx we know reverts. The chain re-checks all of it plus the value/daily caps
 * and the owner's signature.
 */
export function buildRedeemSwapTx(a: { chainId: number; signedDelegation: Delegation; lifiTx: TxRequest }): TxRequest {
  assertSwapCallAllowed(a.chainId, a.signedDelegation.delegator, a.lifiTx)
  return encodeRedeemUnchecked(a.chainId, a.signedDelegation, a.lifiTx)
}

/**
 * Tx (from the session key) redeeming the gas top-up delegation: moves `amountWei` of the owner's
 * native ETH to the session address (empty calldata). Local pre-check: target must be the
 * delegate (session) and amount > 0. Chain enforces per-top-up and daily caps.
 */
export function buildRedeemGasTopUpTx(a: { chainId: number; signedDelegation: Delegation; amountWei: bigint }): TxRequest {
  requirePositive("amountWei", a.amountWei)
  return encodeRedeemUnchecked(a.chainId, a.signedDelegation, { to: a.signedDelegation.delegate, data: "0x", value: a.amountWei })
}

// ---------------------------------------------------------------------------
// EIP-7702 setup helpers
// ---------------------------------------------------------------------------

/**
 * Digest the OWNER (authority) signs to authorise delegation to the EIP7702StatelessDeleGator:
 * keccak256(0x05 || rlp([chainId, address, nonce])). Implemented with viem's `hashAuthorization`
 * (present in the installed viem 2.55.10).
 *
 * Setup transaction (NOT built here): a type-4 tx with authorizationList [{chainId, address:
 * delegator, nonce, r,s,yParity}]. If SOMEONE ELSE sends the tx, the authority signs with nonce =
 * its current account nonce; if the authority sends the tx ITSELF, the sender nonce is incremented
 * before the authorization is processed, so it must sign nonce+1.
 */
export function authorizationDigest(a: { chainId: number; delegator: Address; nonce: number }): Hex {
  return hashAuthorization({ chainId: a.chainId, address: a.delegator, nonce: a.nonce })
}

/**
 * Calldata for DelegationManager.disableDelegation(delegation). Must be executed BY THE OWNER
 * account (the delegator); target = DelegationManager (see getDelegationContracts(chainId)).
 */
export function buildDisableDelegationCall(chainId: number, signedDelegation: Delegation): TxRequest {
  const c = getDelegationContracts(chainId)
  return { to: c.delegationManager, data: encodeFunctionData({ abi: managerAbi, functionName: "disableDelegation", args: [signedDelegation] }), value: 0n }
}

// ---------------------------------------------------------------------------
// Policy description
// ---------------------------------------------------------------------------

export interface PolicyDescription {
  chainId: number
  enforcedOnChain: string[]
  notEnforced: string[]
  limits: { perTxCapWei: string; dailyCapWei: string; windowSeconds: number; periodStart: number; expiresAt: number }
  contracts: { delegationManager: Address; lifiDiamond: Address }
}

/** Plain summary of what the swap delegation does and does not guarantee, for API responses. */
export function describePolicy(a: Omit<BuildSwapCaveatsArgs, "nowSec">): PolicyDescription {
  const c = getDelegationContracts(a.chainId)
  return {
    chainId: a.chainId,
    enforcedOnChain: [
      `Session key can only call the Li.Fi diamond ${c.lifiDiamond}`,
      `Only native-in swap selectors: ${LIFI_NATIVE_IN_SELECTORS.join(", ")}`,
      `Swap output receiver must be the owner ${a.owner} (calldata bytes [100,132) pinned)`,
      `Native value per transaction <= ${a.perTxCapWei} wei`,
      `Native value per ${DAY_SECONDS}s window <= ${a.dailyCapWei} wei (window starts ${a.periodStart})`,
      `Every delegation stops working on-chain at expiry (${new Date(a.expiresAt * 1000).toISOString()}); expiry cannot be extended, only replaced by a new session`,
      "Owner can revoke at any time with DelegationManager.disableDelegation",
    ],
    notEnforced: [
      "ERC-20 input amounts (only native-in selectors are allowed, ERC-20 swap paths are blocked rather than capped)",
      "Any other Li.Fi selector or facet (blocked by the method allowlist, not size-capped)",
      "Any other chain (delegation is chain-specific; no authority elsewhere)",
      "Solana (no delegation on Solana)",
      "Slippage / minimum output / route quality",
      "Number of calls within the daily cap",
      "Minimum output: a holder of the session key can lose up to the daily cap per day through bad swaps until expiry",
      "Protection against a stolen agent API key or the platform custody signer (both can still create/revoke sessions or sign for the wallet)",
    ],
    limits: { perTxCapWei: a.perTxCapWei.toString(), dailyCapWei: a.dailyCapWei.toString(), windowSeconds: DAY_SECONDS, periodStart: a.periodStart, expiresAt: a.expiresAt },
    contracts: { delegationManager: c.delegationManager, lifiDiamond: c.lifiDiamond },
  }
}

// ---------------------------------------------------------------------------
// Owner self-execute encoders (EIP-7702 account: owner -> owner `execute`)
// ---------------------------------------------------------------------------

const deleGatorExecuteAbi = parseAbi(["function execute(bytes32 mode, bytes executionCalldata)"])

/** ExecutionMode.BatchDefault = 0x01 followed by 31 zero bytes (callType 0x01, execType 0x00). */
export const MODE_BATCH_DEFAULT: Hex = "0x0100000000000000000000000000000000000000000000000000000000000000"

/**
 * Calldata for `DeleGator.execute(mode, executionCalldata)` sent by the OWNER to ITSELF.
 * One execution => single default mode with packed (target, value, data) exactly like the redeem
 * encoder; several => batch default mode with abi.encode(Execution[]).
 */
export function encodeOwnerSelfExecute(execs: TxRequest[]): Hex {
  if (execs.length === 0) throw new SessionDelegationError("INVALID_CAP", "no executions")
  if (execs.length === 1) {
    const e = execs[0]!
    return encodeFunctionData({
      abi: deleGatorExecuteAbi,
      functionName: "execute",
      args: [MODE_SINGLE_DEFAULT, encodePacked(["address", "uint256", "bytes"], [e.to, e.value, e.data])],
    })
  }
  const executionCalldata = encodeAbiParameters(
    [{ type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "callData", type: "bytes" }] }],
    [execs.map((e) => ({ target: e.to, value: e.value, callData: e.data }))],
  )
  return encodeFunctionData({ abi: deleGatorExecuteAbi, functionName: "execute", args: [MODE_BATCH_DEFAULT, executionCalldata] })
}
