import { sql } from "drizzle-orm";
import {
	bigint,
	check,
	date,
	index,
	pgTable,
	text,
	timestamp,
	uuid,
} from "drizzle-orm/pg-core";
import { user } from "#/db/schema";
import { PAYMENT_KINDS } from "./payments";
import { orders, paymentMethods } from "./schema";

/** Explicit payment records; never inferred from an order's fulfillment status. */
export const orderPayments = pgTable(
	"order_payments",
	{
		id: uuid("id").primaryKey(),
		ownerId: text("owner_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		orderId: uuid("order_id")
			.notNull()
			.references(() => orders.id, { onDelete: "cascade" }),
		amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
		currency: text("currency").notNull(),
		paidOn: date("paid_on", { mode: "string" }).notNull(),
		kind: text("kind", { enum: PAYMENT_KINDS }).notNull(),
		reference: text("reference"),
		paymentMethodId: uuid("payment_method_id").references(
			() => paymentMethods.id,
			{ onDelete: "set null" },
		),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		voidedAt: timestamp("voided_at", { withTimezone: true }),
	},
	(table) => [
		index("order_payments_owner_order_idx").on(table.ownerId, table.orderId),
		check(
			"order_payments_positive_amount",
			sql`${table.amountMinor} > 0 and ${table.amountMinor} <= 9007199254740991`,
		),
	],
);
