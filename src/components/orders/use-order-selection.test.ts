// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useOrderSelection } from "./use-order-selection";

const rows = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id }));

describe("visible order checkbox selection", () => {
	it("clears selection when filters change even if the returned rows are identical", () => {
		const { result, rerender } = renderHook(
			({ scope }) => useOrderSelection(rows, scope),
			{ initialProps: { scope: "ESP32" } },
		);
		act(() => result.current.toggle("b"));
		rerender({ scope: "ESP32 equipment" });
		expect(result.current.selected.size).toBe(0);
		act(() => result.current.toggle("e", true));
		expect([...result.current.selected]).toEqual(["e"]);
	});
	it("selects an inclusive range and preserves unrelated selections", () => {
		const { result } = renderHook(() => useOrderSelection(rows));
		act(() => result.current.toggle("f"));
		act(() => result.current.toggle("b"));
		act(() => result.current.toggle("d", true));
		expect([...result.current.selected].sort()).toEqual(["b", "c", "d", "f"]);
	});

	it("supports reverse ranges and keeps the last plain click as anchor", () => {
		const { result } = renderHook(() => useOrderSelection(rows));
		act(() => result.current.toggle("d"));
		act(() => result.current.toggle("b", true));
		act(() => result.current.toggle("f", true));
		expect([...result.current.selected].sort()).toEqual([
			"b",
			"c",
			"d",
			"e",
			"f",
		]);
	});

	it("deselects a checked range without clearing unrelated rows", () => {
		const { result } = renderHook(() => useOrderSelection(rows));
		act(() => result.current.setSelected(new Set(rows.map((row) => row.id))));
		act(() => result.current.toggle("b"));
		act(() => result.current.toggle("d", true));
		expect([...result.current.selected]).toEqual(["a", "e", "f"]);
	});

	it("starts a new anchor after clearing or selecting all", () => {
		const { result } = renderHook(() => useOrderSelection(rows));
		act(() => result.current.toggle("b"));
		act(() => result.current.setSelected(new Set()));
		act(() => result.current.toggle("e", true));
		expect([...result.current.selected]).toEqual(["e"]);
		act(() => result.current.setSelected(new Set(rows.map((row) => row.id))));
		act(() => result.current.toggle("c", true));
		expect([...result.current.selected]).toEqual(["a", "b", "d", "e", "f"]);
	});

	it("keeps an anchor across refetches with the same visible order", () => {
		const { result, rerender } = renderHook(
			({ visible }) => useOrderSelection(visible),
			{ initialProps: { visible: rows } },
		);
		act(() => result.current.toggle("b"));
		rerender({ visible: rows.map((row) => ({ ...row })) });
		act(() => result.current.toggle("d", true));
		expect([...result.current.selected]).toEqual(["b", "c", "d"]);
	});

	it("resets the anchor when sorted and ranges follow the new visible order", () => {
		const { result, rerender } = renderHook(
			({ visible }) => useOrderSelection(visible),
			{ initialProps: { visible: rows } },
		);
		act(() => result.current.toggle("b"));
		rerender({
			visible: [rows[3], rows[0], rows[2], rows[1], rows[4], rows[5]],
		});
		act(() => result.current.toggle("c", true));
		expect([...result.current.selected].sort()).toEqual(["b", "c"]);
		act(() => result.current.toggle("d", true));
		expect([...result.current.selected].sort()).toEqual(["a", "b", "c", "d"]);
	});

	it("drops vanished rows permanently and ignores hidden targets", () => {
		const { result, rerender } = renderHook(
			({ visible }) => useOrderSelection(visible),
			{ initialProps: { visible: rows } },
		);
		act(() => result.current.toggle("b"));
		act(() => result.current.toggle("d", true));
		rerender({ visible: rows.filter((row) => row.id !== "b") });
		act(() => result.current.toggle("f", true));
		act(() => result.current.toggle("b", true));
		expect([...result.current.selected]).toEqual(["c", "d", "f"]);
		rerender({ visible: rows });
		expect([...result.current.selected]).toEqual(["c", "d", "f"]);
	});
});
