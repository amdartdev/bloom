import { describe, expect, test } from "bun:test";
import type { AppInfo } from "../src/dockApps";
import {
	bridgePreviewRect,
	buildDockDragTargets,
	dragTargetsKey,
	focusableHwnds
} from "../src/dockDragTargets";

function app(overrides: Partial<AppInfo> = {}): AppInfo {
	return {
		name: "App",
		path: "C:\\Apps\\app.exe",
		is_running: true,
		hwnd: 100,
		...overrides
	};
}

describe("dock drag targets", () => {
	test("extracts focusable hwnds only for running windowed apps", () => {
		expect(focusableHwnds(app({ hwnd: 42 }))).toEqual([42]);
		expect(
			focusableHwnds(
				app({
					hwnd: 42,
					all_hwnds: [
						[99, "Latest"],
						[42, "Older"]
					]
				})
			)
		).toEqual([99, 42]);
		expect(focusableHwnds(app({ is_running: false, hwnd: undefined }))).toEqual([]);
		expect(focusableHwnds(app({ is_background: true, hwnd: undefined }))).toEqual([]);
		expect(focusableHwnds(app({ path: "start", hwnd: 1 }))).toEqual([]);
	});

	test("builds app and preview targets and marks multi-window previews", () => {
		const targets = buildDockDragTargets(
			[
				{
					id: "chrome",
					app: app({
						name: "Chrome",
						all_hwnds: [
							[10, "Tab 1"],
							[20, "Tab 2"]
						]
					}),
					rect: { left: 100.4, top: 520.2, width: 36, height: 36 }
				},
				{
					id: "notepad",
					app: app({ name: "Notepad", hwnd: 30 }),
					rect: { left: 150, top: 520, width: 36, height: 36 }
				},
				{
					id: "pinned-closed",
					app: app({ name: "Closed", is_running: false, hwnd: undefined }),
					rect: { left: 200, top: 520, width: 36, height: 36 }
				}
			],
			[{ hwnd: 20, rect: { left: 110, top: 380, width: 140, height: 95 } }],
			true
		);

		expect(targets).toHaveLength(3);
		expect(targets[0]).toEqual({
			id: "preview:20",
			kind: "preview",
			rect: { x: 110, y: 380, width: 140, height: 95 },
			hwnds: [20],
			multiPreview: false
		});
		expect(targets[1].id).toBe("chrome");
		expect(targets[1].multiPreview).toBe(true);
		expect(targets[2].id).toBe("notepad");
		expect(targets[2].multiPreview).toBe(false);
	});

	test("bridges the vertical gap between preview tooltip and dock bar", () => {
		const bridged = bridgePreviewRect(
			{ left: 200, top: 360, width: 260, height: 140 },
			{ left: 150, top: 520, width: 500, height: 56 }
		);
		// Original bottom was 500; bridged reaches dock top (520) + 12 = 532 -> height 172.
		expect(bridged).toEqual({ x: 200, y: 360, width: 260, height: 172 });
		expect(bridgePreviewRect(null, { left: 0, top: 520, width: 500, height: 56 })).toBeNull();
	});

	test("deduplication key changes when rect, scale, or preview bounds change", () => {
		const targets = buildDockDragTargets(
			[{ id: "a", app: app({ hwnd: 1 }), rect: { left: 10, top: 20, width: 36, height: 36 } }],
			[],
			true
		);
		const k1 = dragTargetsKey(targets, null, 1);
		const k2 = dragTargetsKey(targets, null, 1.5);
		const k3 = dragTargetsKey(targets, { x: 0, y: 0, width: 10, height: 10 }, 1);
		expect(k1).not.toBe(k2);
		expect(k1).not.toBe(k3);
	});
});
