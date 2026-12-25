import { DCAPlans } from './DCAPlans'

export function DCAManager() {
  return (
    <section aria-label="DCA Orders" className="p-4 flex flex-col gap-3 h-full min-w-0 overflow-y-auto">
      <h3 className="text-sm font-semibold text-terminal-text">DCA Orders</h3>
      <DCAPlans />
    </section>
  )
}
