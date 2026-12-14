import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	Markdown,
	type MarkdownTheme,
	MouseRegion,
	Spacer,
	stripTerminalSequences,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

/**
 * A Markdown block of the last update. The next update reuses it at the same position for the same kind of content, so
 * a streamed answer keeps the blocks it already rendered, also once the stream ends.
 */
interface MarkdownSlot {
	kind: "text" | "thinking" | "thinkingPreview";
	markdown: Markdown;
}

/**
 * The one line a hidden thinking run shows: the hidden-thinking label, then the first line of the rendered thinking
 * text, ending in an ellipsis when the thinking goes on.
 */
class ThinkingPreview implements Component {
	private readonly markdown: Markdown;
	private readonly label: string;
	private readonly paddingX: number;

	constructor(markdown: Markdown, label: string, paddingX: number) {
		this.markdown = markdown;
		this.label = label.trim();
		this.paddingX = paddingX;
	}

	render(width: number): readonly string[] {
		const label = this.label ? `${theme.italic(theme.fg("thinkingText", this.label))} ` : "";
		const contentWidth = Math.max(1, width - this.paddingX * 2);
		const lines = this.markdown
			.render(Math.max(1, contentWidth - visibleWidth(label)))
			.filter((line) => stripTerminalSequences(line).trim() !== "");
		const firstLine = lines[0] ?? "";
		// Markdown pads its lines to the full width; cut the padding so the ellipsis follows the text.
		const firstLineText = truncateToWidth(firstLine, visibleWidth(stripTerminalSequences(firstLine).trimEnd()), "");
		const preview = lines.length > 1 ? `${firstLineText}${theme.fg("thinkingText", "…")}` : firstLineText;
		return [" ".repeat(this.paddingX) + truncateToWidth(label + preview, contentWidth, "…")];
	}

	invalidate(): void {
		this.markdown.invalidate();
	}
}

/**
 * Component that renders a complete assistant message
 */
export class AssistantMessageComponent extends Container {
	private contentContainer: Container;
	private hideThinkingBlock: boolean;
	private markdownTheme: MarkdownTheme;
	private hiddenThinkingLabel: string;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private lastMessage?: AssistantMessage;
	private hasToolCalls = false;
	private isStreaming = false;
	private messageId?: string;
	private timestamp?: string;
	private thinkingVisibilityOverrides = new Map<number, boolean>();
	/** The shown (not hidden) thinking runs of the last update: their component in `contentContainer`, and run index. */
	private shownThinkingRuns = new Map<Component, number>();
	/**
	 * Called when a click shrank a thinking run, with the run's first line within the message, so the host can keep
	 * it in view: a run reaching above the viewport would otherwise shrink out of it.
	 */
	onClickShrink?: (component: Component, top: number) => void;
	private lastRenderWidth?: number;
	private markdownSlots: MarkdownSlot[] = [];
	private zoneLines?: { source: readonly string[]; lines: string[] };

	constructor(
		message?: AssistantMessage,
		hideThinkingBlock = false,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		hiddenThinkingLabel = "Thinking...",
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
	) {
		super();

		this.hideThinkingBlock = hideThinkingBlock;
		this.markdownTheme = markdownTheme;
		this.hiddenThinkingLabel = hiddenThinkingLabel;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;

		// Container for text/thinking content
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		if (message) {
			this.updateContent(message);
		}
	}

	override invalidate(): void {
		super.invalidate();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setHideThinkingBlock(hide: boolean): void {
		this.hideThinkingBlock = hide;
		this.thinkingVisibilityOverrides.clear();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setHiddenThinkingLabel(label: string): void {
		this.hiddenThinkingLabel = label;
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		// Markdown takes its padding at construction.
		this.markdownSlots = [];
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	/**
	 * Hide each shown thinking run that ends within the first `lineCount` lines of the last render, as clicking it
	 * does, so it shows only its label. Returns how many lines the message lost, so a caller can keep the content
	 * after it in place.
	 */
	collapseThinkingAbove(lineCount: number): number {
		if (!this.lastMessage || this.lastRenderWidth === undefined) return 0;
		const contentTop = this.renderedContentTop();
		let collapsed = false;
		for (const { component, top, height } of this.contentContainer.renderedChildRanges()) {
			if (contentTop + top + height > lineCount) break;
			const runIndex = this.shownThinkingRuns.get(component);
			if (runIndex === undefined) continue;
			this.thinkingVisibilityOverrides.set(runIndex, true);
			collapsed = true;
		}
		if (!collapsed) return 0;
		const heightBefore = this.render(this.lastRenderWidth).length;
		this.updateContent(this.lastMessage);
		return heightBefore - this.render(this.lastRenderWidth).length;
	}

	/** First line of `component`, a block of this message, in the last render. */
	private renderedTopOf(component: Component): number | undefined {
		for (const range of this.contentContainer.renderedChildRanges()) {
			if (range.component === component) return this.renderedContentTop() + range.top;
		}
		return undefined;
	}

	/** First line of the content blocks in the last render. */
	private renderedContentTop(): number {
		for (const range of this.renderedChildRanges()) {
			if (range.component === this.contentContainer) return range.top;
		}
		return 0;
	}

	override render(width: number): readonly string[] {
		this.lastRenderWidth = width;
		const lines = super.render(width);
		if (this.hasToolCalls || lines.length === 0) {
			return lines;
		}

		// Container output is shared across frames; copy it once per change instead of mutating it.
		if (this.zoneLines?.source !== lines) {
			const zoned = [...lines];
			zoned[0] = OSC133_ZONE_START + zoned[0];
			zoned[zoned.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + zoned[zoned.length - 1];
			this.zoneLines = { source: lines, lines: zoned };
		}
		return this.zoneLines.lines;
	}

	private createThinkingMarkdown(thinking: string, paddingX: number): Markdown {
		return new Markdown(
			thinking,
			paddingX,
			0,
			this.markdownTheme,
			{
				color: (text: string) => theme.fg("thinkingText", text),
				italic: true,
			},
			{
				transform: createMarkdownTransform(
					"assistant-thinking",
					() => this.isStreaming,
					this.markdownTransformers,
					this.messageId,
					this.timestamp,
				),
			},
		);
	}

	updateContent(message: AssistantMessage, isStreaming = this.isStreaming): void {
		this.lastMessage = message;
		this.isStreaming = isStreaming;

		// Clear content container
		this.contentContainer.clear();
		this.shownThinkingRuns.clear();
		const previousSlots = this.markdownSlots;
		this.markdownSlots = [];
		const markdownBlock = (kind: MarkdownSlot["kind"], text: string, create: () => Markdown): Markdown => {
			const slot = previousSlots[this.markdownSlots.length];
			const markdown = slot?.kind === kind ? slot.markdown : create();
			markdown.setText(text);
			this.markdownSlots.push({ kind, markdown });
			return markdown;
		};

		// Spacers are added lazily, right before the next visible content block. This puts a blank
		// line before the first visible block and after each visible thinking run that is followed
		// by more visible content, while hidden thinking runs without a label contribute nothing.
		let needsSpacer = true;
		const addVisibleChild = (child: Component) => {
			if (needsSpacer) {
				this.contentContainer.addChild(new Spacer(1));
				needsSpacer = false;
			}
			this.contentContainer.addChild(child);
		};

		// Render content in order
		let thinkingRunIndex = 0;
		for (let i = 0; i < message.content.length; i++) {
			const content = message.content[i];
			if (content.type === "text" && content.text.trim()) {
				// Assistant text messages with no background - trim the text
				// Set paddingY=0 to avoid extra spacing before tool executions
				const text = content.text.trim();
				addVisibleChild(
					markdownBlock(
						"text",
						text,
						() =>
							new Markdown(text, this.outputPad, 0, this.markdownTheme, undefined, {
								transform: createMarkdownTransform(
									"assistant",
									() => this.isStreaming,
									this.markdownTransformers,
									this.messageId,
									this.timestamp,
								),
							}),
					),
				);
			} else if (content.type === "thinking") {
				const thinkingBlocks: string[] = [];
				for (; i < message.content.length; i++) {
					const thinkingContent = message.content[i];
					if (thinkingContent.type !== "thinking") {
						break;
					}
					const thinking = thinkingContent.thinking.trim();
					if (thinking) {
						thinkingBlocks.push(thinking);
					}
				}
				i--;

				if (thinkingBlocks.length === 0) {
					continue;
				}

				const runIndex = thinkingRunIndex++;
				const hidden = this.thinkingVisibilityOverrides.get(runIndex) ?? this.hideThinkingBlock;
				const thinking = thinkingBlocks.join("\n\n");
				// A hidden run keeps its first line, so collapsing it never hides what the model was thinking about.
				// The preview renders without padding: ThinkingPreview pads the line it builds from it.
				const thinkingComponent = hidden
					? new ThinkingPreview(
							markdownBlock("thinkingPreview", thinking, () => this.createThinkingMarkdown(thinking, 0)),
							this.hiddenThinkingLabel,
							this.outputPad,
						)
					: markdownBlock("thinking", thinking, () => this.createThinkingMarkdown(thinking, this.outputPad));
				const thinkingRegion: Component = new MouseRegion(thinkingComponent, (event) => {
					if (event.type !== "click" || event.button !== "left") return undefined;
					// Hiding shrinks the run to one line; read its position before the update replaces it.
					const runTop = hidden ? undefined : this.renderedTopOf(thinkingRegion);
					this.thinkingVisibilityOverrides.set(runIndex, !hidden);
					if (this.lastMessage) this.updateContent(this.lastMessage);
					if (runTop !== undefined) this.onClickShrink?.(this, runTop);
					return { handled: true };
				});
				if (!hidden) this.shownThinkingRuns.set(thinkingRegion, runIndex);
				addVisibleChild(thinkingRegion);
				// Add spacing only when another visible assistant content block follows.
				// This avoids a superfluous blank line before separately-rendered tool execution blocks.
				needsSpacer = true;
			}
		}

		// Check if incomplete/failed - show after partial content.
		// For aborted/error tool calls, tool execution components show the error.
		// Length stops can happen before a tool call is complete, so surface them here too.
		const hasToolCalls = message.content.some((c) => c.type === "toolCall");
		this.hasToolCalls = hasToolCalls;
		if (message.stopReason === "length") {
			this.contentContainer.addChild(new Spacer(1));
			this.contentContainer.addChild(
				new Text(theme.fg("error", "Response was truncated before completion."), this.outputPad, 0),
			);
		} else if (!hasToolCalls) {
			if (message.stopReason === "aborted") {
				const abortMessage =
					message.errorMessage && message.errorMessage !== "Request was aborted"
						? message.errorMessage
						: "Operation aborted";
				this.contentContainer.addChild(new Spacer(1));
				this.contentContainer.addChild(new Text(theme.fg("error", abortMessage), this.outputPad, 0));
			} else if (message.stopReason === "error") {
				const errorMsg = message.errorMessage || "Unknown error";
				this.contentContainer.addChild(new Spacer(1));
				this.contentContainer.addChild(new Text(theme.fg("error", `Error: ${errorMsg}`), this.outputPad, 0));
			}
		}
	}
}
