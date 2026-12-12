import { formatMoney } from "#/components/app/format";
import type { SharedOrderRow } from "#/features/sharing/sharing.server";

export function SharedCategories({
	value,
}: {
	value: Pick<SharedOrderRow, "categoryBreakdown" | "currency">;
}) {
	return (
		<span className="flex flex-col gap-1 text-xs font-normal">
			{value.categoryBreakdown.map((part) => (
				<span key={part.categoryId ?? "none"}>
					{part.code} {part.name ?? "Uncategorized"} · Gross{" "}
					{formatMoney(part.amountMinor, value.currency)}
					{part.refundedMinor !== 0 && (
						<>
							{" "}
							· Refunded {formatMoney(part.refundedMinor, value.currency)} · Net{" "}
							{formatMoney(part.netMinor, value.currency)}
						</>
					)}
				</span>
			))}
		</span>
	);
}
