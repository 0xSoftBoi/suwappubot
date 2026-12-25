import { DCAPlans } from '../dca/DCAPlans'

export function DCAPanel() {
  return (
    <div className="mt-3" data-testid="dca-panel">
      <DCAPlans />
    </div>
  )
}
