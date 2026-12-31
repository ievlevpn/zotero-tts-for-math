/* SDT formula detection, textMap slicing, and overlay application for TTS for Math.
 * Pure JS (no Zotero globals), so test.js exercises it directly in Node.
 *
 * Works on Zotero 8's Structured Document Text (SDT) structure:
 *   - Display equations: block.type === 'math' plus a conservative fallback for
 *     short, heavily mathematical paragraph blocks misclassified by the ONNX model.
 *   - Inline formulas: math spans inside paragraph/list_item/caption blocks that
 *     contain constructs TTS reads poorly (subscripts, superscripts, Greek/math
 *     Unicode, operators/relations, norms/brackets, function calls like f(x)).
 *
 * Overlay invariant (matches resource/reader/reader.js):
 *   - Prose nodes keep a valid `anchor.textMap` whose decoded runData length
 *     matches the node's non-whitespace character count, preserving word-by-word
 *     highlighting in both native Read Aloud and OpenReader.
 *   - Replaced formula nodes omit `anchor.textMap` and carry `anchor.pageRects`
 *     so Zotero's `_getFallbackPageRects` and `sourceToSDTPosition` highlight
 *     the exact formula bounding box throughout its spoken description.
 */

const HEADER_LAST_IS_SOFT_HYPHEN = 1 << 0;
const HEADER_AXIS_DIR_SHIFT = 1;
const TEXTMAP_EPS = 1e-3;

const isVerticalAxis = (axisDir) => axisDir === 1 || axisDir === 3;
const isWhitespaceChar = (ch) => /\s/.test(ch);

// --- Math character & word classifiers -------------------------------------

// Operator names commonly set in roman inside formulas.
const MATH_WORDS = new Set((
	"min max sup inf lim limsup liminf log ln exp sin cos tan cot sec csc sinh cosh tanh " +
	"arcsin arccos arctan arg det dim ker tr rank span deg gcd lcm mod hom diag sgn erf " +
	"card supp ess var cov corr prob dom cod im ran curl div grad lap vol dist diam " +
	"argmin argmax infimum supremum s.t. a.e. a.s. i.i.d."
).trim().split(/\s+/));

// Common short English/European prose words that should never be mistaken for
// variables even inside italicized theorem statements.
const SHORT_PROSE_WORDS = new Set((
	"a an am as at be by do go he if in is it me my no of oh ok on or ox so to up us we " +
	"and are but can did for had has her him his its let may new not now off old one our " +
	"out own per put run saw say see set she sit six ten the too top try two use via was " +
	"way who why yet you all any few how low non nor off own sub sum"
).trim().split(/\s+/));

function isGreekCode(cp) {
	return (cp >= 0x0370 && cp <= 0x03ff) || (cp >= 0x1f00 && cp <= 0x1fff);
}

function isMathUnicodeCode(cp) {
	return (cp >= 0x2200 && cp <= 0x22ff)     // Mathematical Operators
		|| (cp >= 0x2190 && cp <= 0x21ff)     // Arrows
		|| (cp >= 0x27c0 && cp <= 0x27ef)     // Misc Math Symbols-A
		|| (cp >= 0x2980 && cp <= 0x2aff)     // Misc Math Symbols-B / Supplemental
		|| (cp >= 0x1d400 && cp <= 0x1d7ff)   // Mathematical Alphanumeric Symbols
		|| (cp >= 0x2100 && cp <= 0x214f)     // Letterlike Symbols (ℝ, ℂ, ℕ, ℓ, ℏ, ...)
		|| (cp >= 0x2070 && cp <= 0x209f)     // Superscripts & Subscripts
		|| cp === 0x00b1 || cp === 0x00d7 || cp === 0x00f7 || cp === 0x00ac // ± × ÷ ¬
		|| cp === 0x2016 || cp === 0x2032 || cp === 0x2033 || cp === 0x2034 // ‖ ′ ″ ‴
		|| cp === 0x2308 || cp === 0x2309 || cp === 0x230a || cp === 0x230b // ⌈ ⌉ ⌊ ⌋
		|| cp === 0x27e8 || cp === 0x27e9 || cp === 0x27ea || cp === 0x27eb // ⟨ ⟩ ⟪ ⟫
		|| cp === 0x2026 || cp === 0x22ef || cp === 0x22ee || cp === 0x22f1 // … ⋯ ⋮ ⋱
		|| cp === 0x0127                                                       // ħ (reduced Planck constant)
		|| cp === 0x00b7 || cp === 0x22c5 || cp === 0x2212;                 // · ⋅ −
}

const ASCII_MATH_OP_RE = /[=<>+^~|]/;
const SUB_SUP_ASCII_RE = /[_^]/;

function hasMathUnicode(text) {
	for (const ch of text) {
		const cp = ch.codePointAt(0);
		if (isMathUnicodeCode(cp) || isGreekCode(cp)) return true;
	}
	return false;
}

function countMathUnicode(text) {
	let n = 0;
	for (const ch of text) {
		const cp = ch.codePointAt(0);
		if (isMathUnicodeCode(cp) || isGreekCode(cp)) n++;
	}
	return n;
}

// --- textMap decode / encode / slice (matches Zotero reader.js) ------------

function parseTextMap(textMap) {
	if (typeof textMap !== "string" || !textMap) return [];
	try {
		const parsed = JSON.parse(textMap);
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

function reconstructCharPositions(run) {
	if (!Array.isArray(run) || run.length < 6) return [];
	const [header, _pageIndex, minX, minY, maxX, maxY, ...widths] = run;
	const axisDir = (header >> HEADER_AXIS_DIR_SHIFT) & 0b11;
	const vertical = isVerticalAxis(axisDir);
	const start = vertical ? minY : minX;
	const end = vertical ? maxY : maxX;

	if (widths.length === 0) {
		return [{ x1: start, x2: end }];
	}
	const positions = [];
	let pos = start;
	for (const w of widths) {
		if (Array.isArray(w)) {
			const [delta, width] = w;
			pos += delta;
			positions.push({ x1: pos, x2: pos + width });
			pos += width;
		} else {
			positions.push({ x1: pos, x2: pos + w });
			pos += w;
		}
	}
	return positions;
}

function buildRunData(runs) {
	const data = [];
	for (const run of runs) {
		if (!Array.isArray(run) || run.length < 6) continue;
		const [header, pageIndex, minX, minY, maxX, maxY] = run;
		const axisDir = (header >> HEADER_AXIS_DIR_SHIFT) & 0b11;
		const vertical = isVerticalAxis(axisDir);
		const positions = reconstructCharPositions(run);
		if (header & HEADER_LAST_IS_SOFT_HYPHEN) {
			positions.pop();
		}
		for (const pos of positions) {
			if (!pos || !Number.isFinite(pos.x1) || !Number.isFinite(pos.x2)) continue;
			const rect = vertical ? [minX, pos.x1, maxX, pos.x2] : [pos.x1, minY, pos.x2, maxY];
			data.push({ rect, pageIndex, vertical, axisDir });
		}
	}
	return data;
}

const roundCoord = (n) => Math.round(n * 100) / 100;

function encodeRunData(entries) {
	if (!entries || !entries.length) return null;
	const runs = [];
	let cur = null;

	const sameLine = (a, b) => {
		if (a.pageIndex !== b.pageIndex || a.vertical !== b.vertical || a.axisDir !== b.axisDir) {
			return false;
		}
		if (a.vertical) {
			return Math.abs(a.minX - b.rect[0]) <= 0.5 && Math.abs(a.maxX - b.rect[2]) <= 0.5;
		}
		return Math.abs(a.minY - b.rect[1]) <= 0.5 && Math.abs(a.maxY - b.rect[3]) <= 0.5;
	};

	const flush = () => {
		if (!cur || !cur.glyphs.length) return;
		const header = ((cur.axisDir || 0) & 0b11) << HEADER_AXIS_DIR_SHIFT;
		const minX = roundCoord(cur.minX);
		const minY = roundCoord(cur.minY);
		const maxX = roundCoord(cur.maxX);
		const maxY = roundCoord(cur.maxY);

		if (cur.glyphs.length === 1) {
			runs.push([header, cur.pageIndex, minX, minY, maxX, maxY]);
			cur = null;
			return;
		}

		const widths = [];
		let pos = cur.vertical ? minY : minX;
		for (const g of cur.glyphs) {
			const gStart = roundCoord(cur.vertical ? g.rect[1] : g.rect[0]);
			const gEnd = roundCoord(cur.vertical ? g.rect[3] : g.rect[2]);
			const delta = roundCoord(gStart - pos);
			const width = roundCoord(Math.max(0, gEnd - gStart));
			if (Math.abs(delta) > TEXTMAP_EPS) {
				widths.push([delta, width]);
			} else {
				widths.push(width);
			}
			pos = roundCoord(gStart + width);
		}
		runs.push([header, cur.pageIndex, minX, minY, maxX, maxY, ...widths]);
		cur = null;
	};

	for (const entry of entries) {
		if (!cur || !sameLine(cur, entry)) {
			flush();
			cur = {
				pageIndex: entry.pageIndex,
				vertical: !!entry.vertical,
				axisDir: entry.axisDir || 0,
				minX: entry.rect[0],
				minY: entry.rect[1],
				maxX: entry.rect[2],
				maxY: entry.rect[3],
				glyphs: [entry],
			};
		} else {
			cur.minX = Math.min(cur.minX, entry.rect[0]);
			cur.minY = Math.min(cur.minY, entry.rect[1]);
			cur.maxX = Math.max(cur.maxX, entry.rect[2]);
			cur.maxY = Math.max(cur.maxY, entry.rect[3]);
			cur.glyphs.push(entry);
		}
	}
	flush();
	return runs.length ? JSON.stringify(runs) : null;
}

// Compute union pageRects [[pageIndex, x1, y1, x2, y2], ...] from runData entries
// (grouped by page and line so multi-line formulas produce clean rects).
function runDataToPageRects(entries, mergeAllOnPage = false) {
	if (!entries || !entries.length) return [];
	if (mergeAllOnPage) {
		const byPage = new Map();
		for (const e of entries) {
			const r = e.rect;
			const cur = byPage.get(e.pageIndex);
			if (!cur) {
				byPage.set(e.pageIndex, [e.pageIndex, r[0], r[1], r[2], r[3]]);
			} else {
				cur[1] = Math.min(cur[1], r[0]);
				cur[2] = Math.min(cur[2], r[1]);
				cur[3] = Math.max(cur[3], r[2]);
				cur[4] = Math.max(cur[4], r[3]);
			}
		}
		return [...byPage.values()].map((r) => [r[0], roundCoord(r[1]), roundCoord(r[2]), roundCoord(r[3]), roundCoord(r[4])]);
	}

	// Merge entries sharing roughly the same horizontal band on a page.
	const rects = [];
	for (const e of entries) {
		const r = e.rect;
		const last = rects[rects.length - 1];
		if (last && last[0] === e.pageIndex) {
			const overlapY = Math.min(last[4], r[3]) - Math.max(last[2], r[1]);
			const minH = Math.max(1, Math.min(last[4] - last[2], r[3] - r[1]));
			const gapX = Math.max(r[0] - last[3], last[1] - r[2]);
			if (overlapY >= -minH * 0.6 && gapX < 36) {
				last[1] = Math.min(last[1], r[0]);
				last[2] = Math.min(last[2], r[1]);
				last[3] = Math.max(last[3], r[2]);
				last[4] = Math.max(last[4], r[3]);
				continue;
			}
		}
		rects.push([e.pageIndex, r[0], r[1], r[2], r[3]]);
	}
	return rects.map((r) => [r[0], roundCoord(r[1]), roundCoord(r[2]), roundCoord(r[3]), roundCoord(r[4])]);
}

function unitePageRects(pageRectsList) {
	const byPage = new Map();
	for (const pr of pageRectsList) {
		if (!Array.isArray(pr) || pr.length < 5) continue;
		const [p, x1, y1, x2, y2] = pr;
		if (!Number.isFinite(p) || !Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) continue;
		const cur = byPage.get(p);
		if (!cur) {
			byPage.set(p, [p, Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]);
		} else {
			cur[1] = Math.min(cur[1], x1, x2);
			cur[2] = Math.min(cur[2], y1, y2);
			cur[3] = Math.max(cur[3], x1, x2);
			cur[4] = Math.max(cur[4], y1, y2);
		}
	}
	return [...byPage.values()].sort((a, b) => a[0] - b[0]);
}

// --- Hashing & stable formula IDs ------------------------------------------

function fnv1a(str) {
	let h = 0x811c9dc5;
	for (let i = 0; i < str.length; i++) {
		h ^= str.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, "0");
}

function makeFormulaKey(blockRef, start, end, rawText) {
	const refStr = Array.isArray(blockRef) ? blockRef.join(".") : String(blockRef);
	return `b${refStr}:${start}-${end}:${fnv1a(rawText)}`;
}

// --- Block helpers ---------------------------------------------------------

function isLeafTextBlock(block) {
	if (!block || typeof block !== "object" || !Array.isArray(block.content)) return false;
	for (let i = 0; i < block.content.length; i++) {
		const item = block.content[i];
		if (item && typeof item.text !== "string") return false;
	}
	return block.content.length > 0;
}

function isIsolatedHebrewCardinal(text, idx) {
	const cp = text.codePointAt(idx);
	if (cp < 0x05d0 || cp > 0x05d3) return false; // א ב ג ד (\aleph, \beth, \gimel, \daleth)
	const prev = idx > 0 ? text.codePointAt(idx - 1) : 0;
	const next = idx + 1 < text.length ? text.codePointAt(idx + 1) : 0;
	const isHebrew = (c) => c >= 0x0590 && c <= 0x05ff;
	return !isHebrew(prev) && !isHebrew(next);
}

function isImageLeafBlock(block) {
	if (!block || typeof block !== "object" || block.type !== "image") return false;
	if (!Array.isArray(block.content)) return true;
	for (let i = 0; i < block.content.length; i++) {
		const item = block.content[i];
		if (item && typeof item.text !== "string") return false;
	}
	return true;
}

function walkLeafBlocks(content, cb, prefix = [], parentType = null) {
	if (!Array.isArray(content)) return;
	for (let i = 0; i < content.length; i++) {
		const block = content[i];
		if (!block || typeof block !== "object") continue;
		if (block.flowClass === "excluded") continue;
		const ref = [...prefix, i];
		if (isLeafTextBlock(block) || isImageLeafBlock(block)) {
			cb(block, ref, parentType);
		} else if (Array.isArray(block.content)) {
			walkLeafBlocks(block.content, cb, ref, block.type || parentType);
		}
	}
}

function getBlockFullText(block) {
	if (!block || !Array.isArray(block.content)) return "";
	let out = "";
	for (const node of block.content) {
		if (typeof node?.text === "string") out += node.text;
	}
	return out;
}

function collectBlockPageRects(block) {
	const raw = [];
	const pushPR = (list) => {
		if (!Array.isArray(list)) return;
		for (const pr of list) {
			if (Array.isArray(pr) && pr.length >= 5) raw.push(pr.slice(0, 5));
		}
	};
	pushPR(block.anchor?.pageRects);
	pushPR(block.pageRects);
	if (raw.length) return unitePageRects(raw);
	if (Array.isArray(block.content)) {
		for (const node of block.content) {
			pushPR(node?.anchor?.pageRects);
			if (node?.anchor?.textMap) {
				const runs = buildRunData(parseTextMap(node.anchor.textMap));
				pushPR(runDataToPageRects(runs, true));
			}
		}
	}
	return unitePageRects(raw);
}

// --- Display equation detection --------------------------------------------

const URL_OR_EMAIL_RE = /https?:\/\/|www\.|doi\.org|\b10\.\d{4,}\/|\S@\S/i;

function countRealProseWords(text) {
	let count = 0;
	for (const m of text.matchAll(/\p{L}{2,}/gu)) {
		const w = m[0].toLowerCase();
		if (MATH_WORDS.has(w)) continue;
		// Greek words are math symbols, not prose words
		if (isGreekCode(m[0].codePointAt(0))) continue;
		if (m[0].length >= 3 || SHORT_PROSE_WORDS.has(w)) {
			count++;
		}
	}
	return count;
}

function looksLikeMisclassifiedDisplayEquation(block) {
	if (block.type !== "paragraph") return false;
	if (block.previousPart || block.nextPart) return false;
	const text = getBlockFullText(block).trim();
	if (!text || text.length < 3 || text.length > 260) return false;
	if (URL_OR_EMAIL_RE.test(text)) return false;

	const proseWords = countRealProseWords(text);
	if (proseWords >= 3) return false;

	const mathUnicode = countMathUnicode(text);
	const hasSubSup = block.content.some((n) => (n?.style?.sub || n?.style?.sup) && !n?.refs?.length);
	const hasRelation = /[=<>≤≥⩽⩾≈≠≡∈∉⊂⊆→↦⇒⇔±×÷]/.test(text);
	const nonWs = text.replace(/\s+/g, "").length;
	if (nonWs < 3) return false;

	// Pure numbers or short labels like "(3.1)" or "Table 2" shouldn't trigger fallback
	if (/^[\s()\[\].,;:\d\-–—]+$/.test(text)) return false;

	if (mathUnicode >= 2) return true;
	if (hasRelation && (mathUnicode >= 1 || hasSubSup || /[A-Za-z]\s*\([^)]{1,24}\)/.test(text))) return true;
	if (hasSubSup && proseWords <= 1 && nonWs >= 4) return true;
	return false;
}

// --- Inline math detection -------------------------------------------------

// Build a flat per-character model for a leaf block so inline detection and
// bounding-box extraction work uniformly across node boundaries.
function flattenBlock(block) {
	const chars = [];
	const nodeMeta = [];
	let offset = 0;

	for (let ni = 0; ni < block.content.length; ni++) {
		const node = block.content[ni];
		const text = typeof node?.text === "string" ? node.text : "";
		const runs = node?.anchor?.textMap ? buildRunData(parseTextMap(node.anchor.textMap)) : null;
		const fallbackRects = node?.anchor?.pageRects || block.anchor?.pageRects || [];
		const style = node?.style || {};
		const hasRefs = !!(node?.refs && node.refs.length);

		nodeMeta.push({
			index: ni,
			node,
			start: offset,
			end: offset + text.length,
			runs,
			fallbackRects,
		});

		let runIdx = 0;
		for (let ci = 0; ci < text.length; ci++) {
			const c = text[ci];
			const ws = isWhitespaceChar(c);
			let run = null;
			if (!ws && runs && runIdx < runs.length) {
				run = runs[runIdx++];
			}
			chars.push({
				c,
				ws,
				offset: offset + ci,
				nodeIndex: ni,
				localIndex: ci,
				style,
				hasRefs,
				run,
				fallbackRects,
			});
		}
		offset += text.length;
	}

	return {
		text: chars.map((x) => x.c).join(""),
		chars,
		nodeMeta,
	};
}

// Check if a block is mostly italicized prose (e.g. a LaTeX theorem body).
function isMostlyItalicBlock(flat) {
	let proseTotal = 0;
	let proseItalic = 0;
	for (const m of flat.text.matchAll(/[A-Za-z]{3,}/g)) {
		const w = m[0].toLowerCase();
		if (MATH_WORDS.has(w)) continue;
		proseTotal++;
		if (flat.chars[m.index]?.style?.italic) proseItalic++;
	}
	return proseTotal >= 4 && proseItalic / proseTotal >= 0.65;
}

// Decide whether a superscript char at `idx` is probably a footnote/citation
// marker rather than a math exponent (e.g. "theory.1" or "Smith2").
function looksLikeFootnoteSup(flat, start, end) {
	const text = flat.text.slice(start, end).trim();
	if (!/^\d{1,3}$/.test(text) && !/^[*†‡§]$/.test(text)) return false;
	// Look immediately before `start`
	let prev = start - 1;
	while (prev >= 0 && flat.chars[prev].ws) prev--;
	if (prev < 0) return true;
	const prevChar = flat.chars[prev];
	if (prevChar.hasRefs) return true;
	if (/[.,;:!?"'”’)\]]/.test(prevChar.c)) {
		// Footnote right after punctuation (unless preceded by a closing paren of math like (x+y)^2)
		if (prevChar.c === ")" || prevChar.c === "]") {
			// Check if inside the parens there's math/short variable
			const open = prevChar.c === ")" ? "(" : "[";
			const openIdx = flat.text.lastIndexOf(open, prev - 1);
			if (openIdx >= 0 && prev - openIdx <= 40) {
				const inside = flat.text.slice(openIdx + 1, prev);
				if (hasMathUnicode(inside) || /[=<>+\-−×÷/,]/.test(inside) || /^[A-Za-z0-9\s]{1,12}$/.test(inside)) {
					return false; // math power like (a+b)^2 or [0,1]^d
				}
			}
		}
		return true;
	}
	// Check if preceded by a normal multi-letter prose word ("theorem^1")
	let wStart = prev;
	while (wStart > 0 && /[A-Za-z]/.test(flat.chars[wStart - 1].c)) wStart--;
	const prevWord = flat.text.slice(wStart, prev + 1);
	if (prevWord.length >= 3 && !MATH_WORDS.has(prevWord.toLowerCase())) {
		return true;
	}
	return false;
}

// Tokenize flat block into contiguous runs (words, numbers, operators, punctuation)
// and classify each token as strong-math, weak-math, bridge, or prose.
function detectInlineFormulasInBlock(block, blockRef, options = {}) {
	if (!isLeafTextBlock(block)) return [];
	const flat = flattenBlock(block);
	const text = flat.text;
	if (!text.trim() || URL_OR_EMAIL_RE.test(text)) return [];

	const mostlyItalic = isMostlyItalicBlock(flat);

	// Step 1: tokenize into non-whitespace tokens, splitting across style changes
	// for sub/sup and splitting punctuation/symbols from letters.
	const tokens = [];
	let i = 0;
	while (i < text.length) {
		if (flat.chars[i].ws) {
			i++;
			continue;
		}
		const ch0 = flat.chars[i];
		const isSubSup = !!(ch0.style.sub || ch0.style.sup);

		// Group ASCII ellipsis (`...` or `. . .`) into a single bridge token so
		// tuple/sequence spans like `g = (g^1, ..., g^k)` or `i = 1, ..., k` stay whole.
		if (ch0.c === ".") {
			const ellMatch = text.slice(i).match(/^\.(?:[ \t\u00a0]{0,2}\.){2,}/);
			if (ellMatch) {
				const j = i + ellMatch[0].length;
				tokens.push({ start: i, end: j, text: ellMatch[0], role: "bridge", hardForTts: false, isEllipsis: true });
				i = j;
				continue;
			}
		}

		// Group consecutive characters of compatible category (keeping accented
		// Latin letters and combining/LaTeX diacritics inside one word token so
		// names like `Hölder` / `H¨older` are never split into `H` + `ö` + `lder`).
		let j = i + 1;
		const cat0 = charCategory(ch0.c);
		while (j < text.length && !flat.chars[j].ws) {
			const ch = flat.chars[j];
			const sameSubSup = !!(ch.style.sub || ch.style.sup) === isSubSup
				&& !!ch.style.sub === !!ch0.style.sub
				&& !!ch.style.sup === !!ch0.style.sup;
			const sameItalic = !!ch.style.italic === !!ch0.style.italic;
			const cat = charCategory(ch.c);
			if (cat === cat0 && (cat === "letter" || cat === "digit") && sameSubSup && sameItalic) {
				j++;
			} else if (
				cat0 === "letter"
				&& sameSubSup
				&& sameItalic
				&& (
					COMBINING_DIACRITIC_RE.test(ch.c)
					|| (SPACING_DIACRITIC_RE.test(ch.c) && j + 1 < text.length && charCategory(text[j + 1]) === "letter")
				)
			) {
				j++;
			} else {
				break;
			}
		}

		const tokText = text.slice(i, j);
		const anyRef = flat.chars.slice(i, j).some((c) => c.hasRefs);
		const cls = classifyToken(tokText, i, j, flat, mostlyItalic, anyRef);
		tokens.push({ start: i, end: j, text: tokText, ...cls });
		i = j;
	}

	if (!tokens.length) return [];

	// Step 2: promote weak-math tokens (e.g. single-letter variable `f`, `x`, numbers,
	// MATH_WORDS like `lim`, `sin`, `log`) when adjacent to strong-math or forming
	// a clear math pattern like `f(x)` or `x = 0`.
	for (let k = 0; k < tokens.length; k++) {
		const t = tokens[k];
		if (t.role === "weak") {
			// Check for function-call pattern: single italic letter or MATH_WORD followed immediately by `(`
			const next = tokens[k + 1];
			if (next && next.text === "(" && next.start === t.end && (t.isSingleVar || t.isMathWord)) {
				// Find matching `)` within a short window
				let depth = 0;
				let close = -1;
				for (let m = k + 1; m < tokens.length && m <= k + 18; m++) {
					if (tokens[m].text === "(") depth++;
					else if (tokens[m].text === ")") {
						depth--;
						if (depth === 0) { close = m; break; }
					}
				}
				if (close > k + 1) {
					const innerText = text.slice(tokens[k + 1].end, tokens[close].start).trim();
					// Avoid mistaking "(a)" list markers or long prose parentheticals
					if (innerText.length >= 1 && innerText.length <= 45 && countRealProseWords(innerText) === 0) {
						t.role = "strong";
						t.hardForTts = true;
						for (let m = k + 1; m <= close; m++) {
							if (tokens[m].role !== "prose") tokens[m].role = "strong";
						}
					}
				}
			}
		}
		// Detect ASCII hyphen/minus acting as math minus between vars/numbers/math (e.g. "x - y", "t - 1", "1 - p")
		if ((t.text === "-" || t.text === "–") && k > 0 && k + 1 < tokens.length) {
			const prev = tokens[k - 1];
			const next = tokens[k + 1];
			const prevMath = prev.role === "strong" || prev.isSingleVar || prev.isNumber;
			const nextMath = next.role === "strong" || next.isSingleVar || next.isNumber;
			const hasSpaces = t.start > prev.end && next.start > t.end;
			if (prevMath && nextMath && (hasSpaces || prev.role === "strong" || next.role === "strong")) {
				// Don't treat numeric ranges like "1 - 3" or "2020-2024" as math unless adjacent to math
				if (!(prev.isNumber && next.isNumber && prev.role !== "strong" && next.role !== "strong")) {
					t.role = "strong";
					t.hardForTts = true;
				}
			}
		}
		// Detect slash acting as math fraction (e.g. "1/2", "p/q", "dx/dt", "L^2/H^1")
		if (t.text === "/" && k > 0 && k + 1 < tokens.length) {
			const prev = tokens[k - 1];
			const next = tokens[k + 1];
			if (t.start === prev.end && next.start === t.end) {
				const prevMath = prev.role === "strong" || prev.isSingleVar || prev.isNumber;
				const nextMath = next.role === "strong" || next.isSingleVar || next.isNumber;
				if (prevMath && nextMath && !(prev.isNumber && next.isNumber && (prev.text.length >= 3 || next.text.length >= 3 || (prev.text.length >= 2 && next.text.length >= 2)))) {
					t.role = "strong";
					t.hardForTts = true;
				}
			}
		}
		// Prime / asterisk directly after a variable or closing paren: f', x*, u^\top
		if ((t.text === "'" || t.text === "’" || t.text === "*") && k > 0 && t.start === tokens[k - 1].end) {
			const prev = tokens[k - 1];
			if (prev.role === "strong" || prev.isSingleVar) {
				t.role = "strong";
				t.hardForTts = true;
			}
		}
	}

	// Step 3: group contiguous math tokens into candidate spans.
	// Allow bridging across spaces and small connectors (`( ) [ ] { } , : ; | / -`)
	// when another strong/weak math token follows closely.
	const spans = [];
	let k = 0;
	while (k < tokens.length) {
		if (tokens[k].role !== "strong" && !(tokens[k].role === "weak" && looksAnchoredToMath(tokens, k))) {
			k++;
			continue;
		}
		let startIdx = k;
		let endIdx = k;

		// Expand left to include an immediately attached prefix like opening paren/bracket/minus or variable before sub/sup
		while (startIdx > 0) {
			const prev = tokens[startIdx - 1];
			const cur = tokens[startIdx];
			const gap = cur.start - prev.end;
			if (gap > 2) break;
			if (prev.role === "strong") {
				startIdx--;
			} else if (prev.role === "weak") {
				if (isProseArticleA(prev, cur)) break;
				startIdx--;
			} else if (prev.isOpenDelim && gap <= 1) {
				startIdx--;
			} else {
				break;
			}
		}

		// Expand right
		let scan = endIdx + 1;
		while (scan < tokens.length) {
			const prev = tokens[scan - 1];
			const cur = tokens[scan];
			const gap = cur.start - prev.end;
			if (gap > 3) break;

			if (cur.role === "strong" || cur.role === "weak") {
				endIdx = scan;
				scan++;
				continue;
			}
			// Bridge across up to 2 delimiter/punctuation tokens (or up to 3 when
			// bridging an ellipsis like `, ..., (`) if a math token follows.
			if (cur.role === "bridge" || cur.isOpenDelim || cur.isCloseDelim) {
				let look = scan + 1;
				let sawEllipsis = !!cur.isEllipsis;
				while (look < tokens.length && tokens[look].start - tokens[look - 1].end <= 3) {
					const tk = tokens[look];
					const isBridger = tk.role === "bridge" || tk.isOpenDelim || tk.isCloseDelim;
					if (!isBridger) break;
					if (tk.isEllipsis) sawEllipsis = true;
					const maxBridge = sawEllipsis ? 3 : 2;
					if (look > scan + maxBridge) break;
					look++;
				}
				if (look < tokens.length && tokens[look].start - tokens[look - 1].end <= 3) {
					const target = tokens[look];
					const nextAfterTarget = tokens[look + 1];
					const targetAnchoredToStrong = target.role === "weak"
						&& nextAfterTarget?.role === "strong"
						&& nextAfterTarget.start - target.end <= 1;
					const targetOk = target.role === "strong"
						|| (target.role === "weak" && (
							!target.isProseish
							|| targetAnchoredToStrong
							|| (sawEllipsis && (target.isSingleVar || target.isNumber))
						));
					if (targetOk) {
						endIdx = look;
						scan = look + 1;
						continue;
					}
				}
				// Include matching closing delimiter if an opener is already inside [startIdx, endIdx]
				if (cur.isCloseDelim && hasUnmatchedOpener(tokens, startIdx, endIdx, cur.text)) {
					endIdx = scan;
					scan++;
					continue;
				}
			}
			break;
		}

		// Trim unbalanced outer delimiters and trailing sentence punctuation
		({ startIdx, endIdx } = trimSpanBounds(tokens, startIdx, endIdx));

		if (startIdx <= endIdx) {
			const spanTokens = tokens.slice(startIdx, endIdx + 1);
			const charStart = tokens[startIdx].start;
			const charEnd = tokens[endIdx].end;
			const rawText = text.slice(charStart, charEnd);
			const hasHardTrigger = spanTokens.some((t) => t.hardForTts);
			const isCitationLike = /^[\[(]\s*\d+(?:\s*[,–\-]\s*\d+)*\s*[\])]$/.test(rawText.trim());
			const isBareNumber = /^[+-]?\d+(?:[.,]\d+)?%?$/.test(rawText.trim());

			if (hasHardTrigger && !isCitationLike && !isBareNumber && rawText.trim().length > 0) {
				spans.push({ start: charStart, end: charEnd, rawText });
			}
		}

		k = Math.max(k + 1, endIdx + 1);
	}

	// Merge spans separated by at most 2 whitespace/bridge chars (e.g. comma in `x_1, x_2`)
	const merged = [];
	for (const sp of spans) {
		const prev = merged[merged.length - 1];
		if (prev && sp.start - prev.end <= 3) {
			const between = text.slice(prev.end, sp.start);
			if (/^\s*[,;:]?\s*$/.test(between) && !/[.!?]/.test(between)) {
				prev.end = sp.end;
				prev.rawText = text.slice(prev.start, prev.end);
				continue;
			}
		}
		merged.push(sp);
	}

	// Convert spans to formula descriptors with exact PDF bounding boxes & local context
	const formulas = [];
	for (const sp of merged) {
		const pageRects = extractSpanPageRects(flat, sp.start, sp.end);
		if (!pageRects.length) continue;
		const primaryPage = pageRects[0][0];
		const cropRect = unitePageRects(pageRects.filter((r) => r[0] === primaryPage))[0] || pageRects[0];
		const key = makeFormulaKey(blockRef, sp.start, sp.end, sp.rawText);
		const styled = buildStyledSpanText(flat, sp.start, sp.end);
		formulas.push({
			key,
			kind: "inline",
			pageIndex: primaryPage,
			blockRef: [...blockRef],
			start: sp.start,
			end: sp.end,
			rawText: sp.rawText,
			styledText: styled.text,
			hasBold: styled.hasBold,
			pageRects,
			cropRect,
			context: buildLocalContext(text, sp.start, sp.end),
		});
	}
	return formulas;
}

// Reconstruct explicit `_` / `^` markers from SDT character styles (`sub`/`sup`)
// so the 0-token local lexicon sees `x_n`, `L^2(Ω)`, `x_n → x` instead of flat `xn`/`L2(Ω)`.
function buildStyledSpanText(flat, start, end) {
	let out = "";
	let hasBold = false;
	let i = start;
	while (i < end) {
		const ch = flat.chars[i];
		if (ch?.style?.bold) hasBold = true;
		const isSub = !!(ch?.style?.sub && !ch?.style?.sup);
		const isSup = !!(ch?.style?.sup && !ch?.style?.sub);
		if (isSub || isSup) {
			const marker = isSub ? "_" : "^";
			let run = "";
			while (i < end) {
				const c = flat.chars[i];
				if (c?.style?.bold) hasBold = true;
				const same = isSub ? !!(c?.style?.sub && !c?.style?.sup) : !!(c?.style?.sup && !c?.style?.sub);
				if (!same) break;
				run += c.c;
				i++;
			}
			const trimmed = run.trim();
			if (trimmed) {
				out += trimmed.length === 1 ? `${marker}${trimmed}` : `${marker}{${trimmed}}`;
			}
		} else {
			out += ch ? ch.c : "";
			i++;
		}
	}
	return { text: out.trim(), hasBold };
}

const LATIN_LETTER_RE = /\p{Script=Latin}/u;
// Combining diacritics (`o\u0308`) and LaTeX spacing diacritics (`¨`, `´`, `` ` ``, `ˆ`, `˜`, `¯`)
// that appear inside accented European math names (`Hölder`, `H¨older`, `Fréchet`, `Poincaré`).
const COMBINING_DIACRITIC_RE = /[\u0300-\u036f]/;
const SPACING_DIACRITIC_RE = /[¨´`ˆ˜¯ˇ˘˙˚˛˝]/;
const LATIN_WORD_PREFIX_RE = /^(?:\p{Script=Latin}(?:[\u0300-\u036f]|(?=[¨´`ˆ˜¯ˇ˘˙˚˛˝]\p{Script=Latin})[¨´`ˆ˜¯ˇ˘˙˚˛˝])*){2,}/u;
const COMPOUND_KERNING_AFTER_RE = /^(\s+)([-–−])(?=(?:\p{Script=Latin}[\u0300-\u036f¨´`ˆ˜¯ˇ˘˙˚˛˝]*){2,})/u;
const COMPOUND_MINUS_AFTER_RE = /^−(?=(?:\p{Script=Latin}[\u0300-\u036f¨´`ˆ˜¯ˇ˘˙˚˛˝]*){2,})/u;

function charCategory(c) {
	if (c !== "ħ" && LATIN_LETTER_RE.test(c)) return "letter";
	if (/[0-9]/.test(c)) return "digit";
	return "other";
}

const OPEN_TO_CLOSE = { "(": ")", "[": "]", "{": "}", "⟨": "⟩", "⌈": "⌉", "⌊": "⌋" };
const CLOSE_TO_OPEN = { ")": "(", "]": "[", "}": "{", "⟩": "⟨", "⌉": "⌈", "⌋": "⌊" };

function classifyToken(tokText, start, end, flat, mostlyItalic, anyRef) {
	const firstChar = flat.chars[start];
	const isSub = !!firstChar.style.sub;
	const isSup = !!firstChar.style.sup;
	const isItalic = !!firstChar.style.italic;
	const lower = tokText.toLowerCase();

	if (OPEN_TO_CLOSE[tokText]) {
		const hard = tokText === "⟨" || tokText === "⌈" || tokText === "⌊";
		return { role: hard ? "strong" : "bridge", hardForTts: hard, isOpenDelim: true };
	}
	if (CLOSE_TO_OPEN[tokText]) {
		const hard = tokText === "⟩" || tokText === "⌉" || tokText === "⌋";
		return { role: hard ? "strong" : "bridge", hardForTts: hard, isCloseDelim: true };
	}

	if (anyRef && (isSup || /^\d+$/.test(tokText))) {
		return { role: "prose", hardForTts: false };
	}

	// Subscripts & superscripts (excluding footnotes)
	if (isSub || (isSup && !looksLikeFootnoteSup(flat, start, end))) {
		return { role: "strong", hardForTts: true, isScript: true };
	}

	// Unicode minus `−` (U+2212) directly attached to a following prose word
	// (e.g. `θ−differentiable`, `β−Hölder`) acts as a compound hyphen, not a math operator.
	if (tokText === "−") {
		const afterWord = flat.text.slice(end).match(LATIN_WORD_PREFIX_RE);
		if (afterWord) {
			const w = afterWord[0].toLowerCase();
			if (!MATH_WORDS.has(w) && (afterWord[0].length >= 3 || SHORT_PROSE_WORDS.has(w))) {
				return { role: "bridge", hardForTts: false };
			}
		}
	}

	// Math Unicode, Greek letters, or isolated Hebrew cardinal symbols (א, ב, ג, ד)
	if (hasMathUnicode(tokText) || (tokText.length === 1 && isIsolatedHebrewCardinal(flat.text, start))) {
		return { role: "strong", hardForTts: true };
	}

	// Explicit ASCII math operators
	if (tokText.length === 1 && (ASCII_MATH_OP_RE.test(tokText) || SUB_SUP_ASCII_RE.test(tokText))) {
		return { role: "strong", hardForTts: true };
	}

	// Numbers
	if (/^\d+(?:\.\d+)?$/.test(tokText)) {
		return { role: "weak", hardForTts: false, isNumber: true, isProseish: true };
	}

	// Operator names (lim, sup, inf, sin, exp, ...)
	if (MATH_WORDS.has(lower)) {
		return { role: "weak", hardForTts: false, isMathWord: true };
	}

	// Single ASCII letter
	if (/^[A-Za-z]$/.test(tokText)) {
		// In an upright paragraph, a single italic letter (except lone 'a' or 'I') is a math variable.
		if (!mostlyItalic && isItalic && tokText !== "a" && tokText !== "I") {
			return { role: "weak", hardForTts: false, isSingleVar: true };
		}
		// Even in an italic theorem body or upright font, single letters other than a/I can participate
		// when directly attached to a strong math token (e.g. x_n, f(x), n >= 1).
		if (tokText !== "a" && tokText !== "I") {
			return { role: "weak", hardForTts: false, isSingleVar: true, isProseish: true };
		}
		return { role: "prose", hardForTts: false };
	}

	// Short connectors / punctuation that can bridge inside an expression
	if (/^[,;:./\-–'’*]$/.test(tokText)) {
		return { role: "bridge", hardForTts: false };
	}

	// Multi-letter words: check if clearly prose
	if (/^[A-Za-z]{2,}$/.test(tokText)) {
		if (SHORT_PROSE_WORDS.has(lower) || tokText.length >= 3) {
			return { role: "prose", hardForTts: false };
		}
		// 2-letter italic non-prose (like `dx`, `dt`, `xy`) can participate as weak math
		if (isItalic && !mostlyItalic) {
			return { role: "weak", hardForTts: false, isProseish: true };
		}
	}

	return { role: "prose", hardForTts: false };
}

const MATH_OP_OR_REL_RE = /^[=<>≤≥⩽⩾≈≠≡∈∉⊂⊆→↦⇒⇔+\-−–×·⋅±∓∘∪∩⊕⊗/|]$/;

// Sentence-initial upright English article `A` before a space + non-operator symbol
// (`A C*-algebra`, `A θ-differentiable`) should not be swallowed into the formula,
// while `A = B`, `A ∈ X`, `A_n`, `A^2`, `A(x)`, and italic `A` still attach cleanly.
function isProseArticleA(tok, nextTok) {
	if (!tok || !nextTok) return false;
	return tok.text === "A"
		&& !!tok.isProseish
		&& nextTok.start > tok.end
		&& !MATH_OP_OR_REL_RE.test(nextTok.text);
}

function looksAnchoredToMath(tokens, k) {
	const t = tokens[k];
	const next = tokens[k + 1];
	const prev = tokens[k - 1];
	if (next && next.role === "strong" && next.start - t.end <= 2 && !isProseArticleA(t, next)) return true;
	if (prev && prev.role === "strong" && t.start - prev.end <= 2) return true;
	return false;
}

function hasUnmatchedOpener(tokens, startIdx, endIdx, closeChar) {
	const openChar = CLOSE_TO_OPEN[closeChar];
	if (!openChar) return false;
	let depth = 0;
	for (let i = startIdx; i <= endIdx; i++) {
		if (tokens[i].text === openChar) depth++;
		else if (tokens[i].text === closeChar) depth--;
	}
	return depth > 0;
}

function trimSpanBounds(tokens, startIdx, endIdx) {
	let changed = true;
	while (changed && startIdx <= endIdx) {
		changed = false;
		const first = tokens[startIdx];
		const last = tokens[endIdx];

		// Drop leading bridge punctuation (comma, period, semicolon, colon)
		if (first.role === "bridge" && /^[,.;:]$/.test(first.text)) {
			startIdx++;
			changed = true;
			continue;
		}
		// Drop trailing sentence punctuation
		if (last.role === "bridge" && /^[,.;:!?]$/.test(last.text)) {
			endIdx--;
			changed = true;
			continue;
		}
		// Drop leading opener with no matching closer inside span
		if (first.isOpenDelim) {
			const want = OPEN_TO_CLOSE[first.text];
			let depth = 0;
			let matched = false;
			for (let i = startIdx; i <= endIdx; i++) {
				if (tokens[i].text === first.text) depth++;
				else if (tokens[i].text === want) {
					depth--;
					if (depth === 0) { matched = true; break; }
				}
			}
			if (!matched) {
				startIdx++;
				changed = true;
				continue;
			}
		}
		// Drop trailing closer with no matching opener inside span
		if (last.isCloseDelim) {
			const want = CLOSE_TO_OPEN[last.text];
			let depth = 0;
			let matched = false;
			for (let i = endIdx; i >= startIdx; i--) {
				if (tokens[i].text === last.text) depth++;
				else if (tokens[i].text === want) {
					depth--;
					if (depth === 0) { matched = true; break; }
				}
			}
			if (!matched) {
				endIdx--;
				changed = true;
				continue;
			}
		}
		// Strip wrapping outer parens if the whole span is just "(formula)" in prose
		if (startIdx < endIdx && first.text === "(" && last.text === ")") {
			let depth = 0;
			let closesAtEnd = true;
			for (let i = startIdx; i < endIdx; i++) {
				if (tokens[i].text === "(") depth++;
				else if (tokens[i].text === ")") {
					depth--;
					if (depth === 0) { closesAtEnd = false; break; }
				}
			}
			if (closesAtEnd) {
				// Keep parens only if the content is an ordered pair/tuple like (x, y)
				const inner = tokens.slice(startIdx + 1, endIdx).map((t) => t.text).join(" ");
				if (!/,/.test(inner)) {
					startIdx++;
					endIdx--;
					changed = true;
				}
			}
		}
	}
	return { startIdx, endIdx };
}

function extractSpanPageRects(flat, start, end) {
	const entries = [];
	const fallback = [];
	for (let i = start; i < end; i++) {
		const ch = flat.chars[i];
		if (!ch || ch.ws) continue;
		if (ch.run) {
			entries.push(ch.run);
		} else if (ch.fallbackRects && ch.fallbackRects.length) {
			fallback.push(...ch.fallbackRects);
		}
	}
	if (entries.length) return runDataToPageRects(entries, false);
	return unitePageRects(fallback);
}

function buildLocalContext(text, start, end, radius = 36) {
	let left = Math.max(0, start - radius);
	let right = Math.min(text.length, end + radius);
	// Snap left to sentence or word boundary
	if (left > 0) {
		const sentBreak = text.lastIndexOf(". ", start - 1);
		if (sentBreak >= left && sentBreak + 2 <= start) {
			left = sentBreak + 2;
		} else {
			const sp = text.indexOf(" ", left);
			if (sp >= 0 && sp < start) left = sp + 1;
		}
	}
	if (right < text.length) {
		const sentEnd = text.indexOf(". ", end);
		if (sentEnd >= end && sentEnd + 1 <= right) {
			right = sentEnd + 1;
		} else {
			const sp = text.lastIndexOf(" ", right);
			if (sp > end) right = sp;
		}
	}
	const before = text.slice(left, start).replace(/\s+/g, " ");
	const after = text.slice(end, right).replace(/\s+/g, " ");
	return `${left > 0 ? "…" : ""}${before}[F]${after}${right < text.length ? "…" : ""}`.trim();
}

// --- Full-document formula discovery ---------------------------------------

function yieldMacrotask() {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

const MIN_FIGURE_WIDTH_PT = 60;
const MIN_FIGURE_HEIGHT_PT = 45;
const MIN_FIGURE_AREA_PT2 = 3500;

function extractFormulasForLeafBlock(leafBlocks, idx, opts, formulas) {
	const { includeDisplay, includeInline, includeTables, includeImages, pageFilter, options } = opts;
	const { block, ref, parentType } = leafBlocks[idx];

	if (block.type === "image") {
		if (!includeImages) return;
		const pageRects = collectBlockPageRects(block);
		if (!pageRects.length) return;
		const primary = pageRects[0];
		const primaryPage = primary[0];
		if (pageFilter && !pageFilter.has(primaryPage)) return;
		const w = Math.abs(primary[3] - primary[1]);
		const h = Math.abs(primary[4] - primary[2]);
		// Skip tiny decorative icons, rules, ORCID badges, etc.
		if (w < MIN_FIGURE_WIDTH_PT || h < MIN_FIGURE_HEIGHT_PT || w * h < MIN_FIGURE_AREA_PT2) return;

		const embeddedText = getBlockFullText(block).trim();
		const nearbyCaption = [idx + 1, idx - 1, idx + 2, idx - 2]
			.map((k) => (k >= 0 && k < leafBlocks.length ? leafBlocks[k].block : null))
			.find((b) => b?.type === "caption");
		const captionText = nearbyCaption ? getBlockFullText(nearbyCaption).trim() : "";
		let context = captionText ? `Caption: ${captionText.slice(0, 180)}` : "";
		if (!context) {
			const prevBlock = idx > 0 ? leafBlocks[idx - 1].block : null;
			const nextBlock = idx + 1 < leafBlocks.length ? leafBlocks[idx + 1].block : null;
			const prevText = prevBlock ? getBlockFullText(prevBlock).trim().slice(-60) : "";
			const nextText = nextBlock ? getBlockFullText(nextBlock).trim().slice(0, 50) : "";
			context = [prevText && `…${prevText}`, "[F]", nextText && `${nextText}…`].filter(Boolean).join(" ");
		}

		const rectSig = `img:${primaryPage}:${Math.round(primary[1])},${Math.round(primary[2])},${Math.round(primary[3])},${Math.round(primary[4])}`;
		const key = makeFormulaKey(ref, 0, Math.round(w) + Math.round(h), embeddedText || rectSig);
		const labelText = captionText
			? captionText.slice(0, 72)
			: embeddedText
				? embeddedText.slice(0, 72)
				: `Figure (p. ${primaryPage + 1})`;
		formulas.push({
			key,
			kind: "image",
			pageIndex: primaryPage,
			blockRef: [...ref],
			start: 0,
			end: embeddedText.length,
			rawText: labelText,
			pageRects,
			cropRect: primary,
			context,
		});
		return;
	}

	if (block.type === "table") {
		if (!includeTables) return;
		const rawText = getBlockFullText(block).trim();
		if (!rawText) return;
		const pageRects = collectBlockPageRects(block);
		if (!pageRects.length) return;
		const primaryPage = pageRects[0][0];
		if (pageFilter && !pageFilter.has(primaryPage)) return;

		// Grab adjacent table caption (up to 2 blocks away) + any trailing table note/footnote
		// so the model knows units, bold/asterisk conventions, and does not repeat the caption.
		const nearbyCaption = [idx - 1, idx + 1, idx - 2, idx + 2]
			.map((k) => (k >= 0 && k < leafBlocks.length ? leafBlocks[k].block : null))
			.find((b) => b?.type === "caption");
		const nextBlock = idx + 1 < leafBlocks.length ? leafBlocks[idx + 1].block : null;
		const next2Block = idx + 2 < leafBlocks.length ? leafBlocks[idx + 2].block : null;
		const looksLikeTableNote = (b) => {
			if (!b) return false;
			const t = getBlockFullText(b).trim();
			if (!t || t.length > 180) return false;
			if (b.type === "note") return true;
			return b.type === "paragraph" && /^(?:[*†‡§]|notes?\s*:|bold\b|italics?\b|standard\s+errors?\b)/i.test(t);
		};
		const noteBlock = looksLikeTableNote(nextBlock) ? nextBlock : (nextBlock?.type === "caption" && looksLikeTableNote(next2Block) ? next2Block : null);

		const ctxParts = [];
		if (nearbyCaption) ctxParts.push(`Caption: ${getBlockFullText(nearbyCaption).trim().slice(0, 140)}`);
		if (noteBlock) ctxParts.push(`Note: ${getBlockFullText(noteBlock).trim().slice(0, 100)}`);
		let context = ctxParts.join(" | ");
		if (!context) {
			const prevBlock = idx > 0 ? leafBlocks[idx - 1].block : null;
			const prevText = prevBlock ? getBlockFullText(prevBlock).trim().slice(-60) : "";
			const nextText = nextBlock ? getBlockFullText(nextBlock).trim().slice(0, 50) : "";
			context = [prevText && `…${prevText}`, "[F]", nextText && `${nextText}…`].filter(Boolean).join(" ");
		}

		const key = makeFormulaKey(ref, 0, rawText.length, rawText);
		formulas.push({
			key,
			kind: "table",
			pageIndex: primaryPage,
			blockRef: [...ref],
			start: 0,
			end: rawText.length,
			rawText,
			pageRects,
			cropRect: pageRects[0],
			context,
		});
		return;
	}

	const isDisplay = block.type === "math" || looksLikeMisclassifiedDisplayEquation(block);

	if (isDisplay) {
		if (!includeDisplay) return;
		const rawText = getBlockFullText(block).trim();
		if (!rawText) return;
		const pageRects = collectBlockPageRects(block);
		if (!pageRects.length) return;
		const primaryPage = pageRects[0][0];
		if (pageFilter && !pageFilter.has(primaryPage)) return;

		// Grab short preceding & following prose context so the AI knows symbol meanings
		const prevText = idx > 0 ? getBlockFullText(leafBlocks[idx - 1].block).trim().slice(-60) : "";
		const nextText = idx + 1 < leafBlocks.length ? getBlockFullText(leafBlocks[idx + 1].block).trim().slice(0, 50) : "";
		const context = [prevText && `…${prevText}`, "[F]", nextText && `${nextText}…`].filter(Boolean).join(" ");

		const key = makeFormulaKey(ref, 0, rawText.length, rawText);
		formulas.push({
			key,
			kind: "display",
			pageIndex: primaryPage,
			blockRef: [...ref],
			start: 0,
			end: rawText.length,
			rawText,
			pageRects,
			cropRect: pageRects[0],
			context,
		});
		return;
	}

	// Zotero SDT uses `type: "listitem"` (no underscore) inside `type: "list"`,
	// and may also have typeless leaf items under `list`/`blockquote`; headings
	// and blockquotes can also carry inline math.
	const isInlineEligible =
		block.type === "paragraph"
		|| block.type === "listitem"
		|| block.type === "list_item"
		|| block.type === "caption"
		|| block.type === "heading"
		|| block.type === "blockquote"
		|| (!block.type && (parentType === "list" || parentType === "blockquote"));

	if (includeInline && isInlineEligible) {
		// Quick page filter check before scanning inline tokens
		if (pageFilter) {
			const bRects = collectBlockPageRects(block);
			if (bRects.length && !bRects.some((r) => pageFilter.has(r[0]))) return;
		}
		const inlineFormulas = detectInlineFormulasInBlock(block, ref, options);
		for (const f of inlineFormulas) {
			if (pageFilter && !pageFilter.has(f.pageIndex)) continue;
			formulas.push(f);
		}
	}
}

// Find all formulas (and optionally tables / figures) in an SDT structure.
// options: { includeDisplay = true, includeInline = true, includeTables = true, includeImages = false, pageFilter = null }
function extractFormulasFromSDT(structure, options = {}) {
	if (!structure || !Array.isArray(structure.content)) return [];
	const opts = {
		includeDisplay: options.includeDisplay !== false,
		includeInline: options.includeInline !== false,
		includeTables: options.includeTables !== false,
		includeImages: !!options.includeImages,
		pageFilter: options.pageFilter || null,
		options,
	};

	const leafBlocks = [];
	walkLeafBlocks(structure.content, (block, ref, parentType) => {
		leafBlocks.push({ block, ref, parentType });
	});

	const formulas = [];
	for (let idx = 0; idx < leafBlocks.length; idx++) {
		extractFormulasForLeafBlock(leafBlocks, idx, opts, formulas);
	}

	return formulas;
}

// Chunked async variant that yields periodically so large books (100+ pages)
// never freeze the Zotero UI thread during full-document formula discovery.
async function extractFormulasFromSDTAsync(structure, options = {}) {
	if (!structure || !Array.isArray(structure.content)) return [];
	const yieldEvery = Math.max(16, Number(options.yieldEvery) || 120);
	const opts = {
		includeDisplay: options.includeDisplay !== false,
		includeInline: options.includeInline !== false,
		includeTables: options.includeTables !== false,
		includeImages: !!options.includeImages,
		pageFilter: options.pageFilter || null,
		options,
	};

	const leafBlocks = [];
	walkLeafBlocks(structure.content, (block, ref, parentType) => {
		leafBlocks.push({ block, ref, parentType });
	});

	const formulas = [];
	for (let idx = 0; idx < leafBlocks.length; idx++) {
		extractFormulasForLeafBlock(leafBlocks, idx, opts, formulas);
		if ((idx + 1) % yieldEvery === 0 && idx + 1 < leafBlocks.length) {
			await yieldMacrotask();
		}
	}

	return formulas;
}

// --- SDT overlay application & clean restore -------------------------------

function getBlockByRef(structure, ref) {
	let cur = { content: structure?.content };
	for (const idx of ref) {
		if (!cur || !Array.isArray(cur.content) || idx < 0 || idx >= cur.content.length) return null;
		cur = cur.content[idx];
	}
	return cur;
}

// --- Internal cross-reference unmasking for Read Aloud ---------------------
// Zotero's Read Aloud (`getElidedRanges` / `isLinkGroup` in reader.js) elides
// any `(...)` or `[...]` group where >= 25% of non-whitespace chars come from
// nodes with `node.refs`. That skips bibliography citations, but also silently
// drops hyperref equation labels like `(2.1)` and cross-refs like `(Theorem 2.1)`.
// During Read Aloud we temporarily omit `refs` on parenthesized non-citation
// internal links (restored cleanly on `deactivate()`).

const BIB_HEADING_RE = /^(?:[\dA-Z]+(?:\.\d+)*\.?\s+)?(?:references|bibliography|works\s+cited|literature\s+cited)\s*$/i;
const AUTHOR_YEAR_CITATION_RE = /\b(?:19|20)\d{2}[a-z]?\b/;

function findBibliographyStartIndex(structure) {
	if (!structure || !Array.isArray(structure.content)) return -1;
	let bibIdx = -1;
	for (let i = 0; i < structure.content.length; i++) {
		const block = structure.content[i];
		if (!block || typeof block !== "object") continue;
		const text = getBlockFullText(block).trim();
		if (!text || text.length > 48) continue;
		if ((block.type === "heading" || block.type === "paragraph") && BIB_HEADING_RE.test(text)) {
			bibIdx = i;
		}
	}
	return bibIdx;
}

function isCitationOrFootnoteRef(structure, refPath, bibStartIndex) {
	if (!Array.isArray(refPath) || !refPath.length) return true;
	if (bibStartIndex >= 0 && Number.isInteger(refPath[0]) && refPath[0] >= bibStartIndex) {
		return true;
	}
	let cur = structure;
	for (let i = 0; i < refPath.length; i++) {
		const idx = refPath[i];
		if (!cur || !Array.isArray(cur.content) || !Number.isInteger(idx) || idx < 0 || idx >= cur.content.length) {
			return true; // unresolvable ref — stay conservative
		}
		cur = cur.content[idx];
		if (!cur || typeof cur !== "object") return true;
		if (cur.reference || cur.type === "note" || cur.flowClass === "excluded") {
			return true;
		}
	}
	return false;
}

function findUnmaskableRefNodeIndices(block, structure, bibStartIndex) {
	if (!block || !Array.isArray(block.content) || !structure) return null;
	let hasCandidate = false;
	for (let i = 0; i < block.content.length; i++) {
		const n = block.content[i];
		if (n?.refs?.length && !n?.style?.sup) {
			hasCandidate = true;
			break;
		}
	}
	if (!hasCandidate) return null;

	let text = "";
	const spans = [];
	for (let i = 0; i < block.content.length; i++) {
		const n = block.content[i];
		const t = typeof n?.text === "string" ? n.text : "";
		spans.push({ index: i, start: text.length, end: text.length + t.length, node: n });
		text += t;
	}

	const parenGroups = [];
	const stack = [];
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "(") {
			stack.push(i);
		} else if (text[i] === ")" && stack.length) {
			const start = stack.pop();
			parenGroups.push({ start, end: i + 1 });
		}
	}
	if (!parenGroups.length) return null;

	const unmask = new Set();
	for (const group of parenGroups) {
		const inner = text.slice(group.start + 1, group.end - 1);
		if (AUTHOR_YEAR_CITATION_RE.test(inner)) continue;
		for (const sp of spans) {
			if (sp.end <= group.start || sp.start >= group.end) continue;
			const node = sp.node;
			if (!node?.refs?.length || node.style?.sup) continue;
			const allInternalNonCitation = node.refs.every((r) => !isCitationOrFootnoteRef(structure, r, bibStartIndex));
			if (allInternalNonCitation) {
				unmask.add(sp.index);
			}
		}
	}
	return unmask.size ? unmask : null;
}

function cloneNodeForOverlay(node, omitRefs = false) {
	if (!node || typeof node !== "object") return node;
	const out = { text: node.text };
	if (node.style) out.style = { ...node.style };
	if (node.anchor) {
		const anchor = {};
		if (node.anchor.textMap !== undefined) anchor.textMap = node.anchor.textMap;
		if (node.anchor.pageRects !== undefined) {
			anchor.pageRects = Array.isArray(node.anchor.pageRects)
				? node.anchor.pageRects.map((r) => (Array.isArray(r) ? [...r] : r))
				: node.anchor.pageRects;
		}
		out.anchor = anchor;
	}
	if (!omitRefs && node.refs) {
		out.refs = Array.isArray(node.refs)
			? node.refs.map((r) => (Array.isArray(r) ? [...r] : r))
			: node.refs;
	}
	if (node.backRefs) {
		out.backRefs = Array.isArray(node.backRefs)
			? node.backRefs.map((r) => (Array.isArray(r) ? [...r] : r))
			: node.backRefs;
	}
	if (node.target) out.target = { ...node.target };
	return out;
}

// Build a clean replacement node array for a block given a list of non-overlapping
// inline formula replacements [{ start, end, spokenText, pageRects }].
function buildInlineReplacedNodes(block, replacements, unmaskRefNodeIndices = null) {
	const flat = flattenBlock(block);
	const sorted = [...replacements].sort((a, b) => a.start - b.start);
	const normalizeCompoundMinusAt = new Set();

	// Slice the original block's nodes over character range [from, to) preserving textMap!
	const emitOriginalSlice = (out, from, to) => {
		if (to <= from) return;
		for (const meta of flat.nodeMeta) {
			if (meta.end <= from || meta.start >= to) continue;
			const localStart = Math.max(0, from - meta.start);
			const localEnd = Math.min(meta.node.text.length, to - meta.start);
			let sliceText = meta.node.text.slice(localStart, localEnd);
			if (!sliceText) continue;

			if (normalizeCompoundMinusAt.size) {
				const sliceAbsStart = meta.start + localStart;
				const sliceAbsEnd = meta.start + localEnd;
				for (const pos of normalizeCompoundMinusAt) {
					if (pos >= sliceAbsStart && pos < sliceAbsEnd) {
						const rel = pos - sliceAbsStart;
						if (sliceText[rel] === "−") {
							sliceText = `${sliceText.slice(0, rel)}-${sliceText.slice(rel + 1)}`;
						}
					}
				}
			}

			const nextNode = { text: sliceText };
			if (meta.node.style) nextNode.style = { ...meta.node.style };
			if (meta.node.refs && !(unmaskRefNodeIndices && unmaskRefNodeIndices.has(meta.index))) {
				nextNode.refs = Array.isArray(meta.node.refs)
					? meta.node.refs.map((r) => (Array.isArray(r) ? [...r] : r))
					: meta.node.refs;
			}

			if (meta.runs && meta.runs.length) {
				// Count non-whitespace chars before localStart and inside [localStart, localEnd)
				let nonWsBefore = 0;
				for (let c = 0; c < localStart; c++) {
					if (!isWhitespaceChar(meta.node.text[c])) nonWsBefore++;
				}
				let nonWsCount = 0;
				for (let c = localStart; c < localEnd; c++) {
					if (!isWhitespaceChar(meta.node.text[c])) nonWsCount++;
				}
				if (nonWsCount > 0) {
					const runSlice = meta.runs.slice(nonWsBefore, nonWsBefore + nonWsCount);
					const encoded = encodeRunData(runSlice);
					if (encoded) {
						nextNode.anchor = { textMap: encoded };
					} else {
						const pr = runDataToPageRects(runSlice, false);
						if (pr.length) nextNode.anchor = { pageRects: pr };
					}
				}
			} else if (meta.node.anchor?.pageRects?.length) {
				nextNode.anchor = { pageRects: meta.node.anchor.pageRects };
			}
			out.push(nextNode);
		}
	};

	const out = [];
	let cursor = 0;
	for (const rep of sorted) {
		if (rep.start < cursor) continue; // skip overlap defensively
		emitOriginalSlice(out, cursor, rep.start);

		const spoken = String(rep.spokenText ?? "").trim();
		let nextCursor = rep.end;
		if (spoken) {
			// Ensure clean spacing around the spoken formula phrase when dropped into prose.
			// Do not insert spaces adjacent to compound hyphens/dashes (`θ-differentiable`, `non-θ`),
			// collapse stray PDF italic-kerning whitespace before `-word`, and normalize compound `−` -> `-`.
			const prevChar = rep.start > 0 ? flat.text[rep.start - 1] : "";
			const rest = flat.text.slice(rep.end);
			const kerningCompound = rest.match(COMPOUND_KERNING_AFTER_RE);
			if (kerningCompound) {
				nextCursor = rep.end + kerningCompound[1].length;
				if (kerningCompound[2] === "−") {
					normalizeCompoundMinusAt.add(nextCursor);
				}
			} else if (COMPOUND_MINUS_AFTER_RE.test(rest)) {
				normalizeCompoundMinusAt.add(rep.end);
			}

			const nextChar = nextCursor < flat.text.length ? flat.text[nextCursor] : "";
			const needLeadingSpace = prevChar && !/[\s(\[{“‘"'–—\-−]/.test(prevChar);
			const needTrailingSpace = nextChar && !/[\s.,;:!?)}\]”’"'–—\-−]/.test(nextChar);

			if (needLeadingSpace) out.push({ text: " " });
			out.push({
				text: spoken,
				anchor: { pageRects: rep.pageRects },
			});
			if (needTrailingSpace) out.push({ text: " " });
		}
		cursor = nextCursor;
	}
	emitOriginalSlice(out, cursor, flat.text.length);
	return out;
}

function groupFormulaDescriptionsByBlock(formulas, descriptionsByKey) {
	const byBlock = new Map();
	for (const f of formulas) {
		if (!Object.prototype.hasOwnProperty.call(descriptionsByKey, f.key)) continue;
		const spokenText = descriptionsByKey[f.key];
		if (typeof spokenText !== "string") continue;
		const bKey = f.blockRef.join(".");
		let list = byBlock.get(bKey);
		if (!list) {
			list = [];
			byBlock.set(bKey, list);
		}
		list.push({ formula: f, spokenText });
	}
	return byBlock;
}

function collectNonOverlappingProseReplacements(block, flat, existingRanges, findProseFixes) {
	if (typeof findProseFixes !== "function") return [];
	const fixes = findProseFixes(flat.text);
	if (!fixes || !fixes.length) return [];
	const out = [];
	for (const pf of fixes) {
		if (existingRanges.some((r) => pf.start < r.end && pf.end > r.start)) continue;
		const pageRects = extractSpanPageRects(flat, pf.start, pf.end);
		out.push({
			start: pf.start,
			end: pf.end,
			spokenText: pf.spokenText,
			pageRects: pageRects.length ? pageRects : collectBlockPageRects(block),
		});
	}
	return out;
}

function applyBlockDescriptionEntries(structure, entries, clone, savedBlocks, counts, bibStartIndex, touchedBlocks, overlayOpts = {}) {
	const ref = entries[0].formula.blockRef;
	const block = getBlockByRef(structure, ref);
	if (!block || !Array.isArray(block.content)) return;

	const unmaskInternalRefs = overlayOpts.unmaskInternalRefs !== false;
	const findProseFixes = overlayOpts.findProseFixes || null;
	const originalContent = block.content;
	const wholeBlockEntry = entries.find((e) => e.formula.kind === "display" || e.formula.kind === "table" || e.formula.kind === "image");

	if (wholeBlockEntry) {
		const spoken = wholeBlockEntry.spokenText.trim();
		const pageRects = wholeBlockEntry.formula.pageRects;
		const newContent = spoken
			? [{ text: spoken, anchor: { pageRects } }]
			: [{ text: " ", anchor: { pageRects } }];
		savedBlocks.push({ block, originalContent });
		block.content = clone(newContent);
		touchedBlocks.add(block);
		if (wholeBlockEntry.formula.kind === "table") counts.tableApplied++;
		else if (wholeBlockEntry.formula.kind === "image") counts.imageApplied++;
		else counts.displayApplied++;
	} else {
		const replacements = entries.map((e) => ({
			start: e.formula.start,
			end: e.formula.end,
			spokenText: e.spokenText,
			pageRects: e.formula.pageRects,
		}));
		let allReplacements = replacements;
		if (typeof findProseFixes === "function" && !(bibStartIndex >= 0 && ref[0] >= bibStartIndex)) {
			const flat = flattenBlock(block);
			const proseReps = collectNonOverlappingProseReplacements(block, flat, replacements, findProseFixes);
			if (proseReps.length) {
				allReplacements = [...replacements, ...proseReps];
				counts.proseFixed += proseReps.length;
			}
		}
		const unmaskSet = unmaskInternalRefs ? findUnmaskableRefNodeIndices(block, structure, bibStartIndex) : null;
		const newContent = buildInlineReplacedNodes(block, allReplacements, unmaskSet);
		savedBlocks.push({ block, originalContent });
		block.content = clone(newContent);
		touchedBlocks.add(block);
		counts.inlineApplied += replacements.length;
		if (unmaskSet) counts.unmaskedRefs += unmaskSet.size;
	}
}

function applyProseOverlayToBlock(block, ref, parentType, structure, bibStartIndex, clone, savedBlocks, counts, touchedBlocks, overlayOpts = {}) {
	if (!block || touchedBlocks.has(block)) return;
	if (block.type === "math" || block.type === "table" || block.type === "note" || block.type === "preformatted" || block.type === "image") return;
	if (!block.type && parentType === "table") return;
	if (bibStartIndex >= 0 && Array.isArray(ref) && ref[0] >= bibStartIndex) return;

	const unmaskSet = overlayOpts.unmaskInternalRefs !== false
		? findUnmaskableRefNodeIndices(block, structure, bibStartIndex)
		: null;
	const findProseFixes = overlayOpts.findProseFixes || null;
	const rawProseFixes = typeof findProseFixes === "function" ? findProseFixes(getBlockFullText(block)) : null;
	const hasProseFixes = !!(rawProseFixes && rawProseFixes.length);

	if (!unmaskSet && !hasProseFixes) return;

	const originalContent = block.content;
	let newContent;
	if (hasProseFixes) {
		const flat = flattenBlock(block);
		const proseReps = rawProseFixes.map((pf) => {
			const pageRects = extractSpanPageRects(flat, pf.start, pf.end);
			return {
				start: pf.start,
				end: pf.end,
				spokenText: pf.spokenText,
				pageRects: pageRects.length ? pageRects : collectBlockPageRects(block),
			};
		});
		newContent = buildInlineReplacedNodes(block, proseReps, unmaskSet);
		counts.proseFixed += proseReps.length;
	} else {
		newContent = block.content.map((node, ni) => cloneNodeForOverlay(node, unmaskSet.has(ni)));
	}
	savedBlocks.push({ block, originalContent });
	block.content = clone(newContent);
	touchedBlocks.add(block);
	if (unmaskSet) counts.unmaskedRefs += unmaskSet.size;
}

function makeOverlayResult(savedBlocks, counts) {
	function restore() {
		for (let i = savedBlocks.length - 1; i >= 0; i--) {
			const { block, originalContent } = savedBlocks[i];
			try {
				block.content = originalContent;
			} catch {
				// Ignore dead wrappers on tab close
			}
		}
		savedBlocks.length = 0;
	}

	return {
		displayApplied: counts.displayApplied,
		inlineApplied: counts.inlineApplied,
		tableApplied: counts.tableApplied,
		imageApplied: counts.imageApplied,
		unmaskedRefs: counts.unmaskedRefs,
		proseFixed: counts.proseFixed,
		totalApplied: counts.displayApplied + counts.inlineApplied + counts.tableApplied + counts.imageApplied,
		restore,
	};
}

// Apply cached spoken descriptions (map: formulaKey -> spokenText) onto an SDT
// structure in-place. Returns a `restore()` function and summary counts.
// `cloneFn` optionally clones newly created arrays/objects into a target compartment
// (e.g. Components.utils.cloneInto for Zotero's reader iframe).
function applyDescriptionsToSDT(structure, formulas, descriptionsByKey, options = {}) {
	const clone = options.clone || ((v) => v);
	const savedBlocks = [];
	const counts = { displayApplied: 0, inlineApplied: 0, tableApplied: 0, imageApplied: 0, unmaskedRefs: 0, proseFixed: 0 };
	const touchedBlocks = new Set();
	const unmaskInternalRefs = options.unmaskInternalRefs !== false;
	const findProseFixes = typeof options.findProseFixes === "function" ? options.findProseFixes : null;
	const overlayOpts = { unmaskInternalRefs, findProseFixes };
	const bibStartIndex = (unmaskInternalRefs || findProseFixes) ? findBibliographyStartIndex(structure) : -1;
	const byBlock = groupFormulaDescriptionsByBlock(formulas || [], descriptionsByKey || {});

	for (const entries of byBlock.values()) {
		applyBlockDescriptionEntries(structure, entries, clone, savedBlocks, counts, bibStartIndex, touchedBlocks, overlayOpts);
	}

	if ((unmaskInternalRefs || findProseFixes) && structure && Array.isArray(structure.content)) {
		walkLeafBlocks(structure.content, (block, ref, parentType) => {
			applyProseOverlayToBlock(block, ref, parentType, structure, bibStartIndex, clone, savedBlocks, counts, touchedBlocks, overlayOpts);
		});
	}

	return makeOverlayResult(savedBlocks, counts);
}

// Chunked async variant that yields periodically while rewriting large books'
// SDT blocks so applying a full-book cache never stalls the UI thread.
async function applyDescriptionsToSDTAsync(structure, formulas, descriptionsByKey, options = {}) {
	const clone = options.clone || ((v) => v);
	const yieldEvery = Math.max(16, Number(options.yieldEvery) || 120);
	const savedBlocks = [];
	const counts = { displayApplied: 0, inlineApplied: 0, tableApplied: 0, imageApplied: 0, unmaskedRefs: 0, proseFixed: 0 };
	const touchedBlocks = new Set();
	const unmaskInternalRefs = options.unmaskInternalRefs !== false;
	const findProseFixes = typeof options.findProseFixes === "function" ? options.findProseFixes : null;
	const overlayOpts = { unmaskInternalRefs, findProseFixes };
	const bibStartIndex = (unmaskInternalRefs || findProseFixes) ? findBibliographyStartIndex(structure) : -1;
	const byBlock = groupFormulaDescriptionsByBlock(formulas || [], descriptionsByKey || {});
	const allEntries = [...byBlock.values()];

	for (let i = 0; i < allEntries.length; i++) {
		applyBlockDescriptionEntries(structure, allEntries[i], clone, savedBlocks, counts, bibStartIndex, touchedBlocks, overlayOpts);
		if ((i + 1) % yieldEvery === 0 && i + 1 < allEntries.length) {
			await yieldMacrotask();
		}
	}

	if ((unmaskInternalRefs || findProseFixes) && structure && Array.isArray(structure.content)) {
		const leafBlocks = [];
		walkLeafBlocks(structure.content, (block, ref, parentType) => {
			leafBlocks.push({ block, ref, parentType });
		});
		for (let i = 0; i < leafBlocks.length; i++) {
			applyProseOverlayToBlock(
				leafBlocks[i].block,
				leafBlocks[i].ref,
				leafBlocks[i].parentType,
				structure,
				bibStartIndex,
				clone,
				savedBlocks,
				counts,
				touchedBlocks,
				overlayOpts
			);
			if ((i + 1) % yieldEvery === 0 && i + 1 < leafBlocks.length) {
				await yieldMacrotask();
			}
		}
	}

	return makeOverlayResult(savedBlocks, counts);
}

// Boundary- & context-safe inline replacement used when hot-updating upcoming
// Read Aloud segments during JIT prefetch (prevents short symbols like `x` from
// matching inside prose words like `Next`).
function replaceInlineInSegmentText(segText, rawText, spokenText, context = "") {
	if (!segText || !rawText) return segText;
	const normRaw = String(rawText).replace(/\s+/g, " ").trim();
	if (!normRaw) return segText;
	const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

	// 1. Try anchoring with surrounding words from `context` around `[F]`
	if (context && context.includes("[F]")) {
		const idx = context.indexOf("[F]");
		const before = context.slice(0, idx).replace(/^…/, "").trim().split(/\s+/).slice(-2).join(" ");
		const after = context.slice(idx + 3).replace(/…$/, "").trim().split(/\s+/).slice(0, 2).join(" ");
		if (before || after) {
			const pat = `${before ? `(${esc(before)}\\s*)` : "()"}(${esc(normRaw)})${after ? `(\\s*${esc(after)})` : "()"}`;
			try {
				const re = new RegExp(pat);
				if (re.test(segText)) {
					return segText.replace(re, (_, pre, _mid, post) => {
						const cleanPost = post.replace(/^\s*([-–−])(?=(?:\p{Script=Latin}[\u0300-\u036f¨´`ˆ˜¯ˇ˘˙˚˛˝]*){2,})/u, (_, dash) => (dash === "−" ? "-" : dash));
						return `${pre}${spokenText}${cleanPost}`;
					});
				}
			} catch {}
		}
	}

	// 2. Fallback: word-boundary-safe replacement for alphanumeric edges
	const leftWord = /^[A-Za-z0-9]/.test(normRaw);
	const rightWord = /[A-Za-z0-9]$/.test(normRaw);
	const re = new RegExp(`${leftWord ? "(?<![A-Za-z0-9])" : ""}${esc(normRaw)}${rightWord ? "(?![A-Za-z0-9])" : ""}`);
	return segText.replace(re, spokenText);
}

// Rotate a list of page indices so pages >= startPage come first (ascending),
// followed by earlier pages < startPage (ascending). Keeps "Whole PDF" jobs
// prioritizing the page the user is reading right now.
function orderPageIndicesFromStart(pageIndices, startPage) {
	const unique = [...new Set(pageIndices)]
		.filter((p) => Number.isInteger(p) && p >= 0)
		.sort((a, b) => a - b);
	if (!unique.length || !Number.isInteger(startPage)) return unique;
	const split = unique.findIndex((p) => p >= startPage);
	if (split <= 0) return unique;
	return [...unique.slice(split), ...unique.slice(0, split)];
}

function posMatchesBlockRef(posStart, blockRef) {
	if (!Array.isArray(posStart) || !Array.isArray(blockRef) || !blockRef.length || posStart.length < blockRef.length) {
		return false;
	}
	for (let k = 0; k < blockRef.length; k++) {
		if (posStart[k] !== blockRef[k]) return false;
	}
	return true;
}

// Hot-update upcoming unplayed Read Aloud segments on `pageIndex` in-place so
// freshly completed background batches take effect without restarting playback.
// Multi-segment display/table/image blocks emit the description on the first
// matching segment and silence subsequent segments of the same blockRef.
function hotUpdateSegmentsList(segments, activeIdx, pageIndex, descriptionsByKey, pageFormulas, opts = {}) {
	if (!segments || !segments.length || !Array.isArray(pageFormulas) || !pageFormulas.length) return 0;
	const unwrap = typeof opts.waive === "function" ? opts.waive : (x) => x;

	const displayByTopBlock = new Map();
	const inlineByTopBlock = new Map();
	for (const f of pageFormulas) {
		if (!f || !Array.isArray(f.blockRef) || !f.blockRef.length) continue;
		const spoken = descriptionsByKey[f.key];
		if (typeof spoken !== "string") continue;
		const top = f.blockRef[0];
		if (f.kind === "display" || f.kind === "table" || f.kind === "image") {
			let list = displayByTopBlock.get(top);
			if (!list) { list = []; displayByTopBlock.set(top, list); }
			list.push({
				blockRef: f.blockRef,
				refKey: f.blockRef.join("."),
				spoken: spoken.trim(),
			});
		} else {
			let list = inlineByTopBlock.get(top);
			if (!list) { list = []; inlineByTopBlock.set(top, list); }
			list.push({
				blockRef: f.blockRef,
				rawText: f.rawText,
				spokenText: spoken.trim(),
				context: f.context || "",
			});
		}
	}
	if (!displayByTopBlock.size && !inlineByTopBlock.size) return 0;

	const usedDisplayRefs = new Set();
	const safeStart = activeIdx >= 0 ? activeIdx + 2 : 0;
	let updatedCount = 0;

	for (let i = safeStart; i < segments.length; i++) {
		const seg = unwrap(segments[i]);
		if (!seg || typeof seg.text !== "string") continue;

		// Filter by plain `seg.position.start[0]` BEFORE accessing `seg.sourcePosition`
		// so we never trigger OpenReader v1.18.3+'s lazy `sourcePosition` getters
		// on segments belonging to unrelated blocks/pages.
		const pos = unwrap(seg.position);
		const posStart = unwrap(pos?.start);
		const topBlock = posStart?.[0];
		if (!Number.isInteger(topBlock)) continue;

		const displayEntries = displayByTopBlock.get(topBlock);
		const inlineEntries = inlineByTopBlock.get(topBlock);
		if (!displayEntries && !inlineEntries) continue;

		const sp = unwrap(seg.sourcePosition);
		if (sp && Number.isInteger(sp.pageIndex) && sp.pageIndex !== pageIndex) continue;

		const matchedDisplay = displayEntries
			? displayEntries.find((d) => posMatchesBlockRef(posStart, d.blockRef))
			: null;

		if (matchedDisplay) {
			const nextText = usedDisplayRefs.has(matchedDisplay.refKey)
				? " "
				: (matchedDisplay.spoken || " ");
			usedDisplayRefs.add(matchedDisplay.refKey);
			if (seg.text !== nextText) {
				seg.text = nextText;
				updatedCount++;
			}
		} else if (inlineEntries) {
			let updated = seg.text;
			for (const rep of inlineEntries) {
				if (!rep.rawText || !posMatchesBlockRef(posStart, rep.blockRef)) continue;
				updated = replaceInlineInSegmentText(updated, rep.rawText, rep.spokenText, rep.context);
			}
			if (updated !== seg.text) {
				seg.text = updated;
				updatedCount++;
			}
		}
	}

	return updatedCount;
}

// --- Playback Slowdown Classification & Effective Speed --------------------

const HEAVY_INLINE_OP_RE = /[∫∑∏√∂∇‖∥⟨⟩⌈⌉⌊⌋]/;
const INLINE_MATH_OP_COUNT_RE = /[=≠<>≤≥⩽⩾≈≡≅∼~∈∉⊂⊆→⟶←↪↦⇒⇔+\-−–×·⋅±∓∘∪∩⊕⊗\/_^]/g;

function countWords(text) {
	if (!text) return 0;
	const trimmed = String(text).trim();
	return trimmed ? trimmed.split(/\s+/).length : 0;
}

function isHeavyInlineFormula(formula, spokenText = "") {
	if (!formula || formula.kind !== "inline") return false;
	const spokenWords = countWords(spokenText);
	if (spokenWords >= 6) return true;
	const raw = String(formula.styledText || formula.rawText || "").replace(/\s+/g, "");
	if (!raw) return false;
	if (raw.length >= 10) return true;
	if (HEAVY_INLINE_OP_RE.test(raw)) return true;
	const opMatches = raw.match(INLINE_MATH_OP_COUNT_RE);
	if (opMatches && opMatches.length >= 2) return true;
	return false;
}

function segmentContainsFormulaToken(segText, token) {
	if (!segText || !token) return false;
	const norm = String(token).replace(/\s+/g, " ").trim();
	if (!norm) return false;
	if (norm.length >= 4 || /[^A-Za-z0-9]/.test(norm)) {
		return segText.includes(norm);
	}
	const esc = norm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`).test(segText);
}

// Precompute an O(1) lookup index keyed by pageIndex -> topBlock so synchronous
// Read Aloud segment transitions can classify display equations, tables, figures,
// and formula-heavy sentences without touching disk or scanning the full SDT.
function buildSlowdownIndex(formulas, descriptionsByKey = {}) {
	const index = new Map(); // pageIndex -> Map<topBlock, { blockTargets, inlines, inlineByKey }>
	if (!Array.isArray(formulas)) return index;
	for (const f of formulas) {
		if (!f || !Array.isArray(f.blockRef) || !f.blockRef.length) continue;
		let byTop = index.get(f.pageIndex);
		if (!byTop) {
			byTop = new Map();
			index.set(f.pageIndex, byTop);
		}
		const top = f.blockRef[0];
		let bucket = byTop.get(top);
		if (!bucket) {
			bucket = { blockTargets: [], inlines: [], inlineByKey: new Map() };
			byTop.set(top, bucket);
		}
		if (f.kind === "display" || f.kind === "table" || f.kind === "image") {
			bucket.blockTargets.push({ kind: f.kind, blockRef: f.blockRef });
		} else if (f.kind === "inline") {
			const spokenText = typeof descriptionsByKey[f.key] === "string" ? descriptionsByKey[f.key].trim() : "";
			const rec = {
				key: f.key,
				blockRef: f.blockRef,
				rawText: String(f.rawText || "").replace(/\s+/g, " ").trim(),
				spokenText,
				spokenWords: countWords(spokenText),
				heavy: isHeavyInlineFormula(f, spokenText),
				formula: f,
			};
			bucket.inlines.push(rec);
			bucket.inlineByKey.set(f.key, rec);
		}
	}
	return index;
}

function updateSlowdownIndex(index, entries) {
	if (!index || !Array.isArray(entries)) return;
	for (const item of entries) {
		const f = item?.formula;
		if (!f || f.kind !== "inline" || !Array.isArray(f.blockRef) || !f.blockRef.length) continue;
		const bucket = index.get(f.pageIndex)?.get(f.blockRef[0]);
		const rec = bucket?.inlineByKey?.get(f.key);
		if (!rec) continue;
		const spokenText = typeof item.spokenText === "string" ? item.spokenText.trim() : "";
		rec.spokenText = spokenText;
		rec.spokenWords = countWords(spokenText);
		rec.heavy = isHeavyInlineFormula(rec.formula, spokenText);
	}
}

function hasAnySlowdownEnabled(cfg) {
	if (!cfg || cfg.enabled === false) return false;
	return !!(
		cfg.slowdownDisplay
		|| cfg.slowdownInlineHeavy
		|| cfg.slowdownTables
		|| (cfg.includeImages && cfg.slowdownFigures)
	);
}

function classifySegmentForSlowdown(segment, slowdownIndex, cfg, opts = {}) {
	if (!segment || !slowdownIndex || !hasAnySlowdownEnabled(cfg)) return null;
	const unwrap = typeof opts.waive === "function" ? opts.waive : (x) => x;
	const seg = unwrap(segment);
	if (!seg) return null;
	const sp = unwrap(seg.sourcePosition);
	const pageIndex = sp?.pageIndex;
	if (!Number.isInteger(pageIndex)) return null;
	const pos = unwrap(seg.position);
	const posStart = unwrap(pos?.start);
	const topBlock = posStart?.[0];
	if (!Number.isInteger(topBlock)) return null;

	const bucket = slowdownIndex.get(pageIndex)?.get(topBlock);
	if (!bucket) return null;

	for (const bt of bucket.blockTargets) {
		if (!posMatchesBlockRef(posStart, bt.blockRef)) continue;
		if (bt.kind === "display" && cfg.slowdownDisplay) return "display";
		if (bt.kind === "table" && cfg.slowdownTables) return "table";
		if (bt.kind === "image" && cfg.includeImages && cfg.slowdownFigures) return "image";
	}

	if (cfg.slowdownInlineHeavy && bucket.inlines.length && typeof seg.text === "string" && seg.text.trim()) {
		const segText = seg.text;
		let matchedCount = 0;
		let matchedSpokenWords = 0;
		for (const inl of bucket.inlines) {
			if (!posMatchesBlockRef(posStart, inl.blockRef)) continue;
			const matchedSpoken = inl.spokenText && segmentContainsFormulaToken(segText, inl.spokenText);
			const matchedRaw = !matchedSpoken && inl.rawText && segmentContainsFormulaToken(segText, inl.rawText);
			if (!matchedSpoken && !matchedRaw) continue;
			if (inl.heavy) return "inline-heavy";
			matchedCount++;
			matchedSpokenWords += matchedSpoken ? inl.spokenWords : Math.max(1, countWords(inl.rawText));
		}
		if (matchedCount >= 3) return "inline-heavy";
		if (matchedCount >= 2) {
			const segWords = countWords(segText);
			if (segWords > 0 && (matchedSpokenWords / segWords) >= 0.35) {
				return "inline-heavy";
			}
		}
	}

	return null;
}

function computeEffectivePlaybackSpeed(baseSpeed, matchedKind, cfg = {}) {
	if (!Number.isFinite(baseSpeed) || baseSpeed <= 0) return baseSpeed;
	if (!matchedKind) return baseSpeed;
	const mode = cfg.slowdownMode || "relative";
	const factor = Math.max(0.4, Math.min(1.0, Number(cfg.slowdownFactor) || 0.75));
	const cap = Math.max(0.5, Math.min(3.0, Number(cfg.slowdownMaxSpeed) || 1.25));
	const relTarget = Math.round(baseSpeed * factor * 100) / 100;
	const capTarget = Math.round(cap * 100) / 100;

	let target;
	if (mode === "capped") target = capTarget;
	else if (mode === "both") target = Math.min(relTarget, capTarget);
	else target = relTarget;

	// Slowdown never speeds up past the user's base reading speed and stays >= 0.5x
	return Math.max(0.5, Math.min(baseSpeed, target));
}

// Classify whether a segment belongs to a standalone math/table/figure block
// (returns `{ kind, refKey }` or `null`) for optional breathing pauses.
function getSegmentBlockTarget(segment, slowdownIndex, cfg, opts = {}) {
	if (!segment || !slowdownIndex) return null;
	const unwrap = typeof opts.waive === "function" ? opts.waive : (x) => x;
	const seg = unwrap(segment);
	if (!seg) return null;
	const sp = unwrap(seg.sourcePosition);
	const pageIndex = sp?.pageIndex;
	if (!Number.isInteger(pageIndex)) return null;
	const pos = unwrap(seg.position);
	const posStart = unwrap(pos?.start);
	const topBlock = posStart?.[0];
	if (!Number.isInteger(topBlock)) return null;

	const bucket = slowdownIndex.get(pageIndex)?.get(topBlock);
	if (!bucket || !bucket.blockTargets.length) return null;
	for (const bt of bucket.blockTargets) {
		if (!posMatchesBlockRef(posStart, bt.blockRef)) continue;
		if (bt.kind === "image" && !cfg?.includeImages) continue;
		return { kind: bt.kind, refKey: `${pageIndex}:${bt.blockRef.join(".")}` };
	}
	return null;
}

// Compute extra silence (ms) to insert between `prevSeg` and `nextSeg` when
// entering or leaving a display equation, table, or figure block (never pauses
// between two segments inside the SAME multi-segment block).
function computeBreathingPauseMs(prevSeg, nextSeg, slowdownIndex, cfg, opts = {}) {
	if (!cfg || cfg.enabled === false || !cfg.pauseAroundBlocks || !slowdownIndex) return 0;
	const pauseMs = Math.max(0, Math.min(1200, Math.round(Number(cfg.pauseAroundBlocksMs) || 350)));
	if (!pauseMs) return 0;
	const prevTarget = getSegmentBlockTarget(prevSeg, slowdownIndex, cfg, opts);
	const nextTarget = getSegmentBlockTarget(nextSeg, slowdownIndex, cfg, opts);
	if (!prevTarget && !nextTarget) return 0;
	if (prevTarget && nextTarget && prevTarget.refKey === nextTarget.refKey) return 0;
	return pauseMs;
}

function fnv1a32(str, seed = 0x811c9dc5) {
	let h = seed >>> 0;
	for (let i = 0; i < str.length; i++) {
		h ^= str.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h >>> 0;
}

// Deterministic fingerprint of the active SDT overlay state for a PDF tab.
// Used to decide whether OpenReader v1.18.3+'s per-tab segment cache can be
// safely reused (same fingerprint) or must be invalidated so fresh segments
// are built from the newly overlaid SDT.
function computeOverlayFingerprint(cfg, stylesInfo, descriptions = {}, opts = {}) {
	if (!cfg || cfg.enabled === false) return "off";
	const useEnglish = !!opts.useEnglishBuiltins;
	const parts = [
		"on",
		stylesInfo?.formulaStyle?.styleHash || "",
		stylesInfo?.tableStyle?.styleHash || "",
		stylesInfo?.imageStyle?.styleHash || "",
		cfg.includeDisplay ? "1" : "0",
		cfg.includeInline ? "1" : "0",
		cfg.includeTables ? "1" : "0",
		cfg.includeImages ? "1" : "0",
		useEnglish ? "1" : "0",
		String(cfg.customPronunciations || ""),
	];
	const keys = descriptions && typeof descriptions === "object"
		? Object.keys(descriptions).sort()
		: [];
	let h = fnv1a32(parts.join("\u001f"));
	let count = 0;
	for (let i = 0; i < keys.length; i++) {
		const k = keys[i];
		const v = descriptions[k];
		if (typeof v !== "string") continue;
		count++;
		h = fnv1a32(k, h);
		h = fnv1a32("\u0000", h);
		h = fnv1a32(v, h);
		h = fnv1a32("\u0001", h);
	}
	return `on:${count}:${h.toString(16).padStart(8, "0")}`;
}

if (typeof module !== "undefined" && module.exports) {
	module.exports = {
		parseTextMap,
		reconstructCharPositions,
		buildRunData,
		encodeRunData,
		runDataToPageRects,
		unitePageRects,
		extractFormulasFromSDT,
		extractFormulasFromSDTAsync,
		detectInlineFormulasInBlock,
		looksLikeMisclassifiedDisplayEquation,
		buildInlineReplacedNodes,
		applyDescriptionsToSDT,
		applyDescriptionsToSDTAsync,
		replaceInlineInSegmentText,
		orderPageIndicesFromStart,
		hotUpdateSegmentsList,
		isHeavyInlineFormula,
		buildSlowdownIndex,
		updateSlowdownIndex,
		hasAnySlowdownEnabled,
		classifySegmentForSlowdown,
		computeEffectivePlaybackSpeed,
		getSegmentBlockTarget,
		computeBreathingPauseMs,
		computeOverlayFingerprint,
		makeFormulaKey,
		getBlockFullText,
		isMathUnicodeCode,
		isGreekCode,
	};
}
