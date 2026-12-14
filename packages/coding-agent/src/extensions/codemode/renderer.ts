/**
 * Presentation for the codemode tool.
 *
 * The call shows the script; the result lists the nested tool calls with their status as they
 * run and the cost of its model calls, followed by the script output without the "Script completed"
 * header, and the time the script has been running (`Elapsed`) or took (`Took`), like bash rows.
 * Collapsed after scrolling out, the row shows the latest nested tool calls, one per line, or without any the
 * final result line, instead of the script.
 * Nested calls are not separate tool rows because they never reach the model as tool calls.
 */

import { type Component, Container, Spacer, Text } from "@earendil-works/pi-tui";
import type { AgentToolResult, ToolDefinition } from "../../core/extensions/types.ts";
import { getTextOutput, replaceTabs, startToolTimer, str, toolTimerText } from "../../core/tools/render-utils.ts";
import { keyHint } from "../../modes/interactive/components/keybinding-hints.ts";
import { VisualLinePreview } from "../../modes/interactive/components/visual-truncate.ts";
import { CodeHighlighter, type Theme } from "../../modes/interactive/theme/theme.ts";
import type { CodemodeNestedCall, CodemodeToolDetails } from "./tool.ts";

const CODE_PREVIEW_LINES = 10;
const CALL_PREVIEW_COUNT = 8;
/** Lines a collapsed row lists calls on, including the line counting earlier calls when there are more. */
const COLLAPSED_CALL_LINES = 5;
const OUTPUT_PREVIEW_LINES = 5;
const COLLAPSED_ARGS_CHARS = 80;
const SCRIPT_HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;
/** The line `formatOutput` puts before each of several text items. */
const TEXT_ITEM_HEADER = /^==> text \d+\/\d+ <==$/;
const CONSOLE_OUTPUT_START = "<console_output>\n";
const CONSOLE_OUTPUT_END = "\n</console_output>";

/** Renderer state of a codemode row. */
interface CodemodeRenderState {
	// Progress, timer ticks and expanding redraw the call, so the row keeps the script's highlighting.
	scriptHighlighter?: CodeHighlighter;
}

function expandHint(theme: Theme, hidden: number, noun: string): string {
	return `${theme.fg("muted", `... (${hidden} more ${noun},`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

function formatDuration(ms: number | undefined): string {
	if (ms === undefined) return "";
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** Cents for larger amounts, two significant digits for the fractions of a cent classifier calls cost. */
function formatCost(cost: number): string {
	return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

function statusIcon(call: CodemodeNestedCall, theme: Theme): string {
	switch (call.status) {
		case "running":
			return theme.fg("warning", "…");
		case "ok":
			return theme.fg("success", "✓");
		case "error":
			return theme.fg("error", "✗");
		case "cancelled":
			return theme.fg("muted", "⊘");
	}
}

/** One line for a nested call: status, name, arguments (shortened to `maxArgsChars` when given), duration, cost. */
function formatCallLine(call: CodemodeNestedCall, theme: Theme, maxArgsChars?: number): string {
	const args =
		maxArgsChars !== undefined && call.args.length > maxArgsChars
			? `${call.args.slice(0, maxArgsChars - 3)}...`
			: call.args;
	const duration = formatDuration(call.durationMs);
	let line = `${statusIcon(call, theme)} ${theme.fg("toolTitle", call.name)}`;
	if (args) line += ` ${theme.fg("muted", args)}`;
	if (duration) line += ` ${theme.fg("dim", duration)}`;
	if (call.cost) line += ` ${theme.fg("dim", formatCost(call.cost))}`;
	return line;
}

function formatCall(call: CodemodeNestedCall, theme: Theme, expanded: boolean): string {
	// Collapsed rows wrap their lines, so long arguments are shortened to keep each call to about one line.
	const line = formatCallLine(call, theme, expanded ? undefined : COLLAPSED_ARGS_CHARS);
	if (expanded && call.error) return `${line}\n    ${theme.fg("error", call.error.split("\n").join("\n    "))}`;
	return line;
}

/**
 * The script output as shown: without the "Script completed\nWall time ...\nOutput:\n" header. Rejected input (invalid
 * options) has no header.
 */
function scriptOutput(result: AgentToolResult<CodemodeToolDetails | undefined>, showImages: boolean): string {
	const [first, ...rest] = result.content;
	const hasHeader = first?.type === "text" && SCRIPT_HEADER.test(first.text);
	return getTextOutput({ ...result, content: hasHeader ? rest : result.content }, showImages).trim();
}

/**
 * The last line the script produced as its result (returned value or `text()`), else its last console line. Console
 * lines come last in the output, after the result, in one `<console_output>` block.
 */
function finalOutputLine(output: string): string | undefined {
	const consoleStart = output.lastIndexOf(CONSOLE_OUTPUT_START);
	const hasConsole = consoleStart !== -1 && output.endsWith(CONSOLE_OUTPUT_END);
	const resultText = hasConsole ? output.slice(0, consoleStart) : output;
	const consoleText = hasConsole
		? output.slice(consoleStart + CONSOLE_OUTPUT_START.length, -CONSOLE_OUTPUT_END.length)
		: "";
	const lastLine = (text: string) =>
		text
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line && !TEXT_ITEM_HEADER.test(line))
			.at(-1);
	return lastLine(resultText) ?? lastLine(consoleText);
}

/** Fixed lines, neither wrapped nor cut: collapsed rows cut them to their width themselves. */
class Lines implements Component {
	private readonly lines: readonly string[];

	constructor(lines: readonly string[]) {
		this.lines = lines;
	}

	render(): readonly string[] {
		return this.lines;
	}

	invalidate(): void {}
}

export const codemodeRenderers: Pick<
	ToolDefinition<any, CodemodeToolDetails | undefined>,
	"renderCall" | "renderResult" | "renderCollapsed"
> = {
	renderCall(args, theme, context) {
		startToolTimer(context);
		// The code includes the `// @options:` line, so options show as part of the script.
		const code = str((args as { code?: unknown } | undefined)?.code);
		const title = theme.fg("toolTitle", theme.bold("codemode"));
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		if (code === null) {
			component.addChild(new Text(`${title} ${theme.fg("error", "[invalid arg]")}`, 0, 0));
			return component;
		}
		component.addChild(new Text(title, 0, 0));
		if (code) {
			const state = context.state as CodemodeRenderState;
			state.scriptHighlighter ??= new CodeHighlighter();
			const highlighted = state.scriptHighlighter
				.highlight(replaceTabs(code.replace(/\r/g, "").trimEnd()), "javascript")
				.join("\n");
			component.addChild(
				context.expanded
					? new Text(highlighted, 0, 0)
					: new VisualLinePreview({
							text: highlighted,
							maxVisualLines: CODE_PREVIEW_LINES,
							keep: "start",
							formatHint: (hidden) => expandHint(theme, hidden, "lines"),
						}),
			);
		}
		return component;
	},
	renderResult(result, options, theme, context) {
		const timerText = toolTimerText(context, options.isPartial);
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		const calls = result.details?.calls ?? [];
		if (calls.length > 0) {
			const shown = options.expanded ? calls : calls.slice(-CALL_PREVIEW_COUNT);
			const lines = shown.map((call) => formatCall(call, theme, options.expanded));
			if (shown.length < calls.length) {
				lines.unshift(
					`${theme.fg("muted", `... (${calls.length - shown.length} earlier calls,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`,
				);
			}
			// Collapsed rows hide earlier calls, so the total covers every call.
			const priced = calls.filter((call) => call.cost);
			if (priced.length > 1) {
				const total = priced.reduce((sum, call) => sum + (call.cost ?? 0), 0);
				lines.push(theme.fg("muted", `Model calls: ${formatCost(total)}`));
			}
			component.addChild(new Spacer(1));
			component.addChild(new Text(lines.join("\n"), 0, 0));
		}

		const output = options.isPartial ? "" : scriptOutput(result, context.showImages);
		if (output) {
			const color = context.isError ? "error" : "toolOutput";
			const styled = replaceTabs(output)
				.split("\n")
				.map((line) => theme.fg(color, line))
				.join("\n");
			component.addChild(new Spacer(1));
			if (options.expanded) {
				component.addChild(new Text(styled, 0, 0));
			} else {
				// Limit wrapped lines, not logical ones: script output is often one long JSON line.
				component.addChild(
					new VisualLinePreview({
						text: styled,
						maxVisualLines: OUTPUT_PREVIEW_LINES,
						keep: "start",
						formatHint: (hidden) => expandHint(theme, hidden, "lines"),
					}),
				);
				// The collapsed preview hides the truncation notice at the end, so name the file here.
				const fullOutputPath = result.details?.fullOutputPath;
				if (fullOutputPath) component.addChild(new Text(theme.fg("muted", `Full output: ${fullOutputPath}`), 0, 0));
			}
		}
		if (timerText) {
			component.addChild(new Spacer(1));
			component.addChild(new Text(theme.fg("muted", timerText), 0, 0));
		}
		return component;
	},
	renderCollapsed(result, theme, context) {
		// The script itself is what the full row starts with; collapsed, what it did says more: the tools it used,
		// one per line, else what it came to. The row cuts each line to its width.
		const calls = result?.details?.calls ?? [];
		if (calls.length > 0) {
			// Like the full row, keep the latest calls and count the earlier ones on a line of their own.
			const shown = calls.length > COLLAPSED_CALL_LINES ? calls.slice(-(COLLAPSED_CALL_LINES - 1)) : calls;
			const lines = shown.map((call) => formatCallLine(call, theme));
			if (shown.length < calls.length) {
				lines.unshift(theme.fg("muted", `... (${calls.length - shown.length} earlier calls)`));
			}
			return new Lines(lines);
		}
		const message =
			result && !context.isPartial
				? finalOutputLine(replaceTabs(scriptOutput(result, context.showImages)))
				: undefined;
		const title = theme.fg("toolTitle", theme.bold("codemode"));
		return new Lines([message ? `${title} ${theme.fg(context.isError ? "error" : "toolOutput", message)}` : title]);
	},
};
