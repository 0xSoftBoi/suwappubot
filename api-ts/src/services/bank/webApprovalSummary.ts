import type { DbClient } from '../../db'
import { type ApprovalSummary, maskIp, parseUa } from './approvalSummary'
import { type Approvable, type Owner, type SessionCtx, type Refusal, isRefusal } from './webApprovable'

/** Builds the stored summary: the route's reviewed builder output + the requester fingerprint. */
export async function buildSummaryFor(db: DbClient, entry: Approvable, owner: Owner, parsed: unknown, req: { ip: string | null; ua: string | null }, sess?: SessionCtx): Promise<ApprovalSummary | Refusal> {
	const b = await entry.build(db, owner, parsed, sess)
	if (isRefusal(b)) return b
	return { ...b, requestedFrom: { ua: parseUa(req.ua), ipMasked: maskIp(req.ip), at: new Date().toISOString() } }
}
