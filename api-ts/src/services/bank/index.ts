/**
 * Bank service registry. A new module adds ONE import + ONE line in BankLayer.
 */
import { Layer } from 'effect'
import { BankPrivacyServiceLive } from './BankPrivacyService'
import { BankPaymentsChainServiceLive } from './BankPaymentsChainService'
import { BankPaymentNetworkServiceLive } from './BankPaymentNetworkService'
import { BankStablecoinServiceLive } from './BankStablecoinService'
import { BankPartnerServiceLive } from './BankPartnerService'
import { BankAgentPayServiceLive } from './BankAgentPayService'
import { BankCardServiceLive } from './BankCardService'
import { BankFxServiceLive } from './BankFxService'
import { BankRampServiceLive } from './BankRampService'
import { BankRemittanceServiceLive } from './BankRemittanceService'
import { BankEarnServiceLive } from './BankEarnService'
import { BankCreditServiceLive } from './BankCreditService'
import { BankOrgServiceLive } from './BankOrgService'
import { BankApprovalServiceLive } from './BankApprovalService'
import { BankTreasuryServiceLive } from './BankTreasuryService'
import { BankBooksServiceLive } from './BankBooksService'
import { BankPayablesServiceLive } from './BankPayablesService'
import { BankPaymentsServiceLive } from './BankPaymentsService'
import { BankEscrowServiceLive } from './BankEscrowService'
import { BankStreamServiceLive } from './BankStreamService'
import { BankPayrollServiceLive } from './BankPayrollService'
import { BankPayoutPoolServiceLive } from './BankPayoutPoolService'
import { BankLedgerServiceLive } from './BankLedgerService'
import { BankTransferServiceLive } from './BankTransferService'
import { BankOverviewServiceLive } from './BankOverviewService'
import { BankFeedServiceLive } from './BankFeedService'

export const BankLayer = Layer.mergeAll(
	BankLedgerServiceLive,
	BankPaymentsServiceLive,
	BankEscrowServiceLive,
	BankStreamServiceLive,
	BankPayrollServiceLive,
	BankPayoutPoolServiceLive,
	BankTransferServiceLive,
	BankFxServiceLive,
	BankRampServiceLive,
	BankRemittanceServiceLive,
	BankCardServiceLive,
	BankEarnServiceLive,
	BankCreditServiceLive,
	BankOrgServiceLive,
	BankApprovalServiceLive,
	BankTreasuryServiceLive,
	BankBooksServiceLive,
	BankPayablesServiceLive,
	BankAgentPayServiceLive,
	BankPartnerServiceLive,
	BankStablecoinServiceLive,
	BankPaymentNetworkServiceLive,
	BankPaymentsChainServiceLive,
	BankPrivacyServiceLive,
	BankOverviewServiceLive,
	BankFeedServiceLive,
	// <module services register here, one line each>
)

export * from './assets'
export { BankError, bankErr, type BankErrorCode } from './errors'
export { type BankOwner, bankDb, newId } from './db'
export { BankLedgerService } from './BankLedgerService'
export { BankTransferService, type BankDeps } from './BankTransferService'
export { BankFxService } from './BankFxService'
