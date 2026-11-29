import { IconRefresh } from "@tabler/icons-react";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "#/components/app/primitives";
import { refreshOrderDetails } from "#/features/ingress/enrichment/refresh.functions";
import { orderDetailUrl } from "#/features/ingress/enrichment/urls";
import { useInvalidateLedger } from "#/features/ledger/hooks";
import { errorMessage } from "./shared";

export function RefreshDetailsButton({
	order,
}: {
	order: {
		id: string;
		source: string;
		externalOrderId: string;
		orderUrl: string | null;
		currency: string | null;
	};
}) {
	const invalidate = useInvalidateLedger();
	const refresh = useMutation({
		mutationFn: () => refreshOrderDetails({ data: { id: order.id } }),
		onSuccess: (result) => {
			if (result.status === "unsupported")
				toast.error(
					"No supported store detail page is available for this order.",
				);
			else if (result.status === "already_queued")
				toast.info("Details refresh is already queued or in progress.");
			else
				toast.success(
					"Details refresh queued. Keep the extension connected and sign in to the store.",
				);
			void invalidate();
		},
		onError: (error) => toast.error(errorMessage(error)),
	});
	if (!orderDetailUrl(order.source, order.externalOrderId, order)) return null;
	return (
		<Button
			size="sm"
			variant="ghost"
			disabled={refresh.isPending}
			onClick={() => refresh.mutate()}
			title="Ask the connected browser extension to fetch this order’s store details"
		>
			<IconRefresh className={refresh.isPending ? "animate-spin" : undefined} />
			{refresh.isPending ? "Queuing…" : "Refresh details"}
		</Button>
	);
}
