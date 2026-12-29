import { Volume2, Sun, ArrowLeftToLine, ArrowRightToLine, Timer } from "lucide-react";
import { SettingRow } from "./SettingRow";
import { t, useTranslation } from "../i18n";

interface OverlaysTabProps {
	volumeOverlayEnabled: boolean;
	toggleVolumeOverlay: () => void;
	volumeEdgeEnabled: boolean;
	toggleVolumeEdge: () => void;
	brightnessOverlayEnabled: boolean;
	toggleBrightnessOverlay: () => void;
	brightnessEdgeEnabled: boolean;
	toggleBrightnessEdge: () => void;
	overlayEdgeDelay: number;
	handleOverlayEdgeDelayChange: (val: number) => void;
}

export function OverlaysTab({
	volumeOverlayEnabled,
	toggleVolumeOverlay,
	volumeEdgeEnabled,
	toggleVolumeEdge,
	brightnessOverlayEnabled,
	toggleBrightnessOverlay,
	brightnessEdgeEnabled,
	toggleBrightnessEdge,
	overlayEdgeDelay,
	handleOverlayEdgeDelayChange
}: OverlaysTabProps) {
	useTranslation();
	const anyEdgeHoverEnabled =
		(volumeOverlayEnabled && volumeEdgeEnabled) ||
		(brightnessOverlayEnabled && brightnessEdgeEnabled);

	return (
		<>
			<div className="setting-group-label">{t("settings.groups.overlays")}</div>
			<div className="setting-group">
				<SettingRow
					previewId="volume-hud"
					icon={Volume2}
					label={t("settings.overlays.volume")}
					desc={t("settings.overlays.volumeDesc")}
				>
					<label className="toggle-switch">
						<input type="checkbox" checked={volumeOverlayEnabled} onChange={toggleVolumeOverlay} />
						<span className="slider"></span>
					</label>
				</SettingRow>

				{volumeOverlayEnabled && (
					<SettingRow
						previewId="volume-edge-hover"
						icon={ArrowLeftToLine}
						label={t("settings.overlays.volumeEdge")}
						desc={t("settings.overlays.volumeEdgeDesc")}
					>
						<label className="toggle-switch">
							<input type="checkbox" checked={volumeEdgeEnabled} onChange={toggleVolumeEdge} />
							<span className="slider"></span>
						</label>
					</SettingRow>
				)}

				<SettingRow
					previewId="brightness-hud"
					icon={Sun}
					label={t("settings.overlays.brightness")}
					desc={t("settings.overlays.brightnessDesc")}
				>
					<label className="toggle-switch">
						<input
							type="checkbox"
							checked={brightnessOverlayEnabled}
							onChange={toggleBrightnessOverlay}
						/>
						<span className="slider"></span>
					</label>
				</SettingRow>

				{brightnessOverlayEnabled && (
					<SettingRow
						previewId="brightness-edge-hover"
						icon={ArrowRightToLine}
						label={t("settings.overlays.brightnessEdge")}
						desc={t("settings.overlays.brightnessEdgeDesc")}
						divider={anyEdgeHoverEnabled}
					>
						<label className="toggle-switch">
							<input
								type="checkbox"
								checked={brightnessEdgeEnabled}
								onChange={toggleBrightnessEdge}
							/>
							<span className="slider"></span>
						</label>
					</SettingRow>
				)}

				{anyEdgeHoverEnabled && (
					<SettingRow
						icon={Timer}
						label={t("settings.overlays.edgeDelay")}
						desc={
							overlayEdgeDelay === 0
								? t("settings.overlays.edgeDelayInstant")
								: t("settings.overlays.edgeDelayDelayed", { ms: overlayEdgeDelay })
						}
						divider={false}
					>
						<input
							type="range"
							min="0"
							max="800"
							step="50"
							value={overlayEdgeDelay}
							onChange={(e) => handleOverlayEdgeDelayChange(parseInt(e.target.value))}
							className="settings-slider"
						/>
					</SettingRow>
				)}
			</div>
		</>
	);
}
