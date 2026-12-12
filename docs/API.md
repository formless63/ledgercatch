# Machine API

Sign in and create a permissioned API key in Settings → API keys. The secret is shown once and stored hashed. Send it as `X-API-Key`; agent endpoints also accept Bearer authentication. Never put keys in URLs or browser screenshots. Keys cannot manage other keys or create normal human sessions.

The generated contract is served at `/api/openapi.json` and documented at `/docs/api`. REST routes live under `/api/v1`, MCP at `/api/mcp`. Every operation resolves its owner from the authenticated principal and applies the required permission. MCP clients should call `get_started`, then `whoami` to discover their own entity/category identifiers.

Money uses integer minor units at the ledger boundary. Capture requests accept stable idempotency keys and versioned payloads. Multipart uploads count actual bytes even without Content-Length and reject oversized fields. Connector secrets remain write-only. Refer to the generated contract for current schemas and limits; it is built from the same operation schemas used by routes.

`GET /api/v1/orders` accepts `categoryId=<UUID>` or `categoryId=uncategorized` for orders with no order-level category. It combines with existing owner-scoped filters and pagination; item category overrides do not change the order-level filter. Recorded payment entries currently use the authenticated application UI and are not a public payment API.

The Insights REST and MCP operations share the [month-end calculation](LEDGER-INTEGRITY.md#month-end-review). For an entity filter, store totals, order counts, missing evidence and gross amounts follow allocations, including secondary allocations. Whole-order tax, recorded payments and confirmed charges are null in that scope. Amounts remain in their original currencies. A missing currency is separate from USD. Use the unpaginated aggregate response for totals. The claims list reports the full filtered count even beyond the last page.
