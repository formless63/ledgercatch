import { useState } from "react";

/** Checkbox ranges follow the visible order, with the last plain click as anchor. */
export function useOrderSelection(
	rows: readonly { id: string }[],
	scope = "",
	matching?: readonly { id: string }[],
) {
	const ids = rows.map((row) => row.id);
	const candidates = matching?.map((r) => r.id) ?? ids;
	const order = `${ids.join(",")}|${candidates.join(",")}`;
	const [state, setState] = useState(() => ({
		scope,
		order,
		selected: new Set<string>(),
		anchor: null as string | null,
	}));

	let selection = state;
	if (state.order !== order || state.scope !== scope) {
		// Refetches may remove rows; sorting must not reuse an old range anchor.
		selection = {
			scope,
			order,
			selected: new Set(
				state.scope === scope
					? candidates.filter((id) => state.selected.has(id))
					: [],
			),
			anchor: null,
		};
		setState(selection);
	}

	const setSelected = (selected: Set<string>) =>
		setState({
			scope,
			order,
			selected: new Set(candidates.filter((id) => selected.has(id))),
			anchor: null,
		});

	const toggle = (id: string, range = false) => {
		setState((current) => {
			const index = ids.indexOf(id);
			if (index < 0 || current.order !== order || current.scope !== scope)
				return current;
			const anchorIndex = current.anchor ? ids.indexOf(current.anchor) : -1;
			const start = range && anchorIndex >= 0 ? anchorIndex : index;
			const selected = new Set(current.selected);
			const checked = !selected.has(id);
			for (const target of ids.slice(
				Math.min(start, index),
				Math.max(start, index) + 1,
			)) {
				if (checked) selected.add(target);
				else selected.delete(target);
			}
			return {
				scope,
				order,
				selected,
				anchor: range && anchorIndex >= 0 ? current.anchor : id,
			};
		});
	};

	return { selected: selection.selected, setSelected, toggle };
}
