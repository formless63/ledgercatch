// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render } from "@testing-library/react";
import { createElement } from "react";
import { expect, it, vi } from "vitest";
import { createIngressSource } from "#/features/ingress/sources-ui.functions";
import { SourceForm, type SourceKindMeta } from "./source-form";

vi.mock("#/features/ingress/sources-ui.functions", () => ({
	createIngressSource: vi.fn(),
	updateIngressSource: vi.fn(),
}));

it("defaults to keeping mail, rejects conflicting moves and cancels deletion on request", () => {
	const client = new QueryClient();
	const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
	const meta: SourceKindMeta = {
		kind: "imap",
		label: "Mailbox",
		description: "",
		push: false,
		secretFields: [],
		configFields: [
			{
				key: "deleteAfterImport",
				label: "Delete after import",
				type: "checkbox",
			},
			{ key: "moveTo", label: "Move to", type: "text", placeholder: "Archive" },
		],
	};
	const view = render(
		createElement(
			QueryClientProvider,
			{ client },
			createElement(SourceForm, { meta, onDone: vi.fn() }),
		),
	);
	try {
		const toggle = view.getByRole("switch");
		expect(toggle.getAttribute("aria-checked")).toBe("false");
		fireEvent.click(toggle);
		const move = view.getByPlaceholderText("Archive");
		const save = view.getByRole("button", { name: "Create source" });
		fireEvent.change(move, { target: { value: "Filed" } });
		expect(save.hasAttribute("disabled")).toBe(true);
		fireEvent.change(move, { target: { value: "" } });
		fireEvent.click(save);
		expect(confirm).toHaveBeenCalledOnce();
		expect(createIngressSource).not.toHaveBeenCalled();
	} finally {
		view.unmount();
		client.clear();
		confirm.mockRestore();
	}
});
