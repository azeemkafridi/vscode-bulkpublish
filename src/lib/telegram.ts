/**
 * The length Telegram counts against its 4096-character limit: the text a
 * reader sees once the post's Markdown is read. BulkPublish sends `**bold**`,
 * `[text](https://…)` and the other Discord-style marks to Telegram as
 * formatting, so the marks and link addresses are not characters there.
 *
 * A copy of the reader BulkPublish uses when it publishes. Keep it in step:
 * if the two disagree, this check refuses a post the server would accept, or
 * passes one it refuses.
 */

type TelegramStyle = "bold" | "italic" | "underline" | "strike" | "spoiler";

type TelegramNode =
	| { type: "text"; text: string }
	| { type: "style"; style: TelegramStyle; children: TelegramNode[] }
	| { type: "link"; url: string; children: TelegramNode[] }
	| { type: "code"; text: string }
	| { type: "pre"; text: string; language?: string };

/** Each mark, matched only by a run of exactly its own length. */
const DELIMITERS: Record<string, TelegramStyle[]> = {
	"***": ["bold", "italic"],
	"**": ["bold"],
	"*": ["italic"],
	"__": ["underline"],
	"_": ["italic"],
	"~~": ["strike"],
	"||": ["spoiler"],
};
const MARK_CHARS = new Set(["*", "_", "~", "|"]);

const ESCAPABLE = new Set(["*", "_", "~", "|", "`", "[", "]"]);

/** Past this the text is far over any Telegram limit; it is not parsed. */
const MAX_PARSE_LENGTH = 20000;
const MAX_LABEL_LENGTH = 4096;
const MAX_LINK_URL_LENGTH = 2048;

const SHRUG = "¯\\_(ツ)_/¯";

const isSpace = (ch: string | undefined) => ch !== undefined && /\s/.test(ch);
/**
 * Letters and digits, so a mark touching one is inside a word. Chinese and
 * Japanese script is left out: with no spaces between words, `**粗体**文字`
 * would otherwise never close.
 */
const isWordChar = (ch: string | undefined) =>
	ch !== undefined && /[\p{L}\p{N}]/u.test(ch) && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch);

/** Only addresses Telegram will open. Anything else keeps its brackets as text. */
const LINK_URL = /^(https?:\/\/|tg:\/\/)[^\s<>"]+$/i;
/** A bare web address in running text, matched in place. */
const BARE_URL_AT = /https?:\/\/[^\s<>"]+/iy;

/** The length of the run of `ch` starting at `i`. */
function runLength(src: string, i: number, ch: string): number {
	let n = 0;
	while (src[i + n] === ch) n++;
	return n;
}

/**
 * The bare address starting at `i`, without marks that may close a span
 * around it (`**https://x.test**`), or null.
 */
function bareUrlAt(src: string, i: number): string | null {
	if ((src[i] !== "h" && src[i] !== "H") || isWordChar(src[i - 1])) return null;
	BARE_URL_AT.lastIndex = i;
	const m = BARE_URL_AT.exec(src);
	return m ? m[0].replace(/[*_~|]+$/, "") : null;
}

/**
 * Where a span opened at `open` (just past its mark) closes, or -1: a run of
 * exactly `mark` that follows a non-space and does not run into a word.
 * Escapes, code spans and bare addresses are skipped, never closed inside.
 */
function findCloser(src: string, open: number, mark: string): number {
	let i = open + 1; // a span holds at least one character
	while (i <= src.length - mark.length) {
		const ch = src[i];
		if (ch === "\\" && ESCAPABLE.has(src[i + 1] ?? "")) { i += 2; continue; }
		if (ch === "`") {
			const end = src.indexOf("`", i + 1);
			if (end !== -1) { i = end + 1; continue; }
		}
		const url = bareUrlAt(src, i);
		if (url) { i += url.length; continue; }
		if (ch === mark[0]) {
			const run = runLength(src, i, ch);
			if (run === mark.length && !isSpace(src[i - 1]) && !isWordChar(src[i + run])) return i;
			i += run;
			continue;
		}
		i++;
	}
	return -1;
}

/**
 * `[text](url)` starting at `start`, or null. The label holds no `[` and no
 * line break; parentheses in the address are balanced. Both scans stop at the
 * first character that cannot belong, so a line of brackets stays linear.
 */
function readLink(src: string, start: number): { label: string; url: string; end: number } | null {
	let i = start + 1;
	const labelEnd = Math.min(src.length, start + 1 + MAX_LABEL_LENGTH);
	for (; i < labelEnd; i++) {
		const ch = src[i];
		if (ch === "\\") { i++; continue; }
		if (ch === "]") break;
		if (ch === "[" || ch === "\n") return null;
	}
	if (i >= labelEnd || src[i] !== "]" || src[i + 1] !== "(") return null;
	let parens = 0;
	let close = -1;
	const urlEnd = Math.min(src.length, i + 2 + MAX_LINK_URL_LENGTH);
	for (let j = i + 2; j < urlEnd; j++) {
		const ch = src[j];
		if (ch === ")") {
			if (parens === 0) { close = j; break; }
			parens--;
		} else if (ch === "(") parens++;
		else if (ch === " " || ch === "\n" || ch === "\t" || ch === "\r" || ch === "[" || ch === "]" || ch === "<" || ch === ">" || ch === '"') return null;
	}
	if (close === -1) return null;
	const url = src.slice(i + 2, close);
	const label = src.slice(start + 1, i);
	if (!label.trim() || !LINK_URL.test(url)) return null;
	return { label, url, end: close + 1 };
}

function pushText(out: TelegramNode[], text: string) {
	if (!text) return;
	const last = out[out.length - 1];
	if (last && last.type === "text") last.text += text;
	else out.push({ type: "text", text });
}

function parseInline(src: string, inLink = false): TelegramNode[] {
	const out: TelegramNode[] = [];
	// The last closer search for each mark. Whether a position can close does
	// not depend on where its span opened, so a later opener reuses the answer
	// instead of scanning the rest of the text again (which was quadratic).
	const closers = new Map<string, { open: number; close: number }>();
	const closerFor = (open: number, mark: string) => {
		const known = closers.get(mark);
		if (known && open >= known.open && (known.close === -1 || open + 1 <= known.close)) return known.close;
		const close = findCloser(src, open, mark);
		closers.set(mark, { open, close });
		return close;
	};

	let i = 0;
	while (i < src.length) {
		const ch = src[i];

		if (ch === "¯" && src.startsWith(SHRUG, i)) {
			pushText(out, SHRUG);
			i += SHRUG.length;
			continue;
		}

		if (ch === "\\" && ESCAPABLE.has(src[i + 1] ?? "")) {
			pushText(out, src[i + 1]);
			i += 2;
			continue;
		}

		if (src.startsWith("```", i)) {
			const end = src.indexOf("```", i + 3);
			if (end !== -1) {
				let body = src.slice(i + 3, end);
				// ```lang\n…``` names a language, as on Discord.
				const firstLine = /^([A-Za-z0-9_+#.-]{1,32})\n/.exec(body);
				const language = firstLine ? firstLine[1] : undefined;
				if (firstLine) body = body.slice(firstLine[0].length);
				else if (body.startsWith("\n")) body = body.slice(1);
				if (body.endsWith("\n")) body = body.slice(0, -1);
				if (body) {
					out.push({ type: "pre", text: body, ...(language ? { language } : {}) });
					i = end + 3;
					continue;
				}
			}
		}

		if (ch === "`") {
			const end = src.indexOf("`", i + 1);
			if (end > i + 1 && !src.slice(i + 1, end).includes("\n")) {
				out.push({ type: "code", text: src.slice(i + 1, end) });
				i = end + 1;
				continue;
			}
		}

		// A bare address is literal: `https://x.test/_a_` must not turn italic
		// and break the link Telegram makes of it.
		const url = bareUrlAt(src, i);
		if (url) {
			pushText(out, url);
			i += url.length;
			continue;
		}

		if (ch === "[" && !inLink) {
			const link = readLink(src, i);
			if (link) {
				out.push({ type: "link", url: link.url, children: parseInline(link.label, true) });
				i = link.end;
				continue;
			}
		}

		if (MARK_CHARS.has(ch)) {
			const run = runLength(src, i, ch);
			const mark = ch.repeat(run);
			const styles = DELIMITERS[mark];
			const after = src[i + run];
			const canOpen = !!styles && !isWordChar(src[i - 1]) && after !== undefined && !isSpace(after);
			const close = canOpen ? closerFor(i + run, mark) : -1;
			if (styles && close !== -1) {
				let children = parseInline(src.slice(i + run, close), inLink);
				// Innermost style first, so `***x***` nests as <b><i>x</i></b>.
				for (let s = styles.length - 1; s >= 0; s--) {
					children = [{ type: "style", style: styles[s], children }];
				}
				out.push(...children);
				i = close + run;
				continue;
			}
			// Not a span: the whole run is literal, so `**` is never split into two
			// single stars that pair up with something else.
			pushText(out, mark);
			i += run;
			continue;
		}

		pushText(out, ch);
		i++;
	}
	return out;
}

/** The post's text as Telegram formatting nodes. */
function parseTelegramMarkdown(text: string): TelegramNode[] {
	if (!text) return [];
	if (text.length > MAX_PARSE_LENGTH) return [{ type: "text", text }];
	return parseInline(text);
}

function visibleText(nodes: TelegramNode[]): string {
	return nodes.map((n) => (n.type === "text" || n.type === "code" || n.type === "pre" ? n.text : visibleText(n.children))).join("");
}

/** Characters Telegram counts, in UTF-16 code units, as the server does. */
export function telegramVisibleLength(text: string): number {
	return visibleText(parseTelegramMarkdown(text)).length;
}
