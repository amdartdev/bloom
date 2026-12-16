export type Agent = "claude" | "codex" | "opencode";
export type AgentAlertKind = "working" | "ready" | "attention" | "error" | "resolved" | "stopped";
export type AgentActivity = "thinking" | "reading" | "editing" | "running" | "working" | "checking";
export interface AgentAlert {
	agent: Agent;
	session: string;
	project: string;
	kind: AgentAlertKind;
	activity?: AgentActivity;
}
export const AGENT_NAMES: Record<Agent, string> = {
	claude: "Claude Code",
	codex: "Codex",
	opencode: "OpenCode"
};
export const AGENT_MESSAGES: Record<AgentAlertKind, string> = {
	working: "Thinking",
	ready: "Response ready",
	attention: "Needs attention",
	error: "Session error",
	resolved: "Resumed",
	stopped: "Stopped"
};
export const AGENT_ACTIVITIES: Record<AgentActivity, string> = {
	thinking: "Thinking",
	reading: "Reading",
	editing: "Editing",
	running: "Running",
	working: "Working",
	// Keep older installed hooks compatible.
	checking: "Working"
};
export function formatAgentElapsed(started: number, now: number): string {
	const seconds = Math.max(0, Math.floor((now - started) / 1000));
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
// Control + status + elapsed. The 8 is the gap after the agent control.
const MAX_AGENT_ACTIVITY_WIDTH = 456;
export function agentActivityWidth(
	controlWidth: number,
	statusWidth: number,
	elapsedWidth: number
): number {
	return Math.min(
		MAX_AGENT_ACTIVITY_WIDTH,
		Math.max(240, Math.ceil(32 + controlWidth + 8 + statusWidth + 24 + elapsedWidth))
	);
}
export interface AgentSessionItem extends AgentAlert {
	started: number;
	received: number;
	unread: boolean;
	ended?: boolean;
}
export interface QueuedAlert extends AgentSessionItem {
	shown: boolean;
}
export interface AlertState {
	entries: QueuedAlert[];
	active: QueuedAlert | null;
}
export type AlertAction =
	| { type: "receive"; alert: AgentAlert; now: number }
	| { type: "present"; now: number }
	| { type: "finish" }
	| { type: "prune"; now: number }
	| { type: "focus"; entry: AgentAlert }
	| { type: "dismiss"; entry: AgentAlert }
	| { type: "clear" };
const sameSession = (a: AgentAlert, b: AgentAlert) =>
	a.agent === b.agent && a.session === b.session;
const fresh = (entry: QueuedAlert, now: number) =>
	now - entry.received < (entry.kind === "working" ? 86_400_000 : 600_000);
const sessionPriority = (entry: QueuedAlert) =>
	entry.kind === "attention"
		? 0
		: entry.kind === "error"
			? 1
			: entry.kind === "ready"
				? 2
				: entry.kind === "working"
					? 3
					: 4;
/** Urgent sessions first, then the most recent update. */
export function agentSessions(entries: readonly QueuedAlert[]): QueuedAlert[] {
	return [...entries].sort(
		(a, b) => sessionPriority(a) - sessionPriority(b) || b.received - a.received
	);
}
export function unreadSessions(entries: readonly QueuedAlert[]): QueuedAlert[] {
	return agentSessions(entries.filter((entry) => entry.unread));
}
/** A lone attention state stays in the pill until the agent resumes or exits. */
export function shouldHoldSoleAttention(
	entries: readonly QueuedAlert[],
	active: QueuedAlert | null
): boolean {
	return (
		entries.filter((entry) => !entry.ended).length === 1 &&
		active?.kind === "attention" &&
		active.unread &&
		!active.ended
	);
}
export const EMPTY_ALERTS: AlertState = { entries: [], active: null };
/** Keep active, unread and working sessions when the queue is full. */
function bound(entries: QueuedAlert[], keep: QueuedAlert | null): QueuedAlert[] {
	if (entries.length <= 12) return entries;
	const protectedEntries = keep ? [keep] : [];
	const removable = entries.filter(
		(entry) =>
			!protectedEntries.includes(entry) &&
			!entry.unread &&
			entry.kind !== "working" &&
			entry.kind !== "attention"
	);
	const removed = new Set(removable.slice(0, entries.length - 12));
	let bounded = entries.filter((entry) => !removed.has(entry));
	if (bounded.length > 12) bounded = bounded.slice(-12);
	return bounded;
}
export function agentAlertReducer(state: AlertState, action: AlertAction): AlertState {
	switch (action.type) {
		case "clear":
			return EMPTY_ALERTS;
		case "prune": {
			const entries = state.entries.filter((entry) => fresh(entry, action.now));
			return {
				entries,
				active: state.active && entries.includes(state.active) ? state.active : null
			};
		}
		case "receive": {
			const { alert, now } = action;
			const previous = state.entries.find((entry) => sameSession(entry, alert));
			if (
				previous?.kind === alert.kind &&
				previous.activity === alert.activity &&
				now - previous.received < 2000
			)
				return state;
			const rest = state.entries.filter(
				(entry) => !sameSession(entry, alert) && fresh(entry, now)
			);
			if (alert.kind === "resolved") {
				const active = state.active && sameSession(state.active, alert) ? null : state.active;
				const entries = bound(rest, active);
				return {
					entries,
					active: active && entries.includes(active) ? active : null
				};
			}
			if (alert.kind === "stopped") {
				// A response that was ready before its process exited is still
				// worth reviewing; an interrupted working/attention session is not.
				const retained =
					previous && (previous.kind === "ready" || previous.kind === "error")
						? { ...previous, ended: true }
						: null;
				const entries = bound(retained ? [...rest, retained] : rest, retained);
				let active = state.active;
				if (active && sameSession(active, alert)) active = retained;
				return {
					entries,
					active: active && entries.includes(active) ? active : null
				};
			}
			const continuing =
				previous && (previous.kind === "working" || previous.kind === "attention");
			// A duplicate completion after the user acknowledged it stays read;
			// a new turn clears unread through its working event.
			const unread =
				alert.kind === "working"
					? false
					: previous?.kind === alert.kind
						? previous.unread
						: true;
			const next: QueuedAlert = {
				...alert,
				received: now,
				started: continuing ? previous.started : now,
				shown: false,
				unread,
				ended: false
			};
			const entries = [...rest, next];
			let active = state.active;
			if (active && sameSession(active, alert)) active = next;
			else if (active?.kind === "working" && alert.kind !== "working") active = next;
			const bounded = bound(entries, active ?? next);
			return {
				entries: bounded,
				active: active && bounded.includes(active) ? active : null
			};
		}
		case "present": {
			if (state.active) return state;
			const entries = state.entries.filter((entry) => fresh(entry, action.now));
			const next =
				entries.find((entry) => !entry.shown && entry.kind === "attention") ??
				entries.find(
					(entry) => !entry.shown && (entry.kind === "ready" || entry.kind === "error")
				) ??
				entries.find((entry) => entry.kind === "working");
			return { entries, active: next ?? null };
		}
		case "finish": {
			if (!state.active || state.active.kind === "working") return state;
			const active = state.active;
			const liveEntries = state.entries.filter((entry) => !entry.ended);
			const onlyLive = liveEntries.length === 1 && liveEntries[0] === active;
			const onlyEntry = state.entries.length === 1 && state.entries[0] === active;
			// A lone result has nowhere else to live; acknowledge it instead of
			// leaving a side bubble after the toast. Multiple sessions still queue
			// their unread results for the bubble.
			const acknowledge =
				(active.kind === "ready" || active.kind === "error") &&
				(onlyLive || onlyEntry);
			return {
				active: null,
				entries: state.entries.map((entry) =>
					entry === active
						? { ...entry, shown: true, unread: acknowledge ? false : entry.unread }
						: entry
				)
			};
		}
		case "focus": {
			const entry = state.entries.find((item) => sameSession(item, action.entry));
			if (!entry) return state;
			const focused: QueuedAlert = {
				...entry,
				shown: true,
				// Attention remains unread until the agent resumes or exits.
				unread: entry.kind === "attention" ? entry.unread : false
			};
			return {
				entries: state.entries.map((item) => (item === entry ? focused : item)),
				active: focused
			};
		}
		case "dismiss": {
			const entries = state.entries.filter((entry) => !sameSession(entry, action.entry));
			return {
				entries,
				active:
					state.active && sameSession(state.active, action.entry) ? null : state.active
			};
		}
	}
}
