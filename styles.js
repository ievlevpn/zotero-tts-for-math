/* Speech style presets and prompt construction for TTS for Math.
 * Pure JS (no Zotero globals), testable directly in Node.
 */

const STYLE_PRESETS = {
	natural: {
		id: "natural",
		label: "Natural Spoken Math",
		summary: "Reads formulas the way a mathematician speaks in a lecture.",
		instructions: [
			"Speak formulas naturally for TTS like a mathematician in a seminar.",
			"Long display equations: add short pauses (commas or '...') ONLY at major seams (after 'equals', between big factors, before integrals/sums/quantifiers), never inside a term.",
			"Context disambiguation: state case/font ONLY when colliding nearby ('capital Gamma' vs 'gamma', 'calligraphic A'); read bold by role ('vector x', 'matrix A'); resolve parens/bars/stars from context.",
			"TTS phonetics: 'ksee' (xi), 'fie' (phi), 'sigh' (psi), 'mew' (mu), 'kai' (chi), 'row' (rho), 'little ell' (script l), 'Lee' (Lie); space 'd x'/'d t'; comma after bare 'a' before a word ('a,').",
			"Strict fidelity: no added commentary, never drop quantifiers, negations, bounds, or indices."
		].join("\n"),
	},
	literal: {
		id: "literal",
		label: "Literal / Exact",
		summary: "Symbol-by-symbol reading with explicit grouping for careful listening.",
		instructions: [
			"Convert each mathematical formula into a precise, symbol-by-symbol spoken transcription suitable for text-to-speech.",
			"Preserve every index, bound, quantifier, operator, and grouping explicitly (e.g. 'open parenthesis a plus b close parenthesis squared', 'sum from i equals 1 to n of a sub i').",
			"Spell out all symbols and Greek letters in plain speakable words — never emit LaTeX syntax, backslashes, or non-ASCII math symbols.",
			"For inline formulas, produce only the exact phrase replacing [F#] in its sentence.",
			"For display equations, omit trailing equation numbers such as (1.4)."
		].join("\n"),
	},
	intuitive: {
		id: "intuitive",
		label: "Intuitive / Conceptual",
		summary: "Concise conceptual summary for heavy display equations; natural speech for short inline math.",
		instructions: [
			"Convert each mathematical formula into listener-friendly spoken prose for text-to-speech.",
			"For short inline expressions, read them naturally so they fit smoothly into the [F#] slot of the sentence.",
			"For long or multi-line display equations, give a concise conceptual description of what the equation states or defines (1–2 natural spoken sentences) rather than reading every single index and parenthesis verbatim.",
			"Never emit LaTeX syntax, backslashes, or math symbols — use plain spoken words only.",
			"Omit equation numbers like (3.1) unless referring to the equation by number helps clarity."
		].join("\n"),
	},
	brief: {
		id: "brief",
		label: "Brief / Skim",
		summary: "Ultra-short descriptions for fast listening.",
		instructions: [
			"Convert each mathematical formula into a very brief spoken phrase for fast text-to-speech listening.",
			"For inline formulas, use the shortest natural spoken form that fits the [F#] slot (e.g. 'x sub n', 'L 2 norm of u').",
			"For display equations, summarize in one short clause (at most 12 words), e.g. 'an integral identity for A sub s t' or 'the definition of the energy functional'.",
			"Use plain spoken words only — no LaTeX or Unicode math symbols."
		].join("\n"),
	},
	custom: {
		id: "custom",
		label: "Custom",
		summary: "Use your own custom prompt instructions.",
		instructions: "Convert each mathematical formula into clear spoken text suitable for text-to-speech. Use plain words only, no LaTeX or raw symbols.",
	},
};

const STYLE_ORDER = ["natural", "literal", "intuitive", "brief", "custom"];

function fnv1aHex(str) {
	let h = 0x811c9dc5;
	for (let i = 0; i < str.length; i++) {
		h ^= str.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, "0");
}

function resolveStylePrompt(config = {}) {
	const presetId = STYLE_PRESETS[config.stylePreset] ? config.stylePreset : "natural";
	const preset = STYLE_PRESETS[presetId];
	const base = presetId === "custom" && typeof config.customPrompt === "string" && config.customPrompt.trim()
		? config.customPrompt.trim()
		: preset.instructions;
	const extra = typeof config.extraInstructions === "string" ? config.extraInstructions.trim() : "";
	const full = extra ? `${base}\n\nAdditional user preferences:\n${extra}` : base;
	// Built-in presets use a stable styleHash so minor prompt refinements across
	// plugin updates never orphan existing per-PDF caches. Extra user instructions
	// use an `-x<hash>` suffix, and custom prompts hash their full text.
	const styleHash = presetId === "custom"
		? `custom-${fnv1aHex(full)}`
		: extra
			? `${presetId}-x${fnv1aHex(extra)}`
			: presetId;
	return {
		presetId,
		label: preset.label,
		prompt: full,
		styleHash,
	};
}

const TABLE_STYLE_RULES = {
	explain: "For purple table crops (T): do NOT read cells line by line and do NOT repeat any Caption given in context verbatim. Explain and reflect on the table like a researcher presenting it in a talk (3–5 clear spoken sentences): briefly state what the table compares, describe the main patterns, standout/best values, and notable contrasts or trade-offs, and finish with a concise 1-sentence reflection on what the results imply. Verbalize all math symbols, signs, and units.",
	summary: "For purple table crops (T): if a Caption is given in context, do NOT repeat it verbatim. Give a concise 2–3 sentence spoken overview describing the table's structure, standout/best results, and main trend without reciting every cell. Verbalize all math symbols and units.",
	natural: "For purple table crops (T): do NOT recite disconnected column headers or dump a raw wall of numbers. If a Caption is given in context, Read Aloud already spoke it — do NOT repeat the caption verbatim; begin directly with what the rows/columns compare, then read key rows naturally pairing each value with its row and column header (or for >5 rows/many columns, summarize structure, standout/best values, and main trends in 2–5 clear spoken sentences). Verbalize all math symbols/units.",
	literal: "For purple table crops (T): if a Caption is given in context, do NOT repeat it verbatim. Read the table systematically row by row, stating the row label and repeating the column header before each cell value in plain spoken words (verbalizing all math symbols, signs, and units).",
	intuitive: "For purple table crops (T): if a Caption is given in context, do NOT repeat it verbatim. Give a concise 2–3 sentence spoken takeaway describing the standout/best results and main pattern without reciting every cell.",
	brief: "For purple table crops (T): without repeating the caption, summarize the table's main takeaway in one short spoken sentence (under 25 words).",
	custom: "For purple table crops (T): without repeating any Caption in context, narrate or explain the table clearly for TTS in plain spoken words (verbalizing all math symbols, signs, and units).",
};

const TABLE_STYLE_PRESETS = {
	explain: {
		id: "explain",
		label: "Explain & Reflect",
		summary: "Explains what the table compares, highlights patterns and contrasts, and reflects on what the numbers imply.",
		instructions: TABLE_STYLE_RULES.explain,
	},
	summary: {
		id: "summary",
		label: "Key Takeaways",
		summary: "Concise 2–3 sentence overview of standout values and trends without reading every row.",
		instructions: TABLE_STYLE_RULES.summary,
	},
	natural: {
		id: "natural",
		label: "Natural Narration",
		summary: "Pairs key values naturally with row/column headers (or summarizes large tables).",
		instructions: TABLE_STYLE_RULES.natural,
	},
	literal: {
		id: "literal",
		label: "Literal / Row-by-Row",
		summary: "Reads every row systematically with explicit row and column labels.",
		instructions: TABLE_STYLE_RULES.literal,
	},
	brief: {
		id: "brief",
		label: "Brief / Skim",
		summary: "One short spoken sentence capturing the table's main takeaway.",
		instructions: TABLE_STYLE_RULES.brief,
	},
	match: {
		id: "match",
		label: "Match Formula Style",
		summary: "Follows the active Formula Style preset automatically.",
		instructions: "",
	},
	custom: {
		id: "custom",
		label: "Custom Table Prompt",
		summary: "Use your own custom instructions specifically for tables.",
		instructions: TABLE_STYLE_RULES.custom,
	},
};

const TABLE_STYLE_ORDER = ["explain", "summary", "natural", "literal", "brief", "match", "custom"];

function resolveTableStylePrompt(config = {}, resolvedFormulaStyle = null) {
	const formula = resolvedFormulaStyle || resolveStylePrompt(config);
	const rawId = config.tableStylePreset;
	const presetId = TABLE_STYLE_PRESETS[rawId] ? rawId : "match";
	const extra = typeof config.extraInstructions === "string" ? config.extraInstructions.trim() : "";

	if (presetId === "match") {
		const matchedPrompt = TABLE_STYLE_RULES[formula.presetId] || TABLE_STYLE_RULES.natural;
		return {
			presetId: "match",
			effectivePresetId: formula.presetId,
			label: `Match (${formula.label})`,
			prompt: matchedPrompt,
			// Shares the formula cache bucket for backward compatibility with existing caches
			styleHash: formula.styleHash,
		};
	}

	const preset = TABLE_STYLE_PRESETS[presetId];
	const base = presetId === "custom" && typeof config.tableCustomPrompt === "string" && config.tableCustomPrompt.trim()
		? config.tableCustomPrompt.trim()
		: preset.instructions;
	const full = extra ? `${base}\n\nAdditional user preferences:\n${extra}` : base;
	const styleHash = presetId === "custom"
		? `tbl-custom-${fnv1aHex(full)}`
		: extra
			? `tbl-${presetId}-x${fnv1aHex(extra)}`
			: `tbl-${presetId}`;
	return {
		presetId,
		effectivePresetId: presetId,
		label: preset.label,
		prompt: base,
		styleHash,
	};
}

const IMAGE_STYLE_RULES = {
	explain: "For orange figure/image crops (G): if the image is a decorative publisher logo, watermark, banner, or tiny icon rather than a scientific figure/chart/diagram, return \"\". Otherwise do NOT repeat any Caption given in context verbatim; explain and reflect on the figure like a researcher presenting it in a talk (3–5 clear spoken sentences): state what the plot, diagram, or visual depicts, describe key trends, comparisons, or structural relationships, and finish with a brief 1-sentence reflection on what it shows. Verbalize all math symbols and units.",
	summary: "For orange figure/image crops (G): return \"\" for decorative publisher logos, watermarks, or icons. Otherwise, without repeating any Caption verbatim, give a concise 2–3 sentence spoken overview of what the figure depicts and its main takeaway. Verbalize all math symbols and units.",
	detailed: "For orange figure/image crops (G): return \"\" for decorative publisher logos, watermarks, or icons. Otherwise, without repeating any Caption verbatim, give a thorough accessible description of the figure's layout, axes/labels/legends or diagram components, visual patterns, and key values in plain spoken words.",
	brief: "For orange figure/image crops (G): return \"\" for decorative logos/icons. Otherwise, without repeating the caption, summarize what the figure shows in one short spoken sentence (under 25 words).",
	custom: "For orange figure/image crops (G): return \"\" for decorative logos/icons. Otherwise, without repeating any Caption verbatim, describe the figure clearly for TTS in plain spoken words.",
};

const IMAGE_STYLE_PRESETS = {
	explain: {
		id: "explain",
		label: "Explain & Reflect",
		summary: "Explains what the figure or plot shows, highlights key trends and visual structure, and reflects on the takeaway.",
		instructions: IMAGE_STYLE_RULES.explain,
	},
	summary: {
		id: "summary",
		label: "Key Takeaways",
		summary: "Concise 2–3 sentence overview of what the figure depicts and its main finding.",
		instructions: IMAGE_STYLE_RULES.summary,
	},
	detailed: {
		id: "detailed",
		label: "Detailed / Accessible",
		summary: "Alt-text style description covering layout, axes, legends, components, and trends.",
		instructions: IMAGE_STYLE_RULES.detailed,
	},
	brief: {
		id: "brief",
		label: "Brief / Skim",
		summary: "One short spoken sentence capturing what the figure shows.",
		instructions: IMAGE_STYLE_RULES.brief,
	},
	custom: {
		id: "custom",
		label: "Custom Figure Prompt",
		summary: "Use your own custom instructions specifically for figures and images.",
		instructions: IMAGE_STYLE_RULES.custom,
	},
};

const IMAGE_STYLE_ORDER = ["explain", "summary", "detailed", "brief", "custom"];

function resolveImageStylePrompt(config = {}) {
	const rawId = config.imageStylePreset;
	const presetId = IMAGE_STYLE_PRESETS[rawId] ? rawId : "explain";
	const preset = IMAGE_STYLE_PRESETS[presetId];
	const base = presetId === "custom" && typeof config.imageCustomPrompt === "string" && config.imageCustomPrompt.trim()
		? config.imageCustomPrompt.trim()
		: preset.instructions;
	const extra = typeof config.extraInstructions === "string" ? config.extraInstructions.trim() : "";
	const full = extra ? `${base}\n\nAdditional user preferences:\n${extra}` : base;
	const styleHash = presetId === "custom"
		? `fig-custom-${fnv1aHex(full)}`
		: extra
			? `fig-${presetId}-x${fnv1aHex(extra)}`
			: `fig-${presetId}`;
	return {
		presetId,
		label: preset.label,
		prompt: base,
		styleHash,
	};
}

function buildSystemPrompt(styleConfig, options = {}) {
	const resolved = resolveStylePrompt(styleConfig);
	const hasTables = !!options.hasTables;
	const hasImages = !!options.hasImages;
	const subjectParts = ["formulas"];
	if (hasTables) subjectParts.push("tables");
	if (hasImages) subjectParts.push("figures");
	const subject = subjectParts.length === 1
		? subjectParts[0]
		: subjectParts.length === 2
			? `${subjectParts[0]} and ${subjectParts[1]}`
			: `${subjectParts[0]}, ${subjectParts[1]}, and ${subjectParts[2]}`;
	const badgeParts = [hasTables || hasImages ? "blue=display math" : "blue=display", hasTables || hasImages ? "teal=inline math" : "teal=inline"];
	if (hasTables) badgeParts.push("purple=table");
	if (hasImages) badgeParts.push("orange=figure");
	const parts = [
		`Transcribe cropped PDF ${subject} ([F1], [F2], ...; ${badgeParts.join(", ")}) for TTS. Context shows [F] where the item sits.`,
		"",
		resolved.prompt,
	];
	if (hasTables) {
		const resolvedTable = resolveTableStylePrompt(styleConfig, resolved);
		parts.push("", resolvedTable.prompt);
	}
	if (hasImages) {
		const resolvedImage = resolveImageStylePrompt(styleConfig);
		parts.push("", resolvedImage.prompt);
	}
	parts.push(
		"",
		"Output rules:",
		"- Return ONLY valid JSON {\"F1\":\"...\",...} for every listed ID.",
		"- Plain spoken words and standard punctuation only: no markdown, backticks, $, LaTeX, ASCII ops (=,<,>,|), or Unicode math/Greek.",
		"- Inline: fit [F] grammatically without repeating outside words; keep inline equation references like (2.1). Display equations: omit trailing margin equation numbers like (2.3)."
	);
	return parts.join("\n");
}

function escapeRegExp(s) {
	return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// --- Paper-Level Notation Consistency (0-token Heuristic + Optional LLM) ---

const NOTATION_STOPWORDS = new Set((
	"a an the this that these those it its they them their we us our you your he she his her " +
	"is are was were be been being have has had do does did will would shall should can could may might must " +
	"and or but if then else when where while which who whom whose what how why so as at by for from in into " +
	"of on onto out over to under up with without within between through during before after above below " +
	"all any both each few more most other some such no nor not only own same than too very also just even " +
	"here there now thus hence therefore however moreover furthermore indeed namely let denote denotes " +
	"one two three four five six seven eight nine ten zero first second third last next section theorem lemma " +
	"proposition corollary remark definition proof equation figure table page paper work note case"
).split(/\s+/));

const NOTATION_HEADING_RE = /\b(notation|preliminar|convention|setup|terminology|definition|symbol|background)\b/i;

function getBlockPlainTextForNotation(block) {
	if (!block || !Array.isArray(block.content)) return "";
	let s = "";
	for (const n of block.content) {
		if (typeof n?.text === "string") s += n.text;
	}
	return s.replace(/\s+/g, " ").trim();
}

function collectNotationBlocks(structure) {
	const out = [];
	const walk = (list) => {
		if (!Array.isArray(list)) return;
		for (const item of list) {
			if (!item || typeof item !== "object") continue;
			if (Array.isArray(item.content) && item.content.some((c) => typeof c?.text === "string")) {
				out.push(item);
			} else if (Array.isArray(item.content)) {
				walk(item.content);
			}
		}
	};
	walk(structure?.content);
	return out;
}

function isLikelyNotationSymbol(sym) {
	const s = String(sym || "").trim();
	if (!s || s.length > 18) return false;
	if (/[.,;:!?]/.test(s)) return false;
	if (/^\d+(?:\.\d+)?$/.test(s)) return false;
	const lower = s.toLowerCase();
	if (NOTATION_STOPWORDS.has(lower)) return false;
	// Reject plain lowercase English words of length >= 2 (like "space", "norm", "map")
	if (/^[a-z]{2,}$/.test(s)) return false;
	// Reject capitalized plain English words of length >= 3 with no math chars (like "The", "Assume", "Proof")
	if (/^[A-Z][a-z]{2,}$/.test(s)) return false;
	// Must contain at least one letter or math/Greek symbol
	return /[A-Za-z\u0370-\u03ff\u2100-\u22ff\u27c0-\u2aff\u0127\u05d0-\u05d3]/.test(s);
}

function cleanNotationMeaning(raw) {
	let s = String(raw || "").replace(/\s+/g, " ").trim();
	// Stop at sentence/clause boundaries or math-heavy continuations
	s = s.split(/(?:[.;:!?]|\s+(?:where|which|that|such\s+that|and\s+let|for\s+(?:all|every|any|each)|with\s+the\s+property|defined\s+by|given\s+by)\b|,)/i)[0].trim();
	// Trim trailing dangling prepositions/articles
	s = s.replace(/\s+(?:of|in|on|at|to|for|by|with|and|or|the|a|an)$/i, "").trim();
	if (s.length < 3 || s.length > 54) return "";
	const words = s.split(/\s+/);
	if (words.length > 8) s = words.slice(0, 7).join(" ");
	// Skip meanings that are mostly raw symbols rather than spoken words
	if (!/[A-Za-z]{3,}/.test(s)) return "";
	return s;
}

function extractPaperNotationHeuristic(structure, maxEntries = 20) {
	const blocks = collectNotationBlocks(structure);
	if (!blocks.length) return [];

	// Inspect early document (abstract + intro + preliminaries) plus any explicit Notation section
	const earlyLimit = Math.min(blocks.length, Math.max(45, Math.min(160, Math.ceil(blocks.length * 0.4))));
	const selected = new Set();
	let inNotationSection = false;
	let notationSectionCount = 0;
	for (let i = 0; i < blocks.length; i++) {
		const b = blocks[i];
		const text = getBlockPlainTextForNotation(b);
		if (!text) continue;
		if (b.type === "heading") {
			inNotationSection = NOTATION_HEADING_RE.test(text);
			notationSectionCount = 0;
		}
		if (i < earlyLimit) {
			selected.add(i);
		} else if (inNotationSection && notationSectionCount < 25) {
			selected.add(i);
			notationSectionCount++;
		}
	}

	const symPat = "([^\\s,.;:!?()\\[\\]{}]{1,16}(?:\\([^()]{1,10}\\))?)";
	const meaningPat = "((?:the|a|an)\\s+[A-Za-z\\u00c0-\\u024f][A-Za-z0-9\\u00c0-\\u024f'’\\-\\s]{2,56})";
	const patterns = [
		new RegExp(`\\b(?:denote|denotes|denoted)\\s+by\\s+${symPat}\\s+${meaningPat}`, "gi"),
		new RegExp(`\\b(?:let|where)\\s+${symPat}\\s+(?:denote|denotes|be|is|represent|represents|stand\\s+for|stands\\s+for)\\s+${meaningPat}`, "gi"),
		new RegExp(`(?:^|[.;:]\\s+|,\\s+)${symPat}\\s+(?:denotes|stands\\s+for|represents)\\s+${meaningPat}`, "gi"),
		new RegExp(`\\bwe\\s+(?:write|use)\\s+${symPat}\\s+(?:for|to\\s+denote)\\s+${meaningPat}`, "gi"),
	];

	const bySym = new Map();
	for (const idx of [...selected].sort((a, b) => a - b)) {
		const b = blocks[idx];
		if (b.type === "math" || b.type === "table" || b.type === "image" || b.type === "note") continue;
		const text = getBlockPlainTextForNotation(b);
		if (!text || text.length < 10) continue;
		for (const re of patterns) {
			re.lastIndex = 0;
			let m;
			while ((m = re.exec(text)) !== null) {
				const sym = String(m[1] || "").trim();
				const meaning = cleanNotationMeaning(m[2]);
				if (!isLikelyNotationSymbol(sym) || !meaning) continue;
				if (!bySym.has(sym)) {
					bySym.set(sym, { symbol: sym, meaning, source: "heuristic" });
					if (bySym.size >= maxEntries) return [...bySym.values()];
				}
			}
		}
	}
	return [...bySym.values()];
}

function buildNotationExcerptFromSDT(structure, maxChars = 3600) {
	const blocks = collectNotationBlocks(structure);
	if (!blocks.length) return "";
	const priority = [];
	const early = [];
	let inNotation = false;
	let sectionQuota = 0;
	for (let i = 0; i < blocks.length; i++) {
		const b = blocks[i];
		if (b.type === "table" || b.type === "image" || b.type === "note") continue;
		const text = getBlockPlainTextForNotation(b);
		if (!text) continue;
		if (b.type === "heading") {
			inNotation = NOTATION_HEADING_RE.test(text);
			sectionQuota = 0;
		}
		if (inNotation && sectionQuota < 20) {
			priority.push(text);
			sectionQuota++;
		} else if (i < 55) {
			early.push(text);
		}
	}
	const combined = [...priority, ...early];
	let out = "";
	for (const chunk of combined) {
		if (out.length + chunk.length + 2 > maxChars) {
			const remain = maxChars - out.length;
			if (remain > 80) out += (out ? "\n" : "") + chunk.slice(0, remain);
			break;
		}
		out += (out ? "\n" : "") + chunk;
	}
	return out;
}

function buildNotationExtractionPrompts(excerpt) {
	return {
		systemPrompt: [
			"Extract recurring paper-specific mathematical notation from the excerpt for consistent TTS narration.",
			"Return ONLY a JSON object mapping symbol -> concise spoken name (at most 16 entries), e.g. {\"H\":\"Hilbert space H\",\"F\":\"the Fourier transform\",\"C^beta\":\"beta-Hölder space\"}.",
			"Include only non-obvious recurring symbols, spaces, or operators defined by this paper; omit trivial single-use indices like i, j, k, n.",
			"Values must be plain spoken English words (no LaTeX, markdown, or math symbols).",
		].join("\n"),
		userPrompt: `Paper excerpt:\n${String(excerpt || "").slice(0, 3800)}`,
	};
}

function parseNotationExtractionJson(text, maxEntries = 18) {
	if (typeof text !== "string" || !text.trim()) return [];
	let cleaned = text.trim();
	const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fence) cleaned = fence[1].trim();
	let parsed = null;
	try {
		parsed = JSON.parse(cleaned);
	} catch {
		const first = cleaned.indexOf("{");
		const last = cleaned.lastIndexOf("}");
		if (first >= 0 && last > first) {
			try { parsed = JSON.parse(cleaned.slice(first, last + 1)); } catch {}
		}
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
	const out = [];
	for (const [k, v] of Object.entries(parsed)) {
		const symbol = String(k || "").trim();
		const meaning = sanitizeSpokenText(String(v || ""));
		if (!symbol || !meaning || symbol.length > 24 || meaning.length > 64) continue;
		out.push({ symbol, meaning, source: "llm" });
		if (out.length >= maxEntries) break;
	}
	return out;
}

function parseNotationLines(text) {
	const out = [];
	for (const rawLine of String(text || "").split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const sep = line.match(/^([^=:→]+?)\s*(?:=|→|:)\s*(.+)$/);
		if (!sep) continue;
		const symbol = sep[1].trim();
		const meaning = sanitizeSpokenText(sep[2]);
		if (symbol && meaning) out.push({ symbol, meaning, source: "user" });
	}
	return out;
}

function formatNotationLines(entries) {
	return (Array.isArray(entries) ? entries : [])
		.filter((e) => e?.symbol && e?.meaning)
		.map((e) => `${e.symbol} = ${e.meaning}`)
		.join("\n");
}

function notationSymbolMatchesHaystack(symbol, haystack) {
	if (!symbol || !haystack) return false;
	const isAsciiWord = /^[A-Za-z0-9]+$/.test(symbol);
	return isAsciiWord
		? new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(symbol)}(?![A-Za-z0-9])`).test(haystack)
		: haystack.includes(symbol);
}

// Select up to `maxEntries` recurring notation pairs (user per-PDF overrides,
// paper-level auto/LLM notation, and earlier visual-index translations) that
// keep spoken names consistent across all batches in the document.
function buildBatchNotationGlossary(visualIndex, manifestItems, maxEntries = 12, paperNotation = null) {
	if (!Array.isArray(manifestItems) || !manifestItems.length) {
		return [];
	}

	const haystack = manifestItems
		.map((m) => `${m.rawText || ""} ${m.context || ""}`)
		.join("\n");

	const out = [];
	const seen = new Set();
	const pushEntry = (symbol, spoken) => {
		const sym = String(symbol || "").trim();
		const spk = String(spoken || "").trim();
		if (!sym || !spk || seen.has(sym) || out.length >= maxEntries) return;
		seen.add(sym);
		out.push({ symbol: sym, spoken: spk });
	};

	// 1. User per-PDF notation overrides (highest priority; always include small lists
	//    even when PDF text extraction mangles calligraphic/script glyphs)
	const userList = Array.isArray(paperNotation?.user) ? paperNotation.user : [];
	const includeAllUser = userList.length <= 6;
	for (const entry of userList) {
		if (!entry?.symbol || !entry?.meaning) continue;
		if (includeAllUser || notationSymbolMatchesHaystack(entry.symbol, haystack)) {
			pushEntry(entry.symbol, entry.meaning);
		}
	}

	// 2. Paper-level auto/LLM notation matching this batch (plus up to 3 global
	//    non-matched entries when the paper has a compact notation table)
	const autoList = Array.isArray(paperNotation?.auto) ? paperNotation.auto : [];
	const unmatchedAuto = [];
	for (const entry of autoList) {
		if (!entry?.symbol || !entry?.meaning || seen.has(entry.symbol)) continue;
		if (notationSymbolMatchesHaystack(entry.symbol, haystack)) {
			pushEntry(entry.symbol, entry.meaning);
		} else {
			unmatchedAuto.push(entry);
		}
	}

	// 3. Earlier batch visual-index translations matching this batch
	if (visualIndex && visualIndex.size && out.length < maxEntries) {
		const byRaw = new Map();
		for (const [key, spoken] of visualIndex.entries()) {
			const sep = key.indexOf("\u0000");
			if (sep <= 0) continue;
			const raw = key.slice(0, sep).trim();
			const cleanSpoken = String(spoken || "").trim();
			if (!raw || !cleanSpoken || raw.length > 20 || cleanSpoken.length > 48) continue;
			if (/^[A-Za-z0-9]$/.test(raw)) continue;
			const existing = byRaw.get(raw);
			if (existing === undefined) {
				byRaw.set(raw, cleanSpoken);
			} else if (existing !== cleanSpoken) {
				byRaw.set(raw, null);
			}
		}
		for (const [symbol, spoken] of byRaw.entries()) {
			if (!spoken || seen.has(symbol)) continue;
			if (notationSymbolMatchesHaystack(symbol, haystack)) {
				pushEntry(symbol, spoken);
				if (out.length >= maxEntries) break;
			}
		}
	}

	// Fill up to 3 remaining slots with top paper-level auto/LLM entries (helps
	// calligraphic/script symbols whose raw PDF glyph differs from its visual form)
	let globalCarry = 0;
	for (const entry of unmatchedAuto) {
		if (globalCarry >= 3 || out.length >= maxEntries) break;
		pushEntry(entry.symbol, entry.meaning);
		globalCarry++;
	}

	return out;
}

function buildBatchUserPrompt(items, options = {}) {
	const first = items[0]?.badge || "F1";
	const last = items[items.length - 1]?.badge || `F${items.length}`;
	const lines = [];
	const glossary = Array.isArray(options.glossary) ? options.glossary : [];
	if (glossary.length) {
		const pairs = glossary.map((g) => `${g.symbol}="${g.spoken}"`).join("; ");
		lines.push(`Notation (stay consistent): ${pairs}`);
	}
	lines.push(`Transcribe ${first}..${last} as JSON:`);
	for (const item of items) {
		const tag = item.kind === "table" ? "T" : item.kind === "image" ? "G" : item.kind === "display" ? "D" : "I";
		lines.push(item.context ? `${item.badge}(${tag}): ${item.context}` : `${item.badge}(${tag})`);
	}
	return lines.join("\n");
}

// Robustly parse a JSON object returned by an LLM (handles fenced code blocks
// and stray leading/trailing prose).
function parseBatchResponseJson(text, expectedBadges) {
	if (typeof text !== "string" || !text.trim()) {
		throw new Error("Model returned an empty response");
	}
	let cleaned = text.trim();
	const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fence) cleaned = fence[1].trim();

	let parsed = null;
	try {
		parsed = JSON.parse(cleaned);
	} catch {
		const first = cleaned.indexOf("{");
		const last = cleaned.lastIndexOf("}");
		if (first >= 0 && last > first) {
			parsed = JSON.parse(cleaned.slice(first, last + 1));
		} else {
			throw new Error("Could not find a JSON object in model response");
		}
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Model response JSON must be an object mapping badge IDs to strings");
	}

	const out = {};
	for (const badge of expectedBadges) {
		const raw = parsed[badge] ?? parsed[`[${badge}]`];
		if (typeof raw === "string") {
			out[badge] = sanitizeSpokenText(raw);
		}
	}
	return out;
}

function sanitizeSpokenText(s) {
	return String(s || "")
		.replace(/\s+/g, " ")
		.replace(/^\s+|\s+$/g, "");
}

if (typeof module !== "undefined" && module.exports) {
	module.exports = {
		STYLE_PRESETS,
		STYLE_ORDER,
		TABLE_STYLE_PRESETS,
		TABLE_STYLE_ORDER,
		IMAGE_STYLE_PRESETS,
		IMAGE_STYLE_ORDER,
		fnv1aHex,
		resolveStylePrompt,
		resolveTableStylePrompt,
		resolveImageStylePrompt,
		buildSystemPrompt,
		extractPaperNotationHeuristic,
		buildNotationExcerptFromSDT,
		buildNotationExtractionPrompts,
		parseNotationExtractionJson,
		parseNotationLines,
		formatNotationLines,
		buildBatchNotationGlossary,
		buildBatchUserPrompt,
		parseBatchResponseJson,
		sanitizeSpokenText,
	};
}
