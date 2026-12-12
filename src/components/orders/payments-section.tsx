import { IconCreditCard, IconX } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import type { z } from "zod";
import {
	Button,
	Field,
	Input,
	Money,
	Panel,
	Select,
	Tag,
} from "#/components/app/primitives";
import { FormDialog, todayIso } from "#/components/lifecycle/shared";
import { useBootstrap, useInvalidateLedger } from "#/features/ledger/hooks";
import {
	PAYMENT_KINDS,
	type recordPaymentInput,
} from "#/features/ledger/payments";
import {
	getOrderPayments,
	recordPayment,
	voidPayment,
} from "#/features/ledger/payments.functions";
import { errorMessage, paymentMethodLabel } from "./shared";

type PaymentOrder = {
	id: string;
	currency: string | null;
	totalMinor: number | null;
	paymentMethodId: string | null;
};
const STATES = {
	unrecorded: "No payments recorded",
	recorded: "Payments recorded",
	partial: "Part paid",
	paid: "Paid",
	overpaid: "Overpaid",
};

export function PaymentsSection({ order }: { order: PaymentOrder }) {
	const query = useQuery({
		queryKey: ["ledger", "order-payments", order.id],
		queryFn: () => getOrderPayments({ data: { orderId: order.id } }),
	});
	const [open, setOpen] = useState(false);
	const [voiding, setVoiding] = useState<string | null>(null);
	const invalidate = useInvalidateLedger();
	const { paymentMethodById } = useBootstrap();
	const remove = useMutation({
		mutationFn: (id: string) => voidPayment({ data: { id } }),
		onSuccess: () => {
			setVoiding(null);
			toast.success("Payment record voided");
			void invalidate();
		},
		onError: (error) => toast.error(errorMessage(error)),
	});
	const data = query.data;
	if (data && !data.payments.length)
		return (
			<section
				aria-label="Recorded payment summary"
				className="flex items-center justify-between gap-1 rounded border border-border px-2 py-1 text-xs"
			>
				<span>No payments recorded · status unknown</span>
				<Button
					size="xs"
					disabled={!order.currency}
					title={
						order.currency
							? "Record money already paid"
							: "Order currency is required"
					}
					onClick={() => setOpen(true)}
				>
					Record payment
				</Button>
				{open && (
					<RecordPaymentDialog order={order} onClose={() => setOpen(false)} />
				)}
			</section>
		);
	return (
		<Panel
			title="Payments"
			bodyClassName="p-0"
			action={
				<Button
					size="xs"
					disabled={!order.currency}
					title={
						!order.currency
							? "Order currency is required"
							: "Record money already paid"
					}
					onClick={() => setOpen(true)}
				>
					<IconCreditCard />
					Record payment
				</Button>
			}
		>
			{query.isPending ? (
				<p className="px-3 py-2 text-xs text-muted-foreground">
					Loading payments…
				</p>
			) : query.isError ? (
				<p className="px-3 py-2 text-xs">
					Could not load payments.{" "}
					<Button size="xs" onClick={() => void query.refetch()}>
						Retry
					</Button>
				</p>
			) : data ? (
				<>
					<section
						className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2 text-xs"
						aria-label="Recorded payment summary"
					>
						<Tag
							tone={
								data.state === "paid"
									? "success"
									: data.state === "partial" || data.state === "overpaid"
										? "warning"
										: "neutral"
							}
						>
							{STATES[data.state as keyof typeof STATES]}
						</Tag>
						{data.state !== "unrecorded" && (
							<>
								<span>
									Recorded paid{" "}
									<Money minor={data.paidMinor} currency={order.currency} />
								</span>
								<span>
									Remaining{" "}
									<Money
										minor={data.remainingMinor}
										currency={order.currency}
									/>
								</span>
								{data.overpaidMinor > 0 && (
									<span>
										Overpaid{" "}
										<Money
											minor={data.overpaidMinor}
											currency={order.currency}
										/>
									</span>
								)}
							</>
						)}
					</section>
					{data.state === "unrecorded" && (
						<p className="px-3 pb-2 text-[11px] text-muted-foreground">
							No recorded payments does not mean unpaid.
						</p>
					)}
					{data.payments.map((payment) => {
						const method = payment.paymentMethodId
							? paymentMethodById.get(payment.paymentMethodId)
							: undefined;
						return (
							<div
								key={payment.id}
								className={`flex flex-wrap items-center gap-2 border-t border-border px-3 py-1.5 text-xs ${payment.voidedAt ? "text-muted-foreground" : ""}`}
							>
								<span className="font-mono">{payment.paidOn}</span>
								<span className="capitalize">{payment.kind}</span>
								<Money
									minor={payment.amountMinor}
									currency={payment.currency}
								/>
								{payment.reference && (
									<span
										className="min-w-0 max-w-48 truncate"
										title={payment.reference}
									>
										{payment.reference}
									</span>
								)}
								{payment.paymentMethodId && (
									<span className="text-muted-foreground">
										{method
											? paymentMethodLabel(method)
											: "Unknown payment method"}
									</span>
								)}
								{payment.voidedAt ? (
									<Tag>Voided</Tag>
								) : voiding === payment.id ? (
									<span className="ml-auto inline-flex gap-1">
										<Button
											size="xs"
											disabled={remove.isPending}
											onClick={() => remove.mutate(payment.id)}
										>
											Confirm void
										</Button>
										<Button
											size="xs"
											disabled={remove.isPending}
											onClick={() => setVoiding(null)}
										>
											Keep
										</Button>
									</span>
								) : (
									<Button
										size="xs"
										variant="ghost"
										className="ml-auto"
										aria-label={`Void ${payment.kind} payment from ${payment.paidOn}`}
										onClick={() => setVoiding(payment.id)}
									>
										<IconX />
										Void record
									</Button>
								)}
							</div>
						);
					})}
					{data.state !== "unrecorded" && (
						<p className="border-t border-border px-3 py-1 text-[10px] text-muted-foreground">
							Based on recorded payments. Refunds are tracked separately.
						</p>
					)}
				</>
			) : null}
			{open && (
				<RecordPaymentDialog order={order} onClose={() => setOpen(false)} />
			)}
		</Panel>
	);
}

function RecordPaymentDialog({
	order,
	onClose,
}: {
	order: PaymentOrder;
	onClose: () => void;
}) {
	const [id] = useState(() => crypto.randomUUID());
	const [amount, setAmount] = useState("");
	const [paidOn, setPaidOn] = useState(todayIso);
	const [kind, setKind] = useState<(typeof PAYMENT_KINDS)[number]>("deposit");
	const [reference, setReference] = useState("");
	const [method, setMethod] = useState(order.paymentMethodId ?? "");
	const { data } = useBootstrap();
	const invalidate = useInvalidateLedger();
	const save = useMutation({
		mutationFn: (input: z.input<typeof recordPaymentInput>) =>
			recordPayment({ data: input }),
		onSuccess: () => {
			void invalidate();
			toast.success("Payment recorded");
			onClose();
		},
	});
	return (
		<FormDialog
			open
			onOpenChange={(value) => {
				if (!value && !save.isPending) onClose();
			}}
			title="Record payment"
			description="Record a payment already made. This does not send money or change order totals or reimbursement amounts."
			submitLabel="Record payment"
			pending={save.isPending}
			error={save.error ? errorMessage(save.error) : null}
			onSubmit={() =>
				save.mutate({
					id,
					orderId: order.id,
					amount,
					paidOn,
					kind,
					reference,
					paymentMethodId: method || null,
				})
			}
		>
			<div className="grid grid-cols-2 gap-3">
				<Field label={`Amount (${order.currency})`}>
					<Input
						aria-label="Payment amount"
						inputMode="decimal"
						value={amount}
						onChange={(event) => setAmount(event.target.value)}
						required
					/>
				</Field>
				<Field label="Paid on">
					<Input
						aria-label="Payment date"
						type="date"
						value={paidOn}
						onChange={(event) => setPaidOn(event.target.value)}
						required
					/>
				</Field>
				<Field label="Type">
					<Select
						aria-label="Payment type"
						value={kind}
						onChange={(event) => setKind(event.target.value as typeof kind)}
					>
						{PAYMENT_KINDS.map((value) => (
							<option key={value} value={value}>
								{value}
							</option>
						))}
					</Select>
				</Field>
				<Field label="Payment method">
					<Select
						aria-label="Payment record method"
						value={method}
						onChange={(event) => setMethod(event.target.value)}
					>
						<option value="">Not specified</option>
						{(data?.paymentMethods ?? [])
							.filter((row) => !row.archivedAt || row.id === method)
							.map((row) => (
								<option key={row.id} value={row.id}>
									{paymentMethodLabel(row)}
								</option>
							))}
					</Select>
				</Field>
			</div>
			<Field label="Reference (optional)">
				<Input
					aria-label="Payment reference"
					maxLength={120}
					value={reference}
					onChange={(event) => setReference(event.target.value)}
				/>
			</Field>
		</FormDialog>
	);
}
