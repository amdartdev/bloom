import { t, tCount, useTranslation } from "../i18n";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
	ArrowUpDown,
	Cpu,
	HardDrive,
	MemoryStick,
	MonitorCog
} from "lucide-react";
import "./SystemPanel.css";

interface SystemSnapshot {
	cpu_percent: number;
	cpu_cores: number;
	memory_used_bytes: number;
	memory_total_bytes: number;
	disk_free_bytes: number;
	disk_total_bytes: number;
	net_down_bps: number;
	net_up_bps: number;
	gpu_percent: number | null;
}

function formatBytes(bytes: number, digits = 1): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	const units = ["B", "KB", "MB", "GB", "TB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	const places = unit === 0 ? 0 : value >= 100 ? 0 : digits;
	return `${value.toFixed(places)} ${units[unit]}`;
}

function formatRate(bytesPerSecond: number): string {
	return `${formatBytes(bytesPerSecond)}/s`;
}

function gpuDetail(percent: number | null | undefined): string | undefined {
	if (percent == null) return undefined;
	if (percent < 15) return t("notch.system.quiet");
	if (percent < 60) return t("notch.system.active");
	return t("notch.system.busy");
}

function MetricTile({
	icon: Icon,
	label,
	value,
	detail,
	compact = false
}: {
	icon: typeof Cpu;
	label: string;
	value: ReactNode;
	detail?: ReactNode;
	compact?: boolean;
}) {
	return (
		<div className={`sys-tile ${compact ? "sys-tile--compact" : ""}`}>
			<div className="sys-tile-head">
				<Icon className="sys-tile-icon" size={11} strokeWidth={2.2} />
				<span className="sys-tile-label">{label}</span>
			</div>
			<div className="sys-tile-value">{value}</div>
			{detail ? <div className="sys-tile-detail">{detail}</div> : null}
		</div>
	);
}

export function SystemPanel() {
	useTranslation();
	const [snapshot, setSnapshot] = useState<SystemSnapshot | null>(null);

	useEffect(() => {
		let alive = true;
		let timer = 0;

		const tick = async () => {
			try {
				const next = await invoke<SystemSnapshot>("get_system_snapshot");
				if (!alive) return;
				setSnapshot(next);
			} catch (error) {
				console.warn("[system] snapshot failed:", error);
			}
			if (alive) timer = window.setTimeout(() => void tick(), 1000);
		};

		void tick();
		return () => {
			alive = false;
			window.clearTimeout(timer);
		};
	}, []);

	return (
		<div className="sys-panel" role="region" aria-label={t("notch.system.title")}>
			<div className="sys-header">
				<span className="sys-title">{t("notch.system.title")}</span>
			</div>

			<div className="sys-grid">
				<MetricTile
					icon={Cpu}
					label={t("notch.system.processor")}
					value={snapshot ? `${snapshot.cpu_percent}%` : "—"}
					detail={
						snapshot ? tCount("notch.system.coreCount", snapshot.cpu_cores) : undefined
					}
				/>
				<MetricTile
					icon={MemoryStick}
					label={t("notch.system.memory")}
					value={snapshot ? formatBytes(snapshot.memory_used_bytes) : "—"}
					detail={
						snapshot
							? t("notch.system.ofTotal", {
									total: formatBytes(snapshot.memory_total_bytes)
								})
							: undefined
					}
				/>
				<MetricTile
					icon={HardDrive}
					label={t("notch.system.storage")}
					value={snapshot ? formatBytes(snapshot.disk_free_bytes) : "—"}
					detail={
						snapshot
							? t("notch.system.freeOfTotal", {
									total: formatBytes(snapshot.disk_total_bytes)
								})
							: undefined
					}
					compact
				/>
				<MetricTile
					icon={ArrowUpDown}
					label={t("notch.system.network")}
					value={
						snapshot
							? t("notch.system.download", {
									value: formatRate(snapshot.net_down_bps)
								})
							: "—"
					}
					detail={
						snapshot
							? t("notch.system.upload", {
									value: formatRate(snapshot.net_up_bps)
								})
							: undefined
					}
					compact
				/>
				<MetricTile
					icon={MonitorCog}
					label={t("notch.system.graphics")}
					value={snapshot?.gpu_percent == null ? "—" : `${snapshot.gpu_percent}%`}
					detail={gpuDetail(snapshot?.gpu_percent)}
					compact
				/>
			</div>
		</div>
	);
}
