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
