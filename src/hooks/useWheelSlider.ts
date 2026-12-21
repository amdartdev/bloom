import { useCallback, useEffect, useRef, useState } from "react";
import { createOverlayWheelController } from "../overlayWheel";

export interface UseWheelSliderOptions {
	value: number;
	min: number;
	max: number;
	/** Step granularity (e.g. 0.01 for 0..1 volume, 1 for 0..100 brightness). */
	step: number;
	onChange: (nextValue: number) => void;
	/** Allow horizontal two-finger trackpad scroll to adjust horizontal sliders. */
	allowHorizontalAdjust?: boolean;
}

/**
 * Attaches a non-passive wheel/trackpad gesture listener to a slider container.
 * Uses a callback ref so conditionally rendered sliders (e.g. inside Framer
 * Motion AnimatePresence) always bind and clean up reliably.
 */
export function useWheelSlider<T extends HTMLElement = HTMLDivElement>({
	value,
	min,
	max,
	step,
	onChange,
	allowHorizontalAdjust = true
}: UseWheelSliderOptions) {
	const [element, setElement] = useState<T | null>(null);
	const liveValueRef = useRef(value);
	const onChangeRef = useRef(onChange);
	liveValueRef.current = value;
	onChangeRef.current = onChange;

	const ref = useCallback((node: T | null) => {
		setElement(node);
	}, []);

	useEffect(() => {
		if (!element) return;
		const controller = createOverlayWheelController({ allowHorizontalAdjust });
		const span = max - min;
		const decimals = step < 1 ? Math.ceil(-Math.log10(step)) : 0;
		const factor = Math.pow(10, decimals);

		const handleWheel = (event: WheelEvent) => {
			if (event.ctrlKey) return;
			event.preventDefault();
			event.stopPropagation();

			const action = controller.handleWheel(event);
			if (!action || action.kind !== "adjust") return;

			const deltaValue = (action.deltaPercent / 100) * span;
			const rawNext = liveValueRef.current + deltaValue;
			const snapped = Math.round(rawNext / step) * step;
			const clamped = Math.max(min, Math.min(max, Math.round(snapped * factor) / factor));
			if (clamped === liveValueRef.current) return;

			liveValueRef.current = clamped;
			onChangeRef.current(clamped);
		};

		element.addEventListener("wheel", handleWheel, { passive: false });
		return () => {
			element.removeEventListener("wheel", handleWheel);
			controller.reset();
		};
	}, [element, min, max, step, allowHorizontalAdjust]);

	return ref;
}
