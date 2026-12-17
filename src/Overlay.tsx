import {
	StrictMode,
	useState,
	useEffect,
	useRef,
	useCallback,
	useLayoutEffect,
	useMemo
} from "react";
import { createRoot } from "react-dom/client";
import { motion, AnimatePresence } from "framer-motion";
import { listen, emit } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { useSettingsSync } from "./hooks/useSettingsSync";
import { useTrailingThrottle } from "./hooks/useTrailingThrottle";
import { getVersion } from "@tauri-apps/api/app";
import { reloadIfMirrorWasStale } from "./hooks/settingsMirror";
import { t, initI18n, resolveLanguage, setLocale, useTranslation } from "./i18n";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { MixerIcon, SpeakerIcon } from "./icons";
import "./Overlay.css";
import { EdgeSurface } from "./components/EdgeSurface";
import { initTheme } from "./theme";
import { Onboarding } from "./components/Onboarding";
import { createOverlayWheelController } from "./overlayWheel";
import { createRegionSender, measureElements, type RegionRect } from "./windowRegion";

// ─── App Volume Mixer ───────────────────────────────────────────────────────

interface AudioSession {
	pid: number;
	name: string;
	process_path: string | null;
	volume: number;
	is_muted: boolean;
}

// Sliders can unmount or lose focus while a drag is in progress. Always drop
// their document listeners so an old slider cannot keep sending changes.
function useMouseSliderDrag(onMove: (clientY: number) => void, onEnd?: () => void) {
	const moveRef = useRef(onMove);
	const endRef = useRef(onEnd);
	const cleanupRef = useRef<(() => void) | null>(null);
	moveRef.current = onMove;
	endRef.current = onEnd;

	useEffect(() => () => cleanupRef.current?.(), []);

	return (clientY: number) => {
		cleanupRef.current?.();
		moveRef.current(clientY);
		const handleMove = (event: MouseEvent) => moveRef.current(event.clientY);
		const cleanup = () => {
			document.removeEventListener("mousemove", handleMove);
			document.removeEventListener("mouseup", cleanup);
			window.removeEventListener("blur", cleanup);
			cleanupRef.current = null;
			endRef.current?.();
		};
		cleanupRef.current = cleanup;
		document.addEventListener("mousemove", handleMove);
		document.addEventListener("mouseup", cleanup);
		window.addEventListener("blur", cleanup);
	};
}

function MixerTile({
	session,
	onVolumeChange,
	onMuteToggle,
	draggingRef,
	listScrollable
}: {
	session: AudioSession;
	onVolumeChange: (pid: number, volume: number) => void;
	onMuteToggle: (pid: number) => void;
	draggingRef: { current: number | null };
	listScrollable: boolean;
}) {
	useTranslation();
	const [icon, setIcon] = useState<string | null>(null);
	const [showPercentage, setShowPercentage] = useState(false);
	const tileRef = useRef<HTMLDivElement>(null);
	const barRef = useRef<HTMLDivElement>(null);
	const percentageTimeoutRef = useRef<any>(null);
	const lastPercentageRef = useRef<number | null>(null);
	const liveVolumeRef = useRef(session.volume);
	const onVolumeChangeRef = useRef(onVolumeChange);
	liveVolumeRef.current = session.volume;
	onVolumeChangeRef.current = onVolumeChange;

	useEffect(() => {
		const target = listScrollable ? barRef.current : tileRef.current;
		if (!target) return;
		const controller = createOverlayWheelController();
		const handleWheel = (event: WheelEvent) => {
			if (event.ctrlKey) return;
			const action = controller.handleWheel(event);
			if (!action) {
				// Prevent small sub-threshold vertical trackpad movements on the bar
				// from scrolling the underlying mixer list.
				if (Math.abs(event.deltaY) >= Math.abs(event.deltaX)) {
					event.preventDefault();
					event.stopPropagation();
				}
				return;
			}
			if (action.kind !== "adjust") return;
			event.preventDefault();
			event.stopPropagation();
			const next = Math.max(
				0,
				Math.min(1, Math.round(liveVolumeRef.current * 100 + action.deltaPercent) / 100)
			);
			liveVolumeRef.current = next;
			onVolumeChangeRef.current(session.pid, next);
		};
		target.addEventListener("wheel", handleWheel, { passive: false });
		return () => target.removeEventListener("wheel", handleWheel);
	}, [session.pid, listScrollable]);

	useEffect(() => {
		if (!session.process_path) return;
		let alive = true;
		invoke<string | null>("get_app_icon", {
			path: session.process_path,
			name: session.name,
			hwnd: null
		})
			.then((data) => {
				if (alive) setIcon(data);
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, [session.process_path, session.name]);

	const percentage = Math.round((session.is_muted ? 0 : session.volume) * 100);

	// Flash the percentage in place of the app logo while its volume changes,
	// matching the main notch's action button.
	useEffect(() => {
		const previous = lastPercentageRef.current;
		lastPercentageRef.current = percentage;
		if (previous === null || previous === percentage) return;
		setShowPercentage(true);
		if (percentageTimeoutRef.current) clearTimeout(percentageTimeoutRef.current);
		percentageTimeoutRef.current = setTimeout(() => setShowPercentage(false), 1200);
		return () => {
			if (percentageTimeoutRef.current) clearTimeout(percentageTimeoutRef.current);
		};
	}, [percentage]);

	const volumeFromY = (clientY: number) => {
		if (!barRef.current) return;
		const rect = barRef.current.getBoundingClientRect();
		const relativeY = rect.bottom - clientY;
		onVolumeChange(session.pid, Math.max(0, Math.min(1, relativeY / rect.height)));
	};
	const startDrag = useMouseSliderDrag(volumeFromY, () => {
		draggingRef.current = null;
	});

	const handleMouseDown = (e: React.MouseEvent) => {
		startDrag(e.clientY);
		draggingRef.current = session.pid;
	};

	return (
		<div ref={tileRef} className="volume-mixer-tile">
			<div
				ref={barRef}
				className="volume-mixer-bar"
				onMouseDown={handleMouseDown}
				onTouchStart={(e) => volumeFromY(e.touches[0].clientY)}
				onTouchMove={(e) => volumeFromY(e.touches[0].clientY)}
				title={`${session.name} — ${percentage}%`}
				style={{ cursor: "pointer", touchAction: "none" }}
			>
				<motion.div
					className="volume-mixer-fill"
					initial={false}
					animate={{ height: `${percentage}%` }}
					transition={{ type: "spring", stiffness: 300, damping: 35 }}
				/>
			</div>
			<button
				className={`volume-mixer-action ${session.is_muted ? "muted" : ""} ${
					showPercentage ? "showing-percent" : ""
				}`}
				onClick={() => onMuteToggle(session.pid)}
				title={session.is_muted ? t("overlay.volume.unmute") : t("overlay.volume.mute")}
			>
				{icon ? (
					<img src={icon} alt="" draggable={false} />
				) : (
					<span className="volume-mixer-action-fallback">
						{session.name.charAt(0).toUpperCase()}
					</span>
				)}
				<span className="volume-mixer-action-pct">{percentage}%</span>
			</button>
		</div>
	);
}

// ─── Volume Notch ───────────────────────────────────────────────────────────

// Mixer panel geometry. The expanded card grows with the number of apps (one
// narrow column each) up to a max, so a single app doesn't open a wide card.
// `MIXER_PANEL_PADDING` must match the horizontal padding on .volume-mixer-list.
const MIXER_COLUMN_WIDTH = 44;
const MIXER_COLUMN_GAP = 4;
const MIXER_PANEL_PADDING = 8;
const MIXER_MAX_COLUMNS = 4;
const MIXER_EMPTY_COLUMNS = 2;
// The widest the mixer panel gets, for the overlay's window region.
const MIXER_MAX_PANEL_WIDTH =
	MIXER_PANEL_PADDING * 2 +
	MIXER_MAX_COLUMNS * MIXER_COLUMN_WIDTH +
	(MIXER_MAX_COLUMNS - 1) * MIXER_COLUMN_GAP;
// A HUD card's size in CSS px before `bloom-scale`; the backend's edge
// hit-testing uses the same 42x196.
const HUD_CARD_WIDTH = 42;
const HUD_CARD_HEIGHT = 196;

// Last fetched session list, so reopening the mixer renders at the right width
// immediately instead of growing out of the empty-state width.
let lastKnownSessions: AudioSession[] = [];

function VolumeNotch({
	volume,
	isMuted,
	onVolumeChange,
	mixerExpanded,
	onMixerExpandedChange
}: {
	volume: number;
	isMuted: boolean;
	onVolumeChange: (vol: number) => void;
	mixerExpanded: boolean;
	onMixerExpandedChange: (expanded: boolean) => void;
}) {
	useTranslation();
	const percentage = Math.round(volume * 100);
	const barRef = useRef<HTMLDivElement>(null);
	const shellRef = useRef<HTMLDivElement>(null);
	const draggingRef = useRef<number | null>(null);
	const liveVolumeRef = useRef(volume);
	const onVolumeChangeRef = useRef(onVolumeChange);
	const onMixerExpandedChangeRef = useRef(onMixerExpandedChange);
	liveVolumeRef.current = volume;
	onVolumeChangeRef.current = onVolumeChange;
	onMixerExpandedChangeRef.current = onMixerExpandedChange;

	useEffect(() => {
		const el = shellRef.current;
		if (!el) return;
		const controller = createOverlayWheelController({ enableHorizontalSwipe: true });
		const handleWheel = (event: WheelEvent) => {
			if (event.ctrlKey) return;
			const target = event.target as HTMLElement | null;
			const inMixerPanel = Boolean(target?.closest(".volume-mixer-panel"));
			const action = controller.handleWheel(event);
			if (!action) {
				if (!inMixerPanel) event.preventDefault();
				return;
			}
			if (action.kind === "horizontal-swipe") {
				event.preventDefault();
				onMixerExpandedChangeRef.current(action.direction === "right");
				return;
			}
			if (inMixerPanel) return;
			event.preventDefault();
			const next = Math.max(
				0,
				Math.min(1, Math.round(liveVolumeRef.current * 100 + action.deltaPercent) / 100)
			);
			liveVolumeRef.current = next;
			onVolumeChangeRef.current(next);
		};
		el.addEventListener("wheel", handleWheel, { passive: false });
		return () => el.removeEventListener("wheel", handleWheel);
	}, []);

	const [sessions, setSessions] = useState<AudioSession[]>(lastKnownSessions);
	const [sessionsLoaded, setSessionsLoaded] = useState(false);
	const [sessionsError, setSessionsError] = useState(false);
	const [showPercentage, setShowPercentage] = useState(false);
	const percentageTimeoutRef = useRef<any>(null);

	// Panel width follows the app count (empty state keeps room for the message).
	const mixerColumns =
		sessions.length === 0 ? MIXER_EMPTY_COLUMNS : Math.min(sessions.length, MIXER_MAX_COLUMNS);
	const mixerPanelWidth =
		MIXER_PANEL_PADDING * 2 +
		mixerColumns * MIXER_COLUMN_WIDTH +
		(mixerColumns - 1) * MIXER_COLUMN_GAP;

	// Flash the percentage in place of the icon whenever the volume changes.
	useEffect(() => {
		setShowPercentage(true);
		if (percentageTimeoutRef.current) clearTimeout(percentageTimeoutRef.current);
		percentageTimeoutRef.current = setTimeout(() => setShowPercentage(false), 1200);
		return () => {
			if (percentageTimeoutRef.current) clearTimeout(percentageTimeoutRef.current);
		};
	}, [volume]);

	// A slider drag can end anywhere (including outside the panel); clear the
	// drag marker globally so the polling refresh stops preserving its local value.
	useEffect(() => {
		const clearDrag = () => {
			draggingRef.current = null;
		};
		window.addEventListener("pointerup", clearDrag);
		window.addEventListener("pointercancel", clearDrag);
		return () => {
			window.removeEventListener("pointerup", clearDrag);
			window.removeEventListener("pointercancel", clearDrag);
		};
	}, []);

	const refreshSessions = useCallback(() => {
		invoke<AudioSession[]>("get_audio_sessions")
			.then((list) => {
				lastKnownSessions = list;
				setSessions((prev) => {
					const prevByPid = new Map(prev.map((s) => [s.pid, s]));
					return list.map((session) => {
						if (draggingRef.current === session.pid) {
							const local = prevByPid.get(session.pid);
							if (local) {
								return { ...session, volume: local.volume, is_muted: local.is_muted };
							}
						}
						return session;
					});
				});
				setSessionsLoaded(true);
				setSessionsError(false);
			})
			.catch(() => {
				setSessionsLoaded(true);
				setSessionsError(true);
			});
	}, []);

	useEffect(() => {
		if (!mixerExpanded) return;
		refreshSessions();
		const interval = setInterval(refreshSessions, 2000);
		return () => clearInterval(interval);
	}, [mixerExpanded, refreshSessions]);

	// Report the shell bounds (notch + expanded panel) so the mouse hook keeps
	// the whole card clickable and closes it as soon as the cursor leaves.
	const expandedRef = useRef(mixerExpanded);
	useEffect(() => {
		expandedRef.current = mixerExpanded;
	}, [mixerExpanded]);

	const reportPanelBounds = useCallback(() => {
		if (!expandedRef.current) return;
		const el = shellRef.current;
		if (!el) return;
		const rect = el.getBoundingClientRect();
		invoke("set_volume_mixer_rect", {
			x: rect.x,
			y: rect.y,
			width: rect.width,
			height: rect.height,
			scale: window.devicePixelRatio
		}).catch(() => {});
	}, []);

	useLayoutEffect(() => {
		if (!mixerExpanded) return;
		reportPanelBounds();
		const el = shellRef.current;
		const observer = el ? new ResizeObserver(reportPanelBounds) : null;
		if (el && observer) observer.observe(el);
		return () => {
			observer?.disconnect();
			invoke("clear_volume_mixer_rect").catch(() => {});
		};
	}, [mixerExpanded, reportPanelBounds]);

	// Slider drags fire many times per second. Coalesce into one backend call
	// per ~60ms and always flush the final value, so releasing quickly doesn't
	// leave the backend (and the next poll) snapped back to a stale volume.
	const pendingAppVolumes = useRef<Map<number, number>>(new Map());
	const appVolumeFlushRef = useRef<any>(null);

	const flushAppVolumes = useCallback(() => {
		appVolumeFlushRef.current = null;
		const pending = pendingAppVolumes.current;
		pendingAppVolumes.current = new Map();
		pending.forEach((volume, pid) => {
			invoke("set_app_volume", { pid, volume }).catch(() => {});
		});
	}, []);

	const handleAppVolumeChange = useCallback(
		(pid: number, newVol: number) => {
			setSessions((prev) =>
				prev.map((s) =>
					s.pid === pid ? { ...s, volume: newVol, is_muted: newVol === 0 ? s.is_muted : false } : s
				)
			);
			pendingAppVolumes.current.set(pid, newVol);
			if (appVolumeFlushRef.current === null) {
				appVolumeFlushRef.current = setTimeout(flushAppVolumes, 60);
			}
		},
		[flushAppVolumes]
	);

	// Send anything still queued when the panel goes away.
	useEffect(
		() => () => {
			if (appVolumeFlushRef.current !== null) {
				clearTimeout(appVolumeFlushRef.current);
				flushAppVolumes();
			}
		},
		[flushAppVolumes]
	);

	const handleAppMuteToggle = useCallback(
		(pid: number) => {
			const session = sessions.find((s) => s.pid === pid);
			const muted = !(session?.is_muted ?? false);
			setSessions((prev) => prev.map((s) => (s.pid === pid ? { ...s, is_muted: muted } : s)));
			invoke("set_app_mute", { pid, muted }).catch(() => {});
		},
		[sessions]
	);

	const handleBarInteraction = (e: React.MouseEvent | React.TouchEvent) => {
		if (!barRef.current) return;
		const rect = barRef.current.getBoundingClientRect();
		const clientY = "touches" in e ? e.touches[0].clientY : e.clientY;
		const relativeY = rect.bottom - clientY;
		const newVolume = Math.max(0, Math.min(1, relativeY / rect.height));
		onVolumeChange(newVolume);
	};

	const startDrag = useMouseSliderDrag((clientY) => {
		if (!barRef.current) return;
		const rect = barRef.current.getBoundingClientRect();
		const relativeY = rect.bottom - clientY;
		const newVolume = Math.max(0, Math.min(1, relativeY / rect.height));
		onVolumeChange(newVolume);
	});
	const handleMouseDown = (e: React.MouseEvent) => {
		startDrag(e.clientY);
	};

	return (
		<motion.div
			className="volume-notch-wrapper"
			style={{ transformOrigin: "left center" }}
			initial={{ scaleX: 0, scaleY: 0.5, opacity: 0, filter: "blur(12px)", y: "-50%" }}
			animate={{ scaleX: 1, scaleY: 1, opacity: 1, filter: "blur(0px)", y: "-50%" }}
			exit={
				mixerExpanded
					? {
							// Retract the expanded card as one surface. Scaling X would
							// squash the app list into the edge.
							x: -64,
							opacity: 0,
							filter: "blur(8px)",
							y: "-50%",
							transition: { duration: 0.22, ease: [0.32, 0.72, 0, 1] }
						}
					: {
							scaleX: 0,
							scaleY: 0.8,
							opacity: 0,
							filter: "blur(12px)",
							y: "-50%",
							transition: { duration: 0.2, ease: [0.32, 0.72, 0, 1] }
						}
			}
			transition={{ type: "spring", stiffness: 450, damping: 25, mass: 0.7 }}
		>
			<EdgeSurface edge="left" />
			<motion.div
				ref={shellRef}
				className="volume-notch"
				animate={{ width: mixerExpanded ? 42 + mixerPanelWidth : 42 }}
				transition={{ type: "spring", bounce: 0, duration: 0.35 }}
				onAnimationComplete={reportPanelBounds}
			>
				<motion.div
					className="volume-notch-content-group"
					initial={{ opacity: 0, x: -10 }}
					animate={{ opacity: 1, x: 0 }}
					exit={{ opacity: 0, x: -5, transition: { duration: 0.15 } }}
					transition={{ delay: 0.05, duration: 0.2, ease: "easeOut" }}
				>
					<div
						ref={barRef}
						className="volume-notch-bar"
						onMouseDown={handleMouseDown}
						onTouchStart={handleBarInteraction}
						onTouchMove={handleBarInteraction}
						style={{ cursor: "pointer", touchAction: "none" }}
					>
						<motion.div
							className="volume-notch-fill"
							initial={false}
							animate={{ height: isMuted ? "0%" : `${percentage}%` }}
							transition={{ type: "spring", stiffness: 300, damping: 35 }}
						/>
					</div>
					<button
						className={`volume-notch-action ${mixerExpanded ? "active" : ""} ${
							showPercentage ? "showing-percent" : ""
						}`}
						onClick={(e) => {
							e.stopPropagation();
							onMixerExpandedChange(!mixerExpanded);
						}}
						title={t("overlay.volume.mixer")}
					>
						<span className="volume-notch-action-icon">
							<SpeakerIcon size={16} muted={isMuted} />
						</span>
						<span className="volume-notch-action-mixer">
							<MixerIcon size={16} />
						</span>
						<span className="volume-notch-action-percent">{isMuted ? "0%" : `${percentage}%`}</span>
					</button>
				</motion.div>

				<AnimatePresence>
					{mixerExpanded && (
						<motion.div
							className="volume-mixer-panel"
							style={{ width: mixerPanelWidth }}
							initial={{ opacity: 0 }}
							animate={{ opacity: 1 }}
							exit={{
								opacity: 0,
								x: -18,
								transition: {
									x: { duration: 0.28, ease: [0.32, 0.72, 0, 1] },
									opacity: { duration: 0.18, delay: 0.1 }
								}
							}}
						>
							<div
								className="volume-mixer-list"
								style={{ gridTemplateColumns: `repeat(${mixerColumns}, 1fr)` }}
							>
								{sessions.length === 0 ? (
									<div className="volume-mixer-empty">
										{!sessionsLoaded
											? t("overlay.volume.loading")
											: sessionsError
												? t("overlay.volume.sessionsError")
												: t("overlay.volume.noApps")}
									</div>
								) : (
									sessions.map((session) => (
										<MixerTile
											key={session.pid}
											session={session}
											onVolumeChange={handleAppVolumeChange}
											onMuteToggle={handleAppMuteToggle}
											draggingRef={draggingRef}
											listScrollable={sessions.length > MIXER_MAX_COLUMNS}
										/>
									))
								)}
							</div>
						</motion.div>
					)}
				</AnimatePresence>
			</motion.div>
		</motion.div>
	);
}

// ─── Brightness Notch ───────────────────────────────────────────────────────

const SunIcon = ({ brightness }: { brightness: number }) => (
	<motion.div
		className="brightness-icon-container"
		animate={{ rotate: (brightness / 100) * 180 }}
		transition={{ type: "spring", stiffness: 200, damping: 25 }}
	>
		<svg width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
			<circle cx="12" cy="12" r="5" stroke="currentColor" strokeWidth="2.5" />
			<path
				d="M12 2V4M12 20V22M4.93 4.93L6.34 6.34M17.66 17.66L19.07 19.07M2 12H4M20 12H22M4.93 19.07L6.34 17.66M17.66 6.34L19.07 4.93"
				stroke="currentColor"
				strokeWidth="2.5"
				strokeLinecap="round"
			/>
		</svg>
	</motion.div>
);

function BrightnessNotch({
	brightness,
	onBrightnessChange
}: {
	brightness: number;
	onBrightnessChange: (val: number) => void;
}) {
	const barRef = useRef<HTMLDivElement>(null);
	const cardRef = useRef<HTMLDivElement>(null);
	const liveBrightnessRef = useRef(brightness);
	const onBrightnessChangeRef = useRef(onBrightnessChange);
	liveBrightnessRef.current = brightness;
	onBrightnessChangeRef.current = onBrightnessChange;

	useEffect(() => {
		const el = cardRef.current;
		if (!el) return;
		const controller = createOverlayWheelController();
		const handleWheel = (event: WheelEvent) => {
			if (event.ctrlKey) return;
			event.preventDefault();
			const action = controller.handleWheel(event);
			if (!action || action.kind !== "adjust") return;
			const next = Math.max(0, Math.min(100, Math.round(liveBrightnessRef.current + action.deltaPercent)));
			liveBrightnessRef.current = next;
			onBrightnessChangeRef.current(next);
		};
		el.addEventListener("wheel", handleWheel, { passive: false });
		return () => el.removeEventListener("wheel", handleWheel);
	}, []);

	const handleBarInteraction = (e: React.MouseEvent | React.TouchEvent) => {
		if (!barRef.current) return;
		const rect = barRef.current.getBoundingClientRect();
		const clientY = "touches" in e ? e.touches[0].clientY : e.clientY;
		const relativeY = rect.bottom - clientY;
		const newBrightness = Math.max(0, Math.min(100, (relativeY / rect.height) * 100));
		onBrightnessChange(newBrightness);
	};

	const startDrag = useMouseSliderDrag((clientY) => {
		if (!barRef.current) return;
		const rect = barRef.current.getBoundingClientRect();
		const relativeY = rect.bottom - clientY;
		const newBrightness = Math.max(0, Math.min(100, (relativeY / rect.height) * 100));
		onBrightnessChange(newBrightness);
	});
	const handleMouseDown = (e: React.MouseEvent) => {
		startDrag(e.clientY);
	};

	return (
		<motion.div
			className="brightness-notch-wrapper"
			style={{ transformOrigin: "right center" }}
			initial={{ scaleX: 0, scaleY: 0.5, opacity: 0, filter: "blur(12px)", y: "-50%" }}
			animate={{ scaleX: 1, scaleY: 1, opacity: 1, filter: "blur(0px)", y: "-50%" }}
			exit={{
				scaleX: 0,
				scaleY: 0.8,
				opacity: 0,
				filter: "blur(12px)",
				y: "-50%",
				transition: { duration: 0.2, ease: [0.32, 0.72, 0, 1] }
			}}
			transition={{ type: "spring", stiffness: 450, damping: 25, mass: 0.7 }}
		>
			<div ref={cardRef} className="brightness-notch">
				<EdgeSurface edge="right" />
				<motion.div
					className="brightness-notch-content-group"
					initial={{ opacity: 0, x: 10 }}
					animate={{ opacity: 1, x: 0 }}
					exit={{ opacity: 0, x: 5, transition: { duration: 0.15 } }}
					transition={{ delay: 0.05, duration: 0.2, ease: "easeOut" }}
				>
					<div
						ref={barRef}
						className="brightness-notch-bar"
						onMouseDown={handleMouseDown}
						onTouchStart={handleBarInteraction}
						onTouchMove={handleBarInteraction}
						style={{ cursor: "pointer", touchAction: "none" }}
					>
						<motion.div
							className="brightness-notch-fill"
							initial={false}
							animate={{ height: `${brightness}%` }}
							transition={{ type: "spring", stiffness: 300, damping: 35 }}
						/>
					</div>
					<div className="brightness-notch-icon">
						<SunIcon brightness={brightness} />
					</div>
				</motion.div>
			</div>
		</motion.div>
	);
}

// ─── Main Overlay Component ─────────────────────────────────────────────────

function OverlayApp() {
	useTranslation();

	useEffect(() => {
		return initTheme();
	}, []);

	type Mode = "idle" | "volume" | "brightness" | "splash" | "updating" | "onboarding";
	const [mode, setMode] = useState<Mode>("idle");
	const [updateStatus, setUpdateStatus] = useState<string>("checking");
	const [updateProgress, setUpdateProgress] = useState(0);

	// Volume state
	const [volume, setVolume] = useState(0.5);
	const [isMuted, setIsMuted] = useState(false);
	const [mixerExpanded, setMixerExpanded] = useState(false);
	const [volumeOverlayEnabled, setVolumeOverlayEnabled] = useState(
		() => localStorage.getItem("bloom-volume-overlay-enabled") !== "false"
	);
	const [volumeEdgeEnabled, setVolumeEdgeEnabled] = useState(
		() => localStorage.getItem("bloom-volume-edge-enabled") !== "false"
	);

	// Brightness state
	const [brightness, setBrightness] = useState(50);
	const [brightnessOverlayEnabled, setBrightnessOverlayEnabled] = useState(
		() => localStorage.getItem("bloom-brightness-overlay-enabled") !== "false"
	);
	const [brightnessEdgeEnabled, setBrightnessEdgeEnabled] = useState(
		() => localStorage.getItem("bloom-brightness-edge-enabled") !== "false"
	);

	// Shared state
	const [scale, setScale] = useState(() =>
		parseFloat(localStorage.getItem("bloom-scale") || "1.0")
	);
	const timeoutRef = useRef<any>(null);
	const hideWindowTimeoutRef = useRef<any>(null);
	const suspendWindowTimeoutRef = useRef<any>(null);
	const splashActiveRef = useRef(false);
	const mixerExpandedRef = useRef(false);
	const onboardingActiveRef = useRef(false);
	const onboardingPendingRef = useRef(false);
	const splashCompletionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	const beginOnboarding = useCallback(async () => {
		if (onboardingActiveRef.current) return;
		onboardingActiveRef.current = true;
		splashActiveRef.current = true;
		if (timeoutRef.current) clearTimeout(timeoutRef.current);
		if (hideWindowTimeoutRef.current) clearTimeout(hideWindowTimeoutRef.current);
		setMode("onboarding");
		try {
			await invoke("set_onboarding_active", { active: true });
		} catch (error) {
			console.error("Could not open onboarding", error);
			await invoke("set_onboarding_active", { active: false }).catch(console.error);
			onboardingActiveRef.current = false;
			splashActiveRef.current = false;
			setMode("idle");
		}
	}, []);

	const finishOnboarding = useCallback(async () => {
		await invoke("complete_onboarding");
		try {
			await invoke("set_onboarding_active", { active: false }).catch(console.error);
		} finally {
			onboardingActiveRef.current = false;
			splashActiveRef.current = false;
			setMode("idle");
		}
	}, []);

	useEffect(() => {
		const unlisten = listen("open-onboarding", () => {
			void beginOnboarding();
		});
		return () => {
			void unlisten.then((stop) => stop());
		};
	}, [beginOnboarding]);

	const resetHideTimeout = useCallback(() => {
		// Keep the notch pinned while the mixer panel is open; it closes on
		// mouse leave via the edge-hover timeout instead.
		if (mixerExpandedRef.current) return;
		if (timeoutRef.current) clearTimeout(timeoutRef.current);
		timeoutRef.current = setTimeout(() => {
			if (!splashActiveRef.current) setMode("idle");
		}, 2000);
	}, []);

	// Load scale from settings
	useEffect(() => {
		invoke("load_settings")
			.then(async (settings: any) => {
				if (await reloadIfMirrorWasStale(settings)) return;
				setLocale(resolveLanguage(settings?.["bloom-language"] ?? null));
				if (settings && settings["bloom-scale"] !== undefined) {
					setScale(parseFloat(settings["bloom-scale"]));
				}
				if (settings && settings["bloom-brightness-overlay-enabled"] !== undefined) {
					setBrightnessOverlayEnabled(settings["bloom-brightness-overlay-enabled"] === "true");
				}
				if (settings && settings["bloom-volume-overlay-enabled"] !== undefined) {
					setVolumeOverlayEnabled(settings["bloom-volume-overlay-enabled"] === "true");
				}
			})
			.catch(console.error);
	}, []);

	// Seed the HUD with the live system volume; the system worker's only
	// startup event fires before this webview can register listeners.
	useEffect(() => {
		invoke<{ volume: number; is_muted: boolean }>("get_volume_state")
			.then((state) => {
				setVolume(state.volume);
				setIsMuted(state.is_muted);
			})
			.catch(() => {});
	}, []);

	// ── Splash Detection ──
	useEffect(() => {
		let disposed = false;
		let doneTimer: ReturnType<typeof setTimeout> | undefined;
		const firstRun = localStorage.getItem("bloom-first-run") === null;
		const storedVersion = localStorage.getItem("bloom-app-version");
		void Promise.all([
			invoke<boolean>("get_onboarding_completed").catch((error) => {
				console.error("Could not read onboarding state", error);
				return true;
			}),
			getVersion().catch(() => storedVersion)
		]).then(([completed, currentVersion]) => {
			if (disposed || onboardingActiveRef.current) return;
			onboardingPendingRef.current = !completed;
			if (firstRun || storedVersion === null || storedVersion !== currentVersion) {
				splashActiveRef.current = true;
				setMode("splash");
				void invoke("set_splash_fullscreen", { fullscreen: true });
				if (currentVersion) localStorage.setItem("bloom-app-version", currentVersion);
				doneTimer = setTimeout(() => {
					void emit("splash-done");
				}, 2800);
			} else {
				void emit("splash-done");
				if (!completed) {
					onboardingPendingRef.current = false;
					void beginOnboarding();
				}
			}
		});
		return () => {
			disposed = true;
			if (doneTimer) clearTimeout(doneTimer);
			if (splashCompletionTimer.current) clearTimeout(splashCompletionTimer.current);
		};
	}, [beginOnboarding]);

	const onSplashComplete = useCallback(() => {
		localStorage.setItem("bloom-first-run", "done");
		splashCompletionTimer.current = setTimeout(() => {
			splashActiveRef.current = false;
			void invoke("set_splash_fullscreen", { fullscreen: false })
				.then(() => {
					if (onboardingPendingRef.current) {
						onboardingPendingRef.current = false;
						void beginOnboarding();
					} else setMode("idle");
				})
				.catch(console.error);
		}, 300);
	}, [beginOnboarding]);

	// ── Event Listeners ──
	useEffect(() => {
		const preventContext = (e: MouseEvent) => e.preventDefault();
		document.addEventListener("contextmenu", preventContext);

		const volPromise = listen("volume-change", (event: any) => {
			if (splashActiveRef.current || !volumeOverlayEnabled) return;
			invoke("hide_native_osd");
			const { volume: newVolume, is_muted } = event.payload;
			setVolume(newVolume);
			setIsMuted(is_muted);
			setMode("volume");
			resetHideTimeout();
		});

		const volEdgePromise = listen<boolean>("volume-edge-hover", (event) => {
			if (splashActiveRef.current || !volumeOverlayEnabled || !volumeEdgeEnabled) return;
			if (event.payload) {
				setMode("volume");
				if (timeoutRef.current) clearTimeout(timeoutRef.current);
			} else {
				if (timeoutRef.current) clearTimeout(timeoutRef.current);
				timeoutRef.current = setTimeout(
					() => setMode("idle"),
					mixerExpandedRef.current ? 700 : 1500
				);
			}
		});

		const brightPromise = listen("brightness-change", (event: any) => {
			if (splashActiveRef.current || !brightnessOverlayEnabled) return;
			invoke("hide_native_osd");
			const { brightness: newBrightness } = event.payload;
			setBrightness(newBrightness);
			setMode("brightness");
			resetHideTimeout();
		});

		const brightEdgePromise = listen<boolean>("brightness-edge-hover", (event) => {
			if (splashActiveRef.current || !brightnessOverlayEnabled || !brightnessEdgeEnabled) return;
			if (event.payload) {
				setMode("brightness");
				if (timeoutRef.current) clearTimeout(timeoutRef.current);
			} else {
				if (timeoutRef.current) clearTimeout(timeoutRef.current);
				timeoutRef.current = setTimeout(() => setMode("idle"), 1500);
			}
		});

		const autoUpdatePromise = listen<{ status: string; progress?: number }>(
			"auto-update-status",
			(event) => {
				if (onboardingActiveRef.current) return;
				const { status, progress } = event.payload;
				setUpdateStatus(status);
				if (progress !== undefined) setUpdateProgress(progress);

				if (status === "checking" || status === "downloading" || status === "installing") {
					splashActiveRef.current = true;
					setMode("updating");
					invoke("set_splash_fullscreen", { fullscreen: true });
				} else if (status === "done") {
					splashActiveRef.current = false;
					setMode("idle");
					invoke("set_splash_fullscreen", { fullscreen: false });
				}
			}
		);

		return () => {
			volPromise.then((fn) => fn());
			volEdgePromise.then((fn) => fn());
			brightPromise.then((fn) => fn());
			brightEdgePromise.then((fn) => fn());
			autoUpdatePromise.then((fn) => fn());
			document.removeEventListener("contextmenu", preventContext);
		};
	}, [
		volumeOverlayEnabled,
		volumeEdgeEnabled,
		brightnessOverlayEnabled,
		brightnessEdgeEnabled,
		resetHideTimeout
	]);

	useSettingsSync({
		"bloom-volume-overlay-enabled": setVolumeOverlayEnabled,
		"bloom-volume-edge-enabled": setVolumeEdgeEnabled,
		"bloom-brightness-overlay-enabled": setBrightnessOverlayEnabled,
		"bloom-brightness-edge-enabled": setBrightnessEdgeEnabled,
		"bloom-scale": setScale,
		"bloom-language": {
			set: (value) => setLocale(resolveLanguage(String(value))),
			defaultValue: "system"
		}
	});

	// Side effects: reset overlay mode to idle when overlay is disabled
	useEffect(() => {
		if (splashActiveRef.current) return;
		if (!volumeOverlayEnabled && mode === "volume") setMode("idle");
	}, [volumeOverlayEnabled, mode]);

	useEffect(() => {
		if (splashActiveRef.current) return;
		if (!brightnessOverlayEnabled && mode === "brightness") setMode("idle");
	}, [brightnessOverlayEnabled, mode]);

	// Consume any event that recreated this overlay window after it was
	// destroyed while idle, so the triggering keypress/hover is never lost.
	useEffect(() => {
		type PendingOverlayEvent =
			| { type: "volume-change"; volume: number; is_muted: boolean }
			| { type: "brightness-change"; brightness: number }
			| { type: "volume-edge-hover"; hovered: boolean }
			| { type: "brightness-edge-hover"; hovered: boolean }
			| { type: "open-onboarding" }
			| { type: "auto-update-status"; status: string; progress?: number | null };

		let disposed = false;
		invoke<PendingOverlayEvent | null>("take_pending_overlay_event")
			.then((pending) => {
				if (disposed || !pending) return;
				switch (pending.type) {
					case "volume-change":
						if (splashActiveRef.current || !volumeOverlayEnabled) return;
						void invoke("hide_native_osd");
						setVolume(pending.volume);
						setIsMuted(pending.is_muted);
						setMode("volume");
						resetHideTimeout();
						break;
					case "brightness-change":
						if (splashActiveRef.current || !brightnessOverlayEnabled) return;
						void invoke("hide_native_osd");
						setBrightness(pending.brightness);
						setMode("brightness");
						resetHideTimeout();
						break;
					case "volume-edge-hover":
						if (splashActiveRef.current || !volumeOverlayEnabled || !volumeEdgeEnabled) return;
						if (pending.hovered) {
							setMode("volume");
							if (timeoutRef.current) clearTimeout(timeoutRef.current);
						}
						break;
					case "brightness-edge-hover":
						if (splashActiveRef.current || !brightnessOverlayEnabled || !brightnessEdgeEnabled)
							return;
						if (pending.hovered) {
							setMode("brightness");
							if (timeoutRef.current) clearTimeout(timeoutRef.current);
						}
						break;
					case "open-onboarding":
						void beginOnboarding();
						break;
					case "auto-update-status":
						if (onboardingActiveRef.current) return;
						setUpdateStatus(pending.status);
						if (pending.progress !== undefined && pending.progress !== null) {
							setUpdateProgress(pending.progress);
						}
						if (
							pending.status === "checking" ||
							pending.status === "downloading" ||
							pending.status === "installing"
						) {
							splashActiveRef.current = true;
							setMode("updating");
							void invoke("set_splash_fullscreen", { fullscreen: true });
						}
						break;
				}
			})
			.catch(() => {});

		return () => {
			disposed = true;
		};
		// Run once on mount to replay the event that spawned this window.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// ── Window Visibility Management ──
	useEffect(() => {
		const syncWindow = async () => {
			try {
				const appWindow = getCurrentWebviewWindow();
				if (hideWindowTimeoutRef.current) {
					clearTimeout(hideWindowTimeoutRef.current);
					hideWindowTimeoutRef.current = null;
				}
				if (suspendWindowTimeoutRef.current) {
					clearTimeout(suspendWindowTimeoutRef.current);
					suspendWindowTimeoutRef.current = null;
				}

				if (mode === "idle") {
					// Wait for exit animation to finish before hiding, then suspend;
					// the backend destroys the idle overlay after 15s of staying suspended.
					hideWindowTimeoutRef.current = setTimeout(async () => {
						await appWindow.hide();
						suspendWindowTimeoutRef.current = setTimeout(() => {
							void invoke("suspend_overlay_webview").catch(() => {});
						}, 2000);
					}, 400);
				} else {
					// Position the window first, then show
					await invoke("sync_overlay_position");
					await appWindow.show();
				}
			} catch (e) {
				console.error("Window management error:", e);
			}
		};

		// Don't manage window visibility during splash — Rust handles it
		if (mode !== "splash" && !splashActiveRef.current) {
			syncWindow();
		}

		return () => {
			if (hideWindowTimeoutRef.current) clearTimeout(hideWindowTimeoutRef.current);
			if (suspendWindowTimeoutRef.current) clearTimeout(suspendWindowTimeoutRef.current);
		};
	}, [mode]);

	// ── Volume Controls ──
	const sendVolume = useTrailingThrottle((newVol: number) => {
		invoke("set_volume", { volume: newVol }).catch(() => {});
	}, 50);
	const handleVolumeChange = useCallback(
		(newVol: number) => {
			setVolume(newVol);
			setIsMuted(newVol === 0);
			setMode("volume");
			resetHideTimeout();
			sendVolume(newVol);
		},
		[resetHideTimeout, sendVolume]
	);

	const handleMixerExpandedChange = useCallback(
		(expanded: boolean) => {
			mixerExpandedRef.current = expanded;
			setMixerExpanded(expanded);
			if (expanded) {
				// Cancel a hide that was scheduled before the mixer opened (e.g.
				// the edge-hover timeout) so opening it can't close it mid-click.
				if (timeoutRef.current) {
					clearTimeout(timeoutRef.current);
					timeoutRef.current = null;
				}
			} else {
				resetHideTimeout();
			}
		},
		[resetHideTimeout]
	);

	// Collapse the mixer only after the notch's exit animation finishes (see
	// onExitComplete on AnimatePresence) so an open panel retracts as one
	// surface. Splash/update modes unmount the overlay without an exit, so
	// reset there instead; otherwise the mixer would reopen expanded.
	const collapseMixer = useCallback(() => {
		mixerExpandedRef.current = false;
		setMixerExpanded(false);
	}, []);

	useEffect(() => {
		if ((mode === "splash" || mode === "updating" || mode === "onboarding") && mixerExpanded) {
			collapseMixer();
		}
	}, [mode, mixerExpanded, collapseMixer]);

	// ── Brightness Controls ──
	const sendBrightness = useTrailingThrottle((newBrightness: number) => {
		invoke("set_brightness", { brightness: Math.round(newBrightness) }).catch(() => {});
	}, 50);
	const handleBrightnessChange = useCallback(
		(newBrightness: number) => {
			setBrightness(newBrightness);
			setMode("brightness");
			resetHideTimeout();
			sendBrightness(newBrightness);
		},
		[resetHideTimeout, sendBrightness]
	);

	const isLeft = mode === "volume";

	const sendOverlayRegion = useMemo(
		() =>
			createRegionSender((rects) => {
				invoke("set_window_region", { rects, scale: window.devicePixelRatio }).catch(() => {});
			}),
		[]
	);

	// Clip the full-screen overlay to what it draws (see window_region.rs).
	// The splashes cover the screen. Otherwise each HUD has a home zone at its
	// edge, the full card size, so a card scaling in from the edge is never
	// clipped; with the mixer open the left zone spans the widest mixer. The
	// HUDs and the mixer panel are measured on top, padded for their shadows.
	useEffect(() => {
		const width = window.innerWidth;
		const height = window.innerHeight;
		if (mode === "onboarding") return; // Setup reports its own bounds as steps move.
		if (mode === "splash" || mode === "updating") {
			sendOverlayRegion([{ x: 0, y: 0, width, height }]);
			return;
		}
		const pad = 24 * scale;
		const cardWidth = HUD_CARD_WIDTH * scale;
		const cardHeight = HUD_CARD_HEIGHT * scale;
		const leftWidth =
			(mixerExpanded ? HUD_CARD_WIDTH + MIXER_MAX_PANEL_WIDTH : HUD_CARD_WIDTH) * scale;
		const zone = (x: number, w: number): RegionRect => ({
			x,
			y: (height - cardHeight) / 2 - pad,
			width: w,
			height: cardHeight + pad * 2
		});
		sendOverlayRegion([
			zone(0, leftWidth + pad),
			zone(width - cardWidth - pad, cardWidth + pad),
			...measureElements([
				[".volume-notch-wrapper", 24],
				[".volume-mixer-panel", 24],
				[".brightness-notch-wrapper", 24]
			])
		]);
	});

	return (
		<div className="overlay-container">
			{mode === "onboarding" && (
				<Onboarding scale={scale} onClose={finishOnboarding} onRegionChange={sendOverlayRegion} />
			)}
			{/* Splash Screen */}
			<AnimatePresence>
				{mode === "splash" && (
					<motion.div
						className="splash-screen"
						initial={{ opacity: 1 }}
						exit={{ opacity: 0 }}
						transition={{ duration: 0.3 }}
					>
						<motion.img
							src="/bloom.png"
							className="splash-logo"
							draggable={false}
							initial={{ scale: 0, opacity: 0, rotate: 0 }}
							animate={{
								scale: [0, 1.1, 1, 1.2, 1, 1, 0.2],
								opacity: [0, 1, 1, 1, 1, 1, 0],
								rotate: [0, 0, 0, 0, 0, 540, 1080]
							}}
							transition={{
								duration: 3.2,
								times: [0, 0.17, 0.3, 0.43, 0.56, 0.78, 1],
								ease: ["easeOut", "easeInOut", "easeInOut", "easeInOut", "linear", "linear"]
							}}
							onAnimationComplete={onSplashComplete}
						/>
					</motion.div>
				)}
			</AnimatePresence>

			{/* Auto-Update Splash */}
			<AnimatePresence>
				{mode === "updating" && (
					<motion.div
						className="update-splash"
						initial={{ opacity: 0 }}
						animate={{ opacity: 1 }}
						exit={{ opacity: 0 }}
						transition={{ duration: 0.3 }}
					>
						<img src="/bloom.png" className="update-splash-logo" alt="Bloom" />
						<p className="update-splash-text">
							{updateStatus === "checking" && t("overlay.update.checking")}
							{updateStatus === "downloading" &&
								t("overlay.update.downloading", { percent: updateProgress })}
							{updateStatus === "installing" && t("overlay.update.installing")}
						</p>
						{updateStatus === "downloading" && (
							<div className="update-progress-bar">
								<div className="update-progress-fill" style={{ width: `${updateProgress}%` }} />
							</div>
						)}
					</motion.div>
				)}
			</AnimatePresence>

			{/* Volume / Brightness Overlay */}
			{mode !== "splash" && mode !== "updating" && mode !== "onboarding" && (
				<div
					style={{
						zoom: scale,
						height: "100%",
						display: "flex",
						alignItems: "center",
						justifyContent: isLeft ? "flex-start" : "flex-end",
						width: "100%"
					}}
				>
					<AnimatePresence
						mode="wait"
						onExitComplete={() => {
							if (mixerExpandedRef.current) collapseMixer();
						}}
					>
						{mode === "volume" && (
							<VolumeNotch
								volume={volume}
								isMuted={isMuted}
								onVolumeChange={handleVolumeChange}
								mixerExpanded={mixerExpanded}
								onMixerExpandedChange={handleMixerExpandedChange}
								key="volume-island"
							/>
						)}
						{mode === "brightness" && (
							<BrightnessNotch
								brightness={brightness}
								onBrightnessChange={handleBrightnessChange}
								key="brightness-island"
							/>
						)}
					</AnimatePresence>
				</div>
			)}
		</div>
	);
}

initI18n();

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<OverlayApp />
	</StrictMode>
);
