/* AI provider client mirroring llm-for-zotero's keyless CLI runtimes and HTTP protocols.
 *
 * Keyless CLI protocols (no API key required — uses existing CLI login):
 *   - codex_cli           : `codex exec -i <img.png> -o <out.txt> -`
 *   - claude_cli          : `claude -p --input-format stream-json --output-format stream-json`
 *   - agy_cli             : `agy --output-format json --effort low --add-dir <dir> -p "@<img.png> ..."`
 *   - gemini_cli          : `gemini -p "@<img.png> ..." -o json`
 *
 * HTTP API protocols (matching llm-for-zotero):
 *   - openai_chat_compat  : POST {base}/chat/completions
 *   - responses_api       : POST {base}/responses
 *   - anthropic_messages  : POST {base}/messages
 *   - gemini_native       : POST {base}/models/{m}:generateContent
 *
 * Pure JS (accepts injectable `fetchFn` and `cliRunner` so test.js tests every
 * protocol and llm-for-zotero import directly in Node).
 */

const CLI_PROTOCOLS = new Set(["codex_cli", "claude_cli", "agy_cli", "gemini_cli"]);

const PROVIDER_PRESETS = [
	{
		id: "codex_cli",
		label: "Codex CLI (No API Key)",
		defaultApiBase: "",
		defaultProtocol: "codex_cli",
		defaultModel: "",
		supportedProtocols: ["codex_cli"],
		helperText: "Uses your local `codex` CLI subscription login (no API key needed). Leave Model blank to use your Codex default, or enter e.g. gpt-5.4-mini.",
	},
	{
		id: "claude_cli",
		label: "Claude Code CLI (No API Key)",
		defaultApiBase: "",
		defaultProtocol: "claude_cli",
		defaultModel: "haiku",
		supportedProtocols: ["claude_cli"],
		helperText: "Uses your local `claude` CLI subscription login (no API key needed). Models: haiku (fast), sonnet, opus.",
	},
	{
		id: "agy_cli",
		label: "Antigravity CLI (agy, No API Key)",
		defaultApiBase: "",
		defaultProtocol: "agy_cli",
		defaultModel: "",
		supportedProtocols: ["agy_cli"],
		helperText: "Uses your local `agy` (Antigravity) CLI login (no API key needed). Leave Model blank for default, or enter any model from `agy models`.",
	},
	{
		id: "gemini_cli",
		label: "Gemini CLI (No API Key)",
		defaultApiBase: "",
		defaultProtocol: "gemini_cli",
		defaultModel: "",
		supportedProtocols: ["gemini_cli"],
		helperText: "Uses your local `gemini` CLI Google login (no API key needed). Leave Model blank for default or enter e.g. gemini-2.5-flash.",
	},
	{
		id: "openai",
		label: "OpenAI (API Key)",
		defaultApiBase: "https://api.openai.com/v1/responses",
		defaultProtocol: "responses_api",
		defaultModel: "gpt-4.1-mini",
		supportedProtocols: ["responses_api", "openai_chat_compat"],
		helperText: "OpenAI official Responses API (or Chat Completions). Vision-capable models recommended (e.g. gpt-4.1-mini, gpt-4o-mini).",
	},
	{
		id: "anthropic",
		label: "Anthropic (API Key)",
		defaultApiBase: "https://api.anthropic.com/v1",
		defaultProtocol: "anthropic_messages",
		defaultModel: "claude-haiku-4-5-20251001",
		supportedProtocols: ["anthropic_messages", "openai_chat_compat"],
		helperText: "Anthropic native Messages API. Claude Haiku / Sonnet models handle dense math crops very well.",
	},
	{
		id: "gemini",
		label: "Gemini (API Key)",
		defaultApiBase: "https://generativelanguage.googleapis.com/v1beta",
		defaultProtocol: "gemini_native",
		defaultModel: "gemini-2.5-flash",
		supportedProtocols: ["gemini_native", "openai_chat_compat"],
		helperText: "Google Gemini native generateContent API. Gemini 2.5 Flash is fast and very cost-effective for formula batches.",
	},
	{
		id: "openrouter",
		label: "OpenRouter (API Key)",
		defaultApiBase: "https://openrouter.ai/api/v1",
		defaultProtocol: "openai_chat_compat",
		defaultModel: "google/gemini-2.5-flash",
		supportedProtocols: ["openai_chat_compat"],
		helperText: "OpenRouter OpenAI-compatible gateway (supports Gemini, Claude, GPT, Qwen-VL, etc.).",
	},
	{
		id: "ollama",
		label: "Ollama (Local, No API Key)",
		defaultApiBase: "http://127.0.0.1:11434/v1",
		defaultProtocol: "openai_chat_compat",
		defaultModel: "qwen2.5vl:7b",
		supportedProtocols: ["openai_chat_compat"],
		helperText: "Local Ollama OpenAI-compatible server (no API key required; use a vision model like qwen2.5vl or gemma3).",
	},
	{
		id: "custom",
		label: "Custom / OpenAI-Compatible",
		defaultApiBase: "https://api.openai.com/v1",
		defaultProtocol: "openai_chat_compat",
		defaultModel: "",
		supportedProtocols: ["openai_chat_compat", "responses_api", "anthropic_messages", "gemini_native"],
		helperText: "Any OpenAI-compatible, Anthropic-compatible, or Gemini-compatible endpoint.",
	},
];

const PROTOCOL_LABELS = {
	codex_cli: "Codex CLI (local binary, no API key)",
	claude_cli: "Claude Code CLI (local binary, no API key)",
	agy_cli: "Antigravity CLI (local agy binary, no API key)",
	gemini_cli: "Gemini CLI (local binary, no API key)",
	openai_chat_compat: "OpenAI Chat Completions (/chat/completions)",
	responses_api: "OpenAI Responses API (/responses)",
	anthropic_messages: "Anthropic Messages (/messages)",
	gemini_native: "Gemini Native (:generateContent)",
};

// Curated fast/cheap -> strong model suggestions per preset (ordered cheapest/fastest first
// so users don't burn flagship models on simple formula transcription).
// Note: Codex CLI models change per account/plan, so we load the user's real catalog
// from `~/.codex/models_cache.json` instead of hardcoding stale model slugs.
const RECOMMENDED_MODELS = {
	codex_cli: [
		{ id: "", label: "CLI default (recommended)" },
	],
	claude_cli: [
		{ id: "haiku", label: "haiku (fast, recommended)" },
		{ id: "sonnet", label: "sonnet" },
		{ id: "opus", label: "opus" },
	],
	agy_cli: [
		{ id: "gemini-4-hydrogen-low", label: "Gemini Hydrogen Low (fast, cheap)" },
		{ id: "gemini-4-carbon-low", label: "Gemini Carbon Low (fast)" },
		{ id: "gemini-4-neon-low", label: "Gemini Neon Low" },
		{ id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 Low" },
		{ id: "", label: "CLI default" },
	],
	gemini_cli: [
		{ id: "gemini-2.5-flash-lite", label: "gemini-2.5-flash-lite (fastest, cheapest)" },
		{ id: "gemini-2.5-flash", label: "gemini-2.5-flash (recommended)" },
		{ id: "gemini-2.5-pro", label: "gemini-2.5-pro" },
		{ id: "", label: "CLI default" },
	],
	openai: [
		{ id: "gpt-4.1-nano", label: "gpt-4.1-nano (cheapest)" },
		{ id: "gpt-4.1-mini", label: "gpt-4.1-mini (fast, recommended)" },
		{ id: "gpt-5-mini", label: "gpt-5-mini" },
		{ id: "gpt-4o-mini", label: "gpt-4o-mini" },
		{ id: "gpt-4.1", label: "gpt-4.1" },
	],
	anthropic: [
		{ id: "claude-haiku-4-5-20251001", label: "Claude Haiku 4.5 (fast, recommended)" },
		{ id: "claude-sonnet-4-5-20250929", label: "Claude Sonnet 4.5" },
	],
	gemini: [
		{ id: "gemini-2.5-flash-lite", label: "gemini-2.5-flash-lite (cheapest)" },
		{ id: "gemini-2.5-flash", label: "gemini-2.5-flash (fast, recommended)" },
		{ id: "gemini-2.5-pro", label: "gemini-2.5-pro" },
	],
	openrouter: [
		{ id: "google/gemini-2.5-flash-lite", label: "google/gemini-2.5-flash-lite (cheapest)" },
		{ id: "google/gemini-2.5-flash", label: "google/gemini-2.5-flash (recommended)" },
		{ id: "openai/gpt-4.1-mini", label: "openai/gpt-4.1-mini" },
		{ id: "anthropic/claude-haiku-4.5", label: "anthropic/claude-haiku-4.5" },
	],
	ollama: [
		{ id: "qwen2.5vl:7b", label: "qwen2.5vl:7b (local, recommended)" },
		{ id: "gemma3:12b", label: "gemma3:12b (local)" },
		{ id: "llama3.2-vision", label: "llama3.2-vision (local)" },
	],
	custom: [],
};

function getRecommendedModels(presetId, protocol) {
	if (RECOMMENDED_MODELS[presetId]?.length) return RECOMMENDED_MODELS[presetId];
	if (RECOMMENDED_MODELS[protocol]?.length) return RECOMMENDED_MODELS[protocol];
	return [];
}

function parseCodexModelsCache(jsonText) {
	let parsed;
	try {
		parsed = typeof jsonText === "string" ? JSON.parse(jsonText) : jsonText;
	} catch {
		return [];
	}
	const models = Array.isArray(parsed?.models) ? parsed.models : Array.isArray(parsed) ? parsed : [];
	const out = [];
	const seen = new Set();
	for (const m of models) {
		if (!m || typeof m !== "object") continue;
		if (m.visibility && m.visibility !== "list") continue;
		if (Array.isArray(m.input_modalities) && !m.input_modalities.includes("image")) continue;
		const id = String(m.slug || m.id || m.model || "").trim();
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const name = String(m.display_name || m.name || id).trim();
		const desc = String(m.description || "").toLowerCase();
		let tag = "";
		if (desc.includes("affordable") || desc.includes("simpler")) tag = " — fast & affordable";
		else if (desc.includes("visual") || desc.includes("efficient")) tag = " — efficient visual";
		else if (desc.includes("fast")) tag = " — fast";
		out.push({ id, label: `${name}${tag}` });
	}
	// Put fast/affordable/efficient models near the top for formula transcription
	out.sort((a, b) => {
		const score = (x) => (x.label.includes("affordable") ? 0 : x.label.includes("efficient") ? 1 : x.label.includes("fast") ? 2 : 3);
		return score(a) - score(b);
	});
	return out;
}

function parseAgyModelsOutput(stdout) {
	const out = [];
	const seen = new Set();
	for (const line of String(stdout || "").split(/\r?\n/)) {
		const m = line.trim().match(/^([a-z0-9][a-z0-9._:/-]{1,80})\t+(.+)$/i);
		if (!m) continue;
		const id = m[1].trim();
		const label = m[2].trim();
		if (seen.has(id)) continue;
		seen.add(id);
		out.push({ id, label: `${label} (${id})` });
	}
	// Put faster/cheaper `-low` models first for formula transcription
	out.sort((a, b) => {
		const aLow = /-low$/i.test(a.id) ? 0 : 1;
		const bLow = /-low$/i.test(b.id) ? 0 : 1;
		return aLow - bLow;
	});
	return out;
}

// Build combined model choices for Settings & the PDF viewer popover:
//  - `forCurrentBackend`: curated fast/cheap models + fetched models + matching llm-for-zotero models
//  - `otherBackends`: other backends discovered in llm-for-zotero (1-click copy into independent settings)
function buildModelChoices(cfg, llmConfigs = [], fetchedModels = []) {
	const curPreset = cfg?.providerPreset || "";
	const curProtocol = cfg?.protocol || "";
	const curBase = normalizeApiBase(cfg?.apiBase || "");
	const curModel = String(cfg?.model || "").trim();

	const forCurrentBackend = [];
	const seenIds = new Set();
	const addChoice = (id, label) => {
		const cleanId = String(id ?? "").trim();
		if (seenIds.has(cleanId)) return;
		seenIds.add(cleanId);
		forCurrentBackend.push({ id: cleanId, label: label || (cleanId || "CLI default") });
	};

	// Always keep the user's currently configured model visible at top if custom
	if (curModel) {
		const recMatch = getRecommendedModels(curPreset, curProtocol).find((r) => r.id === curModel);
		if (!recMatch) {
			const fetchedMatch = fetchedModels.find((m) => (typeof m === "string" ? m : m.id) === curModel);
			const lbl = fetchedMatch && typeof fetchedMatch === "object" ? fetchedMatch.label : curModel;
			addChoice(curModel, lbl);
		}
	}

	for (const r of getRecommendedModels(curPreset, curProtocol)) {
		addChoice(r.id, r.label);
	}

	for (const m of fetchedModels || []) {
		if (typeof m === "string") addChoice(m, m);
		else if (m && typeof m.id === "string") addChoice(m.id, m.label || m.id);
	}

	const otherBackends = [];
	const seenBackendKeys = new Set();
	for (const item of llmConfigs || []) {
		const sameBackend = item.protocol === curProtocol
			&& (isCliProtocol(curProtocol) || normalizeApiBase(item.apiBase) === curBase);
		if (sameBackend && item.model) {
			addChoice(item.model, `${item.model} (from LLM for Zotero)`);
		}
		if (!sameBackend) {
			const bKey = `${item.protocol}|${normalizeApiBase(item.apiBase)}|${item.model}`;
			if (!seenBackendKeys.has(bKey)) {
				seenBackendKeys.add(bKey);
				otherBackends.push(item);
			}
		}
	}

	return { forCurrentBackend, otherBackends };
}

function isCliProtocol(protocol) {
	return CLI_PROTOCOLS.has(protocol);
}

function getPresetById(id) {
	return PROVIDER_PRESETS.find((p) => p.id === id) || PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1];
}

function normalizeApiBase(raw) {
	return String(raw || "").trim().replace(/\/+$/, "");
}

function parseDataUrl(dataUrl) {
	const m = /^data:([^;,]+);base64,(.+)$/i.exec(String(dataUrl || ""));
	if (!m) return null;
	return { mimeType: m[1].toLowerCase(), data: m[2] };
}

function base64ToUint8Array(b64) {
	if (typeof Buffer !== "undefined") {
		const buf = Buffer.from(b64, "base64");
		return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
	}
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

// --- Keyless CLI execution (Codex / Claude Code / Gemini CLI) --------------

function emptyUsage(exact = true) {
	return {
		inputTokens: 0,
		cachedInputTokens: 0,
		uncachedInputTokens: 0,
		outputTokens: 0,
		reasoningTokens: 0,
		totalTokens: 0,
		costUsd: null,
		exact,
	};
}

function numOrZero(v) {
	const n = Number(v);
	return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

// Normalize OpenAI/Codex/Gemini usage where inputTokens already includes cachedInputTokens.
function normalizeInclusiveUsage({ inputTokens, cachedInputTokens = 0, outputTokens = 0, reasoningTokens = 0, costUsd = null }) {
	const inp = numOrZero(inputTokens);
	const cached = Math.min(inp, numOrZero(cachedInputTokens));
	const out = numOrZero(outputTokens);
	const reasoning = numOrZero(reasoningTokens);
	return {
		inputTokens: inp,
		cachedInputTokens: cached,
		uncachedInputTokens: Math.max(0, inp - cached),
		outputTokens: out,
		reasoningTokens: reasoning,
		totalTokens: inp + out,
		costUsd: typeof costUsd === "number" && Number.isFinite(costUsd) ? costUsd : null,
		exact: true,
	};
}

// Normalize Anthropic/Claude usage where `input_tokens` excludes cache_read & cache_creation.
function normalizeAnthropicUsage(u, costUsd = null) {
	if (!u || typeof u !== "object") return null;
	const fresh = numOrZero(u.input_tokens);
	const cacheRead = numOrZero(u.cache_read_input_tokens);
	const cacheWrite = numOrZero(u.cache_creation_input_tokens);
	const out = numOrZero(u.output_tokens);
	const totalIn = fresh + cacheRead + cacheWrite;
	if (totalIn === 0 && out === 0) return null;
	return {
		inputTokens: totalIn,
		cachedInputTokens: cacheRead,
		uncachedInputTokens: fresh + cacheWrite,
		outputTokens: out,
		reasoningTokens: 0,
		totalTokens: totalIn + out,
		costUsd: typeof costUsd === "number" && Number.isFinite(costUsd) ? costUsd : null,
		exact: true,
	};
}

function parseCodexJsonl(stdout) {
	let lastText = "";
	let errorMessage = "";
	let usage = null;
	for (const line of String(stdout || "").split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed[0] !== "{") continue;
		try {
			const obj = JSON.parse(trimmed);
			if (obj.type === "item.completed" && obj.item?.type === "agent_message" && typeof obj.item.text === "string") {
				lastText = obj.item.text;
			} else if (obj.type === "turn.failed" && typeof obj.error?.message === "string") {
				errorMessage = obj.error.message;
			} else if (obj.type === "error" && typeof obj.message === "string") {
				errorMessage = obj.message;
			} else if (obj.type === "turn.completed" && obj.usage && typeof obj.usage === "object") {
				const u = obj.usage;
				usage = normalizeInclusiveUsage({
					inputTokens: u.input_tokens,
					cachedInputTokens: u.cached_input_tokens,
					outputTokens: u.output_tokens,
					reasoningTokens: u.reasoning_output_tokens,
				});
			}
		} catch {}
	}
	return { text: lastText, error: errorMessage, usage };
}

function parseClaudeStreamJson(stdout) {
	let resultText = "";
	let assistantText = "";
	let isError = false;
	let usage = null;
	for (const line of String(stdout || "").split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed[0] !== "{") continue;
		try {
			const obj = JSON.parse(trimmed);
			if (obj.type === "result") {
				if (obj.is_error) isError = true;
				if (typeof obj.result === "string") resultText = obj.result;
				if (obj.usage) {
					usage = normalizeAnthropicUsage(obj.usage, obj.total_cost_usd);
				}
			} else if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
				const parts = obj.message.content
					.filter((p) => p && p.type === "text" && typeof p.text === "string")
					.map((p) => p.text)
					.join("");
				if (parts) assistantText = parts;
				if (!usage && obj.message?.usage) {
					usage = normalizeAnthropicUsage(obj.message.usage);
				}
			}
		} catch {}
	}
	return { text: resultText || assistantText, isError, usage };
}

function parseAgyCliJson(stdout) {
	const raw = String(stdout || "").trim();
	if (!raw) return { text: "", isError: false, error: "", usage: null };
	let obj = null;
	try {
		obj = JSON.parse(raw);
	} catch {
		const first = raw.indexOf("{");
		const last = raw.lastIndexOf("}");
		if (first >= 0 && last > first) {
			try { obj = JSON.parse(raw.slice(first, last + 1)); } catch {}
		}
	}
	if (!obj || typeof obj !== "object") return { text: raw, isError: false, error: "", usage: null };

	const isError = String(obj.status || "").toUpperCase() === "ERROR";
	const text = typeof obj.response === "string" ? obj.response : (typeof obj.text === "string" ? obj.text : "");
	let usage = null;
	const u = obj.usage;
	if (u && typeof u === "object") {
		const inp = numOrZero(u.input_tokens);
		const out = numOrZero(u.output_tokens);
		if (inp > 0 || out > 0) {
			usage = normalizeInclusiveUsage({
				inputTokens: inp,
				cachedInputTokens: u.cache_read_tokens ?? u.cached_input_tokens,
				outputTokens: out,
				reasoningTokens: u.thinking_tokens ?? u.reasoning_output_tokens,
			});
		}
	}
	return { text, isError, error: String(obj.error || ""), usage };
}

function parseGeminiCliJson(stdout) {
	const raw = String(stdout || "").trim();
	if (!raw) return { text: "", usage: null };
	let obj = null;
	try {
		obj = JSON.parse(raw);
	} catch {
		const first = raw.indexOf("{");
		const last = raw.lastIndexOf("}");
		if (first >= 0 && last > first) {
			try { obj = JSON.parse(raw.slice(first, last + 1)); } catch {}
		}
	}
	if (!obj || typeof obj !== "object") return { text: raw, usage: null };

	const text = typeof obj.response === "string" ? obj.response : (typeof obj.text === "string" ? obj.text : raw);
	let usage = null;
	const models = obj.stats?.models;
	if (models && typeof models === "object") {
		let inp = 0, cached = 0, out = 0, thoughts = 0;
		for (const m of Object.values(models)) {
			const t = m?.tokens;
			if (!t) continue;
			inp += numOrZero(t.prompt ?? t.input);
			cached += numOrZero(t.cached);
			out += numOrZero(t.candidates ?? t.output);
			thoughts += numOrZero(t.thoughts);
		}
		if (inp > 0 || out > 0) {
			usage = normalizeInclusiveUsage({
				inputTokens: inp,
				cachedInputTokens: cached,
				outputTokens: out + thoughts,
				reasoningTokens: thoughts,
			});
		}
	}
	return { text, usage };
}

function extractHttpUsage(protocol, json) {
	if (!json || typeof json !== "object") return null;

	if (protocol === "anthropic_messages") {
		return normalizeAnthropicUsage(json.usage);
	}

	if (protocol === "gemini_native") {
		const u = json.usageMetadata;
		if (!u || typeof u !== "object") return null;
		const thoughts = numOrZero(u.thoughtsTokenCount);
		const out = numOrZero(u.candidatesTokenCount) + thoughts;
		const inp = numOrZero(u.promptTokenCount);
		if (inp === 0 && out === 0) return null;
		return normalizeInclusiveUsage({
			inputTokens: inp,
			cachedInputTokens: u.cachedContentTokenCount,
			outputTokens: out,
			reasoningTokens: thoughts,
		});
	}

	if (protocol === "responses_api") {
		const u = json.usage;
		if (!u || typeof u !== "object") return null;
		const inp = numOrZero(u.input_tokens);
		const out = numOrZero(u.output_tokens);
		if (inp === 0 && out === 0) return null;
		return normalizeInclusiveUsage({
			inputTokens: inp,
			cachedInputTokens: u.input_tokens_details?.cached_tokens,
			outputTokens: out,
			reasoningTokens: u.output_tokens_details?.reasoning_tokens,
		});
	}

	// openai_chat_compat
	const u = json.usage;
	if (!u || typeof u !== "object") return null;
	const inp = numOrZero(u.prompt_tokens ?? u.input_tokens);
	const out = numOrZero(u.completion_tokens ?? u.output_tokens);
	if (inp === 0 && out === 0) return null;
	return normalizeInclusiveUsage({
		inputTokens: inp,
		cachedInputTokens: u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens,
		outputTokens: out,
		reasoningTokens: u.completion_tokens_details?.reasoning_tokens,
	});
}

// Conservative fallback estimate used ONLY when a provider omits `usage` entirely.
// Marked `exact: false` so the UI always labels it transparently as "(est.)".
function estimateFallbackUsage(systemPrompt, userPrompt, imageCount, responseText) {
	const textIn = Math.ceil((String(systemPrompt || "").length + String(userPrompt || "").length) / 4);
	const imgIn = imageCount * 750;
	const inp = textIn + imgIn;
	const out = Math.ceil(String(responseText || "").length / 4);
	return {
		inputTokens: inp,
		cachedInputTokens: 0,
		uncachedInputTokens: inp,
		outputTokens: out,
		reasoningTokens: 0,
		totalTokens: inp + out,
		costUsd: null,
		exact: false,
	};
}

// Pre-run token estimator for popover hover previews (Page / Custom Range / Whole PDF / Regenerate).
// Runs the 0-token local lexicon check and approximates inline cross-page dedup + 1024px sheet packing.
function estimateBatchTokenUsage(items, options = {}) {
	const list = Array.isArray(items) ? items : [];
	const cfg = options.cfg || {};
	const force = !!options.force;
	const skipLocalLexicon = !!options.skipLocalLexicon;
	const cachedRecords = (!force && options.cachedRecords && typeof options.cachedRecords === "object")
		? options.cachedRecords
		: {};
	const trySpeak = typeof options.trySpeakSimpleFormula === "function" ? options.trySpeakSimpleFormula : null;
	const buildSys = typeof options.buildSystemPrompt === "function" ? options.buildSystemPrompt : null;

	const pending = [];
	let alreadyCached = 0;
	const cachedInlineRaw = new Set();
	for (const f of list) {
		if (!f) continue;
		if (!force && Object.prototype.hasOwnProperty.call(cachedRecords, f.key)) {
			alreadyCached++;
			if (f.kind === "inline" && f.rawText) cachedInlineRaw.add(String(f.rawText).trim());
		} else {
			pending.push(f);
		}
	}

	if (!pending.length) {
		return {
			totalItems: list.length,
			alreadyCached,
			pendingCount: 0,
			localCount: 0,
			aiCount: 0,
			uniqueAiCount: 0,
			dedupEst: 0,
			sheets: 0,
			calls: 0,
			inputTokens: 0,
			outputTokens: 0,
			totalTokens: 0,
		};
	}

	let localCount = 0;
	const aiCandidates = [];
	for (const f of pending) {
		if (!skipLocalLexicon && trySpeak && trySpeak(f, cfg)) {
			localCount++;
		} else {
			aiCandidates.push(f);
		}
	}

	if (!aiCandidates.length) {
		return {
			totalItems: list.length,
			alreadyCached,
			pendingCount: pending.length,
			localCount,
			aiCount: 0,
			uniqueAiCount: 0,
			dedupEst: 0,
			sheets: 0,
			calls: 0,
			inputTokens: 0,
			outputTokens: 0,
			totalTokens: 0,
		};
	}

	let inlineUnique = 0;
	let displayCount = 0;
	let tableCount = 0;
	let imageCount = 0;
	let dedupEst = 0;
	const seenInlineRaw = new Set(force ? [] : cachedInlineRaw);
	for (const f of aiCandidates) {
		if (f.kind === "table") {
			tableCount++;
		} else if (f.kind === "image") {
			imageCount++;
		} else if (f.kind === "display") {
			displayCount++;
		} else {
			const raw = String(f.rawText || "").trim();
			if (raw && raw.length <= 40 && seenInlineRaw.has(raw)) {
				dedupEst++;
			} else {
				if (raw && raw.length <= 40) seenInlineRaw.add(raw);
				inlineUnique++;
			}
		}
	}

	const uniqueAiCount = inlineUnique + displayCount + tableCount + imageCount;
	if (!uniqueAiCount) {
		return {
			totalItems: list.length,
			alreadyCached,
			pendingCount: pending.length,
			localCount,
			aiCount: aiCandidates.length,
			uniqueAiCount: 0,
			dedupEst,
			sheets: 0,
			calls: 0,
			inputTokens: 0,
			outputTokens: 0,
			totalTokens: 0,
		};
	}

	const batchSize = Math.max(4, Math.min(48, Number(cfg.batchSize) || 28));
	const effectiveSlots = inlineUnique + displayCount * 2.5 + tableCount * 6 + imageCount * 12;
	const sheets = Math.max(1, Math.ceil(Math.max(effectiveSlots, uniqueAiCount) / batchSize));
	const sheetsPerCall = isCliProtocol(cfg.protocol) ? 3 : 1;
	const calls = Math.max(1, Math.ceil(sheets / sheetsPerCall));

	const hasTables = tableCount > 0;
	const hasImages = imageCount > 0;
	const sysLen = buildSys ? buildSys(cfg, { hasTables, hasImages }).length : (850 + (hasTables ? 450 : 0) + (hasImages ? 480 : 0));
	const sysTokens = Math.ceil(sysLen / 4);
	const userTokens = Math.ceil(uniqueAiCount * 16 + calls * 18);
	const imgTokens = sheets * 750;
	const inputTokens = calls * sysTokens + userTokens + imgTokens;
	const outputTokens = inlineUnique * 14 + displayCount * 42 + tableCount * 95 + imageCount * 105;
	const totalTokens = inputTokens + outputTokens;

	return {
		totalItems: list.length,
		alreadyCached,
		pendingCount: pending.length,
		localCount,
		aiCount: aiCandidates.length,
		uniqueAiCount,
		dedupEst,
		sheets,
		calls,
		inputTokens,
		outputTokens,
		totalTokens,
	};
}

function formatPreRunEstimate(est, formatTok = null) {
	if (!est) return "";
	const fmt = typeof formatTok === "function"
		? formatTok
		: (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(Math.round(n)));
	if (est.totalItems === 0) return "No formulas or tables in selection";
	if (est.pendingCount === 0) return `Already cached (${est.totalItems} item${est.totalItems === 1 ? "" : "s"}) · 0 tok`;
	if (est.calls === 0) {
		const parts = [];
		if (est.localCount) parts.push(`${est.localCount} local`);
		if (est.dedupEst) parts.push(`${est.dedupEst} reused`);
		return `Est. 0 tok · ${parts.join(", ") || "free"}`;
	}
	const detail = [`${est.uniqueAiCount} AI`];
	if (est.dedupEst > 0) detail.push(`${est.dedupEst} dedup`);
	if (est.localCount > 0) detail.push(`${est.localCount} local`);
	const callWord = est.calls === 1 ? "call" : "calls";
	return `Est. ~${fmt(est.totalTokens)} tok · ${est.calls} ${callWord} (${detail.join(", ")})`;
}

function collectImageUrls(params) {
	if (Array.isArray(params.imageDataUrls) && params.imageDataUrls.length) {
		return params.imageDataUrls.filter(Boolean);
	}
	return params.imageDataUrl ? [params.imageDataUrl] : [];
}

async function callCliVisionModel(params) {
	const runner = params.cliRunner;
	if (!runner || typeof runner.run !== "function") {
		throw new Error("CLI subprocess runner is not available in this environment.");
	}

	const protocol = params.protocol;
	const model = String(params.model || "").trim();
	const binaryOverride = String(params.cliPath || "").trim();
	const systemPrompt = String(params.systemPrompt || "").trim();
	const userPrompt = String(params.userPrompt || "").trim();
	const parsedImgs = collectImageUrls(params).map(parseDataUrl).filter(Boolean);
	const timeoutMs = Number(params.timeoutMs) || 120000;
	const signal = params.signal || null;

	if (protocol === "claude_cli") {
		const content = [];
		for (const parsedImg of parsedImgs) {
			content.push({
				type: "image",
				source: {
					type: "base64",
					media_type: parsedImg.mimeType,
					data: parsedImg.data,
				},
			});
		}
		content.push({ type: "text", text: userPrompt });
		const stdin = JSON.stringify({
			type: "user",
			message: { role: "user", content },
		}) + "\n";

		const args = [
			"-p",
			"--input-format", "stream-json",
			"--output-format", "stream-json",
			"--verbose",
			"--no-session-persistence",
			"--tools", "",
			"--strict-mcp-config",
			"--setting-sources", "",
			"--disable-slash-commands",
			"--no-chrome",
			"--effort", "low",
		];
		if (model) args.push("--model", model);
		if (systemPrompt) args.push("--system-prompt", systemPrompt);

		const res = await runner.run({
			binaryName: "claude",
			binaryOverride,
			args,
			stdin,
			timeoutMs,
			signal,
		});
		const parsed = parseClaudeStreamJson(res.stdout);
		if (parsed.isError || res.exitCode !== 0) {
			throw new Error(parsed.text || res.stderr?.trim() || `claude exited with code ${res.exitCode}`);
		}
		const usage = parsed.usage || estimateFallbackUsage(systemPrompt, userPrompt, parsedImgs.length, parsed.text);
		return { text: parsed.text, usage, raw: res };
	}

	if (protocol === "codex_cli") {
		const imgPaths = [];
		const outFile = await runner.createTempPath("codex-out", ".txt");
		const workdir = runner.dirname(outFile);
		try {
			const args = ["exec"];
			for (let idx = 0; idx < parsedImgs.length; idx++) {
				const parsedImg = parsedImgs[idx];
				const ext = parsedImg.mimeType.includes("jpeg") ? ".jpg" : ".png";
				const p = await runner.writeTempBinary(`codex-img-${idx + 1}`, ext, base64ToUint8Array(parsedImg.data));
				imgPaths.push(p);
				args.push("-i", p);
			}
			if (model) args.push("-m", model);
			// Skip user config/plugins/rules so Codex doesn't inject ~10k+ tokens of
			// unrelated MCP tools & skills into every formula batch. Auth still uses CODEX_HOME.
			args.push(
				"--ignore-user-config",
				"--ignore-rules",
				"-c", 'model_reasoning_effort="low"',
				"-c", "features.plugins=false",
				"-c", "features.remote_plugin=false",
				"-c", "features.apps=false",
				"--skip-git-repo-check",
				"--ephemeral",
				"-s", "read-only",
				"--json",
				"-C", workdir,
				"-o", outFile,
				"-"
			);

			const combinedPrompt = systemPrompt ? `${systemPrompt}\n\n${userPrompt}` : userPrompt;
			const extraEnv = params.codexHome ? { CODEX_HOME: params.codexHome } : undefined;
			const res = await runner.run({
				binaryName: "codex",
				binaryOverride,
				args,
				stdin: combinedPrompt,
				workdir,
				extraEnv,
				timeoutMs,
				signal,
			});

			const parsed = parseCodexJsonl(res.stdout);
			let outText = "";
			try {
				outText = (await runner.readTempText(outFile)) || "";
			} catch {}

			const finalText = outText.trim() || parsed.text.trim();
			if (parsed.error || (res.exitCode !== 0 && !finalText)) {
				throw new Error(parsed.error || res.stderr?.trim() || res.stdout?.trim() || `codex exited with code ${res.exitCode}`);
			}
			const usage = parsed.usage || estimateFallbackUsage(systemPrompt, userPrompt, parsedImgs.length, finalText);
			return { text: finalText, usage, raw: res };
		} finally {
			for (const p of imgPaths) await runner.removeTempFile(p);
			await runner.removeTempFile(outFile);
		}
	}

	if (protocol === "agy_cli") {
		const imgPaths = [];
		try {
			let fullPrompt = systemPrompt ? `${systemPrompt}\n\n${userPrompt}` : userPrompt;
			const args = [
				"--output-format", "json",
				"--disable-slash-commands",
			];
			// agy models like `gemini-helium-medium` or `gemini-4-neon-high` already
			// encode reasoning effort in the model ID and error if `--effort low` is
			// also passed; only add `--effort low` when no tier is baked into `model`.
			const hasExplicitEffortOrFixedTier = !!model && (
				/(?:^|[-_])(?:none|low|medium|high|xhigh|max)$/i.test(model)
				|| /orchestrator/i.test(model)
			);
			if (!hasExplicitEffortOrFixedTier) {
				args.push("--effort", "low");
			}
			let workdir;
			if (parsedImgs.length) {
				const refs = [];
				for (let idx = 0; idx < parsedImgs.length; idx++) {
					const parsedImg = parsedImgs[idx];
					const ext = parsedImg.mimeType.includes("jpeg") ? ".jpg" : ".png";
					const p = await runner.writeTempBinary(`agy-img-${idx + 1}`, ext, base64ToUint8Array(parsedImg.data));
					imgPaths.push(p);
					refs.push(`@${p}`);
				}
				workdir = runner.dirname(imgPaths[0]);
				args.push("--add-dir", workdir);
				fullPrompt = `${refs.join(" ")}\n\n${fullPrompt}`;
			}
			if (model) args.push("--model", model);
			args.push("-p", fullPrompt);

			const res = await runner.run({
				binaryName: "agy",
				binaryOverride,
				args,
				workdir,
				timeoutMs,
				signal,
			});
			const parsed = parseAgyCliJson(res.stdout);
			if (parsed.isError || (res.exitCode !== 0 && !parsed.text.trim())) {
				throw new Error(parsed.error || res.stderr?.trim() || res.stdout?.trim() || `agy exited with code ${res.exitCode}`);
			}
			const usage = parsed.usage || estimateFallbackUsage(systemPrompt, userPrompt, parsedImgs.length, parsed.text);
			return { text: parsed.text, usage, raw: res };
		} finally {
			for (const p of imgPaths) await runner.removeTempFile(p);
		}
	}

	if (protocol === "gemini_cli") {
		const imgPaths = [];
		try {
			let fullPrompt = systemPrompt ? `${systemPrompt}\n\n${userPrompt}` : userPrompt;
			const args = [];
			if (parsedImgs.length) {
				const refs = [];
				for (let idx = 0; idx < parsedImgs.length; idx++) {
					const parsedImg = parsedImgs[idx];
					const ext = parsedImg.mimeType.includes("jpeg") ? ".jpg" : ".png";
					const p = await runner.writeTempBinary(`gemini-img-${idx + 1}`, ext, base64ToUint8Array(parsedImg.data));
					imgPaths.push(p);
					refs.push(`@${runner.basename(p)}`);
				}
				args.push("--include-directories", runner.dirname(imgPaths[0]));
				fullPrompt = `${refs.join(" ")}\n\n${fullPrompt}`;
			}
			if (model) args.push("-m", model);
			args.push("-o", "json", "-p", fullPrompt);

			const res = await runner.run({
				binaryName: "gemini",
				binaryOverride,
				args,
				workdir: imgPaths.length ? runner.dirname(imgPaths[0]) : undefined,
				timeoutMs,
				signal,
			});
			if (res.exitCode !== 0) {
				throw new Error(res.stderr?.trim() || res.stdout?.trim() || `gemini exited with code ${res.exitCode}`);
			}
			const parsed = parseGeminiCliJson(res.stdout);
			const usage = parsed.usage || estimateFallbackUsage(systemPrompt, userPrompt, parsedImgs.length, parsed.text);
			return { text: parsed.text, usage, raw: res };
		} finally {
			for (const p of imgPaths) await runner.removeTempFile(p);
		}
	}

	throw new Error(`Unsupported CLI protocol: ${protocol}`);
}

// --- HTTP Endpoint resolution (matching llm-for-zotero) --------------------

function resolveChatEndpoint(apiBase, protocol, model) {
	const base = normalizeApiBase(apiBase);
	if (!base) throw new Error("API Base URL is empty");

	if (protocol === "gemini_native") {
		let root = base
			.replace(/\/v\d+(?:beta)?\/openai(?:\/(?:chat\/completions|responses|files))?$/i, "/v1beta")
			.replace(/\/models\/[^/]+:(?:generateContent|streamGenerateContent)(?:\?.*)?$/i, "");
		if (!/\/v\d+(?:beta)?\b/i.test(root)) root = `${root}/v1beta`;
		return `${root}/models/${encodeURIComponent(String(model || "").trim())}:generateContent`;
	}

	if (protocol === "anthropic_messages") {
		if (/\/messages$/i.test(base)) return base;
		if (/\/v\d+$/i.test(base)) return `${base}/messages`;
		return `${base}/v1/messages`;
	}

	if (protocol === "responses_api") {
		if (/\/responses$/i.test(base)) return base;
		if (/\/chat\/completions$/i.test(base)) return base.replace(/\/chat\/completions$/i, "/responses");
		return `${base}/responses`;
	}

	// openai_chat_compat
	if (/\/chat\/completions$/i.test(base)) return base;
	if (/\/responses$/i.test(base)) return base.replace(/\/responses$/i, "/chat/completions");
	return `${base}/chat/completions`;
}

function resolveModelsEndpoint(apiBase, protocol) {
	const base = normalizeApiBase(apiBase);
	if (!base) throw new Error("API Base URL is empty");

	if (protocol === "gemini_native") {
		let root = base
			.replace(/\/v\d+(?:beta)?\/openai(?:\/.*)?$/i, "/v1beta")
			.replace(/\/models(?:\/.*)?$/i, "");
		if (!/\/v\d+(?:beta)?\b/i.test(root)) root = `${root}/v1beta`;
		return `${root}/models`;
	}
	if (protocol === "anthropic_messages") {
		const root = base.replace(/\/messages$/i, "");
		return /\/v\d+$/i.test(root) ? `${root}/models` : `${root}/v1/models`;
	}
	const root = base.replace(/\/(?:chat\/completions|responses|models)$/i, "");
	return `${root}/models`;
}

function buildAuthHeaders(protocol, apiKey) {
	const headers = {
		"Content-Type": "application/json",
		Accept: "application/json",
	};
	const key = String(apiKey || "").trim();
	if (!key) return headers;

	if (protocol === "gemini_native") {
		headers["x-goog-api-key"] = key;
	} else if (protocol === "anthropic_messages") {
		headers["x-api-key"] = key;
		headers["anthropic-version"] = "2023-06-01";
	} else {
		headers.Authorization = `Bearer ${key}`;
	}
	return headers;
}

// --- HTTP Request payload builders -----------------------------------------

function buildVisionRequest(params) {
	const { protocol, apiBase, apiKey, model, systemPrompt, userPrompt, maxTokens = 4096, temperature = 0.1 } = params;
	const cleanModel = String(model || "").trim();
	if (!cleanModel) throw new Error("Model name is required");

	const url = resolveChatEndpoint(apiBase, protocol, cleanModel);
	const headers = buildAuthHeaders(protocol, apiKey);
	const imageUrls = collectImageUrls(params);
	const parsedImgs = imageUrls.map(parseDataUrl).filter(Boolean);

	let body;
	if (protocol === "anthropic_messages") {
		const userContent = [];
		for (const parsedImg of parsedImgs) {
			userContent.push({
				type: "image",
				source: {
					type: "base64",
					media_type: parsedImg.mimeType,
					data: parsedImg.data,
				},
			});
		}
		userContent.push({ type: "text", text: userPrompt });
		body = {
			model: cleanModel,
			max_tokens: maxTokens,
			temperature,
			...(systemPrompt ? {
				system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
			} : {}),
			messages: [{ role: "user", content: userContent }],
		};
	} else if (protocol === "gemini_native") {
		const parts = [];
		for (const parsedImg of parsedImgs) {
			parts.push({
				inline_data: {
					mime_type: parsedImg.mimeType,
					data: parsedImg.data,
				},
			});
		}
		parts.push({ text: userPrompt });
		const genConfig = {
			temperature,
			maxOutputTokens: maxTokens,
			responseMimeType: "application/json",
		};
		// Cap hidden thinking tokens on Gemini 2.5 models (saves 500–2000 output tokens/batch & halves latency)
		if (/gemini-2\.5-flash/i.test(cleanModel)) {
			genConfig.thinkingConfig = { thinkingBudget: 0 };
		} else if (/gemini-2\.5-pro/i.test(cleanModel)) {
			genConfig.thinkingConfig = { thinkingBudget: 128 };
		}
		body = {
			...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
			contents: [{ role: "user", parts }],
			generationConfig: genConfig,
		};
	} else if (protocol === "responses_api") {
		const userContent = [{ type: "input_text", text: userPrompt }];
		for (const imgUrl of imageUrls) {
			userContent.push({ type: "input_image", image_url: imgUrl, detail: "auto" });
		}
		const input = [];
		if (systemPrompt) {
			input.push({ type: "message", role: "system", content: [{ type: "input_text", text: systemPrompt }] });
		}
		input.push({ type: "message", role: "user", content: userContent });
		body = {
			model: cleanModel,
			input,
			max_output_tokens: maxTokens,
			...(/^(?:gpt-5|o[134])/i.test(cleanModel) ? { reasoning: { effort: "low" } } : {}),
		};
	} else {
		// openai_chat_compat
		const userContent = [{ type: "text", text: userPrompt }];
		for (const imgUrl of imageUrls) {
			userContent.push({ type: "image_url", image_url: { url: imgUrl, detail: "auto" } });
		}
		const messages = [];
		if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
		messages.push({ role: "user", content: userContent });
		body = {
			model: cleanModel,
			messages,
			max_tokens: maxTokens,
			temperature,
		};
	}

	return { url, headers, body };
}

// --- HTTP Response extractors ----------------------------------------------

function extractResponseText(protocol, json) {
	if (!json || typeof json !== "object") return "";

	if (protocol === "anthropic_messages") {
		if (!Array.isArray(json.content)) return "";
		return json.content
			.filter((b) => b && b.type === "text" && typeof b.text === "string")
			.map((b) => b.text)
			.join("");
	}

	if (protocol === "gemini_native") {
		const parts = json.candidates?.[0]?.content?.parts;
		if (!Array.isArray(parts)) return "";
		return parts
			.filter((p) => p && p.thought !== true && typeof p.text === "string")
			.map((p) => p.text)
			.join("");
	}

	if (protocol === "responses_api") {
		if (typeof json.output_text === "string" && json.output_text) return json.output_text;
		if (Array.isArray(json.output)) {
			const chunks = [];
			for (const item of json.output) {
				if (!item || !Array.isArray(item.content)) continue;
				for (const part of item.content) {
					if (typeof part?.text === "string") chunks.push(part.text);
				}
			}
			return chunks.join("");
		}
		return "";
	}

	// openai_chat_compat
	const msg = json.choices?.[0]?.message?.content;
	if (typeof msg === "string") return msg;
	if (Array.isArray(msg)) {
		return msg.map((p) => (typeof p === "string" ? p : (p?.text || ""))).join("");
	}
	return "";
}

function extractErrorMessage(status, text) {
	try {
		const parsed = JSON.parse(text);
		const msg = parsed?.error?.message || parsed?.message || parsed?.error || "";
		if (typeof msg === "string" && msg.trim()) return `HTTP ${status}: ${msg.trim()}`;
	} catch {}
	const snippet = String(text || "").replace(/\s+/g, " ").trim().slice(0, 220);
	return snippet ? `HTTP ${status}: ${snippet}` : `HTTP ${status}`;
}

// --- Unified execution (CLI or HTTP) with retry & abort --------------------

const RETRIABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

function delayMs(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			const err = new Error("Aborted");
			err.name = "AbortError";
			reject(err);
			return;
		}
		const timer = setTimeout(() => {
			if (signal) signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		function onAbort() {
			clearTimeout(timer);
			const err = new Error("Aborted");
			err.name = "AbortError";
			reject(err);
		}
		if (signal) signal.addEventListener("abort", onAbort, { once: true });
	});
}

async function callVisionModel(params) {
	if (isCliProtocol(params.protocol)) {
		return callCliVisionModel(params);
	}

	const fetchFn = params.fetchFn || (typeof fetch === "function" ? fetch : null);
	if (!fetchFn) throw new Error("fetch is not available in this environment");

	const { url, headers, body } = buildVisionRequest(params);
	const maxRetries = Number.isInteger(params.maxRetries) ? params.maxRetries : 2;
	const timeoutMs = Number(params.timeoutMs) || 90000;
	const externalSignal = params.signal || null;

	let lastErr = null;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		if (externalSignal?.aborted) {
			const err = new Error("Request cancelled");
			err.name = "AbortError";
			throw err;
		}

		const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
		let timedOut = false;
		const timer = controller
			? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs)
			: null;
		const onExternalAbort = () => controller?.abort();
		if (externalSignal && controller) {
			externalSignal.addEventListener("abort", onExternalAbort, { once: true });
		}

		try {
			const resp = await fetchFn(url, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				...(controller ? { signal: controller.signal } : {}),
			});
			const respText = await resp.text();
			if (!resp.ok) {
				const err = new Error(extractErrorMessage(resp.status, respText));
				err.status = resp.status;
				if (RETRIABLE_STATUSES.has(resp.status) && attempt < maxRetries) {
					lastErr = err;
					await delayMs(1000 * Math.pow(2, attempt), externalSignal);
					continue;
				}
				throw err;
			}
			const json = JSON.parse(respText);
			const text = extractResponseText(params.protocol, json);
			const imgCount = collectImageUrls(params).length;
			const usage = extractHttpUsage(params.protocol, json)
				|| estimateFallbackUsage(params.systemPrompt, params.userPrompt, imgCount, text);
			return { text, usage, raw: json };
		} catch (err) {
			if (externalSignal?.aborted) {
				const abortErr = new Error("Request cancelled");
				abortErr.name = "AbortError";
				throw abortErr;
			}
			if (timedOut) {
				lastErr = new Error(`AI request timed out after ${Math.round(timeoutMs / 1000)}s`);
			} else {
				lastErr = err;
			}
			if (attempt < maxRetries && (!err.status || RETRIABLE_STATUSES.has(err.status))) {
				await delayMs(1000 * Math.pow(2, attempt), externalSignal);
				continue;
			}
			throw lastErr;
		} finally {
			if (timer) clearTimeout(timer);
			if (externalSignal && controller) {
				externalSignal.removeEventListener("abort", onExternalAbort);
			}
		}
	}
	throw lastErr || new Error("AI request failed");
}

async function fetchModelList({ protocol, apiBase, apiKey, cliPath, codexHome, cliRunner, fetchFn, timeoutMs = 15000 }) {
	if (protocol === "codex_cli") {
		if (cliRunner && typeof cliRunner.readCodexModelsCache === "function") {
			const raw = await cliRunner.readCodexModelsCache(codexHome);
			if (raw) return parseCodexModelsCache(raw);
		}
		return [];
	}
	if (protocol === "agy_cli") {
		if (!cliRunner || typeof cliRunner.run !== "function") {
			throw new Error("CLI runner unavailable.");
		}
		const res = await cliRunner.run({
			binaryName: "agy",
			binaryOverride: String(cliPath || "").trim(),
			args: ["models"],
			timeoutMs,
		});
		const parsed = parseAgyModelsOutput(res.stdout);
		if (!parsed.length && res.exitCode !== 0) {
			throw new Error(res.stderr?.trim() || res.stdout?.trim() || `agy models exited with code ${res.exitCode}`);
		}
		return parsed;
	}
	if (isCliProtocol(protocol)) return [];
	const fn = fetchFn || (typeof fetch === "function" ? fetch : null);
	if (!fn) throw new Error("fetch is not available");
	const url = resolveModelsEndpoint(apiBase, protocol);
	const headers = buildAuthHeaders(protocol, apiKey);
	delete headers["Content-Type"];

	const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
	const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
	try {
		const resp = await fn(url, {
			method: "GET",
			headers,
			...(controller ? { signal: controller.signal } : {}),
		});
		const text = await resp.text();
		if (!resp.ok) throw new Error(extractErrorMessage(resp.status, text));
		const json = JSON.parse(text);
		const rawList = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
		const ids = rawList
			.map((m) => {
				const id = typeof m === "string" ? m : (m?.id || m?.name || "");
				return String(id).replace(/^models\//, "").trim();
			})
			.filter(Boolean);
		return [...new Set(ids)].sort();
	} finally {
		if (timer) clearTimeout(timer);
	}
}

// --- Auto-pull setup from llm-for-zotero (both keyless CLI & HTTP API) -----

function inferPresetFromBase(apiBase, protocol) {
	if (isCliProtocol(protocol)) return protocol;
	const lower = String(apiBase || "").toLowerCase();
	if (lower.includes("api.openai.com")) return "openai";
	if (lower.includes("api.anthropic.com")) return "anthropic";
	if (lower.includes("generativelanguage.googleapis.com")) return "gemini";
	if (lower.includes("openrouter.ai")) return "openrouter";
	if (lower.includes("11434") || lower.includes("localhost") || lower.includes("127.0.0.1")) return "ollama";
	if (protocol === "anthropic_messages") return "anthropic";
	if (protocol === "gemini_native") return "gemini";
	return "custom";
}

function normalizeProtocol(raw, apiBase) {
	if (isCliProtocol(raw) || raw === "openai_chat_compat" || raw === "responses_api" || raw === "anthropic_messages" || raw === "gemini_native") {
		return raw;
	}
	const lower = String(apiBase || "").toLowerCase();
	if (lower.includes("generativelanguage.googleapis.com")) return "gemini_native";
	if (lower.includes("anthropic.com")) return "anthropic_messages";
	if (lower.includes("/responses")) return "responses_api";
	return "openai_chat_compat";
}

const UNSUPPORTED_LLM_AUTH_MODES = new Set([
	"webchat",
	"codex_auth",
	"codex_app_server",
	"copilot_auth",
]);

function isLocalApiBase(apiBase) {
	const lower = String(apiBase || "").toLowerCase();
	return lower.includes("127.0.0.1") || lower.includes("localhost") || lower.includes("0.0.0.0");
}

function hostLabelFromBase(apiBase, fallback) {
	try {
		return new URL(apiBase).host || fallback;
	} catch {
		return fallback;
	}
}

// Read ALL usable setups from llm-for-zotero:
//   1. Keyless Codex CLI (if enableCodexAppServerMode or conversationSystem === 'codex')
//   2. Keyless Claude Code CLI (if enableClaudeCodeMode or conversationSystem === 'claude_code')
//   3. HTTP API-key / local models from modelProviderGroups (and legacy fallbacks)
function readLlmForZoteroConfigs(getPref) {
	const results = [];
	const convSystem = String(getPref("extensions.zotero.llmforzotero.conversationSystem") || "upstream").trim();
	const addedRuntimes = String(getPref("extensions.zotero.llmforzotero.addedRuntimeSystems") || "");

	// 1. Keyless Codex CLI runtime
	const codexEnabled = getPref("extensions.zotero.llmforzotero.enableCodexAppServerMode") === true
		|| convSystem === "codex"
		|| addedRuntimes.split(",").includes("codex");
	if (codexEnabled) {
		const model = String(
			getPref("extensions.zotero.llmforzotero.codexAppServerModel") ||
			getPref("extensions.zotero.llmforzotero.codexAppServerCatalogDefaultModel") || ""
		).trim();
		const cliPath = String(getPref("extensions.zotero.llmforzotero.codexAppServerPath") || "").trim();
		const codexHome = String(getPref("extensions.zotero.llmforzotero.codexHome") || "").trim();
		results.push({
			entryId: "runtime:codex",
			isActiveRuntime: convSystem === "codex",
			isLastUsed: convSystem === "codex",
			label: `Codex CLI (no API key)${model ? ` — ${model}` : ""}`,
			preset: "codex_cli",
			protocol: "codex_cli",
			apiBase: "",
			apiKey: "",
			model,
			cliPath,
			codexHome,
		});
	}

	// 2. Keyless Claude Code CLI runtime
	const claudeEnabled = getPref("extensions.zotero.llmforzotero.enableClaudeCodeMode") === true
		|| convSystem === "claude_code"
		|| addedRuntimes.split(",").includes("claude_code");
	if (claudeEnabled) {
		const model = String(getPref("extensions.zotero.llmforzotero.claudeCodeModel") || "sonnet").trim();
		const cliPath = String(getPref("extensions.zotero.llmforzotero.claudeCodeCliPath") || "").trim();
		results.push({
			entryId: "runtime:claude_code",
			isActiveRuntime: convSystem === "claude_code",
			isLastUsed: convSystem === "claude_code",
			label: `Claude Code CLI (no API key) — ${model}`,
			preset: "claude_cli",
			protocol: "claude_cli",
			apiBase: "",
			apiKey: "",
			model,
			cliPath,
		});
	}

	// 3. Keyless Antigravity CLI (`agy`) runtime
	const agyEnabled = getPref("extensions.zotero.llmforzotero.enableAntigravityMode") === true
		|| convSystem === "antigravity"
		|| addedRuntimes.split(",").includes("antigravity");
	if (agyEnabled) {
		const model = String(
			getPref("extensions.zotero.llmforzotero.antigravityRuntimeModel") ||
			getPref("extensions.zotero.llmforzotero.antigravityReaderModelId") || ""
		).trim();
		const cliPath = String(getPref("extensions.zotero.llmforzotero.antigravityBinaryPath") || "").trim();
		results.push({
			entryId: "runtime:antigravity",
			isActiveRuntime: convSystem === "antigravity",
			isLastUsed: convSystem === "antigravity",
			label: `Antigravity CLI (agy, no API key)${model ? ` — ${model}` : ""}`,
			preset: "agy_cli",
			protocol: "agy_cli",
			apiBase: "",
			apiKey: "",
			model,
			cliPath,
		});
	}

	// 4. HTTP API-key / local models from modelProviderGroups
	const lastUsedId = String(getPref("extensions.zotero.llmforzotero.lastUsedModelEntryId") || "").trim();
	const httpStartCount = results.length;
	try {
		const rawGroups = getPref("extensions.zotero.llmforzotero.modelProviderGroups");
		if (rawGroups && typeof rawGroups === "string") {
			const parsed = JSON.parse(rawGroups);
			const groups = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.groups) ? parsed.groups : [];
			for (const g of groups) {
				if (!g || typeof g !== "object") continue;
				if (UNSUPPORTED_LLM_AUTH_MODES.has(g.authMode)) continue;
				const apiBase = normalizeApiBase(g.apiBase || g.baseUrl || "");
				const apiKey = String(g.apiKey || "").trim();
				if (!apiBase) continue;
				if (!apiKey && !isLocalApiBase(apiBase)) continue;

				const groupProtocol = normalizeProtocol(g.providerProtocol || g.protocol, apiBase);
				const groupPreset = inferPresetFromBase(apiBase, groupProtocol);
				const presetLabel = getPresetById(groupPreset).label;
				const baseLabel = g.label || g.name || (groupPreset === "custom" ? hostLabelFromBase(apiBase, "Custom") : presetLabel);
				const models = Array.isArray(g.models) ? g.models : [];

				if (models.length) {
					for (const m of models) {
						const modelId = typeof m === "string" ? m.trim() : String(m?.model || m?.id || "").trim();
						if (!modelId) continue;
						const entryId = typeof m === "object" && typeof m?.id === "string" ? m.id.trim() : `${g.id || apiBase}::${modelId}`;
						const protocol = normalizeProtocol(
							(typeof m === "object" && m?.providerProtocol) || g.providerProtocol || g.protocol,
							apiBase
						);
						const preset = inferPresetFromBase(apiBase, protocol);
						const matchesLast = !!(lastUsedId && entryId === lastUsedId);
						results.push({
							entryId,
							isActiveRuntime: convSystem === "upstream" && matchesLast,
							isLastUsed: matchesLast,
							label: `${baseLabel} — ${modelId}`,
							preset,
							protocol,
							apiBase,
							apiKey,
							model: modelId,
							cliPath: "",
						});
					}
				} else if (g.model && String(g.model).trim()) {
					const modelId = String(g.model).trim();
					const entryId = String(g.id || `${apiBase}::${modelId}`);
					const matchesLast = !!(lastUsedId && entryId === lastUsedId);
					results.push({
						entryId,
						isActiveRuntime: convSystem === "upstream" && matchesLast,
						isLastUsed: matchesLast,
						label: `${baseLabel} — ${modelId}`,
						preset: groupPreset,
						protocol: groupProtocol,
						apiBase,
						apiKey,
						model: modelId,
						cliPath: "",
					});
				}
			}
		}
	} catch {}

	// Legacy fallback prefs from older llm-for-zotero versions
	if (results.length === httpStartCount) {
		try {
			const apiBase = normalizeApiBase(
				getPref("extensions.zotero.llmforzotero.apiBasePrimary") ||
				getPref("extensions.zotero.llmforzotero.apiBase") || ""
			);
			const apiKey = String(
				getPref("extensions.zotero.llmforzotero.apiKeyPrimary") ||
				getPref("extensions.zotero.llmforzotero.apiKey") || ""
			).trim();
			const model = String(
				getPref("extensions.zotero.llmforzotero.modelPrimary") ||
				getPref("extensions.zotero.llmforzotero.model") || ""
			).trim();
			if (apiBase && model && (apiKey || isLocalApiBase(apiBase))) {
				const protocol = normalizeProtocol("", apiBase);
				const preset = inferPresetFromBase(apiBase, protocol);
				results.push({
					entryId: "legacy-primary",
					isActiveRuntime: convSystem === "upstream",
					isLastUsed: convSystem === "upstream",
					label: `LLM for Zotero — ${model}`,
					preset,
					protocol,
					apiBase,
					apiKey,
					model,
					cliPath: "",
				});
			}
		} catch {}
	}

	return results;
}

// Pick the active setup from llm-for-zotero (matching conversationSystem first,
// then lastUsedModelEntryId, then first available entry).
function pickLlmForZoteroConfig(getPref, preferredEntryId = "") {
	const list = readLlmForZoteroConfigs(getPref);
	if (!list.length) return null;
	if (preferredEntryId) {
		const exact = list.find((c) => c.entryId === preferredEntryId);
		if (exact) return exact;
	}
	return list.find((c) => c.isActiveRuntime) || list.find((c) => c.isLastUsed) || list[0];
}

if (typeof module !== "undefined" && module.exports) {
	module.exports = {
		CLI_PROTOCOLS,
		isCliProtocol,
		PROVIDER_PRESETS,
		PROTOCOL_LABELS,
		RECOMMENDED_MODELS,
		getRecommendedModels,
		parseCodexModelsCache,
		parseAgyModelsOutput,
		buildModelChoices,
		getPresetById,
		normalizeApiBase,
		parseDataUrl,
		base64ToUint8Array,
		parseCodexJsonl,
		parseClaudeStreamJson,
		parseAgyCliJson,
		parseGeminiCliJson,
		extractHttpUsage,
		estimateFallbackUsage,
		estimateBatchTokenUsage,
		formatPreRunEstimate,
		emptyUsage,
		resolveChatEndpoint,
		resolveModelsEndpoint,
		buildAuthHeaders,
		buildVisionRequest,
		extractResponseText,
		callVisionModel,
		fetchModelList,
		readLlmForZoteroConfigs,
		pickLlmForZoteroConfig,
	};
}
