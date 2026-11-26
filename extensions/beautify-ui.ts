/**
 * pi-neat-ui extension
 *
 * - 美化 Header / Footer / Widget / Working indicator
 * - 默认折叠工具输出：保留调用行 + 结果摘要，隐藏大段细节
 * - /neat-tools：compact / verbose
 * - /neat-style：compact / spacious（header 与工具提示的疏密）
 * - /neat-statusline：on / off / style=blocks|flat|stem（statusline 样式）
 * - /neat-theme：切换已发现主题
 */

import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const LOGO = [
	"",
	"  ╭─ pi-neat-ui ─╮",
	"  │  UI polish   │",
	"  ╰──────────────╯",
	"",
];

type ToolStyle = "compact" | "spacious";
type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;
type StatuslineBlockName = "header" | "directory" | "git" | "runtime" | "meter";

type BuiltInToolDefinitions = ReturnType<typeof createBuiltInToolDefinitions>;

interface RuntimeState {
	activeTools: Map<string, number>;
	lastCompletedTool?: string;
	isStreaming: boolean;
	thinkingLevel: ThinkingLevel;
	startedAt: number;
	requestRender?: () => void;
}

interface TokenTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

interface StatuslineSegment {
	text: string;
	block: StatuslineBlockName;
	emphasis?: boolean;
}

const toolDefinitionCache = new Map<string, BuiltInToolDefinitions>();

function createBuiltInToolDefinitions(cwd: string) {
	return {
		read: createReadToolDefinition(cwd),
		bash: createBashToolDefinition(cwd),
		edit: createEditToolDefinition(cwd),
		write: createWriteToolDefinition(cwd),
		find: createFindToolDefinition(cwd),
		grep: createGrepToolDefinition(cwd),
		ls: createLsToolDefinition(cwd),
	};
}

function getBuiltInToolDefinitions(cwd: string) {
	let definitions = toolDefinitionCache.get(cwd);
	if (!definitions) {
		definitions = createBuiltInToolDefinitions(cwd);
		toolDefinitionCache.set(cwd, definitions);
	}
	return definitions;
}

function shortenPath(path: string): string {
	const home = process.env.HOME;
	if (home && path.startsWith(home)) {
		return `~${path.slice(home.length) || "/"}`;
	}
	return path || ".";
}

function textResult(result: { content: Array<{ type: string; text?: string }> }) {
	const content = result.content.find((item) => item.type === "text");
	return content?.text ?? "";
}

function nonEmptyLineCount(text: string) {
	return text.split("\n").filter((line) => line.trim().length > 0).length;
}

function renderFullText(text: string, theme: any) {
	if (!text) return new Text("", 0, 0);
	const output = text
		.split("\n")
		.map((line) => theme.fg("toolOutput", line))
		.join("\n");
	return new Text(`\n${output}`, 0, 0);
}

function countDiff(diff: string | undefined) {
	let additions = 0;
	let removals = 0;
	for (const line of (diff ?? "").split("\n")) {
		if (line.startsWith("+") && !line.startsWith("+++")) additions++;
		if (line.startsWith("-") && !line.startsWith("---")) removals++;
	}
	return { additions, removals };
}

function toolHint(theme: any, style: ToolStyle) {
	const pad = style === "spacious" ? "  " : " ";
	return `${pad}${theme.fg("accent", "•")} ${theme.fg("dim", "ctrl+o 展开工具 · /neat-tools · /neat-style · /neat-theme")}`;
}

function buildHeader(theme: any, style: ToolStyle) {
	const color = style === "spacious" ? "toolOutput" : "accent";
	const logo = LOGO.map((line) => (line ? theme.fg(color, line) : line));
	const title = `${theme.fg("accent", "pi-neat-ui")} ${theme.fg("dim", "美化界面 + 主题套件")}`;
	return {
		render() {
			return style === "spacious" ? [...logo, title, ""] : [...logo.slice(1), title];
		},
		invalidate() {},
	};
}

// Statusline style inspired by @narumitw/pi-statusline (MIT, see NOTICE.md).
const TOKYO_NIGHT_COLORS = {
	lead: "#a3aed2",
	header: { fg: "#090c0c", bg: "#a3aed2" },
	directory: { fg: "#e3e5e5", bg: "#769ff0" },
	git: { fg: "#769ff0", bg: "#394260" },
	runtime: { fg: "#769ff0", bg: "#212736" },
	meter: { fg: "#a0a9cb", bg: "#1d2230" },
	extensionSeparator: "#394260",
};

const STATUSLINE_BLOCK_ORDER: StatuslineBlockName[] = ["header", "directory", "git", "runtime", "meter"];

function ansiStyle(text: string, colors: { fg?: string; bg?: string }) {
	const codes = [
		colors.fg ? trueColorCode("38", colors.fg) : undefined,
		colors.bg ? trueColorCode("48", colors.bg) : undefined,
	].filter((code): code is string => code !== undefined);
	if (codes.length === 0) return text;
	return `\u001b[${codes.join(";")}m${text}\u001b[0m`;
}

function ansiFg(hex: string, text: string) {
	return ansiStyle(text, { fg: hex });
}

function trueColorCode(prefix: "38" | "48", hex: string) {
	const normalized = hex.replace(/^#/, "");
	const red = Number.parseInt(normalized.slice(0, 2), 16);
	const green = Number.parseInt(normalized.slice(2, 4), 16);
	const blue = Number.parseInt(normalized.slice(4, 6), 16);
	return `${prefix};2;${red};${green};${blue}`;
}

function getStatuslineBlockColors(block: StatuslineBlockName) {
	return TOKYO_NIGHT_COLORS[block];
}

const STATUSLINE_LEAD = "░▒▓";
const STATUSLINE_ARROW = "\uE0B4";
const STATUSLINE_STEM = "▎";
const STATUSLINE_CELL_GAP = 1;
/** flat 样式的块间分隔符 */
const STATUSLINE_FLAT_GAP = " · ";
/** stem 样式的块间间隔：两格留白 + 块首竖条 */
const STATUSLINE_STEM_GAP = `  ${STATUSLINE_STEM}`;

type StatuslineStyle = "blocks" | "flat" | "stem";

const STATUSLINE_STYLES: StatuslineStyle[] = ["blocks", "flat", "stem"];

/**
 * flat / stem 需要自成一体的前景色：blocks 的 fg 是配实心底用的，
 * 直接拿来写字在深色背景上几乎不可见。
 */
const STATUSLINE_TEXT_COLORS: Record<StatuslineBlockName, string> = {
	header: "#a3aed2",
	directory: "#7aa2f7",
	git: "#9ece6a",
	runtime: "#7dcfff",
	meter: "#e0af68",
};

const STATUSLINE_SEPARATOR_COLOR = "#565f89";

interface StatuslineBlock {
	name: StatuslineBlockName;
	segments: StatuslineSegment[];
}

interface StatuslineCell {
	block: StatuslineBlockName;
	segments: StatuslineSegment[];
}

function cellContent(cell: StatuslineCell): string {
	return cell.segments.map(formatStatuslineSegmentText).join(" ");
}

function buildStatuslineBlocks(ctx: any, footerData: any, runtime: RuntimeState): StatuslineBlock[] {
	const byName = new Map<StatuslineBlockName, StatuslineSegment[]>();
	for (const segment of buildStatuslineSegments(ctx, footerData, runtime)) {
		const list = byName.get(segment.block) ?? [];
		list.push(segment);
		byName.set(segment.block, list);
	}
	return STATUSLINE_BLOCK_ORDER.flatMap((name) => {
		const segments = byName.get(name);
		return segments ? [{ name, segments }] : [];
	});
}

/** 块能整块放进一个空行时保持原子；否则降级为逐片段。 */
function buildStatuslineCells(blocks: StatuslineBlock[], width: number): StatuslineCell[] {
	const leadWidth = visibleWidth(STATUSLINE_LEAD);
	return blocks.flatMap((block): StatuslineCell[] => {
		const whole: StatuslineCell = { block: block.name, segments: block.segments };
		if (leadWidth + STATUSLINE_CELL_GAP + visibleWidth(cellContent(whole)) <= width) return [whole];
		return block.segments.map((segment) => ({ block: block.name, segments: [segment] }));
	});
}

interface StatuslineWrapOptions {
	/** 引导符与行首片段之间的间隔宽度 */
	leadGap: number;
	gapSameBlock: number;
	gapNewBlock: number;
	/** 行末必须留出的宽度（blocks 的闭合箭头） */
	reserve: number;
}

const STATUSLINE_WRAP_OPTIONS: Record<StatuslineStyle, StatuslineWrapOptions> = {
	blocks: {
		leadGap: 1,
		gapSameBlock: 1,
		gapNewBlock: 1 + visibleWidth(STATUSLINE_ARROW),
		reserve: visibleWidth(STATUSLINE_ARROW),
	},
	flat: { leadGap: 1, gapSameBlock: 1, gapNewBlock: visibleWidth(STATUSLINE_FLAT_GAP), reserve: 0 },
	stem: {
		leadGap: visibleWidth(STATUSLINE_STEM),
		gapSameBlock: 1,
		gapNewBlock: visibleWidth(STATUSLINE_STEM_GAP),
		reserve: 0,
	},
};

/** 贪心折行：只在片段之间断开，行末留出 reserve。 */
function wrapStatuslineCells(cells: StatuslineCell[], width: number, options: StatuslineWrapOptions): StatuslineCell[][] {
	const leadWidth = visibleWidth(STATUSLINE_LEAD);
	const rows: StatuslineCell[][] = [];
	let row: StatuslineCell[] = [];
	let rowWidth = leadWidth;

	for (const cell of cells) {
		const contentWidth = visibleWidth(cellContent(cell));
		const previous = row.at(-1);
		if (previous === undefined) {
			row.push(cell);
			rowWidth += options.leadGap + contentWidth;
			continue;
		}
		const gap = previous.block === cell.block ? options.gapSameBlock : options.gapNewBlock;
		if (rowWidth + gap + contentWidth + options.reserve > width) {
			rows.push(row);
			row = [cell];
			rowWidth = leadWidth + options.leadGap + contentWidth;
			continue;
		}
		row.push(cell);
		rowWidth += gap + contentWidth;
	}

	if (row.length > 0) rows.push(row);
	return rows;
}

function renderBlocksRow(row: StatuslineCell[]): string {
	let line = ansiFg(TOKYO_NIGHT_COLORS.lead, STATUSLINE_LEAD);
	let lastBlock: StatuslineBlockName | undefined;
	for (const cell of row) {
		const colors = getStatuslineBlockColors(cell.block);
		if (lastBlock && lastBlock !== cell.block) {
			line += ansiStyle(STATUSLINE_ARROW, { fg: getStatuslineBlockColors(lastBlock).bg, bg: colors.bg });
		}
		line += ansiStyle(`${" ".repeat(STATUSLINE_CELL_GAP)}${cellContent(cell)}`, colors);
		lastBlock = cell.block;
	}
	if (lastBlock) line += ansiFg(getStatuslineBlockColors(lastBlock).bg, STATUSLINE_ARROW);
	return line;
}

function renderFlatRow(row: StatuslineCell[]): string {
	let line = ansiFg(TOKYO_NIGHT_COLORS.lead, STATUSLINE_LEAD);
	let lastBlock: StatuslineBlockName | undefined;
	for (const cell of row) {
		if (lastBlock === undefined || lastBlock === cell.block) line += " ";
		else line += ansiFg(STATUSLINE_SEPARATOR_COLOR, STATUSLINE_FLAT_GAP);
		line += ansiFg(STATUSLINE_TEXT_COLORS[cell.block], cellContent(cell));
		lastBlock = cell.block;
	}
	return line;
}

interface StatuslinePart {
	text: string;
	width: number;
}

function stemCellPart(cell: StatuslineCell, previous: StatuslineCell | undefined): StatuslinePart {
	const color = STATUSLINE_TEXT_COLORS[cell.block];
	const content = cellContent(cell);
	const plainGap = previous === undefined ? STATUSLINE_STEM : previous.block === cell.block ? " " : STATUSLINE_STEM_GAP;
	const gap = plainGap.includes(STATUSLINE_STEM)
		? plainGap.replace(STATUSLINE_STEM, ansiFg(color, STATUSLINE_STEM))
		: plainGap;
	return { text: `${gap}${ansiFg(color, content)}`, width: visibleWidth(plainGap) + visibleWidth(content) };
}

function stemRowParts(row: StatuslineCell[]): StatuslinePart[] {
	return row.map((cell, index) => stemCellPart(cell, row[index - 1]));
}

/** 行尾块（meter）连续片段的起点，用于右对齐。 */
function trailingBlockStart(row: StatuslineCell[]): number {
	const lastBlock = row.at(-1)?.block;
	let start = row.length;
	while (start > 0 && row[start - 1]?.block === lastBlock) start -= 1;
	return start;
}

function partsWidth(parts: StatuslinePart[]): number {
	let total = 0;
	for (const part of parts) total += part.width;
	return total;
}

function renderStemRow(row: StatuslineCell[], width: number, alignLastBlock: boolean): string {
	const parts = stemRowParts(row);
	const split = alignLastBlock ? trailingBlockStart(row) : parts.length;
	const left = parts.slice(0, split);
	const right = parts.slice(split);
	const padding = right.length > 0 ? Math.max(0, width - visibleWidth(STATUSLINE_LEAD) - partsWidth(left) - partsWidth(right)) : 0;
	const line = [
		ansiFg(TOKYO_NIGHT_COLORS.lead, STATUSLINE_LEAD),
		...left.map((part) => part.text),
		" ".repeat(padding),
		...right.map((part) => part.text),
	].join("");
	return truncateToWidth(line, width, "…");
}

/** stem 的语义分行：身份/环境一行、状态/计量一行；整条能放进一行时不分行。 */
const STEM_TIERS: { blocks: StatuslineBlockName[]; alignLastBlock: boolean }[] = [
	{ blocks: ["header", "directory", "git"], alignLastBlock: false },
	{ blocks: ["runtime", "meter"], alignLastBlock: true },
];

function renderStemStatusline(cells: StatuslineCell[], width: number): string[] {
	const rows = wrapStatuslineCells(cells, width, STATUSLINE_WRAP_OPTIONS.stem);
	if (rows.length === 1 && rows[0] !== undefined) {
		return [renderStemRow(rows[0], width, false)];
	}
	return STEM_TIERS.flatMap((tier) => {
		const rows = wrapStatuslineCells(
			cells.filter((cell) => tier.blocks.includes(cell.block)),
			width,
			STATUSLINE_WRAP_OPTIONS.stem,
		);
		return rows.map((row, index) => renderStemRow(row, width, tier.alignLastBlock && index === rows.length - 1));
	});
}

export function renderStatusline(
	width: number,
	ctx: any,
	footerData: any,
	runtime: RuntimeState,
	style: StatuslineStyle,
): string[] {
	if (width <= 0) return [];
	const cells = buildStatuslineCells(buildStatuslineBlocks(ctx, footerData, runtime), width);
	if (style === "blocks") {
		return wrapStatuslineCells(cells, width, STATUSLINE_WRAP_OPTIONS.blocks).map((row) =>
			truncateToWidth(renderBlocksRow(row), width, STATUSLINE_ARROW),
		);
	}
	if (style === "flat") {
		return wrapStatuslineCells(cells, width, STATUSLINE_WRAP_OPTIONS.flat).map((row) =>
			truncateToWidth(renderFlatRow(row), width, "…"),
		);
	}
	return renderStemStatusline(cells, width);
}

function parseStatuslineStyle(value: string): StatuslineStyle | undefined {
	const candidate = value.replace(/^style\s*[=:]?\s*/u, "");
	return STATUSLINE_STYLES.find((style) => style === candidate);
}

function buildStatuslineSegments(ctx: any, footerData: any, runtime: RuntimeState): StatuslineSegment[] {
	const totals = getTokenTotals(ctx);
	return [
		{ text: "π", block: "header", emphasis: true },
		{ text: `🤖 ${shortenModel(ctx.model?.id ?? "no-model")}`, block: "header" },
		{ text: `🧠 ${runtime.thinkingLevel}`, block: "header" },
		{ text: `📁 ${basename(ctx.cwd) || ctx.cwd}`, block: "directory" },
		{ text: `🌿 ${footerData.getGitBranch() ?? "no-git"}`, block: "git" },
		{ text: formatToolActivity(runtime), block: "runtime" },
		{ text: formatContextUsage(ctx), block: "runtime" },
		{ text: formatTokenUsage(totals), block: "runtime" },
		{ text: `💸 $${formatCost(totals.cost)}`, block: "meter" },
		{ text: `⏱ ${formatDuration(Date.now() - runtime.startedAt)}`, block: "meter" },
		{ text: `🕒 ${formatTime()}`, block: "meter" },
	];
}

function formatStatuslineSegmentText(segment: StatuslineSegment) {
	return segment.emphasis ? `\u001b[1m${segment.text}\u001b[22m` : segment.text;
}

const EXTENSION_STATUS_ICON = "🔌";
/** 图标(2 列) + 图标后的空格(1 列) */
const EXTENSION_STATUS_ICON_WIDTH = 3;
const EXTENSION_STATUS_MIN_TEXT = 8;
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;

function renderExtensionStatusline(width: number, footerData: any) {
	const entries = [...footerData.getExtensionStatuses().entries()]
		.filter(([, value]) => value.trim().length > 0)
		.slice(0, 5);
	if (entries.length === 0) return undefined;
	// 宽度按条数均分，避免 MCP 这类长状态被固定字数砍掉而整行留白
	const reserved = (entries.length - 1) * visibleWidth(" • ");
	const budget = Math.max(EXTENSION_STATUS_MIN_TEXT, Math.floor((width - reserved) / entries.length) - EXTENSION_STATUS_ICON_WIDTH);
	const statuses = entries.map(([key, value]) => formatExtensionStatus(key, value, budget));
	return truncateToWidth(statuses.join(ansiFg(TOKYO_NIGHT_COLORS.extensionSeparator, " • ")), width, "…");
}

function formatExtensionStatus(key: string, value: string, budget: number) {
	const stripped = stripExtensionStatusPrefix(key, value);
	const text = truncateToWidth(stripped.replace(/\s+/g, " "), budget, "…");
	return `${ansiFg(TOKYO_NIGHT_COLORS.runtime.fg, EXTENSION_STATUS_ICON)} ${ansiFg(TOKYO_NIGHT_COLORS.meter.fg, text)}`;
}

/** 去掉扩展自己带的 ANSI 颜色、图标与 `key:` 前缀，否则会出现 `🔌 🔌 MCP:` 这种重复并白占宽度 */
function stripExtensionStatusPrefix(key: string, value: string) {
	return value
		.replace(ANSI_ESCAPE, "")
		.trim()
		.replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, "")
		.replace(new RegExp(`^${escapeRegExp(key)}\\s*:\\s*`, "iu"), "")
		.trim();
}

function escapeRegExp(value: string) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatContextUsage(ctx: any) {
	const usage = ctx.getContextUsage?.();
	return usage?.percent === null || usage?.percent === undefined ? "🪟 ctx ?" : `🪟 ctx ${usage.percent.toFixed(0)}%`;
}

function getTokenTotals(ctx: any): TokenTotals {
	const totals: TokenTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const usage = entry.message.usage as
			| {
					input?: number;
					output?: number;
					cacheRead?: number;
					cacheWrite?: number;
					cost?: { total?: number };
			  }
			| undefined;
		totals.input += usage?.input ?? 0;
		totals.output += usage?.output ?? 0;
		totals.cacheRead += usage?.cacheRead ?? 0;
		totals.cacheWrite += usage?.cacheWrite ?? 0;
		totals.cost += usage?.cost?.total ?? 0;
	}
	return totals;
}

function formatTokenUsage(totals: TokenTotals) {
	const denominator = totals.input + totals.cacheRead + totals.cacheWrite;
	const hitRate = denominator > 0 ? Math.round((totals.cacheRead / denominator) * 100) : 0;
	const parts = [
		`↑${formatCount(totals.input)}`,
		`↓${formatCount(totals.output)}`,
		`R${formatCount(totals.cacheRead)}`,
		`W${formatCount(totals.cacheWrite)}`,
		`⚡${hitRate}%`,
	];
	return `🔢 ${parts.join(" ")}`;
}

function formatCount(value: number) {
	if (value < 1000) return `${value}`;
	if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
	return `${(value / 1_000_000).toFixed(1)}m`;
}

function formatCost(value: number) {
	return value.toFixed(value >= 1 ? 2 : 3);
}

function formatDuration(ms: number) {
	const totalMinutes = Math.max(0, Math.floor(ms / 60_000));
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (hours > 0) return `${hours}h${minutes.toString().padStart(2, "0")}m`;
	return `${minutes}m`;
}

function formatTime() {
	const now = new Date();
	return `${now.getHours().toString().padStart(2, "0")}:${now.getMinutes().toString().padStart(2, "0")}`;
}

function formatToolActivity(runtime: RuntimeState) {
	const active = [...runtime.activeTools.entries()];
	if (active.length > 0) {
		const [name, count] = active[0] ?? ["tool", 1];
		const suffix = count > 1 ? `×${count}` : active.length > 1 ? `+${active.length - 1}` : "";
		return `⚙ ${name}${suffix}`;
	}
	if (runtime.isStreaming) return "💭 thinking";
	if (runtime.lastCompletedTool) return `✅ ${runtime.lastCompletedTool}`;
	return "💤 idle";
}

function shortenModel(model: string) {
	return model
		.replace(/^claude-/, "")
		.replace(/^gpt-/, "gpt ")
		.replace(/-20\d{6}$/, "")
		.replace(/-latest$/, "");
}

function renderDefaultResult(tool: any, result: any, options: any, theme: any, context: any) {
	return tool.renderResult?.(result, options, theme, context) ?? renderFullText(textResult(result), theme);
}

function compactSummary(theme: any, text: string, color: "success" | "error" | "warning" | "toolOutput" = "toolOutput") {
	return new Text(theme.fg(color, text), 0, 0);
}

function registerBuiltInToolRenderers(pi: ExtensionAPI, isCompact: () => boolean) {
	const defaults = getBuiltInToolDefinitions(process.cwd());

	pi.registerTool({
		...defaults.read,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			return getBuiltInToolDefinitions(ctx.cwd).read.execute(toolCallId, params, signal, onUpdate, ctx);
		},
		renderResult(result, options, theme, context) {
			if (options.isPartial) return compactSummary(theme, "reading...", "warning");
			if (isCompact() && !options.expanded) {
				const text = textResult(result);
				const count = nonEmptyLineCount(text);
				return compactSummary(theme, count ? `read: ${count} lines` : "read: done");
			}
			return renderDefaultResult(defaults.read, result, options, theme, context);
		},
	});

	pi.registerTool({
		...defaults.bash,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			return getBuiltInToolDefinitions(ctx.cwd).bash.execute(toolCallId, params, signal, onUpdate, ctx);
		},
		renderResult(result, options, theme, context) {
			if (options.isPartial) return compactSummary(theme, "running...", "warning");
			if (isCompact() && !options.expanded) {
				const lines = nonEmptyLineCount(textResult(result));
				const label = context.isError ? "bash: failed" : "bash: done";
				const color = context.isError ? "error" : "success";
				return new Text(`${theme.fg(color, label)}${theme.fg("dim", ` (${lines} lines)`)}`, 0, 0);
			}
			return renderDefaultResult(defaults.bash, result, options, theme, context);
		},
	});

	pi.registerTool({
		...defaults.edit,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			return getBuiltInToolDefinitions(ctx.cwd).edit.execute(toolCallId, params, signal, onUpdate, ctx);
		},
		renderResult(result, options, theme, context) {
			return renderDefaultResult(defaults.edit, result, options, theme, context);
		},
	});

	pi.registerTool({
		...defaults.write,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			return getBuiltInToolDefinitions(ctx.cwd).write.execute(toolCallId, params, signal, onUpdate, ctx);
		},
		renderResult(result, options, theme, context) {
			if (options.isPartial) return compactSummary(theme, "writing...", "warning");
			if (isCompact() && !options.expanded) {
				return compactSummary(theme, context.isError ? "write: failed" : "write: done", context.isError ? "error" : "success");
			}
			return renderDefaultResult(defaults.write, result, options, theme, context);
		},
	});

	pi.registerTool({
		...defaults.find,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			return getBuiltInToolDefinitions(ctx.cwd).find.execute(toolCallId, params, signal, onUpdate, ctx);
		},
		renderResult(result, options, theme, context) {
			if (options.isPartial) return compactSummary(theme, "finding...", "warning");
			if (isCompact() && !options.expanded) {
				return compactSummary(theme, `find: ${nonEmptyLineCount(textResult(result))} matches`);
			}
			return renderDefaultResult(defaults.find, result, options, theme, context);
		},
	});

	pi.registerTool({
		...defaults.grep,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			return getBuiltInToolDefinitions(ctx.cwd).grep.execute(toolCallId, params, signal, onUpdate, ctx);
		},
		renderResult(result, options, theme, context) {
			if (options.isPartial) return compactSummary(theme, "searching...", "warning");
			if (isCompact() && !options.expanded) {
				return compactSummary(theme, `grep: ${nonEmptyLineCount(textResult(result))} matches`);
			}
			return renderDefaultResult(defaults.grep, result, options, theme, context);
		},
	});

	pi.registerTool({
		...defaults.ls,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			return getBuiltInToolDefinitions(ctx.cwd).ls.execute(toolCallId, params, signal, onUpdate, ctx);
		},
		renderResult(result, options, theme, context) {
			if (options.isPartial) return compactSummary(theme, "listing...", "warning");
			if (isCompact() && !options.expanded) {
				return compactSummary(theme, `ls: ${nonEmptyLineCount(textResult(result))} entries`);
			}
			return renderDefaultResult(defaults.ls, result, options, theme, context);
		},
	});
}

export default function (pi: ExtensionAPI) {
	let enabled = true;
	let compactTools = true;
	let style: ToolStyle = "compact";
	let preferredTheme = "dark";
	let statuslineEnabled = true;
	let statuslineStyle: StatuslineStyle = "stem";
	const runtime: RuntimeState = {
		activeTools: new Map(),
		isStreaming: false,
		thinkingLevel: "off",
		startedAt: Date.now(),
	};

	const refreshStatusline = () => runtime.requestRender?.();

	registerBuiltInToolRenderers(pi, () => compactTools);

	function applyTheme(ctx: any) {
		if (!ctx.hasUI || !preferredTheme) return;
		if (!ctx.ui.getAllThemes().some((theme: { name: string }) => theme.name === preferredTheme)) return;

		const result = ctx.ui.setTheme(preferredTheme);
		if (!result.success) {
			ctx.ui.notify(`主题应用失败：${result.error}`, "error");
		}
	}

	function setToolMode(ctx: any) {
		if (!ctx.hasUI) return;
		ctx.ui.setToolsExpanded(!compactTools);
	}

	function installStatusline(ctx: any) {
		if (!ctx.hasUI || !statuslineEnabled) return;
		ctx.ui.setFooter((tui, _theme, footerData) => {
			runtime.requestRender = () => tui.requestRender();
			const unsubscribeBranch = footerData.onBranchChange(() => tui.requestRender());
			const clock = setInterval(() => tui.requestRender(), 60_000);
			return {
				dispose() {
					unsubscribeBranch();
					clearInterval(clock);
				},
				invalidate() {},
				render(width: number) {
					const lines = renderStatusline(width, ctx, footerData, runtime, statuslineStyle);
					const extensionStatusline = renderExtensionStatusline(width, footerData);
					if (extensionStatusline) lines.push(extensionStatusline);
					return lines;
				},
			};
		});
	}

	function applyBeautify(ctx: any) {
		if (!ctx.hasUI) return;
		applyTheme(ctx);
		installStatusline(ctx);

		ctx.ui.setHeader((_tui, theme) => buildHeader(theme, style));
		ctx.ui.setWidget("beauty-above", (_tui, theme) => new Text(toolHint(theme, style), 0, 0));
		ctx.ui.setWorkingIndicator({
			frames: [
				ctx.ui.theme.fg("dim", "∙"),
				ctx.ui.theme.fg("muted", "•"),
				ctx.ui.theme.fg("accent", "●"),
				ctx.ui.theme.fg("muted", "•"),
			],
			intervalMs: 140,
		});
		setToolMode(ctx);
	}

	function clearBeautify(ctx: any) {
		if (!ctx.hasUI) return;
		ctx.ui.setHeader(undefined);
		ctx.ui.setFooter(undefined);
		ctx.ui.setWidget("beauty-above", undefined);
		ctx.ui.setWorkingIndicator();
		runtime.requestRender = undefined;
	}

	pi.on("session_start", async (_event, ctx: any) => {
		runtime.startedAt = Date.now();
		runtime.thinkingLevel = pi.getThinkingLevel();
		if (enabled) applyBeautify(ctx);
	});

	pi.on("session_tree", async (_event, ctx: any) => {
		if (enabled) applyBeautify(ctx);
		refreshStatusline();
	});

	pi.on("session_shutdown", async (_event, ctx: any) => {
		if (ctx.hasUI) ctx.ui.setFooter(undefined);
		runtime.requestRender = undefined;
	});

	pi.on("model_select", () => refreshStatusline());
	pi.on("thinking_level_select", (event: any) => {
		runtime.thinkingLevel = event.level;
		refreshStatusline();
	});
	pi.on("agent_start", () => {
		runtime.isStreaming = true;
		refreshStatusline();
	});
	pi.on("agent_end", () => {
		runtime.isStreaming = false;
		refreshStatusline();
	});
	pi.on("turn_start", () => {
		runtime.isStreaming = true;
		refreshStatusline();
	});
	pi.on("turn_end", () => refreshStatusline());
	pi.on("tool_execution_start", (event: any) => {
		const currentCount = runtime.activeTools.get(event.toolName) ?? 0;
		runtime.activeTools.set(event.toolName, currentCount + 1);
		refreshStatusline();
	});
	pi.on("tool_execution_end", (event: any) => {
		const currentCount = runtime.activeTools.get(event.toolName) ?? 0;
		if (currentCount <= 1) runtime.activeTools.delete(event.toolName);
		else runtime.activeTools.set(event.toolName, currentCount - 1);
		runtime.lastCompletedTool = event.toolName;
		refreshStatusline();
	});

	pi.registerCommand("neat-ui", {
		description: "切换 pi-neat-ui 界面美化",
		handler: async (_args, ctx: any) => {
			enabled = !enabled;
			if (!ctx.hasUI) return;
			if (enabled) {
				applyBeautify(ctx);
				ctx.ui.notify("pi-neat-ui 已开启", "info");
			} else {
				clearBeautify(ctx);
				ctx.ui.notify("pi-neat-ui 已关闭", "info");
			}
		},
	});

	pi.registerCommand("neat-statusline", {
		description: "切换 pi-neat-ui 内置 statusline（含缓存命中率）：on / off / style=blocks|flat|stem",
		handler: async (args, ctx: any) => {
			const value = (args || "").trim().toLowerCase();
			const requestedStyle = parseStatuslineStyle(value);
			if (requestedStyle) {
				statuslineStyle = requestedStyle;
				refreshStatusline();
				if (ctx.hasUI) ctx.ui.notify(`statusline 样式：${statuslineStyle}`, "info");
				return;
			}
			if (value !== "" && value !== "on" && value !== "off") {
				if (ctx.hasUI) ctx.ui.notify(`未知参数：${value}。可用：on、off、style=blocks|flat|stem`, "error");
				return;
			}

			if (value === "on") statuslineEnabled = true;
			else if (value === "off") statuslineEnabled = false;
			else statuslineEnabled = !statuslineEnabled;

			if (!ctx.hasUI) return;
			if (statuslineEnabled) {
				installStatusline(ctx);
				ctx.ui.notify("pi-neat-ui statusline 已开启", "info");
			} else {
				ctx.ui.setFooter(undefined);
				runtime.requestRender = undefined;
				ctx.ui.notify("pi-neat-ui statusline 已关闭", "info");
			}
		},
	});

	pi.registerCommand("neat-tools", {
		description: "切换工具输出：compact / verbose",
		handler: async (args, ctx: any) => {
			const value = (args || "").trim().toLowerCase();
			if (value === "compact") compactTools = true;
			else if (value === "verbose") compactTools = false;
			else compactTools = !compactTools;

			if (ctx.hasUI) {
				setToolMode(ctx);
				ctx.ui.notify(`工具模式：${compactTools ? "compact" : "verbose"}`, "info");
			}
		},
	});

	pi.registerCommand("neat-style", {
		description: "切换布局风格：compact / spacious",
		handler: async (args, ctx: any) => {
			const value = (args || "").trim().toLowerCase();
			if (value === "compact") style = "compact";
			else if (value === "spacious") style = "spacious";
			else style = style === "compact" ? "spacious" : "compact";

			if (ctx.hasUI && enabled) {
				ctx.ui.setHeader((_tui, theme) => buildHeader(theme, style));
				ctx.ui.setWidget("beauty-above", (_tui, theme) => new Text(toolHint(theme, style), 0, 0));
				setToolMode(ctx);
				ctx.ui.notify(`布局风格：${style}`, "info");
			}
		},
	});

	pi.registerCommand("neat-theme", {
		description: "切换主题；不带参数时列出可用主题",
		handler: async (args, ctx: any) => {
			if (!ctx.hasUI) return;
			const value = (args || "").trim();
			const themes = ctx.ui.getAllThemes().map((theme: { name: string }) => theme.name);

			if (!value) {
				ctx.ui.notify(`可用主题：${themes.join("、")}`, "info");
				return;
			}

			if (!themes.includes(value)) {
				ctx.ui.notify(`主题不存在：${value}。可用：${themes.join("、")}`, "error");
				return;
			}

			const result = ctx.ui.setTheme(value);
			if (!result.success) {
				ctx.ui.notify(`切换主题失败：${result.error}`, "error");
				return;
			}

			preferredTheme = value;
			ctx.ui.notify(`主题已切换：${value}`, "info");
			if (enabled) applyBeautify(ctx);
		},
	});
}
