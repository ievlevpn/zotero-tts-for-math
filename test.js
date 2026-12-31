#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const styles = require("./styles.js");
const lexicon = require("./lexicon.js");
const formulas = require("./formulas.js");
const sprites = require("./sprites.js");
const providers = require("./providers.js");
const cache = require("./cache.js");

let passed = 0;
let failed = 0;
const queue = [];

function test(name, fn) {
	queue.push({ name, fn });
}

// Helper to synthesize a valid Zotero textMap for a horizontal string starting at (x0, y0)
function makeTextMapForString(text, pageIndex = 0, x0 = 72, y0 = 700, charW = 6, height = 10) {
	const entries = [];
	let x = x0;
	for (const ch of text) {
		if (/\s/.test(ch)) {
			x += 3;
			continue;
		}
		entries.push({ rect: [x, y0, x + charW, y0 + height], pageIndex, vertical: false, axisDir: 0 });
		x += charW;
	}
	return formulas.encodeRunData(entries);
}

function makeTextNode(text, style, pageIndex = 0, x0 = 72, y0 = 700, extra = {}) {
	const textMap = makeTextMapForString(text, pageIndex, x0, y0);
	const node = { text, ...extra };
	if (style && Object.keys(style).length) node.style = style;
	if (textMap) node.anchor = { textMap };
	return node;
}

// --- 1. textMap encode / decode / slice ------------------------------------

test("textMap round-trip preserves exact glyph boxes and counts", () => {
	const entries = [
		{ rect: [100, 500, 106, 510], pageIndex: 0, vertical: false, axisDir: 0 },
		{ rect: [106, 500, 112, 510], pageIndex: 0, vertical: false, axisDir: 0 },
		{ rect: [118, 500, 124, 510], pageIndex: 0, vertical: false, axisDir: 0 }, // gap of 6
		{ rect: [72, 486, 79, 496], pageIndex: 0, vertical: false, axisDir: 0 },   // next line (single char)
	];
	const encoded = formulas.encodeRunData(entries);
	const decoded = formulas.buildRunData(formulas.parseTextMap(encoded));
	assert.equal(decoded.length, 4);
	assert.deepEqual(decoded[0].rect, [100, 500, 106, 510]);
	assert.deepEqual(decoded[2].rect, [118, 500, 124, 510]);
	assert.deepEqual(decoded[3].rect, [72, 486, 79, 496]);
});

test("textMap strips soft hyphen trailing position just like Zotero", () => {
	// header = 1 (HEADER_LAST_IS_SOFT_HYPHEN), 3 widths -> 2 decoded glyphs
	const runs = [[1, 0, 100, 500, 118, 510, 6, 6, 6]];
	const decoded = formulas.buildRunData(runs);
	assert.equal(decoded.length, 2);
});

// --- 2. Formula detection (display & inline) -------------------------------

test("detects Zotero math blocks and misclassified display equations", () => {
	const structure = {
		content: [
			{
				type: "paragraph",
				flowClass: "body",
				content: [makeTextNode("Consider the Gaussian integral on the positive real line.", null, 0, 72, 720)],
			},
			{
				type: "math",
				flowClass: "body",
				anchor: { pageRects: [[0, 150, 670, 420, 698]] },
				content: [makeTextNode("∫ 0 ∞ e −x 2 dx = √π / 2", null, 0, 150, 678)],
			},
			{
				type: "paragraph",
				flowClass: "body",
				// Misclassified display equation (paragraph block with heavy math, < 4 prose words)
				content: [
					makeTextNode("A", { italic: true }, 0, 180, 620),
					makeTextNode("s,t", { italic: true, sub: true }, 0, 188, 617),
					makeTextNode(" = ∫ ∇b(θ) ds", null, 0, 206, 620),
				],
			},
			{
				type: "paragraph",
				flowClass: "excluded", // excluded running header should be ignored
				content: [makeTextNode("α = β + γ", null, 0, 72, 780)],
			},
		],
	};

	const found = formulas.extractFormulasFromSDT(structure);
	const displays = found.filter((f) => f.kind === "display");
	assert.equal(displays.length, 2);
	assert.equal(displays[0].pageIndex, 0);
	assert.ok(displays[0].context.includes("Gaussian integral"));
	assert.ok(displays[1].rawText.includes("∇b"));
});

test("detects inline math spans without catching prose or trailing punctuation", () => {
	const block = {
		type: "paragraph",
		flowClass: "body",
		content: [
			makeTextNode("Suppose ", null, 1, 72, 600),
			makeTextNode("x", { italic: true }, 1, 120, 600),
			makeTextNode("n", { italic: true, sub: true }, 1, 126, 597),
			makeTextNode(" → ", null, 1, 134, 600),
			makeTextNode("x", { italic: true }, 1, 152, 600),
			makeTextNode(" in ", null, 1, 160, 600),
			makeTextNode("L", { italic: true }, 1, 182, 600),
			makeTextNode("2", { sup: true }, 1, 188, 605),
			makeTextNode("(Ω) for all ", null, 1, 194, 600),
			makeTextNode("n", { italic: true }, 1, 250, 600),
			makeTextNode(" ≥ 1.", null, 1, 258, 600),
		],
	};

	const found = formulas.detectInlineFormulasInBlock(block, [0]);
	assert.equal(found.length, 3, `Expected 3 inline formulas, got: ${JSON.stringify(found.map((f) => f.rawText))}`);
	assert.equal(found[0].rawText, "xn → x");
	assert.equal(found[0].styledText, "x_n → x");
	assert.equal(found[1].rawText, "L2(Ω)");
	assert.equal(found[1].styledText, "L^2(Ω)");
	assert.equal(found[2].rawText, "n ≥ 1");
	assert.equal(found[0].pageIndex, 1);
	assert.ok(found[0].context.includes("Suppose [F] in"));

	// All 3 unambiguous SDT inline formulas should resolve locally at 0 tokens!
	assert.equal(lexicon.trySpeakSimpleFormula(found[0]).spokenText, "ex sub en to ex");
	assert.equal(lexicon.trySpeakSimpleFormula(found[1]).spokenText, "ell two of capital omega");
	assert.equal(lexicon.trySpeakSimpleFormula(found[2]).spokenText, "en is at least one");
});

test("italicized theorem body does not falsely flag italic prose words", () => {
	const block = {
		type: "paragraph",
		flowClass: "body",
		content: [
			makeTextNode("Let ", { italic: true }, 0, 72, 600),
			makeTextNode("a", { italic: true }, 0, 96, 600),
			makeTextNode(" continuous sequence ", { italic: true }, 0, 106, 600),
			makeTextNode("x", { italic: true }, 0, 220, 600),
			makeTextNode("n", { italic: true, sub: true }, 0, 226, 597),
			makeTextNode(" satisfy the bound ", { italic: true }, 0, 236, 600),
			makeTextNode("f", { italic: true }, 0, 340, 600),
			makeTextNode("(x) = 0.", { italic: true }, 0, 346, 600),
		],
	};

	const found = formulas.detectInlineFormulasInBlock(block, [0]);
	assert.equal(found.length, 2, `Got: ${JSON.stringify(found.map((f) => f.rawText))}`);
	assert.equal(found[0].rawText, "xn");
	assert.equal(found[1].rawText, "f(x) = 0");
});

test("ignores footnotes, citations, and plain numbers", () => {
	const block = {
		type: "paragraph",
		flowClass: "body",
		content: [
			makeTextNode("Smith", null, 0, 72, 600),
			makeTextNode("1", { sup: true }, 0, 102, 605),
			makeTextNode(" proved in [1, 2] that 2024 holds.", null, 0, 110, 600),
			makeTextNode("3", { sup: true }, 0, 310, 605, { refs: [{ target: "fn3" }] }),
		],
	};

	const found = formulas.detectInlineFormulasInBlock(block, [0]);
	assert.equal(found.length, 0, `Expected 0 formulas, got: ${JSON.stringify(found.map((f) => f.rawText))}`);
});

// --- 3. SDT overlay application & restore ----------------------------------

test("applyDescriptionsToSDT preserves prose textMap counts, sets formula pageRects, and restores cleanly", () => {
	const structure = {
		content: [
			{
				type: "paragraph",
				flowClass: "body",
				content: [
					makeTextNode("We have ", null, 0, 72, 600),
					makeTextNode("x", { italic: true }, 0, 120, 600),
					makeTextNode("n", { italic: true, sub: true }, 0, 126, 597),
					makeTextNode(" → 0 as n grows.", null, 0, 134, 600),
				],
			},
			{
				type: "math",
				flowClass: "body",
				anchor: { pageRects: [[0, 150, 520, 360, 548]] },
				content: [makeTextNode("∑ a_i = 1", null, 0, 150, 525)],
			},
		],
	};

	const originalParaContent = structure.content[0].content;
	const originalMathContent = structure.content[1].content;

	const found = formulas.extractFormulasFromSDT(structure);
	assert.equal(found.length, 2);

	const descMap = {};
	for (const f of found) {
		descMap[f.key] = f.kind === "display"
			? "the sum of a sub i equals one"
			: "x sub n converges to zero";
	}

	const applied = formulas.applyDescriptionsToSDT(structure, found, descMap);
	assert.equal(applied.displayApplied, 1);
	assert.equal(applied.inlineApplied, 1);

	// Check display block: no textMap, has pageRects, has spoken text
	const mathNodes = structure.content[1].content;
	assert.equal(mathNodes.length, 1);
	assert.equal(mathNodes[0].text, "the sum of a sub i equals one");
	assert.equal(mathNodes[0].anchor.textMap, undefined);
	assert.deepEqual(mathNodes[0].anchor.pageRects, [[0, 150, 520, 360, 548]]);

	// Check inline paragraph text and textMap invariants on every prose node
	const paraText = formulas.getBlockFullText(structure.content[0]);
	assert.equal(paraText, "We have x sub n converges to zero as n grows.");
	for (const node of structure.content[0].content) {
		if (node.anchor?.textMap) {
			const nonWs = node.text.replace(/\s+/g, "").length;
			const runCount = formulas.buildRunData(formulas.parseTextMap(node.anchor.textMap)).length;
			assert.equal(runCount, nonWs, `textMap mismatch for prose node "${node.text}"`);
		}
	}
	const replacedInlineNode = structure.content[0].content.find((n) => n.text === "x sub n converges to zero");
	assert.ok(replacedInlineNode, "Replaced inline node must exist");
	assert.equal(replacedInlineNode.anchor.textMap, undefined);
	assert.ok(Array.isArray(replacedInlineNode.anchor.pageRects) && replacedInlineNode.anchor.pageRects.length >= 1);

	// Restore puts back exact original arrays
	applied.restore();
	assert.equal(structure.content[0].content, originalParaContent);
	assert.equal(structure.content[1].content, originalMathContent);
});

// --- 4. Contact-sheet batching & visual dedup ------------------------------

test("computeCropBoxPx maps bottom-left PDF coords to top-left canvas with padding", () => {
	const viewport = { scale: 2, height: 1600 };
	const box = sprites.computeCropBoxPx([100, 700, 300, 720], "display", viewport, 1200, 1600);
	assert.equal(box.x, (100 - 10) * 2);
	assert.equal(box.y, 1600 - (720 + 8) * 2);
	assert.equal(box.width, (200 + 20) * 2);
	assert.equal(box.height, (20 + 8 + 11) * 2);
});

test("planContactSheetBatches 2D shelf-packs inline crops side-by-side and respects limits", () => {
	const mockCrops = Array.from({ length: 25 }, (_, i) => ({
		formula: { key: `k${i}`, kind: i % 5 === 0 ? "display" : "inline" },
		width: i % 5 === 0 ? 800 : 140,
		height: i % 5 === 0 ? 70 : 26,
	}));
	const batches = sprites.planContactSheetBatches(mockCrops, { batchSize: 12, maxSheetHeight: 600, maxSheetWidth: 1000 });
	assert.ok(batches.length >= 2);
	const totalItems = batches.reduce((acc, b) => acc + b.items.length, 0);
	assert.equal(totalItems, 25);
	// Verify inline crops actually share shelves (same y, increasing x)
	const sharedShelf = batches.some((b) => {
		for (let i = 1; i < b.items.length; i++) {
			if (b.items[i].y === b.items[i - 1].y && b.items[i].x > b.items[i - 1].x) return true;
		}
		return false;
	});
	assert.ok(sharedShelf, "Inline crops must be shelf-packed side-by-side");
	for (const b of batches) {
		assert.ok(b.items.length <= 12);
		assert.ok(b.height <= 620);
		assert.equal(b.items[0].badge, "F1");
		assert.equal(b.items[b.items.length - 1].badge, `F${b.items.length}`);
	}
});

test("dedupeVisualCrops merges identical inline formulas, tolerates 1–3 bit jitter, and reuses cross-page visual cache hits", () => {
	assert.equal(sprites.DEFAULT_MAX_SHEET_WIDTH, 1024);
	assert.equal(sprites.DEFAULT_MAX_SHEET_HEIGHT, 1024);
	const crops = [
		{ formula: { key: "i1", kind: "inline", rawText: "R^d" }, visualHash: "8:abcd000011112222", width: 40, height: 24 },
		{ formula: { key: "i2", kind: "inline", rawText: "R^d" }, visualHash: "8:abcd000011112223", width: 40, height: 24 }, // 1-bit subpixel jitter
		{ formula: { key: "i3", kind: "inline", rawText: "R^d" }, visualHash: "8:ffffffffffffffff", width: 40, height: 24 }, // visually distinct
		{ formula: { key: "i4", kind: "inline", rawText: "L^2" }, visualHash: "6:1234000000000001", width: 32, height: 24 }, // 1-bit from cached visual
		{ formula: { key: "d1", kind: "display", rawText: "R^d" }, visualHash: "8:abcd000011112222", width: 40, height: 24 }, // display never deduped
	];
	const cachedVisual = new Map([["L^2\u00006:1234000000000000", "L two"]]);
	const { unique, groups, reusedFromCache } = sprites.dedupeVisualCrops(crops, cachedVisual);
	assert.equal(reusedFromCache.length, 1);
	assert.equal(reusedFromCache[0].spokenText, "L two");
	assert.equal(unique.length, 3);
	assert.equal(groups.get("i1").length, 2);
	assert.equal(groups.get("i3").length, 1);
	assert.equal(groups.get("d1").length, 1);
});

// --- 5. Speech styles & response JSON parser -------------------------------

test("resolveStylePrompt produces distinct styleHash when style or extra instructions change", () => {
	const a = styles.resolveStylePrompt({ stylePreset: "natural" });
	const b = styles.resolveStylePrompt({ stylePreset: "brief" });
	const c = styles.resolveStylePrompt({ stylePreset: "natural", extraInstructions: "Speak in Russian." });
	assert.notEqual(a.styleHash, b.styleHash);
	assert.notEqual(a.styleHash, c.styleHash);
});

test("parseBatchResponseJson handles fenced JSON and bracketed keys", () => {
	const raw = 'Here is the transcription:\n```json\n{"F1": "x sub n", "[F2]": "alpha   plus   beta"}\n```';
	const parsed = styles.parseBatchResponseJson(raw, ["F1", "F2"]);
	assert.deepEqual(parsed, { F1: "x sub n", F2: "alpha plus beta" });
});

// --- 6. AI Providers (OpenAI, Anthropic, Gemini, llm-for-zotero import) ----

test("resolveChatEndpoint and buildVisionRequest format all 4 protocols accurately", () => {
	const dataUrl = "data:image/png;base64,iVBORw0KGgo=";

	// OpenAI Chat Completions
	const oaiChat = providers.buildVisionRequest({
		protocol: "openai_chat_compat",
		apiBase: "https://openrouter.ai/api/v1/",
		apiKey: "sk-or-test",
		model: "google/gemini-2.5-flash",
		systemPrompt: "SYS",
		userPrompt: "USR",
		imageDataUrl: dataUrl,
	});
	assert.equal(oaiChat.url, "https://openrouter.ai/api/v1/chat/completions");
	assert.equal(oaiChat.headers.Authorization, "Bearer sk-or-test");
	assert.equal(oaiChat.body.messages[1].content[1].image_url.url, dataUrl);

	// OpenAI Responses API
	const oaiResp = providers.buildVisionRequest({
		protocol: "responses_api",
		apiBase: "https://api.openai.com/v1/responses",
		apiKey: "sk-test",
		model: "gpt-4.1-mini",
		systemPrompt: "SYS",
		userPrompt: "USR",
		imageDataUrl: dataUrl,
	});
	assert.equal(oaiResp.url, "https://api.openai.com/v1/responses");
	assert.equal(oaiResp.body.input[1].content[1].type, "input_image");

	// Anthropic Messages API
	const anth = providers.buildVisionRequest({
		protocol: "anthropic_messages",
		apiBase: "https://api.anthropic.com/v1",
		apiKey: "sk-ant-test",
		model: "claude-haiku-4-5-20251001",
		systemPrompt: "SYS",
		userPrompt: "USR",
		imageDataUrl: dataUrl,
	});
	assert.equal(anth.url, "https://api.anthropic.com/v1/messages");
	assert.equal(anth.headers["x-api-key"], "sk-ant-test");
	assert.equal(anth.headers["anthropic-version"], "2023-06-01");
	assert.equal(anth.body.system[0].cache_control.type, "ephemeral");
	assert.equal(anth.body.messages[0].content[0].source.data, "iVBORw0KGgo=");

	// Gemini Native API
	const gem = providers.buildVisionRequest({
		protocol: "gemini_native",
		apiBase: "https://generativelanguage.googleapis.com/v1beta",
		apiKey: "AIza-test",
		model: "gemini-2.5-flash",
		systemPrompt: "SYS",
		userPrompt: "USR",
		imageDataUrl: dataUrl,
	});
	assert.equal(gem.url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
	assert.equal(gem.headers["x-goog-api-key"], "AIza-test");
	assert.equal(gem.body.contents[0].parts[0].inline_data.mime_type, "image/png");
	assert.equal(gem.body.generationConfig.thinkingConfig.thinkingBudget, 0);

	// OpenAI Responses reasoning effort cap on gpt-5
	const gpt5 = providers.buildVisionRequest({
		protocol: "responses_api",
		apiBase: "https://api.openai.com/v1/responses",
		apiKey: "sk-test",
		model: "gpt-5-mini",
		systemPrompt: "SYS",
		userPrompt: "USR",
		imageDataUrl: dataUrl,
	});
	assert.equal(gpt5.body.reasoning.effort, "low");
});

test("extractResponseText parses all 4 provider responses and skips Gemini thought parts", () => {
	assert.equal(
		providers.extractResponseText("openai_chat_compat", { choices: [{ message: { content: "{\"F1\":\"ok\"}" } }] }),
		"{\"F1\":\"ok\"}"
	);
	assert.equal(
		providers.extractResponseText("responses_api", { output: [{ content: [{ text: "{\"F1\":\"resp\"}" }] }] }),
		"{\"F1\":\"resp\"}"
	);
	assert.equal(
		providers.extractResponseText("anthropic_messages", { content: [{ type: "text", text: "{\"F1\":\"anth\"}" }] }),
		"{\"F1\":\"anth\"}"
	);
	assert.equal(
		providers.extractResponseText("gemini_native", {
			candidates: [{ content: { parts: [{ thought: true, text: "thinking..." }, { text: "{\"F1\":\"gem\"}" }] } }],
		}),
		"{\"F1\":\"gem\"}"
	);
});

test("callVisionModel retries transient HTTP 429 and returns parsed text", async () => {
	let calls = 0;
	const mockFetch = async () => {
		calls++;
		if (calls === 1) {
			return { ok: false, status: 429, text: async () => JSON.stringify({ error: { message: "rate limited" } }) };
		}
		return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "{\"F1\":\"x squared\"}" } }] }) };
	};

	const res = await providers.callVisionModel({
		protocol: "openai_chat_compat",
		apiBase: "https://api.openai.com/v1",
		apiKey: "sk-test",
		model: "gpt-4.1-mini",
		systemPrompt: "sys",
		userPrompt: "usr",
		imageDataUrl: null,
		fetchFn: mockFetch,
		maxRetries: 1,
	});
	assert.equal(calls, 2);
	assert.equal(res.text, "{\"F1\":\"x squared\"}");
});

test("readLlmForZoteroConfigs & pickLlmForZoteroConfig pull active model, respect per-model protocol, and skip non-HTTP modes", () => {
	const fakePrefs = {
		"extensions.zotero.llmforzotero.lastUsedModelEntryId": "m-gemini",
		"extensions.zotero.llmforzotero.modelProviderGroups": JSON.stringify([
			{
				id: "p-anth",
				apiBase: "https://api.anthropic.com/v1",
				apiKey: "sk-ant-123",
				authMode: "api_key",
				providerProtocol: "anthropic_messages",
				models: [{ id: "m-claude", model: "claude-sonnet-4-5" }],
			},
			{
				id: "p-gem",
				apiBase: "https://generativelanguage.googleapis.com/v1beta",
				apiKey: "AIza-123",
				authMode: "api_key",
				providerProtocol: "openai_chat_compat",
				models: [{ id: "m-gemini", model: "gemini-2.5-flash", providerProtocol: "gemini_native" }],
			},
			{
				id: "p-ollama",
				apiBase: "http://127.0.0.1:11434/v1",
				apiKey: "",
				authMode: "api_key",
				providerProtocol: "openai_chat_compat",
				models: [{ id: "m-local", model: "qwen2.5vl:7b" }],
			},
			{
				id: "p-web",
				authMode: "webchat",
				apiBase: "https://chatgpt.com",
				models: [{ id: "m-web", model: "gpt-4o" }],
			},
			{
				id: "p-copilot",
				authMode: "copilot_auth",
				apiBase: "https://api.githubcopilot.com",
				models: [{ id: "m-cop", model: "gpt-4o" }],
			},
		]),
	};
	const getPref = (k) => fakePrefs[k];
	const imported = providers.readLlmForZoteroConfigs(getPref);
	assert.equal(imported.length, 3);
	assert.equal(imported[0].preset, "anthropic");
	assert.equal(imported[1].protocol, "gemini_native"); // per-model override respected
	assert.equal(imported[1].isLastUsed, true);
	assert.equal(imported[2].preset, "ollama"); // local allowed without API key

	const active = providers.pickLlmForZoteroConfig(getPref);
	assert.equal(active.entryId, "m-gemini");
	assert.equal(active.model, "gemini-2.5-flash");

	const pinned = providers.pickLlmForZoteroConfig(getPref, "m-claude");
	assert.equal(pinned.entryId, "m-claude");
	assert.equal(pinned.model, "claude-sonnet-4-5");
});

test("readLlmForZoteroConfigs & pickLlmForZoteroConfig auto-pull keyless Codex, Claude, and Antigravity (agy) CLI runtimes", () => {
	const fakePrefs = {
		"extensions.zotero.llmforzotero.conversationSystem": "codex",
		"extensions.zotero.llmforzotero.enableCodexAppServerMode": true,
		"extensions.zotero.llmforzotero.codexAppServerModel": "gpt-6.3-astra",
		"extensions.zotero.llmforzotero.enableClaudeCodeMode": true,
		"extensions.zotero.llmforzotero.claudeCodeModel": "haiku",
		"extensions.zotero.llmforzotero.enableAntigravityMode": true,
		"extensions.zotero.llmforzotero.antigravityRuntimeModel": "gemini-4-neon-low",
		"extensions.zotero.llmforzotero.antigravityBinaryPath": "/Users/test/.local/bin/agy",
	};
	const getPref = (k) => fakePrefs[k];
	const list = providers.readLlmForZoteroConfigs(getPref);
	assert.equal(list.length, 3);
	assert.equal(list[0].protocol, "codex_cli");
	assert.equal(list[0].model, "gpt-6.3-astra");
	assert.equal(list[0].isActiveRuntime, true);
	assert.equal(list[1].protocol, "claude_cli");
	assert.equal(list[1].model, "haiku");
	assert.equal(list[2].entryId, "runtime:antigravity");
	assert.equal(list[2].protocol, "agy_cli");
	assert.equal(list[2].model, "gemini-4-neon-low");
	assert.equal(list[2].cliPath, "/Users/test/.local/bin/agy");

	const active = providers.pickLlmForZoteroConfig(getPref);
	assert.equal(active.entryId, "runtime:codex");
	assert.equal(active.protocol, "codex_cli");

	const pickedAgy = providers.pickLlmForZoteroConfig(getPref, "runtime:antigravity");
	assert.equal(pickedAgy.protocol, "agy_cli");
});

test("callVisionModel dispatches codex_cli and claude_cli cleanly via cliRunner", async () => {
	const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
	let capturedCodex = null;
	let capturedClaude = null;
	let capturedAgy = null;
	const files = new Map();
	const mockRunner = {
		createTempPath: async (prefix, ext) => `/tmp/${prefix}${ext}`,
		writeTempBinary: async (prefix, ext, bytes) => {
			const p = `/tmp/${prefix}${ext}`;
			files.set(p, bytes);
			return p;
		},
		readTempText: async (p) => files.get(p) || "",
		removeTempFile: async (p) => { files.delete(p); },
		dirname: (p) => path.dirname(p),
		basename: (p) => path.basename(p),
		run: async (opts) => {
			if (opts.binaryName === "codex") {
				capturedCodex = opts;
				const outIdx = opts.args.indexOf("-o");
				files.set(opts.args[outIdx + 1], '{"F1": "x squared"}');
				const jsonl = JSON.stringify({
					type: "turn.completed",
					usage: { input_tokens: 14311, cached_input_tokens: 11648, output_tokens: 42, reasoning_output_tokens: 10 },
				}) + "\n";
				return { stdout: jsonl, stderr: "", exitCode: 0 };
			}
			if (opts.binaryName === "claude") {
				capturedClaude = opts;
				const parsed = JSON.parse(opts.stdin.trim());
				assert.equal(parsed.message.content[0].type, "image");
				return {
					stdout: JSON.stringify({
						type: "result",
						is_error: false,
						result: '{"F1": "alpha plus beta"}',
						total_cost_usd: 0.0025,
						usage: { input_tokens: 500, cache_read_input_tokens: 2000, cache_creation_input_tokens: 100, output_tokens: 60 },
					}) + "\n",
					stderr: "",
					exitCode: 0,
				};
			}
			if (opts.binaryName === "agy") {
				capturedAgy = opts;
				return {
					stdout: JSON.stringify({
						status: "SUCCESS",
						response: '{"F1": "little ell two"}',
						usage: { input_tokens: 18000, cache_read_tokens: 12000, output_tokens: 90, thinking_tokens: 50, total_tokens: 18090 },
					}),
					stderr: "",
					exitCode: 0,
				};
			}
			throw new Error("unexpected binary " + opts.binaryName);
		},
	};

	const rCodex = await providers.callVisionModel({
		protocol: "codex_cli",
		model: "gpt-6.3-astra",
		systemPrompt: "SYS",
		userPrompt: "USR",
		imageDataUrls: [dataUrl, dataUrl],
		cliRunner: mockRunner,
	});
	assert.equal(rCodex.text, '{"F1": "x squared"}');
	assert.equal(capturedCodex.args.filter((a) => a === "-i").length, 2, "must attach both contact sheets");
	assert.ok(capturedCodex.args.includes("--ignore-user-config"));
	assert.ok(capturedCodex.args.includes("--json"));
	assert.equal(rCodex.usage.exact, true);
	assert.equal(rCodex.usage.inputTokens, 14311);
	assert.equal(rCodex.usage.cachedInputTokens, 11648);
	assert.equal(rCodex.usage.uncachedInputTokens, 14311 - 11648);
	assert.equal(rCodex.usage.outputTokens, 42);
	assert.equal(files.size, 0, "temp files must be cleaned up");

	const rClaude = await providers.callVisionModel({
		protocol: "claude_cli",
		model: "haiku",
		systemPrompt: "SYS",
		userPrompt: "USR",
		imageDataUrl: dataUrl,
		cliRunner: mockRunner,
	});
	assert.equal(rClaude.text, '{"F1": "alpha plus beta"}');
	assert.ok(capturedClaude.args.includes("--strict-mcp-config"));
	assert.ok(capturedClaude.args.includes("--setting-sources"));
	assert.ok(capturedClaude.args.includes("--disable-slash-commands"));
	assert.ok(capturedClaude.args.includes("--effort"));
	assert.equal(rClaude.usage.exact, true);
	assert.equal(rClaude.usage.inputTokens, 2600); // 500 + 2000 + 100
	assert.equal(rClaude.usage.cachedInputTokens, 2000);
	assert.equal(rClaude.usage.uncachedInputTokens, 600);
	assert.equal(rClaude.usage.outputTokens, 60);
	assert.equal(rClaude.usage.costUsd, 0.0025);

	const rAgy = await providers.callVisionModel({
		protocol: "agy_cli",
		model: "gemini-4-neon-low",
		systemPrompt: "SYS",
		userPrompt: "USR",
		imageDataUrls: [dataUrl],
		cliRunner: mockRunner,
	});
	assert.equal(rAgy.text, '{"F1": "little ell two"}');
	assert.ok(capturedAgy.args.includes("--output-format"));
	assert.ok(capturedAgy.args.includes("--add-dir"));
	assert.ok(capturedAgy.args.includes("--model"));
	assert.ok(capturedAgy.args[capturedAgy.args.indexOf("-p") + 1].includes("@/tmp/agy-img-1.png"));
	assert.equal(rAgy.usage.exact, true);
	assert.equal(rAgy.usage.inputTokens, 18000);
	assert.equal(rAgy.usage.cachedInputTokens, 12000);
	assert.equal(rAgy.usage.uncachedInputTokens, 6000);
	assert.equal(rAgy.usage.outputTokens, 90);
	assert.equal(rAgy.usage.reasoningTokens, 50);
	assert.equal(files.size, 0, "agy temp files must be cleaned up");
});

test("extractHttpUsage & formatUsageSummary report exact provider tokens and clearly label estimates", () => {
	const anth = providers.extractHttpUsage("anthropic_messages", {
		usage: { input_tokens: 400, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 120 },
	});
	assert.equal(anth.inputTokens, 1600);
	assert.equal(anth.cachedInputTokens, 1000);
	assert.equal(anth.uncachedInputTokens, 600);
	assert.equal(anth.exact, true);

	const gem = providers.extractHttpUsage("gemini_native", {
		usageMetadata: { promptTokenCount: 900, cachedContentTokenCount: 300, candidatesTokenCount: 80, thoughtsTokenCount: 20 },
	});
	assert.equal(gem.inputTokens, 900);
	assert.equal(gem.cachedInputTokens, 300);
	assert.equal(gem.outputTokens, 100);
	assert.equal(gem.reasoningTokens, 20);

	const totals = cache.createEmptyUsageTotals();
	cache.addUsageTotals(totals, anth);
	const exactSummary = cache.formatUsageSummary(totals, 20);
	assert.ok(exactSummary.includes("1.60k in (600 new + 1.00k cached)"));
	assert.ok(!exactSummary.includes("est."));

	const estTotals = cache.createEmptyUsageTotals();
	cache.addUsageTotals(estTotals, { inputTokens: 800, cachedInputTokens: 0, uncachedInputTokens: 800, outputTokens: 100, totalTokens: 900, exact: false });
	assert.ok(cache.formatUsageSummary(estTotals, 10).includes("est."));
});

// --- 7. Persistent Disk Cache ----------------------------------------------

test("cacheStore persists multi-style entries and clears cleanly", async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tfm-cache-test-"));
	const store = cache.createCacheStore({
		dir: tmpDir,
		joinPath: (a, b) => path.join(a, b),
		ensureDir: async (d) => fs.mkdirSync(d, { recursive: true }),
		readText: async (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null),
		writeText: async (p, text) => fs.writeFileSync(p, text, "utf8"),
		removeFile: async (p) => { if (fs.existsSync(p)) fs.unlinkSync(p); },
		listFiles: async (d) => {
			if (!fs.existsSync(d)) return [];
			return fs.readdirSync(d).map((name) => {
				const full = path.join(d, name);
				return { path: full, name, size: fs.statSync(full).size };
			});
		},
	});

	try {
		await store.putFormulas("doc-hash-1", "natural-1111", [
			{ key: "b1:0-5:aaaa", kind: "display", pageIndex: 0, rawText: "x^2", spokenText: "x squared" },
			{ key: "b2:0-3:bbbb", kind: "inline", pageIndex: 0, rawText: "R^d", spokenText: "R to the d", visualHash: "8:abcd" },
		], { styleLabel: "Natural", model: "gemini-2.5-flash" });

		await store.putFormulas("doc-hash-1", "brief-2222", [
			{ key: "b1:0-5:aaaa", kind: "display", pageIndex: 0, rawText: "x^2", spokenText: "a quadratic term" },
		], { styleLabel: "Brief", model: "gemini-2.5-flash" });

		// Evict memory to force reading from disk
		store.evictMemory();
		const nat = await store.getStyleEntries("doc-hash-1", "natural-1111");
		const natRecs = await store.getStyleFormulaRecords("doc-hash-1", "natural-1111");
		const brf = await store.getStyleEntries("doc-hash-1", "brief-2222");
		const vis = await store.getVisualIndex("doc-hash-1", "natural-1111");
		assert.deepEqual(nat, { "b1:0-5:aaaa": "x squared", "b2:0-3:bbbb": "R to the d" });
		assert.equal(natRecs["b1:0-5:aaaa"].model, "gemini-2.5-flash");
		assert.deepEqual(brf, { "b1:0-5:aaaa": "a quadratic term" });
		assert.equal(vis.get("R^d\u00008:abcd"), "R to the d");

		// Overwriting one formula with a stronger model preserves other cached formulas (shared across models)
		await store.putFormulas("doc-hash-1", "natural-1111", [
			{ key: "b1:0-5:aaaa", kind: "display", pageIndex: 0, rawText: "x^2", spokenText: "ex squared" },
		], { styleLabel: "Natural", model: "gpt-6.3-astra" });
		const afterRegen = await store.getStyleFormulaRecords("doc-hash-1", "natural-1111");
		assert.equal(afterRegen["b1:0-5:aaaa"].spokenText, "ex squared");
		assert.equal(afterRegen["b1:0-5:aaaa"].model, "gpt-6.3-astra");
		assert.equal(afterRegen["b2:0-3:bbbb"].spokenText, "R to the d");
		assert.equal(afterRegen["b2:0-3:bbbb"].model, "gemini-2.5-flash");

		const st = await store.stats();
		assert.equal(st.count, 1);
		assert.ok(st.totalBytes > 0);

		await store.clearDoc("doc-hash-1", "natural-1111");
		assert.deepEqual(await store.getStyleEntries("doc-hash-1", "natural-1111"), {});
		assert.deepEqual(await store.getStyleEntries("doc-hash-1", "brief-2222"), { "b1:0-5:aaaa": "a quadratic term" });

		await store.clearAll();
		assert.equal((await store.stats()).count, 0);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("cacheStore serializes concurrent putFormulas calls without losing entries on disk", async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tfm-cache-race-"));
	let activeWrites = 0;
	let maxOverlap = 0;
	const store = cache.createCacheStore({
		dir: tmpDir,
		joinPath: (a, b) => path.join(a, b),
		ensureDir: async (d) => fs.mkdirSync(d, { recursive: true }),
		readText: async (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null),
		writeText: async (p, text) => {
			activeWrites++;
			maxOverlap = Math.max(maxOverlap, activeWrites);
			await new Promise((r) => setTimeout(r, 15));
			fs.writeFileSync(p, text, "utf8");
			activeWrites--;
		},
		removeFile: async (p) => { if (fs.existsSync(p)) fs.unlinkSync(p); },
		listFiles: async () => [],
	});

	try {
		await Promise.all([
			store.putFormulas("doc-race", "natural-1", [{ key: "k1", kind: "display", pageIndex: 0, rawText: "a", spokenText: "alpha" }]),
			store.putFormulas("doc-race", "natural-1", [{ key: "k2", kind: "display", pageIndex: 1, rawText: "b", spokenText: "beta" }]),
			store.putFormulas("doc-race", "natural-1", [{ key: "k3", kind: "display", pageIndex: 2, rawText: "c", spokenText: "gamma" }]),
		]);
		await store.flush("doc-race");
		assert.equal(maxOverlap, 1, "disk writes for the same doc must be strictly serialized");

		store.evictMemory();
		const reloaded = await store.getStyleEntries("doc-race", "natural-1");
		assert.deepEqual(reloaded, { k1: "alpha", k2: "beta", k3: "gamma" });
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

// --- 8. Local Math Lexicon & Post-LLM Leak / Drift Checker ----------------

test("trySpeakSimpleFormula resolves whole expressions, phonetic Greek, relations, and pause_after at 0 tokens", () => {
	// Whole expressions from lecture-board lexicon
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "SU(2)" }).spokenText, "ess you two");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "ℝ^n" }).spokenText, "ar en");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "ℓ^2" }).spokenText, "little ell two");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "2^ℵ0" }).spokenText, "two to the aleph null");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "L^2(Ω)" }).spokenText, "ell two of capital omega");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "n → ∞" }).spokenText, "en goes to infinity");

	// Ear-tested phonetic Greek & simple relations
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "ξ" }).spokenText, "ksee");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "φ" }).spokenText, "fie");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "ψ" }).spokenText, "sigh");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "n ≥ 1" }).spokenText, "en is at least one");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "x_n" }).spokenText, "ex sub en");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "x^2" }).spokenText, "ex squared");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "f(x) = 0", rawText: "f(x) = 0" }).spokenText, "eff of ex equals zero");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "x ∈ ℝ^d", rawText: "x ∈ ℝd" }).spokenText, "ex in ar dee");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "n + 1", rawText: "n + 1" }).spokenText, "en plus one");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "1/2", rawText: "1/2" }).spokenText, "one half");
	// Bold variables (vectors/matrices) and ambiguous ASCII `l^2` (`\ell^2` vs `l^2`) must go to Vision LLM
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "x_n", rawText: "xn", hasBold: true }), null);
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "l^2", rawText: "l2" }), null);

	// `pause_after` comma trick prevents TTS swallowing `a` into an indefinite article
	assert.equal(
		lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "x = a", context: "if [F] extends b" }).spokenText,
		"ex equals A,"
	);
	assert.equal(
		lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "x = a", context: "we get [F]." }).spokenText,
		"ex equals A"
	);

	// Display equations and complex inline formulas must ALWAYS go to the Vision LLM
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "display", rawText: "n ≥ 1" }), null);
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "∫ f(x) dx" }), null);
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "‖u‖_{L^2}" }), null);

	// Automatically bypassed for Custom prompts, non-English instructions, or when disabled
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "n ≥ 1" }, { stylePreset: "custom" }), null);
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "n ≥ 1" }, { extraInstructions: "Speak in Russian." }), null);
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "n ≥ 1" }, { useLocalLexicon: false }), null);
});

test("inspectAndRepairSpoken repairs leaked math/Greek symbols & Lie pronunciation and flags drift/bugs", () => {
	const r1 = lexicon.inspectAndRepairSpoken("the Lie algebra where $α ≤ β$ and x = 0", "α ≤ β");
	assert.equal(r1.text, "the Lee algebra where alpha is at most beta and x equals 0");
	assert.equal(r1.repaired, true);
	assert.deepEqual(r1.issues, []);

	// Mechanical bracket bug (`of 2`) & dropped negation/quantifier
	const r2 = lexicon.inspectAndRepairSpoken("a of 2 equals b", "∀x ≠ 0");
	assert.ok(r2.issues.includes("suspicious-of-number"));
	assert.ok(r2.issues.includes("possible-dropped-negation"));
	assert.ok(r2.issues.includes("possible-dropped-quantifier"));

	// Unknown Unicode math symbol gets recorded for lexicon growth
	const r3 = lexicon.inspectAndRepairSpoken("a ⨂ b", "a ⨂ b");
	assert.ok(r3.issues.includes("unicode-math-leak"));
	assert.deepEqual(r3.unknownSymbols, ["⨂"]);
});

// --- 9. PDF Table Detection, Narration Prompts, Scaling & SDT Overlay ------

test("detects SDT table blocks with caption context, scales tall tables into 1024px sheets, and applies/restores cleanly", () => {
	const structure = {
		content: [
			{
				type: "caption",
				flowClass: "body",
				content: [makeTextNode("Table 1: Accuracy (%) and latency (ms) across methods.", null, 2, 72, 700)],
			},
			{
				type: "table",
				flowClass: "body",
				anchor: { pageRects: [[2, 72, 500, 520, 680]] },
				content: [makeTextNode("Method Acc Time Baseline 78.2 12.3 Ours 85.4 8.1", null, 2, 72, 520)],
			},
		],
	};

	const found = formulas.extractFormulasFromSDT(structure);
	const tables = found.filter((f) => f.kind === "table");
	assert.equal(tables.length, 1);
	assert.equal(tables[0].pageIndex, 2);
	assert.ok(tables[0].context.includes("Table 1: Accuracy"));

	// Disabled when includeTables: false
	assert.equal(formulas.extractFormulasFromSDT(structure, { includeTables: false }).filter((f) => f.kind === "table").length, 0);

	// Local lexicon never intercepts tables
	assert.equal(lexicon.trySpeakSimpleFormula(tables[0]), null);

	// Table prompt is omitted on formula-only batches (0 extra tokens) and included when hasTables: true
	const formulaSys = styles.buildSystemPrompt({ stylePreset: "natural" }, { hasTables: false });
	const tableSys = styles.buildSystemPrompt({ stylePreset: "natural" }, { hasTables: true });
	assert.ok(!formulaSys.includes("purple table crops"));
	assert.ok(tableSys.includes("purple table crops"));

	const userPrompt = styles.buildBatchUserPrompt([{ badge: "F1", kind: "table", context: tables[0].context }]);
	assert.ok(userPrompt.includes("F1(T): Caption: Table 1"));

	// Tall table crop scales down to fit within 1024px sheet height
	const batches = sprites.planContactSheetBatches([
		{ formula: tables[0], width: 800, height: 1400 },
	]);
	assert.equal(batches.length, 1);
	assert.ok(batches[0].height <= 1040, `Expected table sheet height <= 1040, got ${batches[0].height}`);

	// Apply & restore SDT table overlay cleanly
	const origTableContent = structure.content[1].content;
	const spoken = "Table comparing accuracy and latency: Baseline gets 78.2 percent in 12.3 milliseconds; Ours leads at 85.4 percent in 8.1 milliseconds.";
	const applied = formulas.applyDescriptionsToSDT(structure, found, { [tables[0].key]: spoken });
	assert.equal(applied.tableApplied, 1);
	assert.equal(structure.content[1].content.length, 1);
	assert.equal(structure.content[1].content[0].text, spoken);
	assert.deepEqual(structure.content[1].content[0].anchor.pageRects, [[2, 72, 500, 520, 680]]);

	applied.restore();
	assert.equal(structure.content[1].content, origTableContent);
});

// --- 10. Tier 1 Quality & Efficiency Improvements --------------------------

test("computeTrimBoundsFromPixels trims wide blank margins while preserving padding", () => {
	// 100x40 white canvas with a small dark 20x10 glyph box at (40..60, 15..25)
	const w = 100, h = 40;
	const rgba = new Uint8Array(w * h * 4).fill(255);
	for (let y = 15; y < 25; y++) {
		for (let x = 40; x < 60; x++) {
			const i = (y * w + x) * 4;
			rgba[i] = 20; rgba[i + 1] = 20; rgba[i + 2] = 20; rgba[i + 3] = 255;
		}
	}
	const b = sprites.computeTrimBoundsFromPixels(rgba, w, h, 4);
	assert.equal(b.trimmed, true);
	assert.equal(b.x, 36);
	assert.equal(b.y, 11);
	assert.equal(b.width, 28);
	assert.equal(b.height, 18);
});

test("lexicon handles decimals, signed exponents, stats, Big-O, and deterministic LaTeX repair", () => {
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "p < 0.05" }).spokenText, "pee is less than 0.05");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "78.2 ± 0.4" }).spokenText, "78.2 plus or minus 0.4");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "R^2 = 0.94" }).spokenText, "ar squared equals 0.94");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "10^{-3}" }).spokenText, "10 to the minus three");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "10^{-1}" }).spokenText, "10 to the minus one");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "f^{-1}" }).spokenText, "eff inverse");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "x = -1" }).spokenText, "ex equals minus one");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "O(n log n)" }).spokenText, "big oh of en log en");

	// Deterministic repair of slipped LaTeX commands
	const repaired = lexicon.inspectAndRepairSpoken("for all \\alpha \\in \\mathbb{R} where x \\leq \\infty", "∀α ∈ ℝ");
	assert.equal(repaired.text, "for all alpha in ar where x is at most infinity");
	assert.deepEqual(repaired.issues, []);

	// Date slash like 3/2024 is NOT misclassified as inline math
	const dateBlock = {
		type: "paragraph",
		flowClass: "body",
		content: [makeTextNode("Published on 3/2024 in the proceedings.", null, 0, 72, 600)],
	};
	assert.equal(formulas.detectInlineFormulasInBlock(dateBlock, [0]).length, 0);
});

test("buildBatchNotationGlossary injects only batch-relevant consistent symbols, and table captures footnotes", () => {
	const visualIndex = new Map([
		["L^2\u00008:aaaa", "ell two"],
		["Ω\u00004:bbbb", "capital omega"],
		["unused_sym\u00004:cccc", "should not appear"],
		["A\u00004:dddd", "ambiguous one"], // 1-char ASCII skipped
	]);
	const items = [
		{ badge: "F1", kind: "display", rawText: "‖u‖_{L^2(Ω)}", context: "on the domain Ω" },
	];
	const glossary = styles.buildBatchNotationGlossary(visualIndex, items);
	assert.equal(glossary.length, 2);
	const prompt = styles.buildBatchUserPrompt(items, { glossary });
	assert.ok(prompt.includes('Notation (stay consistent): L^2="ell two"; Ω="capital omega"'));
	assert.ok(!prompt.includes("unused_sym"));

	// Table note capture + non-repetition rule
	const tableStruct = {
		content: [
			{ type: "caption", flowClass: "body", content: [makeTextNode("Table 2: Ablation study.", null, 0, 72, 700)] },
			{ type: "table", flowClass: "body", anchor: { pageRects: [[0, 72, 540, 500, 680]] }, content: [makeTextNode("A 1 B 2", null, 0, 72, 560)] },
			{ type: "paragraph", flowClass: "body", content: [makeTextNode("* p < 0.05; Bold denotes best.", null, 0, 72, 520)] },
		],
	};
	const tbl = formulas.extractFormulasFromSDT(tableStruct).find((f) => f.kind === "table");
	assert.ok(tbl.context.includes("Caption: Table 2: Ablation study."));
	assert.ok(tbl.context.includes("Note: * p < 0.05; Bold denotes best."));
	assert.ok(styles.buildSystemPrompt({ stylePreset: "natural" }, { hasTables: true }).includes("do NOT repeat the caption verbatim"));
});

test("replaceInlineInSegmentText replaces short variables safely without corrupting prose words", () => {
	const seg = "Next, we examine x in detail.";
	const out1 = formulas.replaceInlineInSegmentText(seg, "x", "ex", "…we examine [F] in detail.");
	assert.equal(out1, "Next, we examine ex in detail.");

	// Even without context, word-boundary guard protects "Next"
	const out2 = formulas.replaceInlineInSegmentText(seg, "x", "ex", "");
	assert.equal(out2, "Next, we examine ex in detail.");
});

test("parseAgyModelsOutput sorts fast -low models first and buildModelChoices separates current vs discovered backends", async () => {
	const sampleOut = [
		"Fetching available models...",
		"gemini-4-neon-high\tGemini Neon (High)",
		"gemini-4-hydrogen-low\tGemini Hydrogen (Low)",
		"claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
		"gemini-4-carbon-low\tGemini Carbon (Low)",
	].join("\n");
	const parsed = providers.parseAgyModelsOutput(sampleOut);
	assert.equal(parsed.length, 4);
	assert.ok(parsed[0].id.endsWith("-low"), "cheaper -low models should sort first");
	assert.ok(parsed[1].id.endsWith("-low"));

	// fetchModelList supports agy_cli via cliRunner
	const fetched = await providers.fetchModelList({
		protocol: "agy_cli",
		cliRunner: { run: async () => ({ stdout: sampleOut, stderr: "", exitCode: 0 }) },
	});
	assert.equal(fetched.length, 4);

	// buildModelChoices keeps current backend models + offers other discovered backends separately
	const llmConfigs = [
		{ entryId: "runtime:codex", preset: "codex_cli", protocol: "codex_cli", apiBase: "", model: "gpt-6.3-astra", label: "Codex CLI — gpt-6.3-astra" },
		{ entryId: "runtime:antigravity", preset: "agy_cli", protocol: "agy_cli", apiBase: "", model: "gemini-4-neon-high", label: "Antigravity CLI — gemini-4-neon-high" },
	];
	const codexModels = providers.parseCodexModelsCache(JSON.stringify({
		models: [
			{ slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", visibility: "list", input_modalities: ["text", "image"], description: "Our most capable model." },
			{ slug: "gpt-6-luna", display_name: "GPT-6-Luna", visibility: "list", input_modalities: ["text", "image"], description: "Fast and affordable model for easier tasks." },
			{ slug: "gpt-hidden", display_name: "Hidden", visibility: "hide", input_modalities: ["text", "image"] },
			{ slug: "text-only", display_name: "Text Only", visibility: "list", input_modalities: ["text"] },
		],
	}));
	assert.equal(codexModels.length, 2);
	assert.equal(codexModels[0].id, "gpt-6-luna", "affordable Codex model should sort first");

	const codexErr = providers.parseCodexJsonl('{"type":"thread.started"}\n{"type":"turn.failed","error":{"message":"Model not supported."}}\n');
	assert.equal(codexErr.error, "Model not supported.");

	const choices = providers.buildModelChoices(
		{ providerPreset: "codex_cli", protocol: "codex_cli", apiBase: "", model: "gpt-6-luna" },
		llmConfigs,
		codexModels
	);
	assert.ok(choices.forCurrentBackend.some((m) => m.id === "gpt-6-luna"));
	assert.ok(choices.forCurrentBackend.some((m) => m.id === "gpt-6.3-astra"));
	assert.equal(choices.otherBackends.length, 1);
	assert.equal(choices.otherBackends[0].protocol, "agy_cli");
});

test("URL_OR_EMAIL_RE stays linear on 50k-char unspaced strings and still filters emails", () => {
	const longUnspaced = "a".repeat(50000);
	const block = {
		type: "paragraph",
		anchor: { pageRects: [[0, 10, 10, 100, 20]] },
		content: [{ text: longUnspaced, anchor: { pageRects: [[0, 10, 10, 100, 20]] } }],
	};
	const t0 = Date.now();
	const found = formulas.detectInlineFormulasInBlock(block, [0]);
	const elapsed = Date.now() - t0;
	assert.equal(found.length, 0);
	assert.ok(elapsed < 100, `Expected linear-time scan (<100ms), took ${elapsed}ms`);

	const emailBlock = {
		type: "paragraph",
		anchor: { pageRects: [[0, 10, 10, 100, 20]] },
		content: [{ text: "Contact author@example.com for α + β = γ", anchor: { pageRects: [[0, 10, 10, 100, 20]] } }],
	};
	assert.equal(formulas.detectInlineFormulasInBlock(emailBlock, [0]).length, 0, "emails must still be skipped");
	assert.equal(formulas.looksLikeMisclassifiedDisplayEquation({
		type: "paragraph",
		content: [{ text: "x@y.org = α + β" }],
	}), false, "display fallback must still skip emails");
});

test("cacheStore caps in-memory docs with LRU eviction and writes compact JSON", async () => {
	const disk = new Map();
	const store = cache.createCacheStore({
		dir: "/mem-cap",
		maxMemoryDocs: 3,
		joinPath: (a, b) => `${a}/${b}`,
		ensureDir: async () => {},
		readText: async (p) => disk.get(p) ?? null,
		writeText: async (p, text) => { disk.set(p, text); },
		removeFile: async (p) => { disk.delete(p); },
		listFiles: async () => [...disk.entries()].map(([p, text]) => ({
			path: p,
			name: p.split("/").pop(),
			size: Buffer.byteLength(text, "utf8"),
		})),
	});
	assert.equal(cache.MAX_MEMORY_DOCS, 8);

	for (let i = 1; i <= 5; i++) {
		await store.putFormulas(`doc-${i}`, "styleA", [
			{ key: `k${i}`, kind: "display", pageIndex: 0, rawText: `x_${i}`, spokenText: `x sub ${i}` },
		]);
	}
	await store.flush();
	assert.equal(store.memorySize(), 3, "memory Map should evict oldest docs above cap");

	// Compact JSON: no pretty-printing newlines
	const raw = disk.get("/mem-cap/doc-5.json");
	assert.ok(raw && !raw.includes("\n  "), "cache JSON should be compact without indentation");

	// Evicted doc-1 still reloads cleanly from disk
	const entries1 = await store.getStyleEntries("doc-1", "styleA");
	assert.equal(entries1.k1, "x sub 1");
	assert.equal(store.memorySize(), 3, "reloading evicted doc keeps memory capped");
});

test("sprites caps oversized page canvas pixels while preserving normal page cropScale", async () => {
	// Normal US Letter page at scale 2.0 (1224 x 1584 = 1.94M px <= 16M) keeps exact requested scale
	assert.equal(sprites.computeEffectivePageScale(1224, 1584, 2.0), 2.0);

	// Oversized poster/CAD page (e.g. 6000x6000 pts at scale 2.0 -> 12000x12000 = 144M px) is capped <= 16M px
	const createdCanvases = [];
	const mockCtx = {
		fillStyle: "",
		fillRect() {},
		drawImage() {},
		getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }),
	};
	const mockDoc = {
		createElement(tag) {
			assert.equal(tag, "canvas");
			const c = {
				width: 0,
				height: 0,
				maxWidth: 0,
				maxHeight: 0,
				getContext: () => mockCtx,
			};
			const orig = c;
			const proxy = new Proxy(orig, {
				set(target, prop, val) {
					target[prop] = val;
					if (prop === "width" && val > target.maxWidth) target.maxWidth = val;
					if (prop === "height" && val > target.maxHeight) target.maxHeight = val;
					return true;
				},
			});
			createdCanvases.push(proxy);
			return proxy;
		},
	};
	const mockPdfDoc = {
		async getPage() {
			return {
				getViewport: ({ scale }) => ({
					scale,
					width: 6000 * scale,
					height: 6000 * scale,
					convertToViewportRectangle: ([x1, y1, x2, y2]) => [x1 * scale, y1 * scale, x2 * scale, y2 * scale],
				}),
				render: () => ({ promise: Promise.resolve() }),
				cleanup() {},
			};
		},
	};
	const crops = await sprites.renderAndCropPageFormulas(
		mockPdfDoc,
		0,
		[{ key: "f1", kind: "display", pageRects: [[0, 100, 100, 300, 150]], cropRect: [0, 100, 100, 300, 150] }],
		mockDoc,
		{ cropScale: 2.0 }
	);
	assert.equal(crops.length, 1);
	const pageCanvas = createdCanvases[0];
	assert.ok(
		pageCanvas.maxWidth * pageCanvas.maxHeight <= sprites.MAX_PAGE_CANVAS_PIXELS,
		`pageCanvas ${pageCanvas.maxWidth}x${pageCanvas.maxHeight} must stay <= ${sprites.MAX_PAGE_CANVAS_PIXELS} pixels`
	);
	assert.equal(pageCanvas.width, 0, "pageCanvas must be released after render");
	sprites.releaseCrops(crops);
});

test("extractFormulasFromSDTAsync and applyDescriptionsToSDTAsync match sync output and short-circuit block pageRects", async () => {
	// Include a corrupted/poisoned textMap getter on a child node of a block that ALREADY has block.anchor.pageRects
	let textMapAccessed = false;
	const poisonedNode = {
		text: "E = mc²",
		anchor: {
			get textMap() {
				textMapAccessed = true;
				return "0,0,0,10,10";
			},
		},
	};
	const structure = {
		content: [
			{
				type: "math",
				anchor: { pageRects: [[0, 50, 100, 200, 130]] },
				content: [poisonedNode],
			},
			{
				type: "paragraph",
				anchor: { pageRects: [[1, 50, 200, 400, 220]] },
				content: [{ text: "We observe α + β = γ in practice.", anchor: { pageRects: [[1, 50, 200, 400, 220]] } }],
			},
		],
	};

	const syncFound = formulas.extractFormulasFromSDT(structure);
	assert.equal(textMapAccessed, false, "collectBlockPageRects should short-circuit when block.anchor.pageRects exists");
	const asyncFound = await formulas.extractFormulasFromSDTAsync(structure, { yieldEvery: 16 });
	assert.deepEqual(asyncFound, syncFound);

	const descMap = {};
	for (const f of asyncFound) descMap[f.key] = `spoken ${f.rawText}`;
	const applied = await formulas.applyDescriptionsToSDTAsync(structure, asyncFound, descMap, { yieldEvery: 16 });
	assert.equal(applied.totalApplied, asyncFound.length);
	assert.equal(structure.content[0].content[0].text, "spoken E = mc²");
	applied.restore();
	assert.equal(structure.content[0].content[0].text, "E = mc²");
});

test("hyphenated math compounds avoid detached minus speech across ASCII, kerning-space, and Unicode minus", () => {
	const checkCase = (nodes, expectedText, expectedRaw = ["θ"]) => {
		const block = { type: "paragraph", flowClass: "body", content: nodes };
		const found = formulas.detectInlineFormulasInBlock(block, [0]);
		assert.deepEqual(found.map((f) => f.rawText), expectedRaw);
		const reps = found.map((f) => ({
			start: f.start,
			end: f.end,
			spokenText: lexicon.trySpeakSimpleFormula(f)?.spokenText || "SPOKEN",
			pageRects: f.pageRects,
		}));
		const replaced = formulas.buildInlineReplacedNodes(block, reps);
		assert.equal(replaced.map((n) => n.text).join(""), expectedText);
		for (const node of replaced) {
			if (node.anchor?.textMap) {
				const nonWs = node.text.replace(/\s+/g, "").length;
				const runCount = formulas.buildRunData(formulas.parseTextMap(node.anchor.textMap)).length;
				assert.equal(runCount, nonWs, `textMap mismatch on "${node.text}"`);
			}
		}
	};

	// Standard ASCII hyphen (`i.e., θ-differentiable,`)
	checkCase([
		makeTextNode("i.e., ", null, 0, 72, 600),
		makeTextNode("θ", { italic: true }, 0, 102, 600),
		makeTextNode("-differentiable,", null, 0, 110, 600),
	], "i.e., theta-differentiable,");

	// Stray PDF italic-kerning space before compound hyphen (`i.e., θ -differentiable,`)
	checkCase([
		makeTextNode("i.e., ", null, 0, 72, 600),
		makeTextNode("θ", { italic: true }, 0, 102, 600),
		makeTextNode(" -differentiable,", null, 0, 112, 600),
	], "i.e., theta-differentiable,");

	// Unicode minus U+2212 used as compound hyphen (`i.e., θ−differentiable,`)
	checkCase([
		makeTextNode("i.e., ", null, 0, 72, 600),
		makeTextNode("θ", { italic: true }, 0, 102, 600),
		makeTextNode("−differentiable,", null, 0, 110, 600),
	], "i.e., theta-differentiable,");

	// Left-hyphenated prefix (`a non-θ term`) and superscript compound (`L^2-norm`)
	checkCase([
		makeTextNode("a non-", null, 0, 72, 600),
		makeTextNode("θ", { italic: true }, 0, 108, 600),
		makeTextNode(" term", null, 0, 116, 600),
	], "a non-theta term");

	checkCase([
		makeTextNode("the ", null, 0, 72, 600),
		makeTextNode("L", { italic: true }, 0, 96, 600),
		makeTextNode("2", { sup: true }, 0, 102, 605),
		makeTextNode("-norm", null, 0, 108, 600),
	], "the ell two-norm", ["L2"]);

	// Real Unicode minus subtraction (`x − y` and `x−sin(x)`) must still be detected as math
	const subBlock = {
		type: "paragraph",
		flowClass: "body",
		content: [makeTextNode("Compute x − y and x−sin(x).", null, 0, 72, 600)],
	};
	const subFound = formulas.detectInlineFormulasInBlock(subBlock, [0]);
	assert.deepEqual(subFound.map((f) => f.rawText), ["x − y", "x−sin(x)"]);

	// JIT segment hot-update handles kerning space and Unicode minus compounds cleanly
	assert.equal(
		formulas.replaceInlineInSegmentText("i.e., θ -differentiable,", "θ", "theta", "i.e., [F] -differentiable,"),
		"i.e., theta-differentiable,"
	);
	assert.equal(
		formulas.replaceInlineInSegmentText("i.e., θ−differentiable,", "θ", "theta", "i.e., [F]−differentiable,"),
		"i.e., theta-differentiable,"
	);
});

test("Read Aloud overlay unmasks parenthesized internal cross-refs like (2.1) while keeping citations/footnotes elided", async () => {
	const structure = {
		content: [
			{
				type: "math",
				flowClass: "body",
				anchor: { pageRects: [[0, 150, 700, 400, 725]] },
				content: [makeTextNode("x + y = 1 (2.1)", null, 0, 150, 705)],
			},
			{
				type: "heading",
				flowClass: "body",
				content: [makeTextNode("Theorem 2.1", null, 0, 72, 660)],
			},
			{
				// Block with NO formulas: `(2.1)` and `(Theorem 2.1)` must still be unmasked,
				// while citations `[1]`, `(Smith, 2020)`, `(Jones)`, footnote `(3)`, and sup `1` stay masked.
				type: "paragraph",
				flowClass: "body",
				content: [
					makeTextNode("we have from (", null, 0, 72, 620),
					makeTextNode("2.1", null, 0, 140, 620, { refs: [[0]] }),
					makeTextNode(") and (", null, 0, 160, 620),
					makeTextNode("Theorem 2.1", null, 0, 195, 620, { refs: [[1]] }),
					makeTextNode(") the relationship [", null, 0, 260, 620),
					makeTextNode("1", null, 0, 360, 620, { refs: [[6]] }),
					makeTextNode("] (", null, 0, 368, 620),
					makeTextNode("Smith, 2020", null, 0, 380, 620, { refs: [[6]] }),
					makeTextNode(") (", null, 0, 448, 620),
					makeTextNode("Jones", null, 0, 460, 620, { refs: [[7]] }),
					makeTextNode(") (", null, 0, 495, 620),
					makeTextNode("3", null, 0, 506, 620, { refs: [[4]] }),
					makeTextNode(")", null, 0, 514, 620),
					makeTextNode("1", { sup: true }, 0, 520, 625, { refs: [[0]] }),
					makeTextNode(".", null, 0, 526, 620),
				],
			},
			{
				// Block with BOTH an inline formula AND an equation ref `(2.1)`
				type: "paragraph",
				flowClass: "body",
				content: [
					makeTextNode("Since ", null, 0, 72, 580),
					makeTextNode("θ", { italic: true }, 0, 108, 580),
					makeTextNode("-differentiable, (", null, 0, 116, 580),
					makeTextNode("2.1", null, 0, 210, 580, { refs: [[0]] }),
					makeTextNode(") holds.", null, 0, 230, 580),
				],
			},
			{
				type: "note",
				flowClass: "body",
				content: [makeTextNode("3. A footnote explaining details.", null, 0, 72, 120)],
			},
			{
				type: "heading",
				flowClass: "body",
				content: [makeTextNode("References", null, 1, 72, 720)],
			},
			{
				type: "paragraph",
				flowClass: "body",
				reference: true,
				content: [makeTextNode("[1] Smith (2020). Paper title.", null, 1, 72, 690)],
			},
			{
				// Unmarked bibliography entry after References heading
				type: "paragraph",
				flowClass: "body",
				content: [makeTextNode("Jones. Another paper.", null, 1, 72, 660)],
			},
		],
	};

	const origP2 = structure.content[2].content;
	const origP3 = structure.content[3].content;

	// Case 1: Even with empty descriptions map, non-citation parenthesized refs are unmasked
	const appliedEmpty = await formulas.applyDescriptionsToSDTAsync(structure, [], {});
	assert.equal(appliedEmpty.totalApplied, 0);
	assert.equal(appliedEmpty.unmaskedRefs, 3, "should unmask (2.1), (Theorem 2.1), and (2.1) in block 3");

	const p2 = structure.content[2].content;
	assert.equal(p2[1].refs, undefined, "(2.1) must have refs omitted so Zotero does not elide it");
	assert.equal(p2[3].refs, undefined, "(Theorem 2.1) must have refs omitted");
	assert.ok(p2[1].anchor?.textMap, "(2.1) must keep its textMap for word highlighting");
	assert.deepEqual(p2[5].refs, [[6]], "[1] bracket citation must keep refs");
	assert.deepEqual(p2[7].refs, [[6]], "(Smith, 2020) bibliography citation must keep refs");
	assert.deepEqual(p2[9].refs, [[7]], "(Jones) pointing after References heading must keep refs");
	assert.deepEqual(p2[11].refs, [[4]], "(3) pointing to note block must keep refs");
	assert.deepEqual(p2[13].refs, [[0]], "superscript ref marker must keep refs");

	appliedEmpty.restore();
	assert.equal(structure.content[2].content, origP2);
	assert.equal(structure.content[3].content, origP3);
	assert.deepEqual(structure.content[2].content[1].refs, [[0]], "restore() must bring back original refs");

	// Case 2: Combined inline formula + equation ref `(2.1)` in the same paragraph
	const found = formulas.extractFormulasFromSDT(structure);
	const thetaF = found.find((f) => f.kind === "inline" && f.rawText === "θ");
	assert.ok(thetaF);
	const appliedMixed = formulas.applyDescriptionsToSDT(structure, found, { [thetaF.key]: "theta" });
	assert.equal(appliedMixed.inlineApplied, 1);
	assert.equal(appliedMixed.unmaskedRefs, 3);
	assert.equal(formulas.getBlockFullText(structure.content[3]), "Since theta-differentiable, (2.1) holds.");
	const eqNodeInP3 = structure.content[3].content.find((n) => n.text === "2.1");
	assert.ok(eqNodeInP3 && eqNodeInP3.refs === undefined, "(2.1) in mixed formula block must also be unmasked");
	appliedMixed.restore();
	assert.equal(structure.content[3].content, origP3);

	// System prompt keeps inline equation refs while omitting trailing display equation numbers
	const sysPrompt = styles.buildSystemPrompt({ stylePreset: "natural" });
	assert.ok(sysPrompt.includes("keep inline equation references like (2.1)"));
	assert.ok(sysPrompt.includes("Display equations: omit trailing margin equation numbers"));
});

test("agy_cli omits conflicting --effort when model already specifies a tier or orchestrator", async () => {
	const runs = [];
	const mockRunner = {
		writeTempBinary: async (prefix, ext) => `/tmp/${prefix}${ext}`,
		removeTempFile: async () => {},
		dirname: () => "/tmp",
		basename: (p) => p.split("/").pop(),
		run: async (req) => {
			runs.push(req.args);
			return {
				exitCode: 0,
				stdout: JSON.stringify({ response: '{"F1": "ok"}', is_error: false }),
				stderr: "",
			};
		},
	};
	const dataUrl = "data:image/png;base64,iVBORw0KGgo=";

	// Suffixed models (`-medium`, `-high`, `-low`) and orchestrator must NOT pass `--effort`
	for (const model of ["gemini-helium-medium", "gemini-4-neon-high", "gemini-4-hydrogen-low", "gemini-pro-orchestrator"]) {
		runs.length = 0;
		await providers.callVisionModel({
			protocol: "agy_cli",
			model,
			systemPrompt: "SYS",
			userPrompt: "USR",
			imageDataUrls: [dataUrl],
			cliRunner: mockRunner,
		});
		assert.equal(runs.length, 1);
		assert.ok(runs[0].includes("--model") && runs[0].includes(model));
		assert.ok(!runs[0].includes("--effort"), `model "${model}" must not pass --effort`);
	}

	// Empty model (CLI default) still passes `--effort low`
	runs.length = 0;
	await providers.callVisionModel({
		protocol: "agy_cli",
		model: "",
		systemPrompt: "SYS",
		userPrompt: "USR",
		imageDataUrls: [dataUrl],
		cliRunner: mockRunner,
	});
	assert.equal(runs.length, 1);
	assert.ok(runs[0].includes("--effort") && runs[0][runs[0].indexOf("--effort") + 1] === "low");
	assert.ok(!runs[0].includes("--model"));
});

test("detects inline math inside Zotero SDT list items and headings, including Hebrew aleph and <=/>= variants", () => {
	const structure = {
		content: [
			{
				type: "heading",
				flowClass: "body",
				content: [makeTextNode("5. AM = LM for character density ⩽ ℵ1", null, 1, 72, 740)],
			},
			{
				// Zotero SDT list: real SDT items inside `type: "list"` have `type: "listitem"` (no underscore!)
				type: "list",
				ordered: true,
				flowClass: "body",
				content: [
					{
						type: "listitem",
						content: [
							makeTextNode("For a C", { italic: true }, 1, 72, 700),
							makeTextNode("*", { sup: true }, 1, 114, 705),
							makeTextNode("-algebra with character density at most א", { italic: true }, 1, 120, 700),
							makeTextNode("1", { sub: true }, 1, 320, 697),
							makeTextNode(", AM and LM are equivalent.", { italic: true }, 1, 326, 700),
						],
					},
					{
						type: "listitem",
						content: [
							makeTextNode("For every cardinal κ > א1, there exists a unital LM algebra.", { italic: true }, 1, 72, 670),
						],
					},
					{
						// Missing `⩾` glyph in PDF text extraction leaves two spaces between κ and א1
						type: "listitem",
						content: [
							makeTextNode("For every cardinal κ  א1, there exists a unital AM algebra.", { italic: true }, 1, 72, 640),
						],
					},
					{
						// Typeless item under `list` also supported
						content: [
							makeTextNode("And also ℵ0 holds.", { italic: true }, 1, 72, 620),
						],
					},
				],
			},
			{
				// Multi-letter Hebrew prose must NOT be falsely flagged as math
				type: "paragraph",
				flowClass: "body",
				content: [makeTextNode("Hebrew word שלום אב should stay prose.", null, 1, 72, 600)],
			},
			{
				// Structured multi-row table cells (typeless under `table`) must NOT be scanned as inline math
				type: "table",
				flowClass: "body",
				content: [
					{
						content: [
							{ content: [makeTextNode("α > 0", null, 1, 72, 540)] },
						],
					},
				],
			},
		],
	};

	const found = formulas.extractFormulasFromSDT(structure);
	const rawList = found.map((f) => f.rawText);
	assert.ok(rawList.some((r) => r.includes("⩽ ℵ1")), `heading math missed: ${JSON.stringify(rawList)}`);
	assert.ok(rawList.includes("א1"), `list item (1) aleph_1 missed: ${JSON.stringify(rawList)}`);
	assert.ok(rawList.includes("κ > א1"), `list item (2) κ > א1 missed: ${JSON.stringify(rawList)}`);
	assert.ok(rawList.includes("κ  א1"), `list item (3) missing-glyph κ  א1 must merge into one Vision span: ${JSON.stringify(rawList)}`);
	assert.ok(!rawList.some((r) => r.includes("שלום") || r.includes("אב")), `Hebrew prose falsely flagged: ${JSON.stringify(rawList)}`);
	assert.ok(!rawList.includes("α > 0"), `Structured table cell must not be scanned as inline math: ${JSON.stringify(rawList)}`);

	// Local lexicon speaks aleph_0 / aleph_1 and κ > ℵ_1 / κ ⩾ ℵ_1 cleanly, while deferring broken `κ  א1` to Vision LLM
	const fAleph1 = found.find((f) => f.rawText === "א1");
	const fGt = found.find((f) => f.rawText === "κ > א1");
	const fMissingOp = found.find((f) => f.rawText === "κ  א1");
	assert.equal(lexicon.trySpeakSimpleFormula(fAleph1).spokenText, "aleph one");
	assert.equal(lexicon.trySpeakSimpleFormula(fGt).spokenText, "kappa is greater than aleph one");
	assert.equal(lexicon.trySpeakSimpleFormula(fMissingOp), null, "missing operator span must go to Vision LLM");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "κ ⩾ ℵ_1" }).spokenText, "kappa is at least aleph one");
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", styledText: "ℵ_0" }).spokenText, "aleph null");

	// Overlay applies cleanly onto typeless Zotero SDT list items and restores cleanly
	const origItem1 = structure.content[1].content[1].content;
	const applied = formulas.applyDescriptionsToSDT(structure, found, { [fGt.key]: "kappa is greater than aleph one" });
	assert.equal(applied.inlineApplied, 1);
	assert.equal(
		formulas.getBlockFullText(structure.content[1].content[1]),
		"For every cardinal kappa is greater than aleph one, there exists a unital LM algebra."
	);
	applied.restore();
	assert.equal(structure.content[1].content[1].content, origItem1);
});

test("keeps inline tuples and sequences with ASCII ellipses (...) or (. . .) as a single formula span", () => {
	// `A given map g = (g^1, ..., g^k)` and spaced `. . .`
	for (const dots of [", ..., ", ", . . . , ", ", …, "]) {
		const block = {
			type: "paragraph",
			flowClass: "body",
			content: [
				makeTextNode("A given map ", null, 0, 72, 600),
				makeTextNode("g", { italic: true }, 0, 140, 600),
				makeTextNode(" = (", null, 0, 148, 600),
				makeTextNode("g", { italic: true }, 0, 168, 600),
				makeTextNode("1", { sup: true }, 0, 174, 605),
				makeTextNode(dots, null, 0, 180, 600),
				makeTextNode("g", { italic: true }, 0, 210, 600),
				makeTextNode("k", { italic: true, sup: true }, 0, 216, 605),
				makeTextNode(")", null, 0, 222, 600),
			],
		};
		const found = formulas.detectInlineFormulasInBlock(block, [0]);
		assert.equal(found.length, 1, `Expected 1 span for "${dots}", got: ${JSON.stringify(found.map((f) => f.rawText))}`);
		assert.equal(found[0].rawText, `g = (g1${dots}gk)`);
		assert.equal(found[0].styledText, `g = (g^1${dots}g^k)`);
	}

	// Index ranges with ASCII ellipsis: `For i = 1, ..., k, let y_i = 0.`
	const rangeBlock = {
		type: "paragraph",
		flowClass: "body",
		content: [
			makeTextNode("For ", null, 0, 72, 580),
			makeTextNode("i", { italic: true }, 0, 96, 580),
			makeTextNode(" = 1, ..., k, let ", null, 0, 102, 580),
			makeTextNode("y", { italic: true }, 0, 210, 580),
			makeTextNode("i", { italic: true, sub: true }, 0, 216, 577),
			makeTextNode(" = 0.", null, 0, 222, 580),
		],
	};
	const rangeFound = formulas.detectInlineFormulasInBlock(rangeBlock, [0]);
	assert.deepEqual(rangeFound.map((f) => f.rawText), ["i = 1, ..., k", "yi = 0"]);

	// Prose ellipses must NEVER be flagged as math, and trailing prose ellipsis is not swallowed
	const proseBlock = {
		type: "paragraph",
		flowClass: "body",
		content: [makeTextNode("Wait... what happened? And we get x", null, 0, 72, 550), makeTextNode("n", { sub: true }, 0, 280, 547), makeTextNode("...", null, 0, 286, 550)],
	};
	assert.deepEqual(formulas.detectInlineFormulasInBlock(proseBlock, [0]).map((f) => f.rawText), ["xn"]);
});

test("prose pronunciation overlay fixes math names/abbreviations cleanly, preserves textMap, and restores", async () => {
	// Context-guarded Lie -> Lee without touching English verb "lie"
	assert.equal(
		lexicon.applyProsePronunciationsToText("Every compact Lie group and its Lie algebra lie in a Lie-algebraic family by Lie's theorem (Sophus Lie)."),
		"Every compact Lee group and its Lee algebra lie in a Lee-algebraic family by Lee's theorem (Sophus Lee)."
	);
	// Mathematician names & math terms
	assert.equal(
		lexicon.applyProsePronunciationsToText("By Euler, Cauchy, Lebesgue, Galois, Dirichlet, Fréchet, Poincaré, and Itô, the chi-squared arXiv note holds."),
		"By Oiler, Coshee, Lebeg, Galwah, Dirishlay, Freshay, Pwan-ka-ray, and Eeto, the kai-squared archive note holds."
	);
	// Abbreviations + smart sentence-ending period preservation + non-math guards
	assert.equal(
		lexicon.applyProsePronunciationsToText("This holds iff it converges a.e. on X and a.s. Next, w.r.t. Eq. (2.1) and Thm. 3, WLOG s.t. St. Petersburg holds."),
		"This holds if and only if it converges almost everywhere on X and almost surely. Next, with respect to Equation (2.1) and Theorem 3, without loss of generality such that St. Petersburg holds."
	);

	// Full SDT overlay combines prose pronunciation fixes + inline formulas + (2.1) unmasking + skips bibliography
	const structure = {
		content: [
			{
				type: "math",
				flowClass: "body",
				anchor: { pageRects: [[0, 150, 720, 400, 745]] },
				content: [makeTextNode("x = 0 (2.1)", null, 0, 150, 725)],
			},
			{
				// Pure prose paragraph (no formulas)
				type: "paragraph",
				flowClass: "body",
				content: [
					makeTextNode("From Eq. (", null, 0, 72, 660),
					makeTextNode("2.1", null, 0, 128, 660, { refs: [[0]] }),
					makeTextNode("), the Lie group acts w.r.t. Lebesgue measure a.e.", null, 0, 148, 660),
				],
			},
			{
				// Mixed formula + prose pronunciation
				type: "paragraph",
				flowClass: "body",
				content: [
					makeTextNode("A ", null, 0, 72, 620),
					makeTextNode("θ", { italic: true }, 0, 84, 620),
					makeTextNode("-differentiable Cauchy map on a Lie algebra.", null, 0, 92, 620),
				],
			},
			{
				type: "heading",
				flowClass: "body",
				content: [makeTextNode("References", null, 1, 72, 720)],
			},
			{
				// Bibliography entries must NOT be rewritten
				type: "paragraph",
				flowClass: "body",
				reference: true,
				content: [makeTextNode("[1] S. Lie, Cauchy and Euler on Lie groups.", null, 1, 72, 690)],
			},
		],
	};

	const orig1 = structure.content[1].content;
	const orig2 = structure.content[2].content;
	const origBib = structure.content[4].content;

	const found = formulas.extractFormulasFromSDT(structure);
	const thetaF = found.find((f) => f.kind === "inline" && f.rawText === "θ");
	assert.ok(thetaF);

	const applied = await formulas.applyDescriptionsToSDTAsync(
		structure,
		found,
		{ [thetaF.key]: "theta" },
		{ findProseFixes: lexicon.findProsePronunciationFixes }
	);
	assert.ok(applied.proseFixed >= 6, `Expected >= 6 prose fixes, got ${applied.proseFixed}`);
	assert.equal(applied.unmaskedRefs, 1);
	assert.equal(
		formulas.getBlockFullText(structure.content[1]),
		"From Equation (2.1), the Lee group acts with respect to Lebeg measure almost everywhere."
	);
	assert.equal(
		formulas.getBlockFullText(structure.content[2]),
		"A theta-differentiable Coshee map on a Lee algebra."
	);
	// Every remaining textMap node preserves exact non-whitespace glyph counts
	for (const block of [structure.content[1], structure.content[2]]) {
		for (const node of block.content) {
			if (node.anchor?.textMap) {
				const nonWs = node.text.replace(/\s+/g, "").length;
				const runCount = formulas.buildRunData(formulas.parseTextMap(node.anchor.textMap)).length;
				assert.equal(runCount, nonWs, `textMap mismatch on "${node.text}"`);
			}
		}
	}
	// Bibliography untouched
	assert.equal(structure.content[4].content, origBib);

	// Clean restore puts back exact original arrays ("Lie", "Eq.", "Lebesgue", refs)
	applied.restore();
	assert.equal(structure.content[1].content, orig1);
	assert.equal(structure.content[2].content, orig2);
	assert.equal(formulas.getBlockFullText(structure.content[1]), "From Eq. (2.1), the Lie group acts w.r.t. Lebesgue measure a.e.");
});

test("supports independent Formula Style and Table Style presets without invalidating formula cache", () => {
	const fNat = styles.resolveStylePrompt({ stylePreset: "natural" });
	const tExplain = styles.resolveTableStylePrompt({ stylePreset: "natural", tableStylePreset: "explain" }, fNat);
	const tLiteral = styles.resolveTableStylePrompt({ stylePreset: "natural", tableStylePreset: "literal" }, fNat);
	const tMatch = styles.resolveTableStylePrompt({ stylePreset: "natural", tableStylePreset: "match" }, fNat);
	const tDefault = styles.resolveTableStylePrompt({ stylePreset: "natural" }, fNat);
	const tCustom = styles.resolveTableStylePrompt({
		stylePreset: "natural",
		tableStylePreset: "custom",
		tableCustomPrompt: "Explain the economic intuition of every table.",
	}, fNat);

	// Changing table style leaves formula styleHash untouched, while giving tables their own bucket
	assert.equal(fNat.styleHash, styles.resolveStylePrompt({ stylePreset: "natural", tableStylePreset: "explain" }).styleHash);
	assert.equal(tExplain.styleHash, "tbl-explain");
	assert.ok(styles.resolveTableStylePrompt({ stylePreset: "natural", tableStylePreset: "explain", extraInstructions: "Speak in German" }).styleHash.startsWith("tbl-explain-x"));
	assert.notEqual(tExplain.styleHash, fNat.styleHash);
	assert.notEqual(tExplain.styleHash, tLiteral.styleHash);
	assert.equal(tMatch.styleHash, fNat.styleHash, "match mode shares formula cache bucket for backward compatibility");
	assert.equal(tDefault.styleHash, fNat.styleHash);
	assert.ok(tCustom.styleHash.startsWith("tbl-custom-"));

	// System prompt combines Natural formulas + Explain & Reflect tables
	const sys = styles.buildSystemPrompt({ stylePreset: "natural", tableStylePreset: "explain" }, { hasTables: true });
	assert.ok(sys.includes("Speak formulas naturally for TTS"));
	assert.ok(sys.includes("Explain and reflect on the table"));
	assert.ok(sys.includes("do NOT read cells line by line"));

	// Custom table prompt appears in system prompt for table batches only
	const customSysWithTbl = styles.buildSystemPrompt({
		stylePreset: "natural",
		tableStylePreset: "custom",
		tableCustomPrompt: "Explain the economic intuition of every table.",
	}, { hasTables: true });
	const customSysNoTbl = styles.buildSystemPrompt({
		stylePreset: "natural",
		tableStylePreset: "custom",
		tableCustomPrompt: "Explain the economic intuition of every table.",
	}, { hasTables: false });
	assert.ok(customSysWithTbl.includes("Explain the economic intuition of every table."));
	assert.ok(!customSysNoTbl.includes("Explain the economic intuition of every table."));
});

test("estimateBatchTokenUsage & formatPreRunEstimate account for cache, local lexicon, inline dedup, tables, and CLI batching", () => {
	const items = [
		{ key: "k1", kind: "inline", rawText: "θ", styledText: "θ" },                  // local lexicon (0 tok)
		{ key: "k2", kind: "inline", rawText: "x_n → x", styledText: "x_n → x" },      // local lexicon (0 tok)
		{ key: "k3", kind: "inline", rawText: "‖u‖_{L^2}", styledText: "‖u‖_{L^2}" },  // AI unique
		{ key: "k4", kind: "inline", rawText: "‖u‖_{L^2}", styledText: "‖u‖_{L^2}" },  // deduped against k3
		{ key: "k5", kind: "display", rawText: "∫ f(x) dx = 1" },                      // AI display
		{ key: "k6", kind: "table", rawText: "Method Acc Ours 95%" },                  // AI table
	];
	const baseOpts = {
		cfg: { protocol: "openai_chat_compat", stylePreset: "natural", tableStylePreset: "explain", batchSize: 28, useLocalLexicon: true },
		trySpeakSimpleFormula: lexicon.trySpeakSimpleFormula,
		buildSystemPrompt: styles.buildSystemPrompt,
	};

	// 1. Everything already cached -> 0 tokens
	const allCached = Object.fromEntries(items.map((it) => [it.key, { spokenText: "ok" }]));
	const estCached = providers.estimateBatchTokenUsage(items, { ...baseOpts, cachedRecords: allCached });
	assert.equal(estCached.totalTokens, 0);
	assert.equal(estCached.pendingCount, 0);
	assert.ok(providers.formatPreRunEstimate(estCached).includes("Already cached"));

	// 2. Only local-lexicon items pending -> 0 tokens
	const estLocalOnly = providers.estimateBatchTokenUsage(items.slice(0, 2), baseOpts);
	assert.equal(estLocalOnly.totalTokens, 0);
	assert.equal(estLocalOnly.localCount, 2);
	assert.equal(estLocalOnly.calls, 0);
	assert.ok(providers.formatPreRunEstimate(estLocalOnly).includes("0 tok"));
	assert.ok(providers.formatPreRunEstimate(estLocalOnly).includes("2 local"));

	// 3. Mixed batch with local + dedup + display + table
	const estMixed = providers.estimateBatchTokenUsage(items, baseOpts);
	assert.equal(estMixed.localCount, 2);
	assert.equal(estMixed.dedupEst, 1);
	assert.equal(estMixed.uniqueAiCount, 3);
	assert.equal(estMixed.calls, 1);
	assert.ok(estMixed.totalTokens > 500 && estMixed.totalTokens < 5000);
	const formatted = providers.formatPreRunEstimate(estMixed);
	assert.ok(formatted.includes("3 AI") && formatted.includes("1 dedup") && formatted.includes("2 local"), `Got: ${formatted}`);

	// 4. Force regeneration ignores cache, and CLI groups up to 3 sheets per call
	const manyDisplays = Array.from({ length: 40 }, (_, i) => ({ key: `d${i}`, kind: "display", rawText: `E_${i}` }));
	const estHttp = providers.estimateBatchTokenUsage(manyDisplays, { ...baseOpts, force: true, cachedRecords: allCached });
	const estCli = providers.estimateBatchTokenUsage(manyDisplays, {
		...baseOpts,
		cfg: { ...baseOpts.cfg, protocol: "agy_cli" },
		force: true,
	});
	assert.ok(estHttp.sheets >= 3);
	assert.ok(estCli.calls < estHttp.calls, "CLI 3-sheet bundling should estimate fewer calls than HTTP");
});

test("opt-in figure/image enhancement detects standalone and labeled figures, filters tiny icons, and overlays cleanly", () => {
	const structure = {
		content: [
			{
				// Tiny decorative icon (20x20 pt) -> must be skipped
				type: "image",
				flowClass: "auxiliary",
				anchor: { pageRects: [[0, 72, 740, 92, 760]] },
				content: [],
			},
			{
				// Standalone graphic with EMPTY content: [] (classic Zotero SDT figure block!)
				type: "image",
				flowClass: "auxiliary",
				anchor: { pageRects: [[1, 72, 420, 480, 680]] },
				content: [],
			},
			{
				type: "caption",
				flowClass: "body",
				content: [makeTextNode("Figure 1: Convergence rate across dimensions.", null, 1, 72, 400)],
			},
			{
				// Chart with embedded axis-tick text nodes
				type: "image",
				flowClass: "body",
				anchor: { pageRects: [[2, 80, 450, 460, 650]] },
				content: [makeTextNode("0 0.5 1.0 Loss Epoch", null, 2, 80, 455)],
			},
		],
	};

	// Off by default!
	assert.equal(formulas.extractFormulasFromSDT(structure).filter((f) => f.kind === "image").length, 0);

	// Enabled when includeImages: true
	const found = formulas.extractFormulasFromSDT(structure, { includeImages: true });
	const figs = found.filter((f) => f.kind === "image");
	assert.equal(figs.length, 2, `Expected 2 real figures (skipping tiny icon), got: ${figs.length}`);
	assert.equal(figs[0].pageIndex, 1);
	assert.ok(figs[0].context.includes("Caption: Figure 1: Convergence rate"));
	assert.equal(figs[1].pageIndex, 2);
	assert.equal(lexicon.trySpeakSimpleFormula(figs[0]), null);

	// Separate fig-* cache bucket & conditional system/user prompts
	const figStyle = styles.resolveImageStylePrompt({ imageStylePreset: "explain" });
	assert.equal(figStyle.styleHash, "fig-explain");
	assert.ok(styles.resolveImageStylePrompt({ imageStylePreset: "explain", extraInstructions: "Speak in German" }).styleHash.startsWith("fig-explain-x"));
	const sysNoImg = styles.buildSystemPrompt({ stylePreset: "natural" }, { hasTables: false, hasImages: false });
	const sysWithImg = styles.buildSystemPrompt({ stylePreset: "natural", imageStylePreset: "explain" }, { hasTables: false, hasImages: true });
	assert.ok(!sysNoImg.includes("orange=figure"));
	assert.ok(sysWithImg.includes("orange=figure"));
	assert.ok(sysWithImg.includes("decorative publisher logo"));
	const userPrompt = styles.buildBatchUserPrompt([{ badge: "F1", kind: "image", context: figs[0].context }]);
	assert.ok(userPrompt.includes("F1(G): Caption: Figure 1"));

	// Contact sheet planner scales figures cleanly & token estimator accounts for figures
	const planned = sprites.planContactSheetBatches([
		{ formula: figs[0], width: 1200, height: 900 },
	]);
	assert.equal(planned.length, 1);
	assert.ok(planned[0].height <= 1040);
	const est = providers.estimateBatchTokenUsage(figs, {
		cfg: { protocol: "openai_chat_compat", stylePreset: "natural", imageStylePreset: "explain" },
		buildSystemPrompt: styles.buildSystemPrompt,
	});
	assert.equal(est.uniqueAiCount, 2);
	assert.ok(est.totalTokens > 800);

	// Overlay populates empty standalone image block, skips "" decorative response cleanly, and restores []
	const origEmpty = structure.content[1].content;
	const origLabeled = structure.content[3].content;
	const applied = formulas.applyDescriptionsToSDT(structure, found, {
		[figs[0].key]: "The plot compares convergence rates across dimensions and shows exponential decay.",
		[figs[1].key]: "",
	});
	assert.equal(applied.imageApplied, 2);
	assert.equal(structure.content[1].content[0].text, "The plot compares convergence rates across dimensions and shows exponential decay.");
	assert.deepEqual(structure.content[1].content[0].anchor.pageRects, [[1, 72, 420, 480, 680]]);
	assert.equal(structure.content[3].content[0].text, " ", "empty response must turn into silent whitespace");

	applied.restore();
	assert.equal(structure.content[1].content, origEmpty);
	assert.equal(structure.content[3].content, origLabeled);
});

test("orderPageIndicesFromStart prioritizes current page first and wraps remaining pages cleanly", () => {
	assert.deepEqual(formulas.orderPageIndicesFromStart([5, 0, 2, 1, 4, 3, 2], 3), [3, 4, 5, 0, 1, 2]);
	assert.deepEqual(formulas.orderPageIndicesFromStart([0, 1, 2, 3], 0), [0, 1, 2, 3]);
	assert.deepEqual(formulas.orderPageIndicesFromStart([0, 1, 2, 3], 10), [0, 1, 2, 3]);
	assert.deepEqual(formulas.orderPageIndicesFromStart([1, 4, 7, 9], 5), [7, 9, 1, 4]);
	assert.deepEqual(formulas.orderPageIndicesFromStart([3, 1, 2], null), [1, 2, 3]);
	assert.deepEqual(formulas.orderPageIndicesFromStart([], 2), []);
});

test("hotUpdateSegmentsList streams batches live without touching active playback, repeating tables, or clobbering sibling blocks", () => {
	const mkSeg = (pageIndex, posStart, text) => ({
		sourcePosition: { pageIndex },
		position: { start: posStart },
		text,
	});
	const segs = [
		mkSeg(2, [0, 0], "Active sentence with α."),         // idx 0 (active)
		mkSeg(2, [1, 0], "Next sentence with α."),           // idx 1 (active + 1, untouched)
		mkSeg(2, [2, 0], "Upcoming sentence with α here."),  // idx 2 (inline update)
		mkSeg(2, [3, 0], "Row 1 of table"),                  // idx 3 (table seg 1 -> spoken)
		mkSeg(2, [3, 1], "Row 2 of table"),                  // idx 4 (table seg 2 -> silenced)
		mkSeg(2, [5, 0, 0], "Sibling list item 1"),          // idx 5 (nested list sibling -> untouched)
		mkSeg(2, [5, 1, 0], "x^2 + y^2 = 1"),                // idx 6 (nested display eq -> spoken)
		mkSeg(2, [5, 2, 0], "Sibling list item 3"),          // idx 7 (nested list sibling -> untouched)
		mkSeg(3, [2, 0], "Page 4 sentence with α here."),    // idx 8 (different page -> untouched)
	];
	const pageFormulas = [
		{ key: "k0", kind: "inline", blockRef: [0], rawText: "α", context: "Active sentence with [F]." },
		{ key: "k1", kind: "inline", blockRef: [1], rawText: "α", context: "Next sentence with [F]." },
		{ key: "k2", kind: "inline", blockRef: [2], rawText: "α", context: "Upcoming sentence with [F] here." },
		{ key: "k3", kind: "table", blockRef: [3], rawText: "Row 1 Row 2" },
		{ key: "k4", kind: "display", blockRef: [5, 1], rawText: "x^2 + y^2 = 1" },
	];
	const desc = {
		k0: "alpha",
		k1: "alpha",
		k2: "alpha",
		k3: "The table summarizes two rows of results.",
		k4: "x squared plus y squared equals one",
	};

	const changed = formulas.hotUpdateSegmentsList(segs, 0, 2, desc, pageFormulas);
	assert.equal(changed, 4);
	assert.equal(segs[0].text, "Active sentence with α.", "active segment must stay untouched");
	assert.equal(segs[1].text, "Next sentence with α.", "activeIdx + 1 must stay untouched");
	assert.equal(segs[2].text, "Upcoming sentence with alpha here.");
	assert.equal(segs[3].text, "The table summarizes two rows of results.");
	assert.equal(segs[4].text, " ", "second segment of same table must be silenced so it is not read twice");
	assert.equal(segs[5].text, "Sibling list item 1", "sibling list item before nested equation must stay untouched");
	assert.equal(segs[6].text, "x squared plus y squared equals one");
	assert.equal(segs[7].text, "Sibling list item 3", "sibling list item after nested equation must stay untouched");
	assert.equal(segs[8].text, "Page 4 sentence with α here.", "other page must stay untouched");

	// When activeIdx is -1 (playback not started on a segment yet), index 0 is eligible
	const segsUnstarted = [mkSeg(2, [0, 0], "Active sentence with α.")];
	const changedUnstarted = formulas.hotUpdateSegmentsList(segsUnstarted, -1, 2, desc, [pageFormulas[0]]);
	assert.equal(changedUnstarted, 1);
	assert.equal(segsUnstarted[0].text, "Active sentence with alpha.");
});

test("playback slowdown classifies display, table, figure, and formula-heavy sentences and computes relative/capped/both speeds", () => {
	const mkSeg = (pageIndex, posStart, text) => ({
		sourcePosition: { pageIndex },
		position: { start: posStart },
		text,
	});
	const items = [
		{ key: "d1", kind: "display", pageIndex: 0, blockRef: [1], rawText: "∫ f(x) dx = 1" },
		{ key: "t1", kind: "table", pageIndex: 0, blockRef: [2], rawText: "A 1 B 2" },
		{ key: "g1", kind: "image", pageIndex: 0, blockRef: [3], rawText: "[Figure]" },
		{ key: "i_simple", kind: "inline", pageIndex: 0, blockRef: [4], rawText: "x", styledText: "x" },
		{ key: "i_heavy", kind: "inline", pageIndex: 0, blockRef: [4], rawText: "g = (g^1, ..., g^k)", styledText: "g = (g^1, ..., g^k)" },
		{ key: "i_m1", kind: "inline", pageIndex: 0, blockRef: [5], rawText: "α", styledText: "α" },
		{ key: "i_m2", kind: "inline", pageIndex: 0, blockRef: [5], rawText: "β", styledText: "β" },
		{ key: "i_m3", kind: "inline", pageIndex: 0, blockRef: [5], rawText: "γ", styledText: "γ" },
	];
	const descs = {
		i_simple: "ex",
		i_heavy: "gee equals the tuple gee one through gee kay",
		i_m1: "alpha",
		i_m2: "beta",
		i_m3: "gamma",
	};
	const idx = formulas.buildSlowdownIndex(items, descs);

	const allOn = {
		enabled: true,
		includeImages: true,
		slowdownDisplay: true,
		slowdownInlineHeavy: true,
		slowdownTables: true,
		slowdownFigures: true,
	};
	assert.equal(formulas.classifySegmentForSlowdown(mkSeg(0, [1, 0], "the integral of f"), idx, allOn), "display");
	assert.equal(formulas.classifySegmentForSlowdown(mkSeg(0, [2, 0], "The table compares"), idx, allOn), "table");
	assert.equal(formulas.classifySegmentForSlowdown(mkSeg(0, [3, 0], "The plot shows"), idx, allOn), "image");
	// Figure slowdown must stay off when includeImages is off
	assert.equal(formulas.classifySegmentForSlowdown(mkSeg(0, [3, 0], "The plot shows"), idx, { ...allOn, includeImages: false }), null);

	// Prose-only and trivial single-variable sentence stay at full speed
	assert.equal(formulas.classifySegmentForSlowdown(mkSeg(0, [4, 0], "This example has no formulas at all."), idx, allOn), null);
	assert.equal(formulas.classifySegmentForSlowdown(mkSeg(0, [4, 0], "Let ex be a positive real number."), idx, allOn), null);
	// Sentence with nontrivial inline formula slows down
	assert.equal(
		formulas.classifySegmentForSlowdown(mkSeg(0, [4, 1], "A given map gee equals the tuple gee one through gee kay is smooth."), idx, allOn),
		"inline-heavy"
	);
	// Sentence with 3+ short inline symbols slows down
	assert.equal(
		formulas.classifySegmentForSlowdown(mkSeg(0, [5, 0], "For all alpha, beta, and gamma in the set, the claim holds."), idx, allOn),
		"inline-heavy"
	);

	// Dynamic updateSlowdownIndex promotes an inline formula once enhanced spokenText arrives
	const idxLive = formulas.buildSlowdownIndex([
		{ key: "i_live", kind: "inline", pageIndex: 1, blockRef: [0], rawText: "f(x)", styledText: "f(x)" },
	], {});
	assert.equal(formulas.classifySegmentForSlowdown(mkSeg(1, [0, 0], "Evaluate f(x) now."), idxLive, allOn), null);
	formulas.updateSlowdownIndex(idxLive, [
		{ formula: { key: "i_live", kind: "inline", pageIndex: 1, blockRef: [0] }, spokenText: "eff of ex evaluated along the smooth boundary curve" },
	]);
	assert.equal(
		formulas.classifySegmentForSlowdown(mkSeg(1, [0, 0], "Evaluate eff of ex evaluated along the smooth boundary curve now."), idxLive, allOn),
		"inline-heavy"
	);

	// Effective speed math: relative, capped, both, never speeds up above baseSpeed, never below 0.5x
	assert.equal(formulas.computeEffectivePlaybackSpeed(2.0, null, { slowdownMode: "relative", slowdownFactor: 0.75 }), 2.0);
	assert.equal(formulas.computeEffectivePlaybackSpeed(2.0, "display", { slowdownMode: "relative", slowdownFactor: 0.75 }), 1.5);
	assert.equal(formulas.computeEffectivePlaybackSpeed(2.0, "display", { slowdownMode: "capped", slowdownMaxSpeed: 1.25 }), 1.25);
	assert.equal(formulas.computeEffectivePlaybackSpeed(1.0, "display", { slowdownMode: "capped", slowdownMaxSpeed: 1.25 }), 1.0);
	assert.equal(formulas.computeEffectivePlaybackSpeed(2.0, "display", { slowdownMode: "both", slowdownFactor: 0.75, slowdownMaxSpeed: 1.25 }), 1.25);
	assert.equal(formulas.computeEffectivePlaybackSpeed(1.4, "display", { slowdownMode: "both", slowdownFactor: 0.75, slowdownMaxSpeed: 1.25 }), 1.05);
	assert.equal(formulas.computeEffectivePlaybackSpeed(0.6, "display", { slowdownMode: "relative", slowdownFactor: 0.5 }), 0.5);
});

test("accented hyphenated compounds (β-Hölder, β−Hölder, β -Hölder, β-H¨older) avoid minus speech and Lipschitz -> Lipshitz", () => {
	// Prose pronunciation fix for Lipschitz / bi-Lipschitz / Lipschitzian
	assert.equal(
		lexicon.applyProsePronunciationsToText("Every bi-Lipschitz map is Lipschitz and Lipschitzian."),
		"Every bi-Lipshitz map is Lipshitz and Lipshitzian."
	);

	// 1. Direct hyphenated β-Hölder must NOT split `Hölder` into `H` + `ö` + `lder` (which turned `-` into minus)
	for (const sample of [
		"The function is β-Hölder continuous.",
		"The function is β -Hölder continuous.",
		"The function is β−Hölder continuous.",
		"The function is β −Hölder continuous.",
		"The function is β-H\u006f\u0308lder continuous.",
		"The function is β-H¨older continuous.",
	]) {
		const block = {
			type: "paragraph",
			content: [makeTextNode(sample, null, 0, 72, 600)],
		};
		const found = formulas.detectInlineFormulasInBlock(block, [0]);
		assert.equal(found.length, 1, `Expected 1 inline formula for "${sample}", got ${JSON.stringify(found.map((f) => f.rawText))}`);
		assert.equal(found[0].rawText, "β", `Expected rawText "β" for "${sample}", got "${found[0].rawText}"`);

		const struct = { content: [block] };
		const applied = formulas.applyDescriptionsToSDT(struct, found, { [found[0].key]: "beta" }, {
			findProseFixes: lexicon.findProsePronunciationFixes,
		});
		const spoken = struct.content[0].content.map((n) => n.text).join("");
		assert.ok(
			spoken.includes("beta-H") && !spoken.includes("beta -") && !spoken.includes("beta −") && !spoken.includes("beta−"),
			`Expected clean compound hyphen for "${sample}", got "${spoken}"`
		);
		applied.restore();
	}

	// 2. β-Lipschitz combines inline formula replacement and prose pronunciation seamlessly
	const lipBlock = {
		type: "paragraph",
		content: [makeTextNode("Assume f is β-Lipschitz on Ω.", null, 0, 72, 580)],
	};
	const lipFound = formulas.detectInlineFormulasInBlock(lipBlock, [0]);
	const lipStruct = { content: [lipBlock] };
	const lipDescs = {};
	for (const f of lipFound) lipDescs[f.key] = lexicon.trySpeakSimpleFormula(f)?.spokenText || f.rawText;
	const lipApplied = formulas.applyDescriptionsToSDT(lipStruct, lipFound, lipDescs, {
		findProseFixes: lexicon.findProsePronunciationFixes,
	});
	const lipSpoken = lipStruct.content[0].content.map((n) => n.text).join("");
	assert.ok(lipSpoken.includes("beta-Lipshitz"), `Expected "beta-Lipshitz", got "${lipSpoken}"`);
	lipApplied.restore();
});

test("custom pronunciation dictionary overrides built-ins, handles symbols/accents, and respects non-English mode", () => {
	const raw = JSON.stringify([
		{ from: "Kähler", to: "Kayler", caseSensitive: false },
		{ from: "Planck constant", to: "Plahnk constant", caseSensitive: false },
		{ from: "Planck", to: "Plahnk", caseSensitive: false },
		{ from: "Euler", to: "Oy-ler", caseSensitive: true },
		{ from: "ℏ", to: "H-bar", caseSensitive: false },
	]);
	const parsed = lexicon.parseCustomPronunciations(raw);
	assert.equal(parsed.length, 5);
	const compiled = lexicon.compileCustomPronunciationRules(parsed);

	// Custom rules override built-ins (`Euler` -> `Oy-ler` instead of `Oiler`), handle accents and symbols
	const out = lexicon.applyProsePronunciationsToText(
		"On a Kähler manifold, Euler used the Planck constant ℏ and Lie groups.",
		compiled
	);
	assert.equal(out, "On a Kayler manifold, Oy-ler used the Plahnk constant H-bar and Lee groups.");

	// Case-sensitive rule does not fire on lowercase `euler`
	assert.equal(
		lexicon.findProsePronunciationFixes("euler", compiled, false).length,
		0
	);

	// Non-English mode (includeBuiltins=false) applies ONLY custom rules, not English built-ins (`Lie`, `iff`)
	const repairedDe = lexicon.inspectAndRepairSpoken("Kähler iff Lie group", "", {
		extraInstructions: "Speak in German",
		customPronunciationRules: compiled,
	});
	assert.equal(repairedDe.text, "Kayler iff Lie group");

	// Reduced Planck constant U+0127 (`ħ`) is detected as math Unicode and spoken cleanly
	assert.equal(formulas.isMathUnicodeCode(0x0127), true);
	assert.equal(lexicon.trySpeakSimpleFormula({ kind: "inline", rawText: "ħ", styledText: "ħ" })?.spokenText, "aitch bar");
});

test("computeBreathingPauseMs inserts silence entering/leaving display, table, and figure blocks without pausing inside one block", () => {
	const mkSeg = (pageIndex, posStart, text) => ({
		sourcePosition: { pageIndex },
		position: { start: posStart },
		text,
	});
	const idx = formulas.buildSlowdownIndex([
		{ key: "d1", kind: "display", pageIndex: 0, blockRef: [1], rawText: "E = mc^2" },
		{ key: "t1", kind: "table", pageIndex: 0, blockRef: [3], rawText: "Row 1 Row 2" },
		{ key: "g1", kind: "image", pageIndex: 0, blockRef: [5], rawText: "[Figure]" },
	], {});
	const proseA = mkSeg(0, [0, 0], "Intro sentence.");
	const proseB = mkSeg(0, [0, 1], "Second intro sentence.");
	const eqSeg = mkSeg(0, [1, 0], "E equals m c squared");
	const proseAfterEq = mkSeg(0, [2, 0], "Where c is the speed of light.");
	const tblSeg1 = mkSeg(0, [3, 0], "Table row 1");
	const tblSeg2 = mkSeg(0, [3, 1], "Table row 2");
	const figSeg = mkSeg(0, [5, 0], "Figure showing convergence.");

	const onCfg = { enabled: true, includeImages: true, pauseAroundBlocks: true, pauseAroundBlocksMs: 350 };
	const offCfg = { enabled: true, includeImages: true, pauseAroundBlocks: false, pauseAroundBlocksMs: 350 };

	assert.equal(formulas.computeBreathingPauseMs(proseA, eqSeg, idx, offCfg), 0);
	assert.equal(formulas.computeBreathingPauseMs(proseA, proseB, idx, onCfg), 0);
	assert.equal(formulas.computeBreathingPauseMs(proseA, eqSeg, idx, onCfg), 350, "pause before display equation");
	assert.equal(formulas.computeBreathingPauseMs(eqSeg, proseAfterEq, idx, onCfg), 350, "pause after display equation");
	assert.equal(formulas.computeBreathingPauseMs(proseAfterEq, tblSeg1, idx, onCfg), 350, "pause before table");
	assert.equal(formulas.computeBreathingPauseMs(tblSeg1, tblSeg2, idx, onCfg), 0, "no pause between segments of same table");
	assert.equal(formulas.computeBreathingPauseMs(proseAfterEq, figSeg, idx, onCfg), 350, "pause before figure when images enabled");
	assert.equal(formulas.computeBreathingPauseMs(proseAfterEq, figSeg, idx, { ...onCfg, includeImages: false }), 0, "no pause for figure when images disabled");
});

test("paper-level notation heuristic, optional LLM parsing, glossary merge, and cache persistence work together", async () => {
	const structure = {
		content: [
			{ type: "heading", content: [{ text: "1. Introduction and Notation" }] },
			{ type: "paragraph", content: [{ text: "Throughout this paper, we denote by H the separable Hilbert space and let F denote the Fourier transform." }] },
			{ type: "paragraph", content: [{ text: "We write C^β for the beta-Hölder space, where Ω is a bounded smooth domain." }] },
		],
	};

	const heur = styles.extractPaperNotationHeuristic(structure, 20);
	const bySym = Object.fromEntries(heur.map((e) => [e.symbol, e.meaning]));
	assert.ok(bySym["H"] && /Hilbert space/i.test(bySym["H"]), `Expected H -> Hilbert space, got ${JSON.stringify(bySym)}`);
	assert.ok(bySym["F"] && /Fourier transform/i.test(bySym["F"]), `Expected F -> Fourier transform, got ${JSON.stringify(bySym)}`);
	assert.ok(bySym["C^β"] && /Hölder space/i.test(bySym["C^β"]), `Expected C^β -> Hölder space, got ${JSON.stringify(bySym)}`);
	assert.ok(bySym["Ω"] && /bounded smooth domain/i.test(bySym["Ω"]), `Expected Ω -> bounded smooth domain, got ${JSON.stringify(bySym)}`);

	// Excerpt + LLM prompt & JSON parser
	const excerpt = styles.buildNotationExcerptFromSDT(structure, 1000);
	assert.ok(excerpt.includes("Fourier transform"));
	const prompts = styles.buildNotationExtractionPrompts(excerpt);
	assert.ok(prompts.systemPrompt.includes("JSON"));
	const aiParsed = styles.parseNotationExtractionJson('```json\n{"F": "the Fourier transform", "H": "Hilbert space H"}\n```');
	assert.equal(aiParsed.length, 2);
	assert.equal(aiParsed[0].source, "llm");

	// User notation lines round-trip
	const userParsed = styles.parseNotationLines("ħ = reduced Planck constant\n# comment\nH: complex Hilbert space");
	assert.equal(userParsed.length, 2);
	assert.equal(styles.formatNotationLines(userParsed), "ħ = reduced Planck constant\nH = complex Hilbert space");

	// Glossary merge prioritizes user overrides > paper auto/LLM > visualIndex
	const glossary = styles.buildBatchNotationGlossary(
		new Map([["L^2\u00008:aaaa", "ell two"]]),
		[{ badge: "F1", kind: "display", rawText: "F(u) ∈ L^2(Ω)", context: "on H" }],
		10,
		{ auto: heur, user: userParsed }
	);
	const gMap = Object.fromEntries(glossary.map((g) => [g.symbol, g.spoken]));
	assert.equal(gMap["H"], "complex Hilbert space", "user override must beat heuristic");
	assert.equal(gMap["ħ"], "reduced Planck constant", "small user override list included for mangled glyphs");
	assert.ok(/Fourier transform/i.test(gMap["F"]));
	assert.equal(gMap["L^2"], "ell two");

	// Cache store persists per-document notation cleanly
	const disk = new Map();
	const store = cache.createCacheStore({
		dir: "/not-test",
		joinPath: (a, b) => `${a}/${b}`,
		ensureDir: async () => {},
		readText: async (p) => disk.get(p) ?? null,
		writeText: async (p, text) => { disk.set(p, text); },
		removeFile: async (p) => { disk.delete(p); },
		listFiles: async () => [],
	});
	await store.setDocNotation("docA", { auto: aiParsed, user: userParsed, llmExtracted: true });
	await store.flush("docA");
	store.evictMemory("docA");
	const reloaded = await store.getDocNotation("docA");
	assert.equal(reloaded.llmExtracted, true);
	assert.equal(reloaded.auto.length, 2);
	assert.equal(reloaded.user.length, 2);
});

test("stable built-in styleHash recovers and consolidates legacy prompt-hashed cache buckets without mixing extraInstructions", async () => {
	assert.equal(styles.resolveStylePrompt({ stylePreset: "natural" }).styleHash, "natural");
	assert.equal(styles.resolveStylePrompt({ stylePreset: "intuitive" }).styleHash, "intuitive");
	assert.ok(styles.resolveStylePrompt({ stylePreset: "natural", extraInstructions: "Russian" }).styleHash.startsWith("natural-x"));
	assert.ok(styles.resolveStylePrompt({ stylePreset: "custom", customPrompt: "Read briefly" }).styleHash.startsWith("custom-"));

	// Simulate an on-disk cache written by multiple older plugin versions (`natural-64fda6e5`, `natural-d5a35624`, `natural-c3f009d6`)
	const legacyDoc = {
		version: 1,
		docKey: "docLegacy",
		styles: {
			"natural-64fda6e5": {
				styleLabel: "Natural Spoken Math",
				model: "old-model",
				updatedAt: 1000,
				usage: { calls: 1, exactCalls: 1, estimatedCalls: 0, inputTokens: 100, cachedInputTokens: 0, uncachedInputTokens: 100, outputTokens: 50, reasoningTokens: 0, totalTokens: 150, costUsd: 0, hasCostUsd: false },
				formulas: {
					k1: { kind: "inline", pageIndex: 0, rawText: "x", spokenText: "old ex" },
					k2: { kind: "inline", pageIndex: 0, rawText: "y", spokenText: "why" },
				},
			},
			"natural-d5a35624": {
				styleLabel: "Natural Spoken Math",
				model: "newer-model",
				updatedAt: 2000,
				usage: { calls: 1, exactCalls: 1, estimatedCalls: 0, inputTokens: 200, cachedInputTokens: 0, uncachedInputTokens: 200, outputTokens: 80, reasoningTokens: 0, totalTokens: 280, costUsd: 0, hasCostUsd: false },
				formulas: {
					k1: { kind: "inline", pageIndex: 0, rawText: "x", spokenText: "newer ex" },
					k3: { kind: "display", pageIndex: 1, rawText: "a=b", spokenText: "a equals b" },
				},
			},
			"natural-x12345678": {
				styleLabel: "Natural Spoken Math",
				model: "ru-model",
				updatedAt: 3000,
				formulas: {
					k9: { kind: "inline", pageIndex: 0, rawText: "z", spokenText: "зет" },
				},
			},
			"intuitive-e108cd2f": {
				styleLabel: "Intuitive / Conceptual",
				model: "m",
				updatedAt: 2500,
				formulas: {
					k1: { kind: "inline", pageIndex: 0, rawText: "x", spokenText: "intuitive ex" },
				},
			},
		},
	};
	const disk = new Map([["/leg/docLegacy.json", JSON.stringify(legacyDoc)]]);
	const store = cache.createCacheStore({
		dir: "/leg",
		joinPath: (a, b) => `${a}/${b}`,
		ensureDir: async () => {},
		readText: async (p) => disk.get(p) ?? null,
		writeText: async (p, text) => { disk.set(p, text); },
		removeFile: async (p) => { disk.delete(p); },
		listFiles: async () => [],
	});

	// Reading canonical "natural" merges both legacy buckets (newer wins on k1) and ignores `-x` Russian bucket
	const entries = await store.getStyleEntries("docLegacy", "natural");
	assert.deepEqual(entries, { k1: "newer ex", k2: "why", k3: "a equals b" });
	assert.equal(entries.k9, undefined, "extraInstructions bucket (-x...) must never leak into default built-in bucket");

	const usage = await store.getStyleUsage("docLegacy", "natural");
	assert.equal(usage.calls, 2);
	assert.equal(usage.totalTokens, 430);

	// getStyleCounts sees recovered counts across all presets
	const counts = await store.getStyleCounts("docLegacy", ["natural", "intuitive", "literal"]);
	assert.deepEqual(counts, { natural: 3, intuitive: 1, literal: 0 });

	// Writing a new formula to "natural" consolidates legacy buckets cleanly on disk
	await store.putFormulas("docLegacy", "natural", [
		{ key: "k4", kind: "inline", pageIndex: 2, rawText: "α", spokenText: "alpha" },
	], { styleLabel: "Natural Spoken Math", model: "latest" });
	await store.flush("docLegacy");
	const saved = JSON.parse(disk.get("/leg/docLegacy.json"));
	assert.ok(saved.styles["natural"], "canonical bucket created");
	assert.equal(saved.styles["natural-64fda6e5"], undefined, "legacy bucket consolidated");
	assert.equal(saved.styles["natural-d5a35624"], undefined, "legacy bucket consolidated");
	assert.ok(saved.styles["natural-x12345678"], "extraInstructions bucket preserved untouched");
	assert.equal(Object.keys(saved.styles["natural"].formulas).length, 4);
});

test("computeOverlayFingerprint is order-independent and changes on any overlay mutation", () => {
	const cfg = {
		enabled: true,
		includeDisplay: true,
		includeInline: true,
		includeTables: true,
		includeImages: false,
		customPronunciations: "Lie = lee",
	};
	const s1 = {
		formulaStyle: { styleHash: "natural" },
		tableStyle: { styleHash: "tbl-explain" },
		imageStyle: { styleHash: "fig-explain" },
	};
	const fpA = formulas.computeOverlayFingerprint(cfg, s1, { k2: "two", k1: "one" }, { useEnglishBuiltins: true });
	const fpB = formulas.computeOverlayFingerprint(cfg, s1, { k1: "one", k2: "two" }, { useEnglishBuiltins: true });
	assert.equal(fpA, fpB, "same entries in different key order must produce identical fingerprint");
	assert.equal(formulas.computeOverlayFingerprint({ ...cfg, enabled: false }, s1, { k1: "one" }), "off");

	assert.notEqual(fpA, formulas.computeOverlayFingerprint(cfg, s1, { k1: "one", k2: "TWO" }, { useEnglishBuiltins: true }), "changed spokenText");
	assert.notEqual(fpA, formulas.computeOverlayFingerprint(cfg, s1, { k1: "one", k2: "two", k3: "three" }, { useEnglishBuiltins: true }), "added formula");
	assert.notEqual(fpA, formulas.computeOverlayFingerprint(cfg, { ...s1, formulaStyle: { styleHash: "intuitive" } }, { k1: "one", k2: "two" }, { useEnglishBuiltins: true }), "style switched");
	assert.notEqual(fpA, formulas.computeOverlayFingerprint({ ...cfg, customPronunciations: "Lie = lee\nEuler = oiler" }, s1, { k1: "one", k2: "two" }, { useEnglishBuiltins: true }), "pronunciation rule changed");
	assert.notEqual(fpA, formulas.computeOverlayFingerprint(cfg, s1, { k1: "one", k2: "two" }, { useEnglishBuiltins: false }), "english lexicon toggled");
});

test("hotUpdateSegmentsList preserves OpenReader v1.18.3+ lazy sourcePosition getters on unrelated pages", () => {
	let unrelatedGetterCalls = 0;
	const makeLazySeg = (text, topBlock, pageIndex, isUnrelated) => {
		const seg = { text, position: { start: [topBlock, 0, 0], end: [topBlock, 0, text.length] } };
		Object.defineProperty(seg, "sourcePosition", {
			get() {
				if (isUnrelated) unrelatedGetterCalls++;
				return { pageIndex };
			},
		});
		return seg;
	};

	const segments = [
		makeLazySeg("Active sentence on page 0.", 0, 0, true),
		makeLazySeg("Next sentence on page 0.", 1, 0, true),
		makeLazySeg("x^2 + y^2 = z^2", 2, 1, false),
		makeLazySeg("Unrelated paragraph on page 2.", 3, 2, true),
		makeLazySeg("Another unrelated paragraph on page 50.", 99, 50, true),
	];
	const pageFormulas = [{ key: "d1", kind: "display", pageIndex: 1, blockRef: [2], rawText: "x^2 + y^2 = z^2" }];
	const updated = formulas.hotUpdateSegmentsList(segments, 0, 1, { d1: "x squared plus y squared equals z squared" }, pageFormulas);
	assert.equal(updated, 1);
	assert.equal(segments[2].text, "x squared plus y squared equals z squared");
	assert.equal(unrelatedGetterCalls, 0, "must never trigger lazy sourcePosition getters on unrelated blocks/pages");
});

test("bootstrap Read Aloud hooks inject math overlay and invalidate OpenReader v1.18.4 cache in BOTH plugin load orders", async () => {
	const bootstrapSrc = fs.readFileSync(path.join(__dirname, "bootstrap.js"), "utf8");

	async function runScenario(openReaderLoadsAfter) {
		const prefMap = new Map([
			["extensions.zotero.ttsForMath.enabled", true],
			["extensions.zotero.ttsForMath.autoJit", false],
			["extensions.zotero.ttsForMath.stylePreset", "natural"],
			["extensions.zotero.ttsForMath.useLocalLexicon", false],
			["extensions.zotero.ttsForMath.customPronunciationsJson", "[]"],
		]);
		const diskCache = new Map();

		class FakeReadAloudManager {
			constructor(onRequestSegments, onStateChanged) {
				this.active = false;
				this.paused = true;
				this.segments = null;
				this.lang = "en";
				this.segmentGranularity = "sentence";
				this._onRequestSegments = onRequestSegments;
				this._onStateChanged = onStateChanged;
			}
			activate() {
				this.active = true;
				this.paused = false;
				this.segments = null;
				return this._onRequestSegments();
			}
			setSegments(list) {
				this.segments = list;
				this._onStateChanged();
			}
			deactivate() {
				this.active = false;
				this.segments = null;
			}
		}

		class FakeInternalReader {
			constructor(sdt) {
				this._type = "pdf";
				this._sdt = sdt;
				this._readAloudSegments = null;
				this._readAloudManager = new FakeReadAloudManager(
					() => this._requestReadAloudSegments(),
					() => this._onReadAloudEngineStateChanged()
				);
			}
			async _loadSDT() {
				return this._sdt;
			}
			async _requestReadAloudSegments() {
				const sdt = await this._loadSDT();
				const segs = sdt.structure.content.map((b, i) => ({
					text: (b.content || []).map((n) => n.text || "").join(""),
					position: { start: [i, 0, 0], end: [i, 0, 1] },
				}));
				this._readAloudSegments = { segments: segs };
				this._readAloudManager.setSegments(segs);
			}
			_onReadAloudEngineStateChanged() {}
		}

		const sdt = {
			structure: {
				content: [
					{ type: "math", content: [makeTextNode("E=mc^2", {}, 0, 72, 700)], anchor: { pageRects: [[0, [72, 700, 130, 712]]] } },
				],
			},
			mapper: { clearCache() {} },
		};
		const discovered = formulas.extractFormulasFromSDT(sdt.structure, { includeDisplay: true, includeInline: true, includeTables: true, includeImages: false });
		assert.equal(discovered.length, 1);
		const fKey = discovered[0].key;

		const internal = new FakeInternalReader(sdt);
		const fakeReader = {
			type: "pdf",
			itemID: 42,
			_internalReader: internal,
			_iframeWindow: { Promise },
		};

		// Realistic OpenReader v1.18.4 segment-preparation shadow:
		// 1) awaits `this._loadSDT()` on real `internal`
		// 2) reuses cached collection if `prepared.collection === this._readAloudSegments`
		// 3) otherwise invokes `original` on a synthetic `isolatedReader` (NOT in Zotero.Reader._readers!)
		let openReaderBuilds = 0;
		let openReaderCacheHits = 0;
		const orCache = new WeakMap();
		function installOpenReaderV1184() {
			const origReq = FakeInternalReader.prototype._requestReadAloudSegments;
			FakeInternalReader.prototype._requestReadAloudSegments = async function () {
				const loadedSdt = await this._loadSDT();
				const prepared = orCache.get(this);
				if (prepared && prepared.collection === this._readAloudSegments) {
					openReaderCacheHits++;
					this._readAloudManager.setSegments(prepared.collection.segments);
					return;
				}
				openReaderBuilds++;
				const isolatedReader = {
					_readAloudManager: { active: true, lang: "en", segmentGranularity: "sentence", setSegments() {} },
					_sdt: { structure: { content: loadedSdt.structure.content.slice() } },
					_loadSDT() { return this._sdt; },
					_readAloudSegments: null,
				};
				await origReq.call(isolatedReader);
				this._readAloudSegments = isolatedReader._readAloudSegments;
				orCache.set(this, { collection: this._readAloudSegments });
				this._readAloudManager.setSegments(this._readAloudSegments.segments);
			};
		}

		const sandbox = {
			console,
			Promise,
			Map,
			Set,
			WeakMap,
			WeakSet,
			Date,
			Math,
			JSON,
			Object,
			Array,
			String,
			Number,
			Boolean,
			RegExp,
			Error,
			Reflect,
			setTimeout,
			clearTimeout,
			Zotero: {
				DataDirectory: { dir: "/mock-data" },
				Prefs: {
					get: (k) => prefMap.get(k),
					set: (k, v) => prefMap.set(k, v),
				},
				Items: {
					getAsync: async () => ({ attachmentHash: "doc-hash-1", key: "K1", libraryID: 1 }),
				},
				Reader: {
					_readers: [fakeReader],
					registerEventListener() {},
					unregisterEventListener() {},
				},
				PreferencePanes: { register: async () => "pane-1", unregister() {} },
				debug() {},
			},
			IOUtils: {
				makeDirectory: async () => {},
				readUTF8: async (p) => {
					if (!diskCache.has(p)) throw new Error("ENOENT");
					return diskCache.get(p);
				},
				writeUTF8: async (p, text) => { diskCache.set(p, text); },
				remove: async (p) => { diskCache.delete(p); },
				getChildren: async () => [],
				exists: async (p) => diskCache.has(p),
			},
			PathUtils: { join: (...parts) => parts.join("/") },
			Services: {
				scriptloader: {
					loadSubScriptWithOptions(uri, { target }) {
						const fname = uri.split("/").pop();
						const modSrc = fs.readFileSync(path.join(__dirname, fname), "utf8");
						vm.runInNewContext(modSrc, target);
					},
				},
			},
		};

		// Populate disk cache with initial natural spoken formula
		const cacheFile = "/mock-data/tts-for-math-cache/doc-hash-1.json";
		diskCache.set(cacheFile, JSON.stringify({
			version: 1,
			docKey: "doc-hash-1",
			styles: {
				natural: {
					styleLabel: "Natural Spoken Math",
					formulas: { [fKey]: { kind: "display", pageIndex: 0, rawText: "E=mc^2", spokenText: "E equals m c squared" } },
				},
				intuitive: {
					styleLabel: "Intuitive / Conceptual",
					formulas: { [fKey]: { kind: "display", pageIndex: 0, rawText: "E=mc^2", spokenText: "mass energy equivalence" } },
				},
			},
		}));

		if (!openReaderLoadsAfter) installOpenReaderV1184();

		vm.runInNewContext(bootstrapSrc + "\nthis.__startup = startup; this.__shutdown = shutdown;", sandbox);
		await sandbox.__startup({ id: "tts-for-math@local", rootURI: "file:///" });

		if (openReaderLoadsAfter) installOpenReaderV1184();

		// Play #1: must inject math enhancement regardless of plugin load order!
		await internal._readAloudManager.activate();
		assert.equal(internal._readAloudManager.segments[0].text, "E equals m c squared", `loadOrder=${openReaderLoadsAfter}: Play #1 must speak enhanced math`);
		assert.equal(openReaderBuilds, 1);
		assert.equal(openReaderCacheHits, 0);

		// Stop -> raw SDT restored cleanly
		internal._readAloudManager.deactivate();
		assert.equal(sdt.structure.content[0].content[0].text, "E=mc^2", "deactivate restores raw SDT");

		// Play #2 with NOTHING changed -> must hit OpenReader's per-tab cache while still speaking math!
		await internal._readAloudManager.activate();
		assert.equal(internal._readAloudManager.segments[0].text, "E equals m c squared", `loadOrder=${openReaderLoadsAfter}: Play #2 preserves enhanced math`);
		assert.equal(openReaderBuilds, 1, `loadOrder=${openReaderLoadsAfter}: unchanged replay must reuse OpenReader cache`);
		assert.equal(openReaderCacheHits, 1);

		// Stop, switch style to Intuitive, Play #3 -> MUST invalidate OpenReader cache and speak new style!
		internal._readAloudManager.deactivate();
		prefMap.set("extensions.zotero.ttsForMath.stylePreset", "intuitive");
		await internal._readAloudManager.activate();
		assert.equal(internal._readAloudManager.segments[0].text, "mass energy equivalence", `loadOrder=${openReaderLoadsAfter}: Play #3 must rebuild with new style`);
		assert.equal(openReaderBuilds, 2);

		// Stop, disable TTS for Math, Play #4 -> MUST invalidate OpenReader cache and speak raw SDT!
		internal._readAloudManager.deactivate();
		prefMap.set("extensions.zotero.ttsForMath.enabled", false);
		await internal._readAloudManager.activate();
		assert.equal(internal._readAloudManager.segments[0].text, "E=mc^2", `loadOrder=${openReaderLoadsAfter}: Play #4 disabled must restore raw SDT`);
		assert.equal(openReaderBuilds, 3);

		internal._readAloudManager.deactivate();
		sandbox.__shutdown({ id: "tts-for-math@local" });
	}

	// Test BOTH plugin load orders!
	await runScenario(false); // OpenReader loaded first, TTS for Math second
	await runScenario(true);  // TTS for Math loaded first, OpenReader updated/loaded second!
});

// --- Runner ----------------------------------------------------------------

(async () => {
	for (const { name, fn } of queue) {
		try {
			await fn();
			passed++;
			console.log(`  PASS  ${name}`);
		} catch (err) {
			failed++;
			console.error(`  FAIL  ${name}\n        ${err.stack || err}`);
		}
	}
	console.log(`\n${passed} passed, ${failed} failed.`);
	if (failed > 0) process.exit(1);
})();
