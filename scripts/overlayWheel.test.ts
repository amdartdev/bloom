import { describe, expect, test } from "bun:test";
import {
	createOverlayWheelController,
	isDiscreteMouseWheel,
	type WheelLikeEvent
} from "../src/overlayWheel";

function wheel(partial: Partial<WheelLikeEvent> = {}): WheelLikeEvent {
	return {
		deltaX: 0,
		deltaY: 0,
		deltaMode: 0,
		ctrlKey: false,
		...partial
	};
}

describe("overlayWheel", () => {
	test("classifies discrete mouse wheel detents vs continuous trackpad scroll", () => {
		expect(isDiscreteMouseWheel(wheel({ deltaY: -100 }))).toBe(true);
		expect(isDiscreteMouseWheel(wheel({ deltaY: 120 }))).toBe(true);
		expect(isDiscreteMouseWheel(wheel({ deltaY: -3, deltaMode: 1 }))).toBe(true);
		expect(isDiscreteMouseWheel(wheel({ deltaY: 1, deltaMode: 2 }))).toBe(true);

		// Trackpad two-finger scroll: small pixel deltas or non-zero deltaX
		expect(isDiscreteMouseWheel(wheel({ deltaY: -4 }))).toBe(false);
		expect(isDiscreteMouseWheel(wheel({ deltaY: -18.5 }))).toBe(false);
		expect(isDiscreteMouseWheel(wheel({ deltaX: 2, deltaY: -100 }))).toBe(false);
	});

	test("mouse wheel steps cleanly by 5% up and down", () => {
		const ctrl = createOverlayWheelController();

		expect(ctrl.handleWheel(wheel({ deltaY: -100 }), 1000)).toEqual({
			kind: "adjust",
			deltaPercent: 5,
			source: "wheel"
		});
		expect(ctrl.handleWheel(wheel({ deltaY: 100 }), 1050)).toEqual({
			kind: "adjust",
			deltaPercent: -5,
			source: "wheel"
		});
		expect(ctrl.handleWheel(wheel({ deltaY: -3, deltaMode: 1 }), 1100)).toEqual({
			kind: "adjust",
			deltaPercent: 5,
			source: "wheel"
		});
		// Multi-detent fast scroll scales and caps at 4 detents (20%)
		expect(ctrl.handleWheel(wheel({ deltaY: -600 }), 1150)).toEqual({
			kind: "adjust",
			deltaPercent: 20,
			source: "wheel"
		});
	});

	test("trackpad vertical two-finger scroll accumulates small deltas into smooth 1% steps", () => {
		const ctrl = createOverlayWheelController({ trackpadFullRangePx: 200 });

		// 1px = 0.5%, so first event accumulates without emitting, second emits +1%
		expect(ctrl.handleWheel(wheel({ deltaY: -1 }), 1000)).toBeNull();
		expect(ctrl.handleWheel(wheel({ deltaY: -1 }), 1016)).toEqual({
			kind: "adjust",
			deltaPercent: 1,
			source: "trackpad"
		});

		// Larger trackpad swipe emits proportional percent and preserves remainder
		expect(ctrl.handleWheel(wheel({ deltaY: -11 }), 1032)).toEqual({
			kind: "adjust",
			deltaPercent: 5,
			source: "trackpad"
		});
		// Remaining 0.5% + another 0.5% (-1px) -> +1%
		expect(ctrl.handleWheel(wheel({ deltaY: -1 }), 1048)).toEqual({
			kind: "adjust",
			deltaPercent: 1,
			source: "trackpad"
		});
	});

	test("trackpad direction reversal and idle timeout reset residual", () => {
		const ctrl = createOverlayWheelController({
			trackpadFullRangePx: 200,
			gestureIdleResetMs: 250
		});

		// Accumulate +0.5%
		expect(ctrl.handleWheel(wheel({ deltaY: -1 }), 1000)).toBeNull();
		// Reverse direction: residual resets so -1px only produces -0.5% (no emit yet)
		expect(ctrl.handleWheel(wheel({ deltaY: 1 }), 1016)).toBeNull();
		expect(ctrl.handleWheel(wheel({ deltaY: 1 }), 1032)).toEqual({
			kind: "adjust",
			deltaPercent: -1,
			source: "trackpad"
		});

		// Accumulate +0.5%, then pause past idle threshold
		expect(ctrl.handleWheel(wheel({ deltaY: -1 }), 2000)).toBeNull();
		expect(ctrl.handleWheel(wheel({ deltaY: -1 }), 2300)).toBeNull();
		expect(ctrl.handleWheel(wheel({ deltaY: -1 }), 2316)).toEqual({
			kind: "adjust",
			deltaPercent: 1,
			source: "trackpad"
		});
	});

	test("ignores trackpad pinch-to-zoom (ctrlKey)", () => {
		const ctrl = createOverlayWheelController();
		expect(ctrl.handleWheel(wheel({ deltaY: -20, ctrlKey: true }), 1000)).toBeNull();
		expect(ctrl.handleWheel(wheel({ deltaY: -100, ctrlKey: true }), 1020)).toBeNull();
	});

	test("handles horizontal trackpad swipe when enabled and ignores when disabled", () => {
		const disabled = createOverlayWheelController({ enableHorizontalSwipe: false });
		expect(disabled.handleWheel(wheel({ deltaX: -50, deltaY: 0 }), 1000)).toBeNull();

		const enabled = createOverlayWheelController({
			enableHorizontalSwipe: true,
			horizontalSwipeThresholdPx: 36,
			horizontalSwipeCooldownMs: 350
		});

		// Slight diagonal vertical scroll does NOT trigger horizontal swipe
		expect(enabled.handleWheel(wheel({ deltaX: -4, deltaY: -20 }), 1000)).toEqual({
			kind: "adjust",
			deltaPercent: 9,
			source: "trackpad"
		});

		// Horizontal swipe right (negative deltaX) accumulates past 36px
		expect(enabled.handleWheel(wheel({ deltaX: -20, deltaY: -2 }), 1100)).toBeNull();
		expect(enabled.handleWheel(wheel({ deltaX: -20, deltaY: 0 }), 1116)).toEqual({
			kind: "horizontal-swipe",
			direction: "right"
		});

		// Inertia events within cooldown are suppressed
		expect(enabled.handleWheel(wheel({ deltaX: -40, deltaY: 0 }), 1200)).toBeNull();

		// After cooldown, swipe left (positive deltaX) triggers
		expect(enabled.handleWheel(wheel({ deltaX: 40, deltaY: 0 }), 1500)).toEqual({
			kind: "horizontal-swipe",
			direction: "left"
		});
	});

	test("supports horizontal trackpad adjustment for horizontal notch sliders", () => {
		const ctrl = createOverlayWheelController({
			trackpadFullRangePx: 200,
			allowHorizontalAdjust: true,
			gestureIdleResetMs: 250
		});

		// Moving two fingers right (negative deltaX) increases smoothly by 1% steps
		expect(ctrl.handleWheel(wheel({ deltaX: -1, deltaY: 0 }), 1000)).toBeNull();
		expect(ctrl.handleWheel(wheel({ deltaX: -1, deltaY: 0 }), 1016)).toEqual({
			kind: "adjust",
			deltaPercent: 1,
			source: "trackpad"
		});

		// Moving two fingers left (positive deltaX) resets residual and decreases
		expect(ctrl.handleWheel(wheel({ deltaX: 1, deltaY: 0 }), 1032)).toBeNull();
		expect(ctrl.handleWheel(wheel({ deltaX: 1, deltaY: 0 }), 1048)).toEqual({
			kind: "adjust",
			deltaPercent: -1,
			source: "trackpad"
		});

		// Discrete vertical mouse wheel detents still step cleanly by 5%
		expect(ctrl.handleWheel(wheel({ deltaY: -100 }), 1100)).toEqual({
			kind: "adjust",
			deltaPercent: 5,
			source: "wheel"
		});

		// Pinch-to-zoom remains ignored
		expect(ctrl.handleWheel(wheel({ deltaX: -20, ctrlKey: true }), 1120)).toBeNull();
	});
});
