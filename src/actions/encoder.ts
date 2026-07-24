/*
 * xp_streamdeck - Stream Deck plugin for X-Plane 12
 * Copyright (c) 2026 thWelly
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for full license text.
 */

import streamDeck, {
	action,
	type DialAction,
	type DialDownEvent,
	type DialRotateEvent,
	type DialUpEvent,
	type DidReceiveSettingsEvent,
	SingletonAction,
	type TouchTapEvent,
	type WillAppearEvent,
	type WillDisappearEvent,
} from "@elgato/streamdeck";
import type { JsonObject } from "@elgato/utils";

import { TOLERANCE_FLOAT } from "../const";
import { selectors } from "../selectors/registry";
import { coerceNumber, toFiniteNumber } from "../util/coerce";
import { applyIndex, parseDataRefPath } from "../util/dataref-path";
import { parseEnumMap } from "../util/enum";
import { clearOffline, NOT_FOUND_SUFFIX, setNotFound, setOffline } from "../util/error-tile";
import { formatDataRefValue } from "../util/format";
import { extractPlaceholderKeys, substitutePlaceholders } from "../util/placeholders";
import { normalizeFormat, resolveZeroSnap, trimString } from "../util/settings";
import type { DataRefValue, SubscriptionHandle, XPlaneClient } from "../xplane";

type EncoderRotateMode = "dataref" | "command";
type EncoderFormatMode = "numeric" | "enum";

type EncoderSettings = JsonObject & {
	rotateMode?: EncoderRotateMode;
	datarefPath?: string;
	delta?: string | number;
	coarseDelta?: string | number;
	minValue?: string | number;
	maxValue?: string | number;
	hideEndstopAlert?: boolean;
	commandCw?: string;
	commandCcw?: string;
	pushCommand?: string;
	displayDatarefPath?: string;
	label?: string;
	formatMode?: EncoderFormatMode;
	format?: string;
	unit?: string;
	unitScale?: string | number;
	precision?: string | number;
	enumMap?: string;
	snapZero?: boolean;
	zeroThreshold?: string | number;
};

interface ParsedSettings {
	rotateMode: EncoderRotateMode;
	datarefPath: string;
	delta: number;
	coarseDelta?: number;
	minValue?: number;
	maxValue?: number;
	hideEndstopAlert: boolean;
	commandCw: string;
	commandCcw: string;
	pushCommand: string;
	displayDatarefPath: string;
	label: string;
	formatMode: EncoderFormatMode;
	format: string;
	unit: string;
	unitScale?: number;
	precision?: number;
	enumLut: Map<number, string>;
	enumValid: boolean;
	zeroSnap?: number;
}

interface ActionState {
	action: DialAction<EncoderSettings>;
	parsed: ParsedSettings;
	displayHandle?: SubscriptionHandle;
	writeHandle?: SubscriptionHandle;
	lastDisplayValue?: DataRefValue;
	lastWriteValue?: DataRefValue;
}

const MAX_COMMAND_TICKS = 32;

@action({ UUID: "com.robertw.xplane.encoder" })
export class XPlaneEncoder extends SingletonAction<EncoderSettings> {
	private readonly states = new Map<string, ActionState>();

	constructor(private readonly xplane: XPlaneClient) {
		super();
		this.xplane.on("offline", () => this.onXPlaneOffline());
		this.xplane.on("online", () => this.onXPlaneOnline());
		selectors.watch((changed) => this.onSelectorsChanged(changed));
	}

	override async onWillAppear(ev: WillAppearEvent<EncoderSettings>): Promise<void> {
		if (!ev.action.isDial()) return;
		const parsed = parseSettings(ev.payload.settings ?? {});
		const state: ActionState = {
			action: ev.action,
			parsed,
		};
		this.states.set(ev.action.id, state);

		if (this.xplane.isOffline()) {
			await setOffline(ev.action, parsed.label);
			return;
		}
		await this.applySubscriptions(state);
	}

	override onWillDisappear(ev: WillDisappearEvent<EncoderSettings>): Promise<void> {
		const state = this.states.get(ev.action.id);
		if (!state) return Promise.resolve();
		this.dropSubscriptions(state);
		this.states.delete(ev.action.id);
		return Promise.resolve();
	}

	override async onDidReceiveSettings(
		ev: DidReceiveSettingsEvent<EncoderSettings>,
	): Promise<void> {
		const state = this.states.get(ev.action.id);
		if (!state || !ev.action.isDial()) return;

		const next = parseSettings(ev.payload.settings ?? {});
		const prevDisplay = resolveDisplayPath(state.parsed);
		const nextDisplay = resolveDisplayPath(next);
		const prevWrite = state.parsed.rotateMode === "dataref" ? state.parsed.datarefPath : "";
		const nextWrite = next.rotateMode === "dataref" ? next.datarefPath : "";
		const pathChanged = prevDisplay !== nextDisplay || prevWrite !== nextWrite;
		state.parsed = next;

		if (pathChanged) {
			this.dropSubscriptions(state);
			state.lastDisplayValue = undefined;
			state.lastWriteValue = undefined;
			await this.applySubscriptions(state);
			return;
		}

		this.render(state);
	}

	override async onDialRotate(ev: DialRotateEvent<EncoderSettings>): Promise<void> {
		const state = this.states.get(ev.action.id);
		if (!state) return;
		const parsed = parseSettings(ev.payload.settings ?? {});
		state.parsed = parsed;

		const ticks = ev.payload.ticks;
		if (ticks === 0) return;

		const sign: 1 | -1 = ticks > 0 ? 1 : -1;
		const count = Math.min(Math.abs(ticks), MAX_COMMAND_TICKS);
		const useCoarse = ev.payload.pressed === true && parsed.coarseDelta !== undefined;

		if (parsed.rotateMode === "command") {
			await this.fireCommands(state, parsed, sign, count);
			return;
		}

		const step = (useCoarse ? (parsed.coarseDelta ?? parsed.delta) : parsed.delta) * count;
		await this.fireDataRefStep(state, parsed, sign, step);
	}

	override async onDialDown(ev: DialDownEvent<EncoderSettings>): Promise<void> {
		await this.handlePush(ev.action.id, ev.payload.settings ?? {});
	}

	override onDialUp(_ev: DialUpEvent<EncoderSettings>): Promise<void> {
		return Promise.resolve();
	}

	override async onTouchTap(ev: TouchTapEvent<EncoderSettings>): Promise<void> {
		await this.handlePush(ev.action.id, ev.payload.settings ?? {});
	}

	private async handlePush(actionId: string, settings: EncoderSettings): Promise<void> {
		const state = this.states.get(actionId);
		if (!state) return;
		const parsed = parseSettings(settings);
		state.parsed = parsed;

		if (parsed.rotateMode === "command") {
			if (!parsed.pushCommand) return;
			const snap = selectors.snapshot();
			const commandPath = substitutePlaceholders(parsed.pushCommand, snap);
			try {
				const id = await this.xplane.getCommandId(commandPath);
				await this.xplane.activateCommand(id);
				streamDeck.logger.info(`encoder: push activate ${commandPath} (id=${id})`);
			} catch (err) {
				streamDeck.logger.error(`encoder: push command failed: ${commandPath}`, err);
				await state.action.showAlert();
			}
			return;
		}

		if (parsed.coarseDelta === undefined) return;
		await this.fireDataRefStep(state, parsed, 1, parsed.coarseDelta);
	}

	private async fireCommands(
		state: ActionState,
		parsed: ParsedSettings,
		sign: 1 | -1,
		count: number,
	): Promise<void> {
		const path = sign > 0 ? parsed.commandCw : parsed.commandCcw;
		if (!path) {
			streamDeck.logger.warn(`encoder: ${sign > 0 ? "commandCw" : "commandCcw"} is empty`);
			await state.action.showAlert();
			return;
		}

		const snap = selectors.snapshot();
		const commandPath = substitutePlaceholders(path, snap);
		try {
			const id = await this.xplane.getCommandId(commandPath);
			for (let i = 0; i < count; i++) {
				await this.xplane.activateCommand(id);
			}
			streamDeck.logger.info(`encoder: activate ${commandPath} ×${count} (id=${id})`);
		} catch (err) {
			streamDeck.logger.error(`encoder: command failed: ${commandPath}`, err);
			await state.action.showAlert();
		}
	}

	private async fireDataRefStep(
		state: ActionState,
		parsed: ParsedSettings,
		sign: 1 | -1,
		stepMagnitude: number,
	): Promise<void> {
		if (!parsed.datarefPath) {
			streamDeck.logger.warn("encoder: datarefPath is empty");
			await state.action.showAlert();
			return;
		}
		if (!(stepMagnitude > 0)) {
			streamDeck.logger.warn("encoder: delta must be > 0");
			await state.action.showAlert();
			return;
		}

		try {
			const resolvedPath = substitutePlaceholders(parsed.datarefPath, selectors.snapshot());
			const { basePath, index } = parseDataRefPath(resolvedPath);
			const drId = await this.xplane.getDataRefId(basePath);
			const currentRaw =
				state.lastWriteValue !== undefined
					? state.lastWriteValue
					: applyIndex(await this.xplane.readDataRef(drId), index);
			const current = coerceNumber(currentRaw) ?? 0;

			let target = current + sign * stepMagnitude;
			if (parsed.minValue !== undefined && target < parsed.minValue) target = parsed.minValue;
			if (parsed.maxValue !== undefined && target > parsed.maxValue) target = parsed.maxValue;

			if (Math.abs(target - current) < TOLERANCE_FLOAT) {
				streamDeck.logger.info(
					`encoder: at endstop for ${resolvedPath} (value=${current})`,
				);
				if (!parsed.hideEndstopAlert) await state.action.showAlert();
				return;
			}

			await this.xplane.writeDataRef(drId, target, index);
			streamDeck.logger.info(`encoder: step ${resolvedPath} ${current} → ${target}`);
			state.lastWriteValue = target;
			if (resolveDisplayPath(parsed) === parsed.datarefPath) {
				state.lastDisplayValue = target;
				this.render(state);
			}
		} catch (err) {
			streamDeck.logger.error("encoder: dataref step failed", err);
			await state.action.showAlert();
		}
	}

	private async applySubscriptions(state: ActionState): Promise<void> {
		if (this.xplane.isOffline()) {
			await setOffline(state.action, state.parsed.label);
			return;
		}

		const displayPath = resolveDisplayPath(state.parsed);
		const writePath = state.parsed.rotateMode === "dataref" ? state.parsed.datarefPath : "";

		if (!displayPath) {
			await state.action
				.setFeedback({
					title: state.parsed.label,
					value: "",
				})
				.catch((err) => streamDeck.logger.warn("encoder: setFeedback failed", err));
		} else {
			await this.subscribePath(state, displayPath, "display");
		}

		if (writePath && writePath !== displayPath) {
			await this.subscribePath(state, writePath, "write");
		}
	}

	private async subscribePath(
		state: ActionState,
		path: string,
		kind: "display" | "write",
	): Promise<void> {
		const resolved = substitutePlaceholders(path, selectors.snapshot());
		const { basePath, index } = parseDataRefPath(resolved);
		try {
			const handle = await this.xplane.subscribe(basePath, (raw) => {
				try {
					const value = applyIndex(raw, index);
					if (kind === "display") {
						state.lastDisplayValue = value;
						if (
							state.parsed.rotateMode === "dataref" &&
							resolveDisplayPath(state.parsed) === state.parsed.datarefPath
						) {
							state.lastWriteValue = value;
						}
						this.render(state);
					} else {
						state.lastWriteValue = value;
					}
				} catch (err) {
					streamDeck.logger.warn(`encoder: index apply failed for ${path}`, err);
					if (kind === "display") {
						setNotFound(state.action, state.parsed.label).catch((e) =>
							streamDeck.logger.warn("encoder: setNotFound failed", e),
						);
					}
				}
			});
			if (kind === "display") state.displayHandle = handle;
			else state.writeHandle = handle;
		} catch (err) {
			streamDeck.logger.warn(`encoder: subscribe failed for ${path}`, err);
			if (kind === "display") {
				await setNotFound(state.action, state.parsed.label);
				await state.action.showAlert();
			}
		}
	}

	private dropSubscriptions(state: ActionState): void {
		if (state.displayHandle) {
			this.xplane.unsubscribe(state.displayHandle);
			state.displayHandle = undefined;
		}
		if (state.writeHandle) {
			this.xplane.unsubscribe(state.writeHandle);
			state.writeHandle = undefined;
		}
	}

	private render(state: ActionState): void {
		if (state.lastDisplayValue === undefined) return;
		const { parsed } = state;
		let valueText: string;
		if (parsed.formatMode === "enum") {
			if (!parsed.enumValid) {
				valueText = NOT_FOUND_SUFFIX;
			} else {
				const idx = toIndexInteger(state.lastDisplayValue, parsed.unitScale);
				if (idx === undefined) {
					valueText = NOT_FOUND_SUFFIX;
				} else {
					const label = parsed.enumLut.get(idx);
					if (label === undefined) return;
					valueText = label;
				}
			}
		} else {
			const formatted = formatDataRefValue(state.lastDisplayValue, {
				format: parsed.format,
				unitScale: parsed.unitScale,
				precision: parsed.precision,
				zeroSnap: parsed.zeroSnap,
			});
			valueText = parsed.unit ? `${formatted} ${parsed.unit}` : formatted;
		}
		state.action
			.setFeedback({
				title: parsed.label,
				value: valueText,
			})
			.catch((err) => streamDeck.logger.warn("encoder: setFeedback failed", err));
	}

	private onXPlaneOffline(): void {
		for (const state of this.states.values()) {
			this.dropSubscriptions(state);
			state.lastDisplayValue = undefined;
			state.lastWriteValue = undefined;
			setOffline(state.action, state.parsed.label).catch((err) =>
				streamDeck.logger.warn("encoder: setOffline failed", err),
			);
		}
	}

	private onXPlaneOnline(): void {
		for (const state of this.states.values()) {
			clearOffline(state.action)
				.then(() => this.applySubscriptions(state))
				.catch((err) => streamDeck.logger.warn("encoder: re-subscribe failed", err));
		}
	}

	private onSelectorsChanged(changed: ReadonlySet<string>): void {
		for (const state of this.states.values()) {
			const displayPath = resolveDisplayPath(state.parsed);
			const writePath = state.parsed.rotateMode === "dataref" ? state.parsed.datarefPath : "";
			const paths = [displayPath, writePath].filter(Boolean);
			const relevant = paths.some((p) =>
				extractPlaceholderKeys(p).some((k) => changed.has(k)),
			);
			if (!relevant) continue;
			this.dropSubscriptions(state);
			state.lastDisplayValue = undefined;
			state.lastWriteValue = undefined;
			this.applySubscriptions(state).catch((err) =>
				streamDeck.logger.warn("encoder: selector re-subscribe failed", err),
			);
		}
	}
}

function resolveDisplayPath(parsed: ParsedSettings): string {
	if (parsed.displayDatarefPath) return parsed.displayDatarefPath;
	if (parsed.rotateMode === "dataref") return parsed.datarefPath;
	return "";
}

function parseSettings(s: EncoderSettings): ParsedSettings {
	const formatMode: EncoderFormatMode = s.formatMode === "enum" ? "enum" : "numeric";
	const { enumLut, enumValid } = parseEnumMap(s.enumMap ?? "");
	const deltaRaw = toFiniteNumber(s.delta);
	const delta = deltaRaw !== undefined && deltaRaw > 0 ? deltaRaw : 1;
	const coarseRaw = toFiniteNumber(s.coarseDelta);
	const coarseDelta = coarseRaw !== undefined && coarseRaw > 0 ? coarseRaw : undefined;
	return {
		rotateMode: s.rotateMode === "command" ? "command" : "dataref",
		datarefPath: trimString(s.datarefPath),
		delta,
		coarseDelta,
		minValue: toFiniteNumber(s.minValue),
		maxValue: toFiniteNumber(s.maxValue),
		hideEndstopAlert: s.hideEndstopAlert === true,
		commandCw: trimString(s.commandCw),
		commandCcw: trimString(s.commandCcw),
		pushCommand: trimString(s.pushCommand),
		displayDatarefPath: trimString(s.displayDatarefPath),
		label: trimString(s.label),
		formatMode,
		format: normalizeFormat(s.format),
		unit: trimString(s.unit),
		unitScale: toFiniteNumber(s.unitScale),
		precision: toFiniteNumber(s.precision),
		enumLut,
		enumValid,
		zeroSnap: resolveZeroSnap(s.snapZero, s.zeroThreshold),
	};
}

function toIndexInteger(v: DataRefValue, scale?: number): number | undefined {
	const raw = coerceNumber(v);
	if (raw === undefined) return undefined;
	const scaled = scale !== undefined && Number.isFinite(scale) ? raw * scale : raw;
	return Math.round(scaled);
}
