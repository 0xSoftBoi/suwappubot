/**
 * Pure builders for the one-time agent session-key setup (MONEY-PATH). No I/O, no Turnkey, no RPC:
 * the route supplies signatures and chain data, scripts/audit/delegation-sim/setup-check.ts reuses
 * these exact functions with local keys. All delegation/caveat/digest/redeem encoding is the
 * verified library lib/sessionDelegation.ts.
 */
import { keccak256, serializeTransaction, type Address, type Hex, type TransactionSerializableEIP7702, type TransactionSerializableEIP1559 } from "viem"
import {
  attachSignature,
  authorizationDigest,
  buildDelegation,
  buildDisableDelegationCall,
  buildGasTopUpCaveats,
  buildSwapCaveats,
  encodeOwnerSelfExecute,
  getDelegationContracts,
  hashDelegationForSigning,
  type Delegation,
  type RawSignature,
  type UnsignedDelegation,
} from "./sessionDelegation"

export interface SessionPlanArgs {
  chainId: number
  owner: Address
  session: Address
  perTxCapWei: bigint
  dailyCapWei: bigint
  periodStart: number
  /** Unix seconds: both delegations stop working on-chain after this (TimestampEnforcer). */
  expiresAt: number
  nowSec?: number
  gasSeedWei: bigint
  swapSalt: bigint
  gasSalt: bigint
}

export interface SessionPlan {
  swap: UnsignedDelegation
  gas: UnsignedDelegation
  swapDigest: Hex
  gasDigest: Hex
}

/** Unsigned swap + gas top-up delegations and the digests the owner must sign. Gas: per top-up = seed, daily = 4x seed. */
export function buildSessionPlan(a: SessionPlanArgs): SessionPlan {
  const swap = buildDelegation({
    chainId: a.chainId,
    owner: a.owner,
    session: a.session,
    salt: a.swapSalt,
    caveats: buildSwapCaveats({ chainId: a.chainId, owner: a.owner, perTxCapWei: a.perTxCapWei, dailyCapWei: a.dailyCapWei, periodStart: a.periodStart, expiresAt: a.expiresAt, nowSec: a.nowSec }),
  })
  const gas = buildDelegation({
    chainId: a.chainId,
    owner: a.owner,
    session: a.session,
    salt: a.gasSalt,
    caveats: buildGasTopUpCaveats({ chainId: a.chainId, session: a.session, perTopUpWei: a.gasSeedWei, dailyTopUpWei: a.gasSeedWei * 4n, periodStart: a.periodStart, expiresAt: a.expiresAt, nowSec: a.nowSec }),
  })
  return { swap, gas, swapDigest: hashDelegationForSigning(swap, a.chainId), gasDigest: hashDelegationForSigning(gas, a.chainId) }
}

export { attachSignature }

/** JSON (text column) form of a signed delegation: salt as decimal string. Parse with parseStoredDelegation. */
export function serializeStoredDelegation(d: Delegation): string {
  return JSON.stringify({ ...d, salt: d.salt.toString() })
}

export function parseStoredDelegation(text: string): Delegation {
  const j = JSON.parse(text)
  return { ...j, salt: BigInt(j.salt) } as Delegation
}

export interface SetupTxArgs {
  chainId: number
  owner: Address
  session: Address
  gasSeedWei: bigint
  /** Owner's pending tx nonce N. The authorization is signed with N + 1 (authority is also the sender). */
  txNonce: number
  gas: bigint
  maxFeePerGas: bigint
  maxPriorityFeePerGas: bigint
}

export function setupAuthorizationNonce(txNonce: number): number {
  return txNonce + 1
}

export function setupDelegatorImpl(chainId: number): Address {
  return getDelegationContracts(chainId).eip7702StatelessDeleGator
}

export function setupAuthorizationDigest(chainId: number, txNonce: number): Hex {
  return authorizationDigest({ chainId, delegator: setupDelegatorImpl(chainId), nonce: setupAuthorizationNonce(txNonce) })
}

/** owner -> owner `execute(single)` = native transfer of the gas seed to the session address. */
export function setupCalldata(session: Address, gasSeedWei: bigint): Hex {
  return encodeOwnerSelfExecute([{ to: session, value: gasSeedWei, data: "0x" }])
}

export function buildSetupTx(a: SetupTxArgs, authSig: { r: Hex; s: Hex; yParity: number }): TransactionSerializableEIP7702 {
  return {
    type: "eip7702",
    chainId: a.chainId,
    nonce: a.txNonce,
    to: a.owner,
    value: 0n,
    data: setupCalldata(a.session, a.gasSeedWei),
    gas: a.gas,
    maxFeePerGas: a.maxFeePerGas,
    maxPriorityFeePerGas: a.maxPriorityFeePerGas,
    authorizationList: [{ chainId: a.chainId, address: setupDelegatorImpl(a.chainId), nonce: setupAuthorizationNonce(a.txNonce), r: authSig.r, s: authSig.s, yParity: authSig.yParity }],
  }
}

/** keccak256 of the unsigned serialized tx = the digest to sign. */
export function txDigest(tx: TransactionSerializableEIP7702 | TransactionSerializableEIP1559): Hex {
  return keccak256(serializeTransaction(tx))
}

/** Transaction hash of a signed serialized tx (keccak256 of the raw bytes), computable BEFORE broadcast. */
export function localTxHash(serialized: Hex): Hex {
  return keccak256(serialized)
}

/** Normalise a Turnkey/raw signature to {r,s,yParity}. */
export function toRsy(sig: RawSignature): { r: Hex; s: Hex; yParity: number } {
  const raw = sig.yParity ?? (sig.v !== undefined ? Number(sig.v) : -1)
  const yParity = raw === 27 || raw === 28 ? raw - 27 : raw
  if (yParity !== 0 && yParity !== 1) throw new Error(`bad v/yParity: ${raw}`)
  return { r: sig.r, s: sig.s, yParity }
}

/** Owner type-2 tx to itself: batch of disableDelegation(swap), disableDelegation(gas). */
export function buildRevokeTx(a: { chainId: number; owner: Address; nonce: number; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; swap: Delegation; gasDelegation: Delegation | null }): TransactionSerializableEIP1559 {
  const calls = [buildDisableDelegationCall(a.chainId, a.swap), ...(a.gasDelegation ? [buildDisableDelegationCall(a.chainId, a.gasDelegation)] : [])]
  return {
    type: "eip1559",
    chainId: a.chainId,
    nonce: a.nonce,
    to: a.owner,
    value: 0n,
    data: encodeOwnerSelfExecute(calls),
    gas: a.gas,
    maxFeePerGas: a.maxFeePerGas,
    maxPriorityFeePerGas: a.maxPriorityFeePerGas,
  }
}
