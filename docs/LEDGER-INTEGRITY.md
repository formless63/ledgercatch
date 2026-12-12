# Ledger history and corrections

A merge retains the surviving order and records the other store identity as an owner-scoped alias. Later captures for an alias attach to the survivor for review. Keep the order that has the payment history, including voided entries. If both orders have payments or their currencies differ, leave both in place for reconciliation. A merge never transfers a payment to another purchase. Cleanup also protects aliases and claim history.

A full item refresh updates matching lines in place. An ambiguous removal of an assigned item, a refund target or an asset target holds the incoming evidence for review. A conflicting currency, changed reviewed total or submitted or reimbursed allocation also blocks automatic replacement. Check the store evidence before correcting assignments.

## Reimbursements

Amounts entered by hand use the currency's minor unit. Extra digits are rejected. A claim records the eligible net amount after received refunds for each selected allocation, the funding method and the payer. Ignored orders are ineligible. A changed selection fails as a whole.

Submitted and paid allocations are locked against reassignment. Review subsequent refunds in the claim drawer. If a payment was recorded incorrectly, reconcile it first and reopen the claim. Void an incorrect submission, adjust the order and submit a new claim. Voiding preserves the original lines. It cannot reverse a bank transfer or a provider invoice. Reconcile any external draft separately.

Drafting requires a submitted claim, an unchanged snapshot and a sum of lines matching the claim currency and total. The print view uses the submitted amounts and funding details with current receipt and item context.

## Upgrade

The schema changes are additive. No existing amounts are rewritten. Legacy claims have no provable line snapshot. They show current linked allocations for reference, with automatic drafting disabled. Review the original records before replacing an old claim. Store identities deleted before this upgrade cannot be reconstructed automatically.

Each entity keeps one allocation. Its category amounts split the gross value proportionally across priced items, including allocated order charges. Ties for the remaining minor units favor participating defaults. With no priced items the order default receives the total. Mixed allocations require manual review of the single tax treatment. Legacy allocations keep their recorded category until standard recomputation on an order edit. No bulk replay is required.

## Who paid

In Settings → Payment methods, choose a paying entity to preview historical purchases and pending reimbursements. The preview counts pending allocation lines, uses net claimable amounts and separates currencies. Confirm to recalculate. A changed selection or refund invalidates the preview. Existing claim locks still apply. Ignored purchases stay outside recalculation.

For an unlinked inbox purchase, review the exact source and payment hint. A recognizable card brand or ending can suggest a single active method. Review the individual orders before confirming a link. A manual choice takes precedence over later rules. Use Undo review to restore unchanged purchases. A mapped method identifies whose funds are expected to pay. It does not record an installment, establish that the order was paid or confirm a bank charge.

## Month-end review

Open Insights, select the purchase dates, then choose the whole ledger or an entity. Purchases without dates appear under Weekly review. The date filter selects purchases, so a later refund or payment still affects the selected purchase. These reports describe current evidence, not a historical balance as of the last day of the range.

- Whole-ledger gross uses recorded order totals including unallocated purchases. Entity gross uses that entity's allocation even when another entity is primary. Tax, payment records and confirmed statement charges belong to whole orders and are omitted from entity totals.
- Allocated cost and category charts show gross assignment. Net deducts received refunds. Unknown costs are counted separately. No exchange rates are applied in the month-end panel.
- Pending reimbursement uses eligible net lines. Submitted and paid history uses the locked claim lines when available. A later change leaves those recorded amounts intact.
- Recorded includes all active payments and installments. Confirmed counts linked statement charges. Unmatched charges use the statement posting dates in the selected range and include unconfirmed suggestions.
- Exported sums acknowledged postings across destinations. Multiple destinations can count the same purchase more than once. Inspect changed snapshots before issuing a correction.
- Ignored and cancelled purchases are excluded from ordinary totals. Check Excluded financial history for surviving payments, statement links, refunds, claim lines and export history. Open a line to investigate, or download the underlying lines and filter out rows with an exclusion reason.

Weekly review uses the whole ledger. Inbox ages use first capture. Oldest unassigned uses purchase date with first capture as a fallback. Detail gains show the fields filled on the latest completed or failed requests in the past seven days. The currency rows above use the selected purchase range. Evidence coverage counts business purchases with at least one eligible receipt or invoice. An unavailable-evidence decision clears the request without increasing coverage. Payer coverage divides gross assigned cost linked to a mapped method by all gross assigned cost.
