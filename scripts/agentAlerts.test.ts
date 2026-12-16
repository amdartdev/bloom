import { expect, test } from "bun:test";
import {
	agentAlertReducer as reduce,
	agentSessions,
	shouldHoldSoleAttention,
	unreadSessions,
	EMPTY_ALERTS,
	AGENT_ACTIVITIES,
	agentActivityWidth,
	formatAgentElapsed,
	type AgentAlert,
	type AlertState
} from "../src/agentAlerts";

const alert = (
	session: string,
	kind: AgentAlert["kind"] = "ready",
	agent: AgentAlert["agent"] = "claude"
): AgentAlert => ({
	agent,
	project: "bloom",
	session,
	kind
});
const receive = (
	state: AlertState,
	session: string,
	kind: AgentAlert["kind"] = "ready",
	now = 1000,
	agent: AgentAlert["agent"] = "claude"
) => reduce(state, { type: "receive", alert: alert(session, kind, agent), now });

test("attention takes priority while ready sessions stay available", () => {
	let state = receive(EMPTY_ALERTS, "ready");
	state = receive(state, "approval", "attention");
	state = reduce(state, { type: "present", now: 1001 });
	expect(state.active?.session).toBe("approval");
	state = reduce(state, { type: "finish" });
	expect(state.entries.find((e) => e.session === "approval")?.shown).toBe(true);
	expect(state.entries.find((e) => e.session === "approval")?.unread).toBe(true);
	state = reduce(state, { type: "present", now: 1002 });
	expect(state.active?.session).toBe("ready");
	state = reduce(state, { type: "finish" });
	expect(state.entries.map((e) => e.session).sort()).toEqual(["approval", "ready"]);
	expect(state.entries.every((e) => e.unread)).toBe(true);
	// Finished responses are not presented again; they remain in the queue.
	state = reduce(state, { type: "present", now: 1003 });
	expect(state.active).toBeNull();
});

test("a resumed session removes its active alert and attention badge", () => {
	let state = receive(EMPTY_ALERTS, "s1", "attention");
	state = reduce(state, { type: "present", now: 1001 });
	state = receive(state, "s1", "resolved", 2000);
	expect(state).toEqual(EMPTY_ALERTS);
});

test("a completion replaces approval without losing other agents", () => {
	let state = receive(EMPTY_ALERTS, "s1", "attention");
	state = reduce(state, {
		type: "receive",
		alert: { ...alert("s1", "attention"), agent: "codex" },
		now: 1000
	});
	state = receive(state, "s1", "ready", 2000);
	expect(state.entries).toHaveLength(2);
	expect(state.entries.filter((e) => e.kind === "attention")[0].agent).toBe("codex");
});

test("duplicate hooks do not requeue alerts and queues stay bounded", () => {
	let state = receive(EMPTY_ALERTS, "s1");
	expect(receive(state, "s1")).toBe(state);
	for (let i = 0; i < 20; i++) state = receive(state, `s${i}`);
	expect(state.entries).toHaveLength(12);
});

test("stale badges expire and focused badges can be dismissed", () => {
	let state = receive(EMPTY_ALERTS, "s1", "attention");
	state = reduce(state, { type: "present", now: 1001 });
	state = reduce(state, { type: "finish" });
	state = reduce(state, { type: "focus", entry: state.entries[0] });
	expect(state.active?.session).toBe("s1");
	expect(reduce(state, { type: "dismiss", entry: state.entries[0] })).toEqual(EMPTY_ALERTS);
	expect(reduce(state, { type: "prune", now: 601_000 })).toEqual(EMPTY_ALERTS);
});

test("working stays visible beyond ten minutes and tool updates preserve the timer", () => {
	let state = receive(EMPTY_ALERTS, "s1", "working", 1000);
	state = reduce(state, { type: "present", now: 1001 });
	expect(reduce(state, { type: "finish" })).toBe(state);
	state = reduce(state, { type: "prune", now: 901_000 });
	expect(state.active?.kind).toBe("working");
	state = reduce(state, {
		type: "receive",
		alert: { ...alert("s1", "working"), activity: "editing" },
		now: 902_000
	});
	expect(state.active?.started).toBe(1000);
	expect(state.active?.activity).toBe("editing");
	state = receive(state, "s1", "ready", 903_000);
	expect(state.active?.kind).toBe("ready");
	expect(state.active?.started).toBe(1000);
	state = reduce(state, { type: "finish" });
	expect(state.active).toBeNull();
	expect(state.entries[0].kind).toBe("ready");
	expect(state.entries[0].shown).toBe(true);
	// A lone response is acknowledged after its toast; no side bubble remains.
	expect(state.entries[0].unread).toBe(false);
	expect(state.entries[0].started).toBe(1000);
	expect(reduce(state, { type: "prune", now: 1_503_001 })).toEqual(EMPTY_ALERTS);
});

test("a finished response stays unread when another live session remains", () => {
	let state = receive(EMPTY_ALERTS, "s1", "working", 1000);
	state = receive(state, "s2", "working", 1100);
	state = reduce(state, { type: "present", now: 1001 });
	expect(state.active?.session).toBe("s1");
	state = receive(state, "s1", "ready", 2000);
	state = reduce(state, { type: "finish" });
	expect(state.active).toBeNull();
	expect(state.entries.find((entry) => entry.session === "s1")?.unread).toBe(true);
	expect(state.entries.find((entry) => entry.session === "s2")?.kind).toBe("working");
});

test("attention remains unread after focusing while a ready response clears", () => {
	let state = receive(EMPTY_ALERTS, "approval", "attention");
	state = reduce(state, { type: "present", now: 1001 });
	state = reduce(state, { type: "finish" });
	state = reduce(state, { type: "focus", entry: state.entries[0] });
	expect(state.entries[0].unread).toBe(true);
	state = receive(state, "ready", "ready", 2000);
	state = reduce(state, { type: "focus", entry: state.entries.find((e) => e.session === "ready")! });
	expect(state.entries.find((e) => e.session === "ready")?.unread).toBe(false);
	expect(state.entries.find((e) => e.session === "approval")?.unread).toBe(true);
});

test("attention preempts a working session and other work returns after dismissal", () => {
	let state = receive(EMPTY_ALERTS, "background", "working");
	state = reduce(state, { type: "present", now: 1001 });
	state = receive(state, "approval", "attention", 2000);
	expect(state.active?.session).toBe("approval");
	state = reduce(state, { type: "finish" });
	state = reduce(state, { type: "present", now: 3000 });
	expect(state.active?.session).toBe("background");
	state = receive(state, "background", "stopped", 4000);
	expect(state.active).toBeNull();
	expect(state.entries.map((e) => e.session)).toEqual(["approval"]);
});

test("approval resume continues the same elapsed time and the next turn resets it", () => {
	let state = receive(EMPTY_ALERTS, "s1", "working", 1000);
	state = receive(state, "s1", "attention", 5000);
	state = receive(state, "s1", "working", 10_000);
	expect(state.entries[0].started).toBe(1000);
	state = receive(state, "s1", "ready", 20_000);
	state = receive(state, "s1", "working", 30_000);
	expect(state.entries[0].started).toBe(30_000);
});

test("a ready response survives its process exiting, while interrupted work is removed", () => {
	let state = receive(EMPTY_ALERTS, "finished", "ready", 1000);
	state = receive(state, "finished", "stopped", 3000);
	expect(state.entries).toHaveLength(1);
	expect(state.entries[0]).toMatchObject({ kind: "ready", ended: true, unread: true });
	state = receive(state, "interrupted", "working", 4000);
	state = receive(state, "interrupted", "stopped", 5000);
	expect(state.entries.map((e) => e.session)).toEqual(["finished"]);
});

test("sessions are ordered by urgency and unread sessions can be isolated", () => {
	let state = receive(EMPTY_ALERTS, "working", "working", 1000);
	state = receive(state, "ready", "ready", 2000);
	state = receive(state, "approval", "attention", 3000);
	state = receive(state, "error", "error", 4000);
	expect(agentSessions(state.entries).map((e) => e.session)).toEqual([
		"approval",
		"error",
		"ready",
		"working"
	]);
	expect(unreadSessions(state.entries).map((e) => e.session)).toEqual([
		"approval",
		"error",
		"ready"
	]);
});

test("a lone attention stays in the pill while a lone response does not", () => {
	let attention = receive(EMPTY_ALERTS, "s1", "attention");
	attention = reduce(attention, { type: "present", now: 1001 });
	expect(shouldHoldSoleAttention(attention.entries, attention.active)).toBe(true);
	attention = reduce(attention, { type: "focus", entry: attention.entries[0] });
	expect(shouldHoldSoleAttention(attention.entries, attention.active)).toBe(true);

	let ready = receive(EMPTY_ALERTS, "s1", "ready");
	ready = reduce(ready, { type: "present", now: 1001 });
	expect(shouldHoldSoleAttention(ready.entries, ready.active)).toBe(false);

	let two = receive(EMPTY_ALERTS, "s1", "attention");
	two = receive(two, "s2", "working", 2000);
	expect(shouldHoldSoleAttention(two.entries, two.active)).toBe(false);

	const historical = {
		...alert("old"),
		started: 1,
		received: 2,
		shown: true,
		unread: false,
		ended: true
	};
	const current = {
		...alert("current", "attention"),
		started: 3,
		received: 4,
		shown: false,
		unread: true
	};
	expect(shouldHoldSoleAttention([historical, current], current)).toBe(true);
});

test("focusing a ready session does not move it in the list", () => {
	let state = receive(EMPTY_ALERTS, "ready", "ready", 1000);
	state = receive(state, "work", "working", 2000);
	expect(agentSessions(state.entries).map((e) => e.session)).toEqual(["ready", "work"]);
	state = reduce(state, {
		type: "focus",
		entry: state.entries.find((entry) => entry.session === "ready")!
	});
	expect(state.entries.find((entry) => entry.session === "ready")?.unread).toBe(false);
	expect(agentSessions(state.entries).map((e) => e.session)).toEqual(["ready", "work"]);
});

test("elapsed time uses total minutes and never goes negative", () => {
	expect(formatAgentElapsed(1000, 0)).toBe("0:00");
	expect(formatAgentElapsed(1000, 66_000)).toBe("1:05");
	expect(formatAgentElapsed(1000, 3_662_000)).toBe("61:01");
});

test("activity width leaves room for the control and elapsed time", () => {
	expect(agentActivityWidth(28, 84, 34)).toBe(240);
	expect(agentActivityWidth(28, 120, 34)).toBe(246);
	expect(agentActivityWidth(20, 0, 34)).toBe(240);
	expect(agentActivityWidth(100, 400, 100)).toBe(456);
	expect(agentActivityWidth(20, 0, 200)).toBe(284);
});

test("approval labels stay neutral for current and older installed Codex hooks", () => {
	expect(AGENT_ACTIVITIES.working).toBe("Working");
	expect(AGENT_ACTIVITIES.checking).toBe("Working");
});

test("a manual approval pause stays neutral without inventing an attention event", () => {
	let state = receive(EMPTY_ALERTS, "s1", "working", 1000);
	state = reduce(state, { type: "present", now: 1001 });
	state = reduce(state, {
		type: "receive",
		alert: { ...alert("s1", "working"), activity: "working" },
		now: 5000
	});
	state = reduce(state, { type: "prune", now: 65_000 });
	expect(state.active?.activity).toBe("working");
	expect(state.active?.started).toBe(1000);
	expect(state.entries.some((entry) => entry.kind === "attention")).toBe(false);
	// The hooks cannot observe the accept decision or execution start. The next
	// event is tool completion, which returns the status to Thinking.
	state = reduce(state, {
		type: "receive",
		alert: { ...alert("s1", "working"), activity: "thinking" },
		now: 70_000
	});
	expect(state.active?.activity).toBe("thinking");
	expect(state.active?.started).toBe(1000);
	state = receive(state, "s1", "ready", 80_000);
	expect(state.active?.kind).toBe("ready");
});

test("interrupting a pending approval clears the activity", () => {
	let state = receive(EMPTY_ALERTS, "s1", "working", 1000);
	state = reduce(state, { type: "present", now: 1001 });
	state = receive(state, "s1", "stopped", 5000);
	expect(state).toEqual(EMPTY_ALERTS);
});

test("a session whose agent exited stops holding the notch after another finishes", () => {
	// "old" lost its exit hook while working; "live" then completes a turn.
	let state = receive(EMPTY_ALERTS, "old", "working");
	state = receive(state, "live", "working");
	state = receive(state, "live", "ready", 2000);
	state = reduce(state, { type: "present", now: 2001 });
	expect(state.active?.session).toBe("live");
	state = reduce(state, { type: "finish" });
	state = reduce(state, { type: "present", now: 6001 });
	// Without the exit event the orphan comes back as "Thinking".
	expect(state.active?.session).toBe("old");
	// Bloom notices the agent process is gone and sends "stopped".
	state = receive(state, "old", "stopped", 7000);
	expect(state.active).toBeNull();
	state = reduce(state, { type: "present", now: 7001 });
	expect(state.active).toBeNull();
	// The live session's ready result is retained for review.
	expect(state.entries.map((e) => e.session)).toEqual(["live"]);
});
