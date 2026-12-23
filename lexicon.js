/* Deterministic pre-LLM math lexicon, phonetic TTS rules, and post-LLM leak checker.
 * Incorporates ear-tested English TTS phonetics and phrase rules inspired by
 * ilnur-baibulov/lecture-board (`assets/lexicon.json` and `scripts/mdscript.py`).
 *
 * Pure JS (no Zotero globals), directly unit-testable in Node.
 *
 * 1) Pre-LLM deterministic layer (`trySpeakSimpleFormula`):
 *    Resolves unambiguous recurring simple inline math leaves locally at 0 tokens
 *    with consistent pronunciation across an entire document:
 *      - Whole-expression phrases (R^n -> "ar en", SU(2) -> "ess you two",
 *        S^2 -> "ess two", ell^2 -> "little ell two", 2^{aleph_0}, ...)
 *      - Ear-tested phonetic letters & Greek (b -> bee, x -> ex, xi -> ksee,
 *        phi -> fie, psi -> sigh, mu -> mew, chi -> kai, pi -> pie, rho -> row)
 *      - Crisp natural relations (<= -> "is at most", >= -> "is at least",
 *        != -> "is not", subseteq -> "is contained in", cong -> "is isomorphic to")
 *      - `pause_after` trick for `a` before another word ("A,") so TTS doesn't
 *        swallow the variable into an indefinite article.
 *    Complex inline expressions and ALL display equations always go to the Vision LLM.
 *
 * 2) Post-LLM leak detector & auto-repair (`inspectAndRepairSpoken`):
 *    Catches residual LaTeX (\, {, }, _, ^, $), leaked Unicode math/Greek symbols,
 *    raw ASCII operators (=, <, >, |), mechanical `of <num>` bracket bugs, and
 *    dropped negations/quantifiers; deterministically repairs simple symbol leaks
 *    and collects unknown fallback symbols for lexicon growth.
 */

// --- Ear-tested English TTS phonetics (adapted from lecture-board/lexicon.json) ---

const LETTERS_PHONETIC = {
	a: "A",
	b: "bee",
	c: "see",
	d: "dee",
	e: "ee",
	f: "eff",
	g: "gee",
	h: "aitch",
	i: "eye",
	j: "jay",
	k: "kay",
	l: "ell",
	m: "em",
	n: "en",
	o: "oh",
	p: "pee",
	q: "cue",
	r: "ar",
	s: "ess",
	t: "tee",
	u: "you",
	v: "vee",
	w: "double you",
	x: "ex",
	y: "why",
	z: "zee",
};

const GREEK_PHONETIC = {
	"α": "alpha",
	"β": "beta",
	"γ": "gamma",
	"δ": "delta",
	"ε": "epsilon",
	"ϵ": "epsilon",
	"ζ": "zeta",
	"η": "eta",
	"θ": "theta",
	"ϑ": "theta",
	"ι": "iota",
	"κ": "kappa",
	"λ": "lambda",
	"μ": "mew",
	"ν": "new",
	"ξ": "ksee",
	"ο": "omicron",
	"π": "pie",
	"ϖ": "pie",
	"ρ": "row",
	"ϱ": "row",
	"σ": "sigma",
	"ς": "sigma",
	"τ": "tau",
	"υ": "upsilon",
	"φ": "fie",
	"ϕ": "fie",
	"χ": "kai",
	"ψ": "sigh",
	"ω": "omega",
	"Γ": "capital gamma",
	"Δ": "capital delta",
	"Θ": "capital theta",
	"Λ": "capital lambda",
	"Ξ": "capital ksee",
	"Π": "capital pie",
	"Σ": "capital sigma",
	"Υ": "capital upsilon",
	"Φ": "capital fie",
	"Ψ": "capital sigh",
	"Ω": "capital omega",
};

const BLACKBOARD_SPOKEN = {
	"ℝ": "ar",
	"ℂ": "see",
	"ℤ": "zee",
	"ℕ": "en",
	"ℚ": "cue",
	"ℍ": "aitch",
	"ℙ": "pee",
	"𝔼": "ee",
	"𝕋": "tee",
	"𝕊": "ess",
	"ℓ": "little ell",
	"ℵ": "aleph",
	"א": "aleph",
	"ℶ": "beth",
	"ב": "beth",
	"ℷ": "gimel",
	"ג": "gimel",
	"ℸ": "daleth",
	"ד": "daleth",
	"ℏ": "aitch bar",
	"ħ": "aitch bar",
	"ℎ": "aitch",
	"∞": "infinity",
	"∅": "the empty set",
	"∇": "nabla",
	"∂": "partial",
	"†": "dagger",
};

// Whole-expression dictionary matched BEFORE tokenization (whitespace stripped).
const WHOLE_EXPRESSIONS = {
	"ℝ": "the real numbers",
	"ℂ": "the complex numbers",
	"ℤ": "the integers",
	"ℕ": "the natural numbers",
	"ℚ": "the rationals",
	"ℝ2": "ar two",
	"ℝ3": "ar three",
	"ℝ4": "ar four",
	"ℝd": "ar dee",
	"ℝn": "ar en",
	"ℝk": "ar kay",
	"ℝm": "ar em",
	"ℝ+": "ar plus",
	"ℝ^2": "ar two",
	"ℝ^3": "ar three",
	"ℝ^4": "ar four",
	"ℝ^d": "ar dee",
	"ℝ^n": "ar en",
	"ℝℕ": "the real sequences",
	"ℝ^ℕ": "the real sequences",
	"ℝP3": "ar pee three",
	"ℝP^3": "ar pee three",
	"ℂ2": "see two",
	"ℂ4": "see four",
	"ℂn": "see en",
	"ℂ^2": "see two",
	"ℂ^4": "see four",
	"ℂ^n": "see en",
	"ℤd": "zee dee",
	"ℤ^d": "zee dee",
	"L1": "ell one",
	"L2": "ell two",
	"Lp": "ell pee",
	"Lq": "ell cue",
	"L∞": "ell infinity",
	"L^1": "ell one",
	"L^2": "ell two",
	"L^p": "ell pee",
	"L^q": "ell cue",
	"L^∞": "ell infinity",
	"ℓ1": "little ell one",
	"ℓ2": "little ell two",
	"ℓp": "little ell pee",
	"ℓ∞": "little ell infinity",
	"ℓ^1": "little ell one",
	"ℓ^2": "little ell two",
	"ℓ^p": "little ell pee",
	"ℓ^∞": "little ell infinity",
	"H1": "aitch one",
	"H2": "aitch two",
	"Hs": "aitch ess",
	"H^1": "aitch one",
	"H^2": "aitch two",
	"C0": "see zero",
	"C1": "see one",
	"C2": "see two",
	"Ck": "see kay",
	"C∞": "see infinity",
	"C^∞": "see infinity",
	"S1": "ess one",
	"S2": "ess two",
	"S3": "ess three",
	"Sn": "ess en",
	"S^1": "ess one",
	"S^2": "ess two",
	"S^3": "ess three",
	"S^n": "ess en",
	"T2": "tee two",
	"T3": "tee three",
	"T^2": "tee two",
	"T^3": "tee three",
	"M4": "em four",
	"M^4": "em four",
	"SU(2)": "ess you two",
	"SU(3)": "ess you three",
	"SU(n)": "ess you en",
	"su(2)": "ess you two",
	"SO(2)": "ess oh two",
	"SO(3)": "ess oh three",
	"SO(4)": "ess oh four",
	"SO(n)": "ess oh en",
	"so(3)": "ess oh three",
	"O(3)": "oh three",
	"U(N)": "you en",
	"U(n)": "you en",
	"GL(n)": "gee ell en",
	"GL(4,ℂ)": "gee ell four see",
	"Gl(4,ℂ)": "gee ell four see",
	"SL(2)": "ess ell two",
	"SL(2,ℂ)": "ess ell two see",
	"Sl(2,ℂ)": "ess ell two see",
	"sl(2,ℂ)": "ess ell two see",
	"2ℵ0": "two to the aleph null",
	"2^ℵ0": "two to the aleph null",
	"2^ℵ_0": "two to the aleph null",
	"2א0": "two to the aleph null",
	"2^א0": "two to the aleph null",
	"2^א_0": "two to the aleph null",
	"ℵ0": "aleph null",
	"ℵ_0": "aleph null",
	"ℵ1": "aleph one",
	"ℵ_1": "aleph one",
	"א0": "aleph null",
	"א_0": "aleph null",
	"א1": "aleph one",
	"א_1": "aleph one",
	"n→∞": "en goes to infinity",
	"k→∞": "kay goes to infinity",
	"t→∞": "tee goes to infinity",
	"t→0": "tee goes to zero",
	"x→0": "ex goes to zero",
	"ε→0": "epsilon goes to zero",
	"ϵ→0": "epsilon goes to zero",
	"h→0": "aitch goes to zero",
	"δ→0": "delta goes to zero",
	"O(1)": "big oh of one",
	"O(n)": "big oh of en",
	"O(n^2)": "big oh of en squared",
	"O(n2)": "big oh of en squared",
	"O(n^3)": "big oh of en cubed",
	"O(logn)": "big oh of log en",
	"O(log(n))": "big oh of log en",
	"O(nlogn)": "big oh of en log en",
	"O(nlog(n))": "big oh of en log en",
	"O(k)": "big oh of kay",
	"O(d)": "big oh of dee",
	"O(m)": "big oh of em",
};

const RELATION_SPOKEN = {
	"=": "equals",
	"≠": "is not",
	"<": "is less than",
	">": "is greater than",
	"≤": "is at most",
	"⩽": "is at most",
	"≥": "is at least",
	"⩾": "is at least",
	"≈": "is approximately",
	"≡": "is identically",
	"≅": "is isomorphic to",
	"∼": "is equivalent to",
	"~": "is equivalent to",
	"∈": "in",
	"∉": "not in",
	"⊂": "is contained in",
	"⊆": "is contained in",
	"→": "to",
	"⟶": "to",
	"←": "from",
	"↪": "into",
	"↦": "goes to",
	"⇒": "implies",
	"⇔": "if and only if",
};

const SYMBOL_REPAIR_MAP = {
	...GREEK_PHONETIC,
	...BLACKBOARD_SPOKEN,
	...RELATION_SPOKEN,
	"±": "plus or minus",
	"∓": "minus or plus",
	"×": "times",
	"÷": "divided by",
	"·": "times",
	"⋅": "times",
	"−": "minus",
	"∘": "composed with",
	"∧": "wedge",
	"∖": "minus",
	"∀": "for all",
	"∃": "there exists",
	"¬": "not",
	"∪": "union",
	"∩": "intersect",
	"⊕": "direct sum",
	"⊗": "tensor",
	"⊥": "perp",
	"∥": "norm",
	"‖": "norm",
	"∫": "the integral",
	"∑": "the sum",
	"∏": "the product",
	"√": "square root of",
	"…": "and so on",
	"⋯": "and so on",
	"′": "prime",
	"″": "double prime",
};

const DIGIT_WORDS = {
	"0": "zero", "1": "one", "2": "two", "3": "three", "4": "four",
	"5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine",
};

// Letters that TTS engines swallow when followed immediately by another word
// in the same sentence ("if A, extends bee").
const PAUSE_AFTER_LETTERS = new Set(["a", "A"]);

// Standard unambiguous math operator names for simple function calls like `sin(x)` or `det(A)`.
const SIMPLE_FUNC_NAMES = {
	sin: "sine",
	cos: "cosine",
	tan: "tangent",
	exp: "exponential",
	log: "log",
	ln: "natural log",
	det: "determinant",
	tr: "trace",
	dim: "dimension",
	ker: "kernel",
	rank: "rank",
	supp: "support",
	diag: "diagonal",
};

const BINARY_ARITH_SPOKEN = {
	"+": "plus",
	"-": "minus",
	"−": "minus",
	"–": "minus",
	"×": "times",
	"·": "times",
	"⋅": "times",
	"±": "plus or minus",
	"∓": "minus or plus",
	"∘": "composed with",
	"∪": "union",
	"∩": "intersect",
	"⊕": "direct sum",
	"⊗": "tensor",
};

function speakAtom(tok) {
	if (!tok) return null;
	if (GREEK_PHONETIC[tok]) return GREEK_PHONETIC[tok];
	if (BLACKBOARD_SPOKEN[tok]) return BLACKBOARD_SPOKEN[tok];
	// Signed numbers, decimals, and percentages (e.g. `-1`, `0.05`, `78.2`, `85.4%`)
	const numMatch = tok.match(/^([\-−])?(\d+(?:\.\d+)?)(%)?$/);
	if (numMatch) {
		const [, neg, digits, pct] = numMatch;
		const core = (!digits.includes(".") && digits.length === 1) ? DIGIT_WORDS[digits] : digits;
		const signed = neg ? `minus ${core}` : core;
		return pct ? `${signed} percent` : signed;
	}
	if (/^[A-Za-z]$/.test(tok)) return LETTERS_PHONETIC[tok.toLowerCase()] || tok;
	return null;
}

function speakExponent(baseRaw, exp) {
	if (exp === "*") return "star";
	if (exp === "'" || exp === "′" || exp === "’") return "prime";
	if (exp === "⊤" || exp === "T") return "transpose";
	if (exp === "-1" || exp === "−1") {
		return /^\d+$/.test(baseRaw) ? "to the minus one" : "inverse";
	}
	// Context exception from lecture-board: `\ell^2` -> "little ell two", not "to the two".
	// Plain ASCII lowercase `l^2`/`l^p` in PDF text layers is often `\ell^2`, so send it to
	// the Vision LLM rather than guessing "ell squared" locally.
	if (baseRaw === "l") return null;
	if (baseRaw === "ℓ") {
		const atom = speakAtom(exp);
		return atom || null;
	}
	if (exp === "2") return "squared";
	if (exp === "3") return "cubed";
	const atom = speakAtom(exp);
	if (atom) return `to the ${atom}`;
	return null;
}

// Speak a single unambiguous term (whole expression, atom, simple sub/sup,
// function space `L^2(Ω)`, or simple function call `f(x)` / `f'(x)` / `log(x)`).
function speakSimpleTerm(termRaw) {
	const t = String(termRaw || "").replace(/\s+/g, "");
	if (!t || t.length > 16) return null;

	// Strip single-atom braces from styledText (`x^{-1}` -> `x^-1`, `a_{0}` -> `a_0`)
	const norm = t.replace(/([_^])\{([^{}]{1,4})\}/g, "$1$2");

	if (Object.prototype.hasOwnProperty.call(WHOLE_EXPRESSIONS, norm)) {
		return WHOLE_EXPRESSIONS[norm];
	}
	const single = speakAtom(norm);
	if (single) return single;

	// Function space with simple parenthesized domain: `L^2(Ω)`, `H^1(ℝ^n)`, `C^∞(Ω)`
	const spaceDom = norm.match(/^([LℓHC])(?:\^?)([012pqsk∞])\(([^()]{1,6})\)$/);
	if (spaceDom) {
		const spaceKey = `${spaceDom[1]}${spaceDom[2]}`;
		const baseSpoken = WHOLE_EXPRESSIONS[spaceKey];
		const domSpoken = WHOLE_EXPRESSIONS[spaceDom[3]] || speakAtom(spaceDom[3]);
		if (baseSpoken && domSpoken) return `${baseSpoken} of ${domSpoken}`;
	}

	// Prime / star suffix: `f'`, `x*`, `u′`
	const primeMatch = norm.match(/^([A-Za-z\u0370-\u03ff])(['′’*])$/);
	if (primeMatch) {
		const base = speakAtom(primeMatch[1]);
		if (base) return `${base} ${primeMatch[2] === "*" ? "star" : "prime"}`;
	}

	// Cardinal symbols with subscript (`ℵ_0`, `ℵ_1`, `ℵ_α`, `א_1`, `ℶ_2`)
	const cardinalMatch = norm.match(/^([ℵℶℷℸאבגד])_?([0-9A-Za-z\u0370-\u03ff])$/);
	if (cardinalMatch) {
		const base = BLACKBOARD_SPOKEN[cardinalMatch[1]];
		const sub = cardinalMatch[2] === "0" ? "null" : speakAtom(cardinalMatch[2]);
		if (base && sub) return `${base} ${sub}`;
	}

	// Single-atom subscript: `x_n`, `x_0`, `α_k` (and comma pair `a_i,j`)
	const subMatch = norm.match(/^([A-Za-z\u0370-\u03ff])_([A-Za-z0-9\u0370-\u03ff])(?:,([A-Za-z0-9\u0370-\u03ff]))?$/);
	if (subMatch) {
		const base = speakAtom(subMatch[1]);
		const s1 = speakAtom(subMatch[2]);
		const s2 = subMatch[3] ? speakAtom(subMatch[3]) : null;
		if (base && s1 && (!subMatch[3] || s2)) {
			return s2 ? `${base} sub ${s1} ${s2}` : `${base} sub ${s1}`;
		}
	}

	// Single-atom superscript: `x^2`, `x^n`, `x^*`, `A^⊤`, `f^-1`, `e^x`, `10^-3`, `10^6`, `e^-t`
	const supMatch = norm.match(/^([A-Za-z\u0370-\u03ffℝℂℤℕℓ]|\d+)\^([\-−]?(?:[A-Za-z0-9\u0370-\u03ff]+)|[*⊤'′])$/);
	if (supMatch) {
		const base = speakAtom(supMatch[1]);
		const rawExp = supMatch[2];
		let exp = null;
		if (/^[\-−][A-Za-z\u0370-\u03ff]$/.test(rawExp)) {
			const inner = speakAtom(rawExp.slice(1));
			if (inner) exp = `to the minus ${inner}`;
		} else {
			exp = speakExponent(supMatch[1], rawExp);
		}
		if (base && exp) return `${base} ${exp}`;
	}

	// Simple function call: `f(x)`, `f'(x)`, `f_n(x)`, `g(x, y)`, `sin(x)`, `det(A)`
	const callMatch = norm.match(/^([A-Za-z\u0370-\u03ff]{1,4}(?:['′’]|_[A-Za-z0-9])?)\(([^()]{1,10})\)$/);
	if (callMatch) {
		const fnRaw = callMatch[1];
		const fnLower = fnRaw.toLowerCase();
		let fnSpoken = SIMPLE_FUNC_NAMES[fnLower] || null;
		if (!fnSpoken && (fnRaw.length === 1 || /['′’_]/.test(fnRaw))) {
			fnSpoken = speakSimpleTerm(fnRaw);
		}
		if (fnSpoken) {
			const args = callMatch[2].split(",");
			if (args.length >= 1 && args.length <= 2) {
				const spokenArgs = args.map((a) => speakSimpleTerm(a));
				if (spokenArgs.every(Boolean)) {
					return `${fnSpoken} of ${spokenArgs.join(" and ")}`;
				}
			}
		}
	}

	return null;
}

// `pause_after` trick from lecture-board/mdscript.py: append a comma after
// bare variable `a`/`A` when a word immediately follows `[F]` in the sentence.
function applyPauseAfter(spoken, context) {
	if (!spoken || !context) return spoken;
	const trimmed = spoken.trim();
	const lastTok = trimmed.split(/\s+/).pop();
	if (!PAUSE_AFTER_LETTERS.has(lastTok)) return trimmed;
	const idx = context.indexOf("[F]");
	if (idx < 0) return trimmed;
	const after = context.slice(idx + 3);
	if (/^\s+[A-Za-z]/.test(after)) {
		return `${trimmed},`;
	}
	return trimmed;
}

// Skip the English deterministic lexicon when the user wrote a Custom prompt
// or requested a non-English language in Extra Instructions.
const NON_ENGLISH_HINT_RE = /\b(russian|german|french|spanish|italian|chinese|japanese|korean|portuguese|polish|dutch|turkish|arabic|hindi|ukrainian|czech|swedish|norwegian|danish|greek|hebrew|русск|немец|франц|испан|китай|япон|на русском|по-русски)\b/i;

function shouldUseEnglishLexicon(styleConfig = {}) {
	if (styleConfig.useLocalLexicon === false) return false;
	if (styleConfig.stylePreset === "custom") return false;
	const extra = String(styleConfig.extraInstructions || "");
	if (NON_ENGLISH_HINT_RE.test(extra)) return false;
	if (/[\u0400-\u04ff\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\u0600-\u06ff]/.test(extra)) return false;
	return true;
}

// Attempt to verbalize an unambiguous simple INLINE formula locally (0 tokens).
// Uses SDT-reconstructed `formula.styledText` (preserving sub/sup!) when present.
// Returns `{ spokenText, rule }` or `null` (meaning send to Vision LLM).
function trySpeakSimpleFormula(formula, options = {}) {
	if (!formula || formula.kind !== "inline") return null;
	if (!shouldUseEnglishLexicon(options)) return null;
	// Bold letters often denote vectors/matrices (`vector x`, `matrix A`) — let Vision LLM judge from context
	if (formula.hasBold) return null;

	const raw = String(formula.styledText || formula.rawText || "").trim();
	if (!raw || raw.length > 26) return null;

	// Never handle formulas containing diacritics, integrals, sums, norms, inner products,
	// or LaTeX backslashes — send those to the Vision LLM for full visual fidelity.
	if (/[\u0300-\u036f∫∑∏√∂∇‖∥⟨⟩⌈⌉⌊⌋\\]/.test(raw)) return null;

	// Normalize single-atom braces produced by `buildStyledSpanText` (`x^{-1}` -> `x^-1`, `a_{i,j}` -> `a_i,j`)
	const normRaw = raw.replace(/([_^])\{([A-Za-z0-9\u0370-\u03ff*⊤'′−,\-]{1,4})\}/g, "$1$2");
	if (/[{}]/.test(normRaw)) return null;

	const compact = normRaw.replace(/\s+/g, "");

	// 1. Exact whole-expression dictionary (`L^2`, `ℝ^n`, `ℓ^2`, `SU(2)`, `S^2`, `n → ∞`)
	if (Object.prototype.hasOwnProperty.call(WHOLE_EXPRESSIONS, compact)) {
		const spoken = applyPauseAfter(WHOLE_EXPRESSIONS[compact], formula.context);
		return { spokenText: spoken, rule: "whole-expression" };
	}

	// 2. Single Greek letter or blackboard symbol (never bare ASCII single letters, which could carry visual accents)
	if ([...compact].length === 1) {
		const atom = speakAtom(compact);
		if (atom && (GREEK_PHONETIC[compact] || BLACKBOARD_SPOKEN[compact])) {
			return { spokenText: atom, rule: "single-symbol" };
		}
		return null;
	}

	// 3. Simple single term (`x_n`, `x^2`, `f(x)`, `L^2(Ω)`, `f'`, `A^⊤`, `f^-1`, `10^-3`, `ℵ_1`)
	if (!/[=≠<>≤≥⩽⩾≈≡≅∼~∈∉⊂⊆→⟶←↪↦⇒⇔+\-−–×·⋅±∓∘∪∩⊕⊗\/]/.test(compact.replace(/\^[\-−][A-Za-z0-9\u0370-\u03ff]+/g, ""))) {
		const term = speakSimpleTerm(compact);
		if (term) {
			return { spokenText: applyPauseAfter(term, formula.context), rule: "simple-term" };
		}
	}

	// 4. Simple binary relation between two clean terms (`x_n → x`, `n ≥ 1`, `κ > ℵ_1`, `p < 0.05`, `R^2 = 0.94`, `x = -1`)
	const relMatch = normRaw.match(/^([^\s=≠<>≤≥⩽⩾≈≡≅∼~∈∉⊂⊆→⟶←↪↦⇒⇔]+)\s*([=≠<>≤≥⩽⩾≈≡≅∼~∈∉⊂⊆→⟶←↪↦⇒⇔])\s*([^\s=≠<>≤≥⩽⩾≈≡≅∼~∈∉⊂⊆→⟶←↪↦⇒⇔]+)$/);
	if (relMatch) {
		const [, lhsRaw, op, rhsRaw] = relMatch;
		const opSpoken = RELATION_SPOKEN[op];
		const lhs = speakSimpleTerm(lhsRaw);
		const rhs = speakSimpleTerm(rhsRaw);
		if (opSpoken && lhs && rhs) {
			const spoken = applyPauseAfter(`${lhs} ${opSpoken} ${rhs}`, formula.context);
			return { spokenText: spoken, rule: "simple-relation" };
		}
	}

	// 5. Simple binary arithmetic between two clean terms (`n + 1`, `n - 1`, `78.2 ± 0.4`, `1 - p`, `A ⊕ B`)
	const arithMatch = normRaw.match(/^([A-Za-z0-9.\u0370-\u03ff_^'′’*%]+)\s*([+\-−–×·⋅±∓∘∪∩⊕⊗])\s*([A-Za-z0-9.\u0370-\u03ff_^'′’*%]+)$/);
	if (arithMatch) {
		const [, lhsRaw, op, rhsRaw] = arithMatch;
		const opSpoken = BINARY_ARITH_SPOKEN[op];
		const lhs = speakSimpleTerm(lhsRaw);
		const rhs = speakSimpleTerm(rhsRaw);
		if (opSpoken && lhs && rhs) {
			const spoken = applyPauseAfter(`${lhs} ${opSpoken} ${rhs}`, formula.context);
			return { spokenText: spoken, rule: "simple-arithmetic" };
		}
	}

	// 6. Simple atomic fraction (`1/2`, `p/q`, `n/2`, `1/n`)
	const fracMatch = compact.match(/^([A-Za-z0-9\u0370-\u03ff])\/([A-Za-z0-9\u0370-\u03ff])$/);
	if (fracMatch) {
		if (fracMatch[1] === "1" && fracMatch[2] === "2") return { spokenText: "one half", rule: "simple-fraction" };
		const num = speakAtom(fracMatch[1]);
		const den = speakAtom(fracMatch[2]);
		if (num && den) {
			return { spokenText: applyPauseAfter(`${num} over ${den}`, formula.context), rule: "simple-fraction" };
		}
	}

	return null;
}

// --- Post-LLM Leak Detector, Auto-Repair & Semantic Drift Check ------------

const MARKUP_LEAK_RE = /[\\{}_^$`]/;
const ASCII_OP_LEAK_RE = /[=<>|]/;
const MECHANICAL_OF_NUM_RE = /\bof\s+\d+(?:\.\d+)?\b/i;

const RAW_NEGATION_RE = /[≠∉⊄⊈¬]/;
const SPOKEN_NEGATION_RE = /\b(not|no|never|non|neither|nor|without|doesn't|isn't|aren't|cannot|can't|unlike|different|distinct)\b|(?:\b(?:не|нет|ни|без|отличн)\w*)/i;
const RAW_QUANTIFIER_RE = /[∀∃]/;
const SPOKEN_QUANTIFIER_RE = /\b(for all|for every|for any|for each|every|all|there exists?|there is|exists?|some)\b|(?:для\s+(?:всех|любого|любой|любых|каждого)|существует|найд[её]тся)/i;

function isMathOrGreekChar(ch) {
	const cp = ch.codePointAt(0);
	return (cp >= 0x0370 && cp <= 0x03ff)
		|| (cp >= 0x2190 && cp <= 0x22ff)
		|| (cp >= 0x27c0 && cp <= 0x27ef)
		|| (cp >= 0x2980 && cp <= 0x2aff)
		|| (cp >= 0x1d400 && cp <= 0x1d7ff)
		|| (cp >= 0x2100 && cp <= 0x214f)
		|| (cp >= 0x2070 && cp <= 0x209f)
		|| cp === 0x00b1 || cp === 0x00d7 || cp === 0x00f7 || cp === 0x00ac;
}

function detectSpokenLeaks(spokenText, rawText = "") {
	const issues = [];
	const unknownSymbols = [];
	const text = String(spokenText || "");

	if (MARKUP_LEAK_RE.test(text)) issues.push("markup-leak");
	if (ASCII_OP_LEAK_RE.test(text)) issues.push("ascii-operator-leak");

	let hasUnicodeLeak = false;
	for (const ch of text) {
		if (isMathOrGreekChar(ch)) {
			hasUnicodeLeak = true;
			if (!SYMBOL_REPAIR_MAP[ch] && !unknownSymbols.includes(ch)) {
				unknownSymbols.push(ch);
			}
		}
	}
	if (hasUnicodeLeak) issues.push("unicode-math-leak");

	// Mechanical bracket-replacement bug from mdscript.py (`of 2`)
	if (MECHANICAL_OF_NUM_RE.test(text) && !/\bof\s+\d/i.test(rawText)) {
		issues.push("suspicious-of-number");
	}

	// Semantic drift checks (negation / quantifier silently dropped)
	if (rawText && text.trim()) {
		if (RAW_NEGATION_RE.test(rawText) && !SPOKEN_NEGATION_RE.test(text)) {
			issues.push("possible-dropped-negation");
		}
		if (RAW_QUANTIFIER_RE.test(rawText) && !SPOKEN_QUANTIFIER_RE.test(text)) {
			issues.push("possible-dropped-quantifier");
		}
	}

	return { issues, unknownSymbols };
}

// Common LaTeX commands occasionally leaked by an LLM, mapped to clean spoken English.
const LATEX_REPAIR_MAP = {
	alpha: "alpha", beta: "beta", gamma: "gamma", delta: "delta", epsilon: "epsilon",
	varepsilon: "epsilon", zeta: "zeta", eta: "eta", theta: "theta", vartheta: "theta",
	iota: "iota", kappa: "kappa", lambda: "lambda", mu: "mew", nu: "new", xi: "ksee",
	pi: "pie", rho: "row", sigma: "sigma", tau: "tau", upsilon: "upsilon", phi: "fie",
	varphi: "fie", chi: "kai", psi: "sigh", omega: "omega",
	Gamma: "capital gamma", Delta: "capital delta", Theta: "capital theta",
	Lambda: "capital lambda", Xi: "capital ksee", Pi: "capital pie",
	Sigma: "capital sigma", Phi: "capital fie", Psi: "capital sigh", Omega: "capital omega",
	leq: "is at most", le: "is at most", leqslant: "is at most", geq: "is at least", ge: "is at least", geqslant: "is at least",
	aleph: "aleph", beth: "beth",
	neq: "is not", ne: "is not", approx: "is approximately", equiv: "is identically",
	cong: "is isomorphic to", sim: "is equivalent to", in: "in", notin: "not in",
	subset: "is contained in", subseteq: "is contained in",
	to: "to", rightarrow: "to", leftarrow: "from", mapsto: "goes to",
	Rightarrow: "implies", Leftrightarrow: "if and only if",
	times: "times", cdot: "times", pm: "plus or minus", mp: "minus or plus",
	infty: "infinity", partial: "partial", nabla: "nabla",
	forall: "for all", exists: "there exists", neg: "not",
	emptyset: "the empty set", varnothing: "the empty set", ell: "little ell", hbar: "aitch bar",
	circ: "composed with", cup: "union", cap: "intersect",
	oplus: "direct sum", otimes: "tensor", perp: "perp",
};

// --- English Mathematical Prose Pronunciation Rules ------------------------
// Applied temporarily to Read Aloud prose (and post-LLM formula output) when
// the English lexicon is active; cleanly restored when Read Aloud stops so
// visible Reading Mode text is never altered.

const LIE_MATH_FOLLOW_RE = /\bLie\b(?=(?:['’]s\b|[-–](?:algebra|group|theoretic|type|bracket|derivative|Trotter)|(?:\s+(?:groups?|algebras?|brackets?|derivatives?|subalgebras?|subgroups?|rings?|ideals?|superalgebras?|bialgebras?|modules?|coalgebras?|functors?|algebroids?|groupoids?|correspondence|theory|theoretic|series|polynomials?|elements?|products?|transforms?|symmetr(?:y|ies)|actions?|representations?|triple|monoids?|operads?|fields?|point)\b)))/g;

// Abbreviations ending in `.` preserve a trailing period when they end a
// sentence (end of block or followed by a capitalized multi-letter word).
function withSentencePeriodIfNeeded(base, text, matchEnd) {
	const after = text.slice(matchEnd);
	if (after.trim() === "" || /^\s+[A-Z][a-z]/.test(after)) {
		return `${base}.`;
	}
	return base;
}

const PROSE_PRONUNCIATION_RULES = [
	// Proper names notoriously mispronounced by English TTS
	{ re: LIE_MATH_FOLLOW_RE, replace: () => "Lee" },
	{ re: /\bSophus\s+Lie\b/g, replace: () => "Sophus Lee" },
	{ re: /\bEulerian\b/g, replace: () => "Oilerian" },
	{ re: /\bEuler\b/g, replace: () => "Oiler" },
	{ re: /\bCauchy\b/g, replace: () => "Coshee" },
	{ re: /\bLebesgue\b/g, replace: () => "Lebeg" },
	{ re: /\b([Ll])ipschitz/g, replace: (m) => (m[1] === "L" ? "Lipshitz" : "lipshitz") },
	{ re: /\bGalois\b/g, replace: () => "Galwah" },
	{ re: /\bDirichlet\b/g, replace: () => "Dirishlay" },
	{ re: /\bFr[eé]chet\b/g, replace: () => "Freshay" },
	{ re: /\bPoincar[eé](?![\p{L}\p{N}])/gu, replace: () => "Pwan-ka-ray" },
	{ re: /\bIt[ôō](?![\p{L}\p{N}])/gu, replace: () => "Eeto" },
	{ re: /\bIto\b(?=(?:['’]s\b|\s+(?:integral|formula|calculus|lemma|process|isometry|diffusion|SDE|stochastic)\b))/g, replace: () => "Eeto" },
	{ re: /\bchi-square(d)?\b/gi, replace: (m) => (m[1] ? "kai-squared" : "kai-square") },
	{ re: /\barXiv\b/g, replace: () => "archive" },

	// Standard mathematical abbreviations
	{ re: /\biff\b/g, replace: () => "if and only if" },
	{ re: /\b(W|w)\.r\.t\.(?![A-Za-z0-9])/g, replace: (m) => (m[1] === "W" ? "With respect to" : "with respect to") },
	{ re: /\b(?:(W)\.l\.o\.g\.|w\.l\.o\.g\.|W\.L\.O\.G\.)(?![A-Za-z0-9])/g, replace: (m) => (m[1] === "W" ? "Without loss of generality" : "without loss of generality") },
	{ re: /\bWLOG\b/g, replace: () => "without loss of generality" },
	{ re: /\bs\.t\.(?![A-Za-z0-9])/g, replace: () => "such that" },
	{ re: /\ba\.e\.(?![A-Za-z0-9])/g, replace: (_m, text, end) => withSentencePeriodIfNeeded("almost everywhere", text, end) },
	{ re: /\ba\.s\.(?![A-Za-z0-9])/g, replace: (_m, text, end) => withSentencePeriodIfNeeded("almost surely", text, end) },
	{ re: /\br\.h\.s\.(?![A-Za-z0-9])/g, replace: (_m, text, end) => withSentencePeriodIfNeeded("right-hand side", text, end) },
	{ re: /\bl\.h\.s\.(?![A-Za-z0-9])/g, replace: (_m, text, end) => withSentencePeriodIfNeeded("left-hand side", text, end) },

	// Reference abbreviations when followed by a number/label (`Eq. (2.1)`, `Thm. 3.2`)
	{ re: /\bEqs\.(?=\s*\(?[\dA-Z])/g, replace: () => "Equations" },
	{ re: /\bEq\.(?=\s*\(?[\dA-Z])/g, replace: () => "Equation" },
	{ re: /\bThm\.(?=\s*[\dA-Z])/g, replace: () => "Theorem" },
	{ re: /\bProp\.(?=\s*[\dA-Z])/g, replace: () => "Proposition" },
	{ re: /\bLem\.(?=\s*[\dA-Z])/g, replace: () => "Lemma" },
	{ re: /\bCor\.(?=\s*[\dA-Z])/g, replace: () => "Corollary" },
	{ re: /\bDefn?\.(?=\s*[\dA-Z])/g, replace: () => "Definition" },
	{ re: /\bRem\.(?=\s*[\dA-Z])/g, replace: () => "Remark" },
	{ re: /\bSec\.(?=\s*[\dA-Z])/g, replace: () => "Section" },
	{ re: /\bFig\.(?=\s*[\dA-Z])/g, replace: () => "Figure" },
];

// Parse user-defined custom pronunciation entries from JSON string or array:
// `[{ from: "Lipschitz", to: "Lipshitz", caseSensitive: false }, ...]`
function parseCustomPronunciations(raw) {
	let list = raw;
	if (typeof raw === "string") {
		try { list = JSON.parse(raw); } catch { return []; }
	}
	if (!Array.isArray(list)) return [];
	const out = [];
	for (const item of list) {
		if (!item || typeof item !== "object") continue;
		const from = String(item.from || "").trim();
		const to = String(item.to ?? "").trim();
		if (!from || !to) continue;
		out.push({ from, to, caseSensitive: !!item.caseSensitive });
	}
	return out;
}

// Compile user custom pronunciations into boundary-safe Unicode regex rules.
// Sorted longest-first so multi-word phrases (e.g. `Planck constant`) take
// precedence over single-word prefixes (`Planck`), and run BEFORE built-in
// rules so users can override any default pronunciation.
function compileCustomPronunciationRules(entries) {
	const list = parseCustomPronunciations(entries);
	if (!list.length) return [];
	const sorted = [...list].sort((a, b) => b.from.length - a.from.length);
	const rules = [];
	const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	for (const item of sorted) {
		const leftAlnum = /^[\p{L}\p{N}]/u.test(item.from);
		const rightAlnum = /[\p{L}\p{N}]$/u.test(item.from);
		const pattern = `${leftAlnum ? "(?<![\\p{L}\\p{N}])" : ""}${esc(item.from)}${rightAlnum ? "(?![\\p{L}\\p{N}])" : ""}`;
		try {
			const re = new RegExp(pattern, item.caseSensitive ? "gu" : "giu");
			const spoken = item.to;
			rules.push({ re, replace: () => spoken });
		} catch {
			// Skip malformed rule defensively
		}
	}
	return rules;
}

// Return sorted, non-overlapping pronunciation replacements [{ start, end, spokenText }]
// for a prose block string, or `[]` when no rules match.
// Optional `customRules` (array of compiled rules or raw `{from, to}` entries)
// take precedence over built-in `PROSE_PRONUNCIATION_RULES`.
function findProsePronunciationFixes(text, customRules = null, includeBuiltins = true) {
	if (typeof text !== "string" || !text.length) return [];
	const compiledCustom = Array.isArray(customRules) && customRules.length
		? (customRules[0]?.re instanceof RegExp ? customRules : compileCustomPronunciationRules(customRules))
		: [];
	if (!compiledCustom.length && (!includeBuiltins || text.length < 3)) return [];

	const collect = (rules, priority) => {
		const found = [];
		for (const rule of rules) {
			rule.re.lastIndex = 0;
			let m;
			while ((m = rule.re.exec(text)) !== null) {
				const start = m.index;
				const end = start + m[0].length;
				const spokenText = rule.replace(m, text, end);
				if (spokenText && spokenText !== m[0]) {
					found.push({ start, end, spokenText, priority });
				}
				if (m[0].length === 0) rule.re.lastIndex++;
			}
		}
		return found;
	};

	const matches = [
		...collect(compiledCustom, 0),
		...(includeBuiltins ? collect(PROSE_PRONUNCIATION_RULES, 1) : []),
	];
	if (!matches.length) return [];
	// Prefer custom rules over built-ins on identical/overlapping spans, then longer match
	matches.sort((a, b) => a.start - b.start || a.priority - b.priority || (b.end - b.start) - (a.end - a.start));
	const out = [];
	for (const m of matches) {
		if (out.some((prev) => m.start < prev.end && m.end > prev.start)) continue;
		out.push({ start: m.start, end: m.end, spokenText: m.spokenText });
	}
	out.sort((a, b) => a.start - b.start);
	return out;
}

function applyProsePronunciationsToText(text, customRules = null) {
	const fixes = findProsePronunciationFixes(text, customRules);
	if (!fixes.length) return text;
	let out = "";
	let cursor = 0;
	for (const f of fixes) {
		out += text.slice(cursor, f.start) + f.spokenText;
		cursor = f.end;
	}
	return out + text.slice(cursor);
}

// Deterministically clean leaked symbols/markup from an LLM response (e.g. `\alpha`,
// `α`, `≤`, `=`, `$`, `Lie` -> `Lee`) and report any remaining issues or unknown symbols.
function inspectAndRepairSpoken(spokenText, rawText = "", options = {}) {
	const original = String(spokenText || "").trim();
	if (!original) {
		return { text: "", repaired: false, issues: [], unknownSymbols: [] };
	}

	let text = original.replace(/[`$]/g, "");
	const customRules = options.customPronunciationRules
		|| (options.customPronunciations ? compileCustomPronunciationRules(options.customPronunciations) : null);

	if (shouldUseEnglishLexicon(options)) {
		text = applyProsePronunciationsToText(text, customRules);

		// Repair common slipped LaTeX commands (`\mathbb{R}` -> `ar`, `\alpha` -> `alpha`, `\leq` -> `is at most`)
		if (text.includes("\\")) {
			text = text.replace(/\\mathbb\{([A-Z])\}/g, (_, letter) => LETTERS_PHONETIC[letter.toLowerCase()] || letter);
			text = text.replace(/\\([A-Za-z]+)\b/g, (full, cmd) => (
				Object.prototype.hasOwnProperty.call(LATEX_REPAIR_MAP, cmd)
					? ` ${LATEX_REPAIR_MAP[cmd]} `
					: full
			));
		}

		let replaced = "";
		for (const ch of text) {
			if (SYMBOL_REPAIR_MAP[ch] && (isMathOrGreekChar(ch) || ASCII_OP_LEAK_RE.test(ch) || ch === "±" || ch === "×" || ch === "÷" || ch === "−")) {
				replaced += ` ${SYMBOL_REPAIR_MAP[ch]} `;
			} else {
				replaced += ch;
			}
		}
		text = replaced;
	} else if (customRules && customRules.length) {
		// Even when English lexicon is off (e.g. non-English paper), still honor user's custom rules only
		const fixes = findProsePronunciationFixes(text, customRules, false);
		if (fixes.length) {
			let out = "";
			let cursor = 0;
			for (const f of fixes) {
				out += text.slice(cursor, f.start) + f.spokenText;
				cursor = f.end;
			}
			text = out + text.slice(cursor);
		}
	}
	text = text
		.replace(/\s+([,.;:!?])/g, "$1")
		.replace(/\s+/g, " ")
		.trim();

	const after = detectSpokenLeaks(text, rawText);
	return {
		text,
		repaired: text !== original,
		issues: after.issues,
		unknownSymbols: after.unknownSymbols,
	};
}

if (typeof module !== "undefined" && module.exports) {
	module.exports = {
		LETTERS_PHONETIC,
		GREEK_PHONETIC,
		BLACKBOARD_SPOKEN,
		WHOLE_EXPRESSIONS,
		RELATION_SPOKEN,
		SYMBOL_REPAIR_MAP,
		PROSE_PRONUNCIATION_RULES,
		shouldUseEnglishLexicon,
		trySpeakSimpleFormula,
		parseCustomPronunciations,
		compileCustomPronunciationRules,
		findProsePronunciationFixes,
		applyProsePronunciationsToText,
		detectSpokenLeaks,
		inspectAndRepairSpoken,
		applyPauseAfter,
	};
}
