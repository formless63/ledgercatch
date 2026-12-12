import { createServerFn } from "@tanstack/react-start";

const core = () => import("./rule-suggestions.server");
async function owner() {
	return (await (await import("./ledger.server")).requireUser()).id;
}
export const listRuleSuggestions = createServerFn({ method: "GET" }).handler(
	async () => (await core()).listRuleSuggestionsForOwner(await owner()),
);
