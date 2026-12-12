import { createFileRoute } from "@tanstack/react-router";
import { filedForOwner } from "#/features/agent-api/filed.server";
import { handle, parseQuery } from "#/features/agent-api/http.server";
import { PERMISSIONS } from "#/features/agent-api/permissions";
import { filedQuery } from "#/features/agent-api/schemas";

export const Route = createFileRoute("/api/v1/filed-allocations")({
	server: {
		handlers: {
			GET: ({ request }) =>
				handle(request, PERMISSIONS.read, (p) =>
					filedForOwner(p.userId, parseQuery(request, filedQuery)),
				),
		},
	},
});
