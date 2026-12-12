// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { expect, it, vi } from "vitest";
import {
	deleteMailboxMessage,
	getMailboxState,
} from "#/features/ingress/email/mailbox.functions";
import { EmailDetail } from "./email-detail";

vi.mock("#/features/ingress/email/mailbox.functions", () => ({
	getMailboxState: vi.fn(),
	deleteMailboxMessage: vi.fn(),
}));
vi.mock("#/features/ledger/ledger.functions", () => ({
	getBootstrap: vi.fn(),
}));

it("requires confirmation for one remote message and refreshes its deletion state", async () => {
	const client = new QueryClient();
	const confirm = vi
		.spyOn(window, "confirm")
		.mockReturnValueOnce(false)
		.mockReturnValueOnce(true);
	const state = {
		mailbox: "INBOX",
		deleted: false,
		canDelete: true,
		reason: null,
	};
	vi.mocked(getMailboxState)
		.mockResolvedValueOnce(state)
		.mockResolvedValue({ ...state, deleted: true, canDelete: false });
	vi.mocked(deleteMailboxMessage).mockResolvedValue({
		ok: true,
		message: "Removed",
	});
	const capture = {
		id: "00000000-0000-4000-a000-000000000001",
		email: null,
		pageTitle: "Welcome",
		receivedAt: "2025-01-01T00:00:00Z",
		documentId: null,
	};
	const view = render(
		createElement(
			QueryClientProvider,
			{ client },
			createElement(EmailDetail, { capture, busy: false }),
		),
	);
	try {
		const button = await view.findByRole("button", {
			name: "Delete from IMAP",
		});
		fireEvent.click(button);
		expect(confirm).toHaveBeenCalledWith(
			expect.stringMatching(/INBOX[\s\S]*Welcome[\s\S]*stay in the ledger/),
		);
		expect(deleteMailboxMessage).not.toHaveBeenCalled();
		fireEvent.click(button);
		await waitFor(() =>
			expect(deleteMailboxMessage).toHaveBeenCalledExactlyOnceWith({
				data: { captureId: capture.id, confirm: true },
			}),
		);
		await view.findByText("Deleted from IMAP");
		expect(view.queryByRole("button", { name: "Delete from IMAP" })).toBeNull();
	} finally {
		view.unmount();
		client.clear();
		confirm.mockRestore();
	}
});
