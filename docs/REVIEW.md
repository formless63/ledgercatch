# Upgrade capture and review a purchase

## Reload Chrome and verify delivery

1. Check the extension queue and keep the original receipts until you see the purchases in the ledger. In **Settings → Extension**, download the current ZIP. Extract it into the same folder Chrome already loads, replacing the old files. Check that `manifest.json` is directly inside that folder.
2. Open `chrome://extensions`, turn on **Developer mode** and click **Reload** on the existing extension. Keep the same Chrome profile and folder. Removing the extension can erase its local queue. For a first installation, use **Load unpacked**. Refresh open store tabs.
3. In Options, enter the server URL and your dedicated extension key. **Create extension key** in the app grants `captures:write` and `orders:read`. Copy the key when shown and keep it private. Choose **Save & test connection**, allow access to the server and verify the displayed account. When rotating a key, check the new connection before revoking the old key.
4. Open a store order. In the app’s extension settings select the installation ID from Options and confirm a recent receipt. The popup distinguishes these stages.

| Status | Next step |
| --- | --- |
| Queued or retrying | Keep the browser available. Check the connection if delivery stalls. |
| Unconfirmed or error | Inspect the capture and check the server before using **Retry**. Clearing the queue cannot recall an upload already sent. |
| Accepted or duplicate | Follow the capture into the ledger. A duplicate can point to an earlier capture. |
| Parsed or needs review | Open the order or inspect the source and correct missing details. |
| Stored or attached | A stored document can still be waiting for an order. Open the receipt to check the link. |

Uploads stay with the original server and account. Reconnect that account to resume held work. Older uploads without a verified destination stay local. Recapture missing purchases and confirm them on the server before choosing **Discard unbound**. This deletion is permanent.

Check **Capture automatically while browsing** and its store switches. Under **Missing order details**, allow background requests separately for each store you trust. Some stores also require **Open client-rendered pages in a background tab** and an active store login. **Pause all capture and uploads** stops delivery too. Use **Record for 10 minutes** only for troubleshooting. It can send additional pages and JSON containing private information. See [Privacy and data handling](PRIVACY.md).

## Recover mobile receipts

Sign back into the original account and tap **Retry** for paused photos. Older uploads with no verified account remain hidden on that device. Check Documents and resubmit missing originals before clearing browser storage. If the browser cannot keep an offline copy, keep the page open until the upload finishes.

## Review email captures

Open **Captures → Email only** or **Settings → Sources → Review email captures**. Choose a subject to check the sender, original message, stored attachments and linked orders. The list includes forwarded and uploaded mail as well as IMAP. It shows saved captures even after removal from the mail server.

- **Re-process** reads the saved message and its PDFs or images again. Use it for older captures. Check **Linked orders** and the attachment links before making corrections. If the details disagree, inspect the files and the review reason. Attach an existing file from the right order. For a missing purchase, download the attachment and upload it under **Import → Documents**. A confident upload can create an order automatically.
- **Ignore** marks the capture ignored. It keeps the email and linked orders and leaves the server copy alone.
- **Delete from IMAP** permanently removes one verified message from the connected mailbox after confirmation. This works for welcome messages and other mail without an order. The ledger keeps its copy, files, links and capture status. The action requires an enabled source and an IMAP server supporting UIDPLUS.

For a dedicated mailbox, edit the IMAP source in **Settings → Sources**, clear the move destination, turn on **Delete from IMAP after successful import**, then save and confirm. This is off by default. The first poll sets the starting point. Only later arrivals qualify. A subsequent poll removes a message after verifying the original and checking the imported orders and attachments. Older mail, mail without orders, failed imports and unresolved files stay on the server.

## Review the inbox

- Filter first. **Select all shown** covers the visible results, up to 300. **Select all matching** covers the filtered set beyond the visible page. Use **Group by store, merchant or item…** to select related purchases. Check the examples, exceptions, currencies and missing totals.
- For bulk changes, compare the proposed assignments and review any orders that filing would leave unallocated. Choose **Apply reviewed changes** only after checking the scope. **Preview inbox rules** considers the entire inbox. Repeated decisions can suggest a rule for you to edit. Rules preserve manual assignments.
- Quick actions on one order can apply immediately. Use **Undo** or **Undo review…** to reverse a recent batch. If any order has changed since that batch, nothing is undone. Recheck the affected orders individually.
- In an order’s **Documents** panel, choose **Open store order** and use **Save invoices** in Chrome when available, or use **Attach existing** or **Upload**. A saved page or screenshot is source evidence. An invoice or receipt verifies the document requirement. **Mark unavailable** records an exception with a reason. Unlinking keeps the file. Permanent deletion removes the stored original.

## Check recipients and amounts

In Sharing, choose **Preview access** and verify the recipient, entity, claims, line items and linked files. A viewer can see complete original invoices and receipts, including other entities’ purchases and identifying details. Access includes future eligible files until revoked. Only confirm if the recipient may see those originals. The shared CSV has one row per category with gross, received refunds and net in the indicated currency.

For accounting exports, verify the destination, category mappings, net amounts and complete file list. Check any uncertain delivery at the destination before retrying. Review [Ledger history and corrections](LEDGER-INTEGRITY.md), [Accounting deliveries](ACCOUNTING-DELIVERY.md) and [Backups and upgrades](OPERATIONS.md) before changing submitted history or replacing a delivery.
