export interface WheelLikeEvent {
	deltaX: number;
	deltaY: number;
	deltaMode: number;
	ctrlKey: boolean;
}

export type OverlayWheelAction =
	| {
			kind: "adjust";
			/** Signed percentage delta in [-100, 100]; positive increases the control. */
			deltaPercent: number;
			source: "wheel" | "trackpad";
	  }
	| {
			kind: "horizontal-swipe";
			/** Direction of the horizontal swipe gesture (left or right). */
			direction: "left" | "right";
	  };

export interface OverlayWheelOptions {
	/** Percentage change per discrete mouse wheel detent. Defaults to 5%. */
	wheelStepPercent?: number;
	/** Vertical trackpad scroll distance (CSS px) that spans 0% to 100%. Defaults to 220px. */
	trackpadFullRangePx?: number;
	/** Horizontal trackpad travel (CSS px) required to trigger a swipe. Defaults to 36px. */
	horizontalSwipeThresholdPx?: number;
	/** Minimum ms between consecutive horizontal swipe triggers (suppresses inertia bounce). */
	horizontalSwipeCooldownMs?: number;
	/** Idle window (ms) after which fractional trackpad accumulators reset. */
	gestureIdleResetMs?: number;
	/** Enable horizontal swipe detection (e.g. expanding/collapsing the volume mixer). */
	enableHorizontalSwipe?: boolean;
	/** Allow horizontal two-finger trackpad scroll to adjust horizontal sliders. */
	allowHorizontalAdjust?: boolean;
}

const DOM_DELTA_PIXEL = 0;
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;

// Chromium/WebView2 on Windows emits 100px per standard 3-line mouse wheel detent
// (or 120px / multiples of 33.33px depending on Windows "Lines to scroll" setting).
const PIXELS_PER_LINE = 100 / 3;
const PIXELS_PER_DETENT = 100;
const MAX_DETENTS_PER_EVENT = 4;

/**
 * Heuristically distinguish a discrete notched mouse wheel event from a
 * continuous Precision Touchpad two-finger scroll gesture.
 */
export function isDiscreteMouseWheel(event: WheelLikeEvent): boolean {
	if (event.deltaMode === DOM_DELTA_LINE || event.deltaMode === DOM_DELTA_PAGE) {
		return event.deltaY !== 0;
	}
	if (event.deltaX !== 0 || event.deltaY === 0) return false;
	const absY = Math.abs(event.deltaY);
	if (absY < 50) return false;
	// Standard Windows/Chromium wheel detents: multiples of 100, 120, or 100/3 (~33.33).
	const nearMultiple = (step: number) => {
		const ratio = absY / step;
		return Math.abs(ratio - Math.round(ratio)) < 0.02;
	};
	return nearMultiple(100) || nearMultiple(120) || nearMultiple(PIXELS_PER_LINE);
}

export function normalizeDeltaYToPixels(event: WheelLikeEvent): number {
	if (event.deltaMode === DOM_DELTA_LINE) return event.deltaY * PIXELS_PER_LINE;
	if (event.deltaMode === DOM_DELTA_PAGE) return event.deltaY * PIXELS_PER_DETENT;
	return event.deltaY;
}

export interface OverlayWheelController {
	handleWheel: (event: WheelLikeEvent, now?: number) => OverlayWheelAction | null;
	reset: () => void;
}

/**
 * Stateful wheel + trackpad gesture interpreter for overlay sliders.
 *
 * - Mouse wheel ticks produce crisp, predictable percentage steps (default 5%).
 * - Trackpad two-finger vertical scrolls map proportionally to finger travel with
 *   sub-percent accumulation so slow gestures step smoothly by 1% without dropping.
 * - Trackpad pinch-to-zoom (`ctrlKey === true`) is ignored.
 * - Optional horizontal two-finger swipes emit `"left"` / `"right"` gestures with
 *   threshold + inertia cooldown so slight diagonal scrolls never misfire.
 */
export function createOverlayWheelController(
	options: OverlayWheelOptions = {}
): OverlayWheelController {
	const wheelStepPercent = options.wheelStepPercent ?? 5;
	const trackpadFullRangePx = options.trackpadFullRangePx ?? 220;
	const horizontalSwipeThresholdPx = options.horizontalSwipeThresholdPx ?? 36;
	const horizontalSwipeCooldownMs = options.horizontalSwipeCooldownMs ?? 350;
	const gestureIdleResetMs = options.gestureIdleResetMs ?? 250;
	const enableHorizontalSwipe = options.enableHorizontalSwipe ?? false;
	const allowHorizontalAdjust = options.allowHorizontalAdjust ?? false;

	let verticalResidual = 0;
	let horizontalResidual = 0;
	let lastEventTime = 0;
	let lastHorizontalTriggerTime = -Infinity;

	const reset = () => {
		verticalResidual = 0;
		horizontalResidual = 0;
		lastEventTime = 0;
	};

	const handleWheel = (
		event: WheelLikeEvent,
		now: number = Date.now()
	): OverlayWheelAction | null => {
		// Ignore trackpad pinch-to-zoom (synthesized as ctrl+wheel by Chromium/WebView2).
		if (event.ctrlKey) return null;
		if (event.deltaX === 0 && event.deltaY === 0) return null;

		if (lastEventTime !== 0 && now - lastEventTime > gestureIdleResetMs) {
			verticalResidual = 0;
			horizontalResidual = 0;
		}
		lastEventTime = now;

		// 1. Discrete mouse wheel detent
		if (isDiscreteMouseWheel(event)) {
			verticalResidual = 0;
			horizontalResidual = 0;
			const px = normalizeDeltaYToPixels(event);
			const detents = Math.min(
				MAX_DETENTS_PER_EVENT,
				Math.max(1, Math.round(Math.abs(px) / PIXELS_PER_DETENT))
			);
			const direction = px < 0 ? 1 : -1;
			return {
				kind: "adjust",
				deltaPercent: direction * detents * wheelStepPercent,
				source: "wheel"
			};
		}

		// 2. Trackpad horizontal two-finger gesture
		const absX = Math.abs(event.deltaX);
		const absY = Math.abs(event.deltaY);
		if (allowHorizontalAdjust && event.deltaMode === DOM_DELTA_PIXEL && absX > absY) {
			verticalResidual = 0;
			// On Windows Precision Touchpads with default scrolling, moving two fingers
			// right emits negative deltaX (matching upward scroll's negative deltaY).
			const rawDeltaPercent = (-event.deltaX / trackpadFullRangePx) * 100;
			if (
				horizontalResidual !== 0 &&
				Math.sign(horizontalResidual) !== Math.sign(rawDeltaPercent)
			) {
				horizontalResidual = 0;
			}
			horizontalResidual += rawDeltaPercent;
			const wholePercent = Math.trunc(horizontalResidual);
			if (wholePercent === 0) return null;
			horizontalResidual -= wholePercent;
			return {
				kind: "adjust",
				deltaPercent: wholePercent,
				source: "trackpad"
			};
		}

		if (event.deltaMode === DOM_DELTA_PIXEL && absX > absY * 1.5) {
			verticalResidual = 0;
			if (!enableHorizontalSwipe) return null;
			if (now - lastHorizontalTriggerTime < horizontalSwipeCooldownMs) {
				horizontalResidual = 0;
				return null;
			}
			// Reset accumulator if swipe direction reverses mid-gesture.
			if (horizontalResidual !== 0 && Math.sign(horizontalResidual) !== Math.sign(event.deltaX)) {
				horizontalResidual = 0;
			}
			horizontalResidual += event.deltaX;
			if (Math.abs(horizontalResidual) >= horizontalSwipeThresholdPx) {
				// On Windows Precision Touchpads with default scrolling, swiping right
				// emits negative deltaX; swiping left emits positive deltaX.
				const direction: "left" | "right" = horizontalResidual < 0 ? "right" : "left";
				horizontalResidual = 0;
				lastHorizontalTriggerTime = now;
				return { kind: "horizontal-swipe", direction };
			}
			return null;
		}

		// Ignore mostly-horizontal jitter that didn't meet the swipe ratio.
		if (absY === 0 || absX > absY) return null;

		// 3. Trackpad vertical two-finger scroll
		horizontalResidual = 0;
		const px = normalizeDeltaYToPixels(event);
		const rawDeltaPercent = (-px / trackpadFullRangePx) * 100;

		if (verticalResidual !== 0 && Math.sign(verticalResidual) !== Math.sign(rawDeltaPercent)) {
			verticalResidual = 0;
		}
		verticalResidual += rawDeltaPercent;

		const wholePercent = Math.trunc(verticalResidual);
		if (wholePercent === 0) return null;

		verticalResidual -= wholePercent;
		return {
			kind: "adjust",
			deltaPercent: wholePercent,
			source: "trackpad"
		};
	};

	return { handleWheel, reset };
}
