import {
	Box,
	type Component,
	Container,
	getActiveStyleAnsi,
	getCapabilities,
	Image,
	Spacer,
	sliceByColumn,
	stripTerminalSequences,
	Text,
	type TUI,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { ToolDefinition, ToolRenderContext, ToolRenderers } from "../../../core/extensions/types.ts";

/** What this component needs from a tool: how to draw it, without executing it. */
export type { ToolRenderers };

import { formatToolCallWithArgs, getTextOutput as getRenderedTextOutput } from "../../../core/tools/render-utils.ts";
import { ensurePngTranscoder } from "../../../utils/image-convert.ts";
import { type ThemeBg, theme } from "../theme/theme.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";

const FALLBACK_PREVIEW_LINES = 10;
/**
 * Width to render a call at to read its first line unwrapped. Wider than any terminal: a line that still wraps here is
 * cut to the row's width anyway.
 */
const UNWRAPPED_WIDTH = 10_000;
/**
 * Lines at the top of an open row, from its first line with text (the header), where a click collapses it; the row's
 * padding above the header belongs to the top too. The header alone is a small target.
 */
const COLLAPSE_CLICK_LINES = 3;

function hasVisibleText(line: string): boolean {
	return stripTerminalSequences(line).trim() !== "";
}

export interface ToolExecutionOptions {
	showImages?: boolean;
	imageWidthCells?: number;
	outputPad?: number;
}

export class ToolExecutionComponent extends Container {
	private contentBox: Box;
	private contentText: Text;
	private selfRenderContainer: Container;
	private selfRenderHeight = 0;
	private callRendererComponent?: Component;
	private resultRendererComponent?: Component;
	private rendererState: any = {};
	private imageComponents: Image[] = [];
	/** Inputs of imageComponents, so updateDisplay can reuse images and keep their converted PNG data. */
	private imageSources: Array<{ data: string; mimeType: string; widthCells: number }> = [];
	private imageSpacers: Spacer[] = [];
	private toolName: string;
	private toolCallId: string;
	private args: any;
	private expanded = false;
	private showImages: boolean;
	private imageWidthCells: number;
	private outputPad: number;
	private isPartial = true;
	private toolDefinition?: ToolRenderers;
	private ui: TUI;
	private cwd: string;
	private executionStarted = false;
	private argsComplete = false;
	/** `updateArgs()` ran since the last display update; the next render applies it. */
	private argsPending = false;
	private result?: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		isError: boolean;
		details?: any;
		durationMs?: number;
	};
	private hideComponent = false;
	/**
	 * The row scrolled out of the fullscreen transcript's viewport and shows its collapsed display until clicked.
	 * Expanded rows (Ctrl+O or a click) ignore it and show their full output.
	 */
	private collapsed = false;
	/**
	 * Called when a click shrank the row, with the line within it where the shrunk part starts, so the host can keep
	 * that part in view: a row reaching above the viewport would otherwise shrink out of it.
	 */
	onClickShrink?: (component: Component, top: number) => void;
	/** A collapsed row starts with a blank line, separating it from the content before it. */
	private collapsedSeparated = false;
	/** Lines of the last render as displayed, collapsed or not. */
	private lastDisplayedLines: readonly string[] = [];
	/** Lines and width of the last full (uncollapsed) render, to tell how many lines collapsing removes. */
	private lastRowLines: readonly string[] = [];
	private lastRenderWidth = 0;
	/** The component showing the row's result, if any: the body whose clicks toggle the expansion. */
	private resultDisplay?: Component;
	/** The tool's `renderCollapsed` output, if it has one. */
	private collapsedRendererComponent?: Component;
	/** Background of the row's default shell for its current state, also used for collapsed lines. */
	private rowBg: ThemeBg = "toolPendingBg";
	/**
	 * The call's first line, unwrapped, for the collapsed header, measured once per display update: rendering the call
	 * at another width every frame would discard its render cache each time.
	 */
	private unwrappedCallHeader?: { displayUpdate: number; line: string | undefined };
	/** Counts display updates, which rebuild the call component, so measurements of it know when they are stale. */
	private displayUpdate = 0;

	constructor(
		toolName: string,
		toolCallId: string,
		args: any,
		options: ToolExecutionOptions = {},
		toolDefinition: ToolRenderers | ToolDefinition<any, any, any> | undefined,
		ui: TUI,
		cwd: string,
	) {
		super();
		this.toolName = toolName;
		this.toolCallId = toolCallId;
		this.args = args;
		this.toolDefinition = toolDefinition;
		this.showImages = options.showImages ?? true;
		this.imageWidthCells = options.imageWidthCells ?? 60;
		this.outputPad = options.outputPad ?? 1;
		this.ui = ui;
		this.cwd = cwd;

		this.addChild(new Spacer(1));

		// Always create all shell variants. contentBox is used for default renderer-based composition.
		// selfRenderContainer is used when the tool renders its own framing.
		// contentText is reserved for generic fallback rendering when no tool definition exists.
		this.contentBox = new Box(1, 1, (text: string) => theme.bg("toolPendingBg", text));
		this.contentText = new Text("", 1, 1, (text: string) => theme.bg("toolPendingBg", text));
		this.selfRenderContainer = new Container();

		if (this.hasRendererDefinition()) {
			this.addChild(this.getRenderShell() === "self" ? this.selfRenderContainer : this.contentBox);
		} else {
			this.addChild(this.contentText);
		}

		this.updateDisplay();
	}

	private getCallRenderer(): ToolDefinition<any, any>["renderCall"] | undefined {
		return this.toolDefinition?.renderCall;
	}

	private getResultRenderer(): ToolDefinition<any, any>["renderResult"] | undefined {
		return this.toolDefinition?.renderResult;
	}

	private hasRendererDefinition(): boolean {
		return this.toolDefinition !== undefined;
	}

	private getRenderShell(): "default" | "self" {
		return this.toolDefinition?.renderShell ?? "default";
	}

	private getRenderContext(lastComponent: Component | undefined): ToolRenderContext {
		return {
			args: this.args,
			toolCallId: this.toolCallId,
			invalidate: () => {
				this.invalidate();
				this.ui.requestRender();
			},
			lastComponent,
			state: this.rendererState,
			cwd: this.cwd,
			executionStarted: this.executionStarted,
			argsComplete: this.argsComplete,
			isPartial: this.isPartial,
			expanded: this.expanded,
			showImages: this.showImages,
			isError: this.result?.isError ?? false,
			durationMs: this.isPartial ? undefined : this.result?.durationMs,
			outputPad: this.outputPad,
			keyText,
			keyHint,
		};
	}

	private createCallFallback(): Component {
		return new Text(formatToolCallWithArgs(this.toolName, this.args, theme, this.expanded), 0, 0);
	}

	private createResultFallback(): Component | undefined {
		const output = this.getTextOutput();
		if (!output) {
			return undefined;
		}

		const lines = output.split("\n");
		const displayLines = this.expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
		const remaining = lines.length - displayLines.length;
		let text = displayLines.map((line) => theme.fg("toolOutput", line)).join("\n");
		if (remaining > 0) {
			text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
		}
		return new Text(text, 0, 0);
	}

	/** Show `component` as the row's result, the output under its call. */
	private addResultDisplay(container: Box | Container, component: Component): void {
		this.resultDisplay = component;
		container.addChild(component);
	}

	/** The row shows output under its call. */
	private hasVisibleResult(): boolean {
		if (this.imageComponents.length > 0) return true;
		const width =
			this.getRenderShell() === "self" ? this.lastRenderWidth : this.collapsedContentWidth(this.lastRenderWidth);
		return this.resultDisplay?.render(width).some(hasVisibleText) ?? false;
	}

	/**
	 * Apply a click at row line `y`, which removes what was clicked: a collapsed row opens; a click on the row's top
	 * (through `COLLAPSE_CLICK_LINES` lines from the header) collapses it, also from expanded; below the top, a click expands
	 * an open row and returns an expanded one to open. A row without output under its call has nothing below its top
	 * to click, so its top expands it. Returns whether the click changed the row.
	 */
	private handleRowClick(y: number): boolean {
		if (this.isCollapsed) {
			this.collapsed = false;
		} else if (y <= this.collapseClickEnd() && this.hasVisibleResult()) {
			this.collapsed = true;
			// A row collapsed in view follows other content, like a row with its full display does.
			this.collapsedSeparated = true;
			if (this.expanded) this.setExpanded(false);
			this.onClickShrink?.(this, 0);
		} else if (this.expanded) {
			this.setExpanded(false);
			this.onClickShrink?.(this, 0);
		} else if (this.result) {
			this.setExpanded(true);
		} else {
			return false;
		}
		this.ui.requestRender();
		return true;
	}

	/** Last row line a click collapses the row from: `COLLAPSE_CLICK_LINES` lines from its first line with text. */
	private collapseClickEnd(): number {
		return this.lastRowLines.findIndex(hasVisibleText) + COLLAPSE_CLICK_LINES - 1;
	}

	/**
	 * Show new partial arguments. Applied at the next render, so a call streaming many argument deltas between two
	 * frames runs its renderer once per frame, not once per delta (#9265).
	 */
	updateArgs(args: any): void {
		this.args = args;
		this.argsPending = true;
		this.ui.requestRender();
	}

	markExecutionStarted(): void {
		this.executionStarted = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	setArgsComplete(): void {
		this.argsComplete = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	updateResult(
		result: {
			content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
			details?: any;
			isError: boolean;
			/** Execution time of a final result. */
			durationMs?: number;
		},
		isPartial = false,
	): void {
		this.result = result;
		this.isPartial = isPartial;
		this.updateDisplay();
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.updateDisplay();
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.updateDisplay();
	}

	setShowImages(show: boolean): void {
		this.showImages = show;
		this.updateDisplay();
	}

	setImageWidthCells(width: number): void {
		this.imageWidthCells = Math.max(1, Math.floor(width));
		this.updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.updateDisplay();
	}

	/** The row shows its collapsed display, i.e. it is collapsed and not expanded. */
	get isCollapsed(): boolean {
		return this.collapsed && !this.expanded;
	}

	/**
	 * Show the collapsed display from now on, unless the row is expanded, after a blank line when `separated`. Returns
	 * how many lines the row lost, measured on its last render, so a caller can keep the content after it in place.
	 */
	collapse(separated: boolean): number {
		if (this.collapsed && this.collapsedSeparated === separated) return 0;
		this.collapsed = true;
		this.collapsedSeparated = separated;
		return this.lastDisplayedLines.length - this.displayedLines(this.lastRowLines, this.lastRenderWidth).length;
	}

	override render(width: number): readonly string[] {
		const lines = this.renderRow(width);
		this.lastRowLines = lines;
		this.lastRenderWidth = width;
		const displayed = this.displayedLines(lines, width);
		this.lastDisplayedLines = displayed;
		return displayed;
	}

	/**
	 * The row as shown: in full, or collapsed, after a blank line when `collapsedSeparated`. Collapsed, the row shows
	 * the tool's `renderCollapsed` lines, else the first line with visible text, which is the call's header. Rows
	 * without visible text stay as they are.
	 */
	private displayedLines(rowLines: readonly string[], width: number): readonly string[] {
		if (!this.isCollapsed) return rowLines;
		const lines = this.renderCollapsedLines(width) ?? this.collapsedHeaderLines(rowLines, width);
		if (lines === undefined) return rowLines;
		return this.collapsedSeparated ? ["", ...lines] : lines;
	}

	/**
	 * The built-in collapsed display: the row's first line with visible text, the call's header. In the default shell,
	 * a call that renders more lines (a long or multi-line command) gets an ellipsis, so a cut header does not read as
	 * the whole call.
	 */
	private collapsedHeaderLines(rowLines: readonly string[], width: number): string[] | undefined {
		const header = rowLines.find(hasVisibleText);
		if (header === undefined) return undefined;
		const callHeader = this.getUnwrappedCallHeader();
		return [callHeader === undefined ? header : this.frameCollapsedLine(callHeader, width)];
	}

	/**
	 * In the default shell, the call's first line as written, without the wrapping that would hide that it continues:
	 * framed, it gets an ellipsis exactly when it is too long for the row.
	 */
	private getUnwrappedCallHeader(): string | undefined {
		if (!this.hasRendererDefinition() || this.getRenderShell() !== "default" || !this.callRendererComponent) {
			return undefined;
		}
		if (this.unwrappedCallHeader?.displayUpdate !== this.displayUpdate) {
			const line = this.callRendererComponent.render(UNWRAPPED_WIDTH).find(hasVisibleText);
			// Text pads its lines to the width; drop the padding.
			const text =
				line === undefined
					? undefined
					: truncateToWidth(line, visibleWidth(stripTerminalSequences(line).trimEnd()), "");
			this.unwrappedCallHeader = { displayUpdate: this.displayUpdate, line: text };
		}
		return this.unwrappedCallHeader.line;
	}

	private updateCollapsedRenderer(): void {
		const renderer = this.toolDefinition?.renderCollapsed;
		if (!renderer) return;
		try {
			this.collapsedRendererComponent = renderer(
				this.result && { content: this.result.content as any, details: this.result.details },
				theme,
				this.getRenderContext(this.collapsedRendererComponent),
			);
		} catch {
			// Like a failing call or result renderer, fall back to the built-in collapsed display: the header line.
			this.collapsedRendererComponent = undefined;
		}
	}

	/**
	 * The tool's `renderCollapsed` lines in the default shell's padding and background, each cut to the width rather
	 * than wrapped. Undefined without that renderer or when it renders nothing.
	 */
	private renderCollapsedLines(width: number): string[] | undefined {
		const lines = this.collapsedRendererComponent?.render(this.collapsedContentWidth(width));
		if (!lines || lines.length === 0) return undefined;
		return lines.map((line) => this.frameCollapsedLine(line, width));
	}

	/** Width inside the default shell's horizontal padding. */
	private collapsedContentWidth(width: number): number {
		return Math.max(1, width - this.outputPad * 2);
	}

	/**
	 * `line` cut to fit, in the default shell's padding and background. A cut line ends in an ellipsis styled like the
	 * text it replaces.
	 */
	private frameCollapsedLine(line: string, width: number): string {
		const padding = " ".repeat(this.outputPad);
		const contentWidth = this.collapsedContentWidth(width);
		let content = line;
		if (visibleWidth(line) > contentWidth) {
			// truncateToWidth resets all styling before its ellipsis; append one in the style active at the cut instead.
			const keptWidth = contentWidth - 1;
			const style = getActiveStyleAnsi(sliceByColumn(line, 0, keptWidth, true));
			// The reset ends the style before the padding, where underline or inverse would otherwise show.
			content = `${truncateToWidth(line, keptWidth, "")}${style}…\x1b[0m`;
		}
		// Cutting ends the kept text with full resets, which would also end the background; restore it after each.
		const background = theme.getBgAnsi(this.rowBg);
		const framed = truncateToWidth(content, contentWidth, "", true).replace(/\x1b\[0m/g, `\x1b[0m${background}`);
		return theme.bg(this.rowBg, padding + framed + padding);
	}

	private renderRow(width: number): readonly string[] {
		if (this.argsPending) this.updateDisplay();
		if (this.hideComponent) {
			return [];
		}

		if (this.hasRendererDefinition() && this.getRenderShell() === "self") {
			const contentLines = this.selfRenderContainer.render(width);
			this.selfRenderHeight = contentLines.length;
			if (contentLines.length === 0 && this.imageComponents.length === 0) {
				return [];
			}

			const lines: string[] = [];
			if (contentLines.length > 0) {
				lines.push("");
				// Append in a loop: spreading hundreds of thousands of wrapped lines exceeds V8's argument limit.
				for (const line of contentLines) lines.push(line);
			}
			for (let i = 0; i < this.imageComponents.length; i++) {
				const spacer = this.imageSpacers[i];
				if (spacer) {
					lines.push(...spacer.render(width));
				}
				const imageComponent = this.imageComponents[i];
				if (imageComponent) {
					lines.push(...imageComponent.render(width));
				}
			}
			return lines;
		}

		return super.render(width);
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		// Components in an open row that handle their own clicks keep them. A collapsed row shows none of its
		// components, so the click is the row's.
		if (!this.isCollapsed) {
			const contentResult = this.dispatchMouseToContent(event);
			if (contentResult) return contentResult;
		}
		if (event.type !== "click" || event.button !== "left") return undefined;
		// Empty lines, the gap before the row and before images, show none of the row's background: they read as space
		// between rows, not as part of this one.
		if (this.lastDisplayedLines[event.y] === "" || !this.handleRowClick(event.y)) return undefined;
		return {
			handled: true,
			target: {
				component: this,
				originX: event.screenX - event.x,
				originY: event.screenY - event.y,
				width: event.width,
				height: event.height,
			},
		};
	}

	private dispatchMouseToContent(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		if (!this.hasRendererDefinition() || this.getRenderShell() !== "self") return super.handleMouse(event);
		if (event.y <= 0 || event.y > this.selfRenderHeight) return undefined;
		return this.selfRenderContainer.handleMouse({
			...event,
			y: event.y - 1,
			height: this.selfRenderHeight,
		});
	}

	private updateDisplay(): void {
		this.argsPending = false;
		this.displayUpdate += 1;
		const rowBg: ThemeBg = this.isPartial ? "toolPendingBg" : this.result?.isError ? "toolErrorBg" : "toolSuccessBg";
		const bgFn = (text: string) => theme.bg(rowBg, text);

		let hasContent = false;
		this.hideComponent = false;
		if (this.hasRendererDefinition()) {
			const renderContainer = this.getRenderShell() === "self" ? this.selfRenderContainer : this.contentBox;
			if (renderContainer instanceof Box) {
				renderContainer.setBgFn(bgFn);
				renderContainer.setPaddingX(this.outputPad);
			}
			renderContainer.clear();
			this.resultDisplay = undefined;

			const callRenderer = this.getCallRenderer();
			if (!callRenderer) {
				renderContainer.addChild(this.createCallFallback());
				hasContent = true;
			} else {
				try {
					const component = callRenderer(this.args, theme, this.getRenderContext(this.callRendererComponent));
					this.callRendererComponent = component;
					renderContainer.addChild(component);
					hasContent = true;
				} catch {
					this.callRendererComponent = undefined;
					renderContainer.addChild(this.createCallFallback());
					hasContent = true;
				}
			}

			if (this.result) {
				const resultRenderer = this.getResultRenderer();
				if (!resultRenderer) {
					const component = this.createResultFallback();
					if (component) {
						this.addResultDisplay(renderContainer, component);
						hasContent = true;
					}
				} else {
					try {
						const component = resultRenderer(
							{ content: this.result.content as any, details: this.result.details },
							{ expanded: this.expanded, isPartial: this.isPartial },
							theme,
							this.getRenderContext(this.resultRendererComponent),
						);
						this.resultRendererComponent = component;
						this.addResultDisplay(renderContainer, component);
						hasContent = true;
					} catch {
						this.resultRendererComponent = undefined;
						const component = this.createResultFallback();
						if (component) {
							this.addResultDisplay(renderContainer, component);
							hasContent = true;
						}
					}
				}
			}
		} else {
			this.contentText.setCustomBgFn(bgFn);
			this.contentText.setPaddingX(this.outputPad);
			this.contentText.setText(this.formatToolExecution());
			hasContent = true;
		}
		this.rowBg = rowBg;
		this.updateCollapsedRenderer();

		const previousImages = this.imageComponents;
		const previousSources = this.imageSources;
		for (const img of this.imageComponents) {
			this.removeChild(img);
		}
		this.imageComponents = [];
		this.imageSources = [];
		for (const spacer of this.imageSpacers) {
			this.removeChild(spacer);
		}
		this.imageSpacers = [];

		if (this.result) {
			const imageBlocks = this.result.content.filter((c) => c.type === "image");
			const caps = getCapabilities();
			for (const img of imageBlocks) {
				if (caps.images && this.showImages && img.data && img.mimeType) {
					const spacer = new Spacer(1);
					this.addChild(spacer);
					this.imageSpacers.push(spacer);
					const source = { data: img.data, mimeType: img.mimeType, widthCells: this.imageWidthCells };
					const index = this.imageComponents.length;
					const previous = previousSources[index];
					const imageComponent =
						previous?.data === source.data &&
						previous.mimeType === source.mimeType &&
						previous.widthCells === source.widthCells
							? previousImages[index]
							: new Image(
									source.data,
									source.mimeType,
									{ fallbackColor: (s: string) => theme.fg("toolOutput", s) },
									{ maxWidthCells: source.widthCells },
								);
					if (source.mimeType !== "image/png") {
						ensurePngTranscoder(() => {
							this.invalidate();
							this.ui.requestRender();
						});
					}
					this.imageComponents.push(imageComponent);
					this.imageSources.push(source);
					this.addChild(imageComponent);
				}
			}
		}

		if (this.hasRendererDefinition() && !hasContent && this.imageComponents.length === 0) {
			this.hideComponent = true;
		}
	}

	private getTextOutput(): string {
		return getRenderedTextOutput(this.result, this.showImages);
	}

	private formatToolExecution(): string {
		let text = theme.fg("toolTitle", theme.bold(this.toolName));
		const content = JSON.stringify(this.args, null, 2);
		if (content) {
			text += `\n\n${content}`;
		}
		const output = this.getTextOutput();
		if (output) {
			text += `\n${output}`;
		}
		return text;
	}
}
