import { useEffect, useReducer, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import {
	agentAlertReducer,
	agentSessions,
	EMPTY_ALERTS,
	shouldHoldSoleAttention,
	unreadSessions,
	type AgentAlert
} from "../agentAlerts";
import { useSettingsSync } from "./useSettingsSync";

export function useAgentAlerts(mainWindow: boolean, blocked: boolean, hold = false) {
	const [enabled, setEnabled] = useState(
		() => localStorage.getItem("bloom-agent-alerts-enabled") !== "false"
	);
	const [state, dispatch] = useReducer(agentAlertReducer, EMPTY_ALERTS);
	const enabledRef = useRef(enabled);
	enabledRef.current = enabled;
	useSettingsSync({ "bloom-agent-alerts-enabled": setEnabled });
	useEffect(() => {
		if (!enabled) dispatch({ type: "clear" });
	}, [enabled]);
	useEffect(() => {
		if (!mainWindow) return;
		let disposed = false;
		const unlisten = listen<AgentAlert>("agent-alert", ({ payload }) => {
			if (!disposed && enabledRef.current)
				dispatch({ type: "receive", alert: payload, now: Date.now() });
		});
		return () => {
			disposed = true;
			void unlisten.then((fn) => fn());
		};
	}, [mainWindow]);
	const hasEntries = state.entries.length > 0;
	const liveSessionCount = state.entries.reduce(
		(count, entry) => count + (entry.ended ? 0 : 1),
		0
	);
	useEffect(() => {
		if (!hasEntries) return;
		const timer = setInterval(() => dispatch({ type: "prune", now: Date.now() }), 30_000);
		return () => clearInterval(timer);
	}, [hasEntries]);
	useEffect(() => {
		if (!mainWindow || !enabled || blocked || !hasEntries || state.active) return;
		let disposed = false;
		let checking = false;
		const present = async () => {
			if (checking) return;
			checking = true;
			try {
				const quiet = await invoke<boolean>("agent_alerts_quiet");
				if (!disposed && !quiet) dispatch({ type: "present", now: Date.now() });
			} catch {
				/* Retry while the app starts up. */
			} finally {
				checking = false;
			}
		};
		void present();
		const timer = setInterval(() => void present(), 2000);
		return () => {
			disposed = true;
			clearInterval(timer);
		};
	}, [mainWindow, enabled, blocked, hasEntries, state.active]);
	useEffect(() => {
		// An expanded live activity owns the pill until the user collapses it.
		const soleAttention = shouldHoldSoleAttention(state.entries, state.active);
		// A lone attention state stays visible in the pill; a lone completed
		// response finishes normally and is acknowledged without a side bubble.
		if (!state.active || state.active.kind === "working" || blocked || hold || soleAttention)
			return;
		const timer = setTimeout(
			() => dispatch({ type: "finish" }),
			state.active.kind === "attention" ? 8000 : 4000
		);
		return () => clearTimeout(timer);
	}, [state.active, liveSessionCount, blocked, hold]);
	const sessions = agentSessions(state.entries);
	const unread = unreadSessions(state.entries);
	return {
		active: blocked ? null : state.active,
		sessions,
		unread,
		dismiss: () => {
			if (state.active) dispatch({ type: "dismiss", entry: state.active });
		},
		focus: (entry: AgentAlert) => dispatch({ type: "focus", entry })
	};
}
