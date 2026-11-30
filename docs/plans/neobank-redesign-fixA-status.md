# fixA status (group A punch list)
Legend: already-done (found in code from the interrupted run) / done (this run) / skipped(why)

- Payroll.tsx tsc error (executedAt on PayrollRun): done (cast row to PayrollRunExt)
- 1 Activity counterparty titles (describeTransfer): already-done
- 2/4 Home hero sub-line (earned in green, honest excluded/other-currency note): already-done
- 6/5 Needs-you amount anchor + overdue copy ("Due 26 Nov · N days late"): already-done
- F2/6 Payroll "Needs approval" pill: already-done
- 8 Agents titled by hosts, meta "From account": already-done
- 9 Business holdings via AmountDisplay: already-done; Currency mix hides zero rows, 4px bar with ink-2 fill: done
- 34 Business org chip as text switcher (no card/border): done
- 35 TabBar right fade mask (shared Controls.tsx, additive): done
- 10/12 Settings: Features header only when non-empty, Default account row, About group at end: already-done
- 11/12 Developers: empty state + "Choose a handle", copyable address when set: already-done
- 12(P) Privacy: one-line lead, disabled button hidden until address entered: already-done
- 13 Home section spacing: already-done
- 14 Home avatar initial: already-done
- 15 Activity filter chip radius 12, "All accounts": already-done
- 17 Failed row meta "Failed · reason": already-done
- 18-21 Account detail (exact amount link small, "Balance" label, joined titles, quiet check-deposit): already-done
- 28 Credit expanded line shown once, others collapsed: already-done
- 29 Credit Borrow/Repay/Collateral as one segmented group: done
- 30 Cards pager capped (dots up to 5, else "N of M"): done
- 31 Card face last4: skipped (Card type carries no last4; data gap for api change)
- 33 Payroll run meta: partly (shows "Paid date"; people count not on list payload)
- F11 Credit events amount: skipped (CreditEvent has no amount field)
- 16 TransactionRow pill height (ui/ListRow, shared): skipped (shared file, outside group A scope)
- 36 Claim link gutter: skipped (Claim is not a group A file)
- More / BankShell: reviewed, no change needed
- Note: /summary, /inbox, /feed endpoints coming; no further client stitching on Home/Needs-you/Activity.
