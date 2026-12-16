import type { AppInfo } from "./dockApps";

export interface DragRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface DockDragTarget {
	id: string;
	kind: "app" | "preview";
	rect: DragRect;
	hwnds: number[];
	multiPreview: boolean;
}

export interface MeasuredRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

export function toIntDragRect(r: MeasuredRect): DragRect | null {
	if (!Number.isFinite(r.left) || !Number.isFinite(r.top) || r.width <= 0 || r.height <= 0) {
		return null;
	}
	return {
		x: Math.round(r.left),
		y: Math.round(r.top),
		width: Math.round(r.width),
		height: Math.round(r.height)
	};
}

/**
 * Window handles that drag-hover can restore/bring to the foreground.
 * Start, background-only tray apps, and non-running pins have no focusable window.
 */
export function focusableHwnds(app: AppInfo): number[] {
	if (!app.is_running || app.is_background || app.path === "start") {
		return [];
	}
	if (app.all_hwnds && app.all_hwnds.length > 0) {
		return app.all_hwnds.map(([hwnd]) => hwnd).filter((h) => Number.isFinite(h) && h !== 0);
	}
	return app.hwnd && Number.isFinite(app.hwnd) ? [app.hwnd] : [];
}

/**
 * Builds the backend hit-test payload for running dock icons and any visible
 * window preview cards.
 */
export function buildDockDragTargets(
	apps: { id: string; app: AppInfo; rect: MeasuredRect }[],
	previews: { hwnd: number; rect: MeasuredRect }[],
	dockPreviewEnabled: boolean
): DockDragTarget[] {
	const targets: DockDragTarget[] = [];

	for (const { hwnd, rect } of previews) {
		if (!Number.isFinite(hwnd) || hwnd === 0) continue;
		const intRect = toIntDragRect(rect);
		if (!intRect) continue;
		targets.push({
			id: `preview:${hwnd}`,
			kind: "preview",
			rect: intRect,
			hwnds: [hwnd],
			multiPreview: false
		});
	}

	for (const { id, app, rect } of apps) {
		const hwnds = focusableHwnds(app);
		if (hwnds.length === 0) continue;
		const intRect = toIntDragRect(rect);
		if (!intRect) continue;
		targets.push({
			id,
			kind: "app",
			rect: intRect,
			hwnds,
			multiPreview: dockPreviewEnabled && hwnds.length > 1
		});
	}

	return targets;
}

/**
 * Extends an open preview tooltip's hit box downward to meet the dock bar so
 * dragging a file up from an icon onto a preview thumbnail never crosses a
 * click-through gap.
 */
export function bridgePreviewRect(
	previewRect: MeasuredRect | null,
	dockBarRect: MeasuredRect | null
): DragRect | null {
	if (!previewRect) return null;
	const base = toIntDragRect(previewRect);
	if (!base) return null;
	if (!dockBarRect) return base;
	const dockTop = Math.round(dockBarRect.top);
	const bottom = Math.max(base.y + base.height, dockTop + 12);
	return {
		x: base.x,
		y: base.y,
		width: base.width,
		height: Math.max(base.height, bottom - base.y)
	};
}

export function dragTargetsKey(
	targets: DockDragTarget[],
	previewRect: DragRect | null,
	scale: number
): string {
	const items = targets
		.map(
			(t) =>
				`${t.kind}:${t.id}:${t.rect.x},${t.rect.y},${t.rect.width},${t.rect.height}:${t.hwnds.join(",")}:${t.multiPreview ? 1 : 0}`
		)
		.join("|");
	const pr = previewRect
		? `${previewRect.x},${previewRect.y},${previewRect.width},${previewRect.height}`
		: "";
	return `${scale}|${pr}|${items}`;
}
