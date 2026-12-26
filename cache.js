/* Persistent per-PDF disk cache for TTS for Math.
 *
 * Stored as JSON files under `<Zotero.DataDirectory.dir>/tts-for-math-cache/<docHash>.json`
 * so PDF files on disk are never modified and Zotero sync hashes stay untouched.
 *
 * Uses an injectable storage adapter (`readText`, `writeText`, `removeFile`,
 * `listFiles`, `ensureDir`) so test.js tests persistence cleanly in Node.
 */

const CACHE_SCHEMA_VERSION = 1;
const MAX_MEMORY_DOCS = 8;

function sanitizeDocKey(key) {
	return String(key || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
}

// Canonical built-in preset buckets (e.g. `natural`, `intuitive`, `tbl-summary`,
// `fig-explain`) automatically merge legacy prompt-hashed buckets (`natural-d5a35624`,
// `natural-c3f009d6`, etc.) so caches created on older plugin versions are never
// orphaned. Buckets with `-x<hash>` (extraInstructions) or `custom-*` stay isolated.
function isCanonicalBuiltinStyleHash(styleHash) {
	return typeof styleHash === "string" && /^(?:(?:tbl|fig)-)?(?!custom$)[a-z]+$/.test(styleHash);
}

function findLegacyStyleKeys(stylesObj, styleHash) {
	if (!stylesObj || !isCanonicalBuiltinStyleHash(styleHash)) return [];
	const re = new RegExp(`^${styleHash}-[0-9a-f]{8}$`);
	return Object.keys(stylesObj)
		.filter((k) => re.test(k))
		.sort((a, b) => (Number(stylesObj[a]?.updatedAt) || 0) - (Number(stylesObj[b]?.updatedAt) || 0));
}

function getMatchingBuckets(doc, styleHash) {
	if (!doc || !doc.styles || !styleHash) return [];
	const out = [];
	for (const k of findLegacyStyleKeys(doc.styles, styleHash)) {
		if (doc.styles[k]) out.push(doc.styles[k]);
	}
	if (doc.styles[styleHash]) out.push(doc.styles[styleHash]);
	return out;
}

function mergeUsageInto(target, src) {
	if (!src || !src.calls) return target;
	target.calls += Number(src.calls) || 0;
	target.exactCalls += Number(src.exactCalls) || 0;
	target.estimatedCalls += Number(src.estimatedCalls) || 0;
	target.inputTokens += Number(src.inputTokens) || 0;
	target.cachedInputTokens += Number(src.cachedInputTokens) || 0;
	target.uncachedInputTokens += Number(src.uncachedInputTokens) || 0;
	target.outputTokens += Number(src.outputTokens) || 0;
	target.reasoningTokens += Number(src.reasoningTokens) || 0;
	target.totalTokens += Number(src.totalTokens) || 0;
	if (src.hasCostUsd) {
		target.costUsd += Number(src.costUsd) || 0;
		target.hasCostUsd = true;
	}
	return target;
}

function createEmptyUsageTotals() {
	return {
		calls: 0,
		exactCalls: 0,
		estimatedCalls: 0,
		inputTokens: 0,
		cachedInputTokens: 0,
		uncachedInputTokens: 0,
		outputTokens: 0,
		reasoningTokens: 0,
		totalTokens: 0,
		costUsd: 0,
		hasCostUsd: false,
	};
}

function addUsageTotals(target, usage) {
	if (!usage || typeof usage !== "object") return target;
	target.calls += 1;
	if (usage.exact === false) target.estimatedCalls += 1;
	else target.exactCalls += 1;
	target.inputTokens += Number(usage.inputTokens) || 0;
	target.cachedInputTokens += Number(usage.cachedInputTokens) || 0;
	target.uncachedInputTokens += Number(usage.uncachedInputTokens) || 0;
	target.outputTokens += Number(usage.outputTokens) || 0;
	target.reasoningTokens += Number(usage.reasoningTokens) || 0;
	target.totalTokens += Number(usage.totalTokens) || 0;
	if (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd)) {
		target.costUsd += usage.costUsd;
		target.hasCostUsd = true;
	}
	return target;
}

function formatTokenCount(n) {
	const v = Math.max(0, Math.round(Number(n) || 0));
	if (v >= 1000000) return `${(v / 1000000).toFixed(2)}M`;
	if (v >= 10000) return `${(v / 1000).toFixed(1)}k`;
	if (v >= 1000) return `${(v / 1000).toFixed(2)}k`;
	return String(v);
}

// Honest, transparent one-line token breakdown. Explicitly marks any estimate
// and shows cached vs uncached input separately so nothing is hidden.
function formatUsageSummary(usage, formulaCount = 0) {
	if (!usage || !usage.calls) return "0 tokens (0 calls)";
	const inParts = [];
	if (usage.cachedInputTokens > 0) {
		inParts.push(`${formatTokenCount(usage.uncachedInputTokens)} new + ${formatTokenCount(usage.cachedInputTokens)} cached`);
	}
	const inStr = inParts.length
		? `${formatTokenCount(usage.inputTokens)} in (${inParts[0]})`
		: `${formatTokenCount(usage.inputTokens)} in`;
	const outStr = usage.reasoningTokens > 0
		? `${formatTokenCount(usage.outputTokens)} out (${formatTokenCount(usage.reasoningTokens)} reasoning)`
		: `${formatTokenCount(usage.outputTokens)} out`;
	const parts = [inStr, outStr];
	if (formulaCount > 0) {
		const perFormula = Math.round(usage.totalTokens / formulaCount);
		const newPerFormula = Math.round((usage.uncachedInputTokens + usage.outputTokens) / formulaCount);
		parts.push(
			usage.cachedInputTokens > 0
				? `${formatTokenCount(newPerFormula)} new / ${formatTokenCount(perFormula)} total tok/formula`
				: `${formatTokenCount(perFormula)} tok/formula`
		);
	}
	parts.push(`${usage.calls} call${usage.calls === 1 ? "" : "s"}`);
	if (usage.hasCostUsd && usage.costUsd > 0) {
		parts.push(`$${usage.costUsd.toFixed(4)}`);
	}
	if (usage.estimatedCalls > 0) {
		parts.push(usage.exactCalls > 0 ? "incl. est." : "est.");
	}
	return parts.join(" · ");
}

function createEmptyDocCache(docKey) {
	return {
		version: CACHE_SCHEMA_VERSION,
		docKey,
		styles: {},
	};
}

function createCacheStore(io) {
	const memory = new Map(); // docKey -> parsed cache object (LRU order)
	const loadPromises = new Map(); // docKey -> in-flight loadDoc promise (single-flight)
	const writeChains = new Map(); // docKey -> Promise serializing disk writes
	const maxMemoryDocs = Math.max(1, Number(io.maxMemoryDocs) || MAX_MEMORY_DOCS);

	function touchMemory(docKey, data) {
		if (memory.has(docKey)) memory.delete(docKey);
		memory.set(docKey, data);
		let scanned = 0;
		while (memory.size > maxMemoryDocs && scanned < memory.size) {
			const oldestKey = memory.keys().next().value;
			if (oldestKey === docKey) break;
			if (writeChains.has(oldestKey)) {
				const val = memory.get(oldestKey);
				memory.delete(oldestKey);
				memory.set(oldestKey, val);
				scanned++;
				continue;
			}
			memory.delete(oldestKey);
		}
	}

	function pathFor(docKey) {
		return io.joinPath(io.dir, `${sanitizeDocKey(docKey)}.json`);
	}

	async function loadDoc(docKey) {
		if (!docKey) return createEmptyDocCache("unknown");
		if (memory.has(docKey)) {
			const hit = memory.get(docKey);
			touchMemory(docKey, hit);
			return hit;
		}
		if (loadPromises.has(docKey)) return loadPromises.get(docKey);

		const p = (async () => {
			let data = null;
			try {
				const raw = await io.readText(pathFor(docKey));
				if (raw) {
					const parsed = JSON.parse(raw);
					if (parsed && parsed.version === CACHE_SCHEMA_VERSION && parsed.styles && typeof parsed.styles === "object") {
						data = parsed;
					}
				}
			} catch {
				// Missing or corrupt cache file -> start fresh
			}
			if (!data) data = createEmptyDocCache(docKey);
			touchMemory(docKey, data);
			return data;
		})();

		loadPromises.set(docKey, p);
		try {
			return await p;
		} finally {
			if (loadPromises.get(docKey) === p) loadPromises.delete(docKey);
		}
	}

	function saveDoc(docKey, data) {
		if (!docKey || !data) return Promise.resolve();
		touchMemory(docKey, data);
		const prev = writeChains.get(docKey) || Promise.resolve();
		// Serialize writes per docKey so concurrent batches never collide on the
		// same `.tmp` file, and snapshot the latest in-memory state on each flush.
		const next = prev.catch(() => {}).then(async () => {
			await io.ensureDir(io.dir);
			const latest = memory.get(docKey) || data;
			await io.writeText(pathFor(docKey), JSON.stringify(latest));
		});
		writeChains.set(docKey, next);
		next.finally(() => {
			if (writeChains.get(docKey) === next) writeChains.delete(docKey);
		}).catch(() => {});
		return next;
	}

	async function flush(docKey) {
		if (docKey) {
			const p = writeChains.get(docKey);
			if (p) await p.catch(() => {});
			return;
		}
		await Promise.all([...writeChains.values()].map((p) => p.catch(() => {})));
	}

	async function getStyleEntries(docKey, styleHash) {
		const doc = await loadDoc(docKey);
		const buckets = getMatchingBuckets(doc, styleHash);
		if (!buckets.length) return {};
		const out = {};
		for (const bucket of buckets) {
			if (!bucket || typeof bucket.formulas !== "object") continue;
			for (const [k, v] of Object.entries(bucket.formulas)) {
				if (v && typeof v.spokenText === "string") {
					out[k] = v.spokenText;
				}
			}
		}
		return out;
	}

	async function getStyleFormulaRecords(docKey, styleHash) {
		const doc = await loadDoc(docKey);
		const buckets = getMatchingBuckets(doc, styleHash);
		if (!buckets.length) return {};
		const out = {};
		for (const bucket of buckets) {
			if (!bucket || typeof bucket.formulas !== "object") continue;
			for (const [k, v] of Object.entries(bucket.formulas)) {
				if (v && typeof v.spokenText === "string") {
					out[k] = {
						spokenText: v.spokenText,
						model: v.model || bucket.model || "",
						edited: !!v.edited,
					};
				}
			}
		}
		return out;
	}

	// Build a Map of `${trimmedRawText}\0${visualHash}` -> spokenText for 0-token
	// cross-page reuse of identical inline formulas across separate runs / JIT.
	async function getVisualIndex(docKey, styleHash) {
		const doc = await loadDoc(docKey);
		const buckets = getMatchingBuckets(doc, styleHash);
		const out = new Map();
		for (const bucket of buckets) {
			if (!bucket || typeof bucket.formulas !== "object") continue;
			for (const v of Object.values(bucket.formulas)) {
				if (!v || v.kind !== "inline" || !v.visualHash || typeof v.spokenText !== "string") continue;
				const raw = String(v.rawText || "").trim();
				if (raw && raw.length <= 40) {
					out.set(`${raw}\0${v.visualHash}`, v.spokenText);
				}
			}
		}
		return out;
	}

	async function getStyleCounts(docKey, styleHashes) {
		const doc = await loadDoc(docKey);
		const out = {};
		for (const sh of styleHashes || []) {
			const buckets = getMatchingBuckets(doc, sh);
			if (!buckets.length) {
				out[sh] = 0;
				continue;
			}
			const keys = new Set();
			for (const b of buckets) {
				if (b?.formulas && typeof b.formulas === "object") {
					for (const k of Object.keys(b.formulas)) keys.add(k);
				}
			}
			out[sh] = keys.size;
		}
		return out;
	}

	function consolidateLegacyIntoCanonical(doc, styleHash, meta = {}) {
		const legacyKeys = findLegacyStyleKeys(doc.styles, styleHash);
		if (!doc.styles[styleHash]) {
			doc.styles[styleHash] = {
				styleLabel: meta.styleLabel || "",
				model: meta.model || "",
				updatedAt: Date.now(),
				usage: createEmptyUsageTotals(),
				formulas: {},
			};
		}
		const target = doc.styles[styleHash];
		if (!target.usage) target.usage = createEmptyUsageTotals();
		if (!legacyKeys.length) return target;

		const mergedFormulas = {};
		const mergedUsage = createEmptyUsageTotals();
		for (const lk of legacyKeys) {
			const lb = doc.styles[lk];
			if (lb?.formulas && typeof lb.formulas === "object") {
				Object.assign(mergedFormulas, lb.formulas);
			}
			mergeUsageInto(mergedUsage, lb?.usage);
			if (!target.styleLabel && lb?.styleLabel) target.styleLabel = lb.styleLabel;
			if (!target.model && lb?.model) target.model = lb.model;
			delete doc.styles[lk];
		}
		Object.assign(mergedFormulas, target.formulas || {});
		mergeUsageInto(mergedUsage, target.usage);
		target.formulas = mergedFormulas;
		target.usage = mergedUsage;
		return target;
	}

	async function putFormulas(docKey, styleHash, entries, meta = {}) {
		const doc = await loadDoc(docKey);
		const bucket = consolidateLegacyIntoCanonical(doc, styleHash, meta);
		bucket.updatedAt = Date.now();
		if (meta.styleLabel) bucket.styleLabel = meta.styleLabel;
		if (meta.model) bucket.model = meta.model;
		if (meta.usage) addUsageTotals(bucket.usage, meta.usage);

		for (const item of entries) {
			if (!item || !item.key || typeof item.spokenText !== "string") continue;
			const itemModel = item.model !== undefined ? item.model : (meta.model || "");
			bucket.formulas[item.key] = {
				kind: item.kind || "display",
				pageIndex: Number.isInteger(item.pageIndex) ? item.pageIndex : 0,
				rawText: typeof item.rawText === "string" ? item.rawText.slice(0, 400) : "",
				spokenText: item.spokenText,
				...(itemModel ? { model: itemModel } : {}),
				...(item.visualHash ? { visualHash: item.visualHash } : {}),
				edited: !!item.edited,
			};
		}
		await saveDoc(docKey, doc);
		return bucket;
	}

	async function getDocNotation(docKey) {
		const doc = await loadDoc(docKey);
		const n = doc.notation && typeof doc.notation === "object" ? doc.notation : {};
		return {
			auto: Array.isArray(n.auto) ? n.auto.map((e) => ({ ...e })) : [],
			user: Array.isArray(n.user) ? n.user.map((e) => ({ ...e })) : [],
			llmExtracted: !!n.llmExtracted,
			updatedAt: Number(n.updatedAt) || 0,
		};
	}

	async function setDocNotation(docKey, patch = {}) {
		if (!docKey) return null;
		const doc = await loadDoc(docKey);
		const prev = doc.notation && typeof doc.notation === "object" ? doc.notation : {};
		const cleanList = (arr) => (Array.isArray(arr) ? arr : [])
			.filter((e) => e && typeof e.symbol === "string" && e.symbol.trim() && typeof e.meaning === "string" && e.meaning.trim())
			.map((e) => ({
				symbol: e.symbol.trim().slice(0, 32),
				meaning: e.meaning.trim().slice(0, 80),
				...(e.source ? { source: String(e.source) } : {}),
			}));
		doc.notation = {
			auto: patch.auto !== undefined ? cleanList(patch.auto) : cleanList(prev.auto),
			user: patch.user !== undefined ? cleanList(patch.user) : cleanList(prev.user),
			llmExtracted: patch.llmExtracted !== undefined ? !!patch.llmExtracted : !!prev.llmExtracted,
			updatedAt: Date.now(),
		};
		await saveDoc(docKey, doc);
		return doc.notation;
	}

	async function clearDoc(docKey, styleHash = null) {
		if (!docKey) return;
		if (styleHash) {
			const doc = await loadDoc(docKey);
			delete doc.styles[styleHash];
			for (const lk of findLegacyStyleKeys(doc.styles, styleHash)) {
				delete doc.styles[lk];
			}
			if (Object.keys(doc.styles).length === 0) {
				memory.delete(docKey);
				try { await io.removeFile(pathFor(docKey)); } catch {}
			} else {
				await saveDoc(docKey, doc);
			}
			return;
		}
		memory.delete(docKey);
		try { await io.removeFile(pathFor(docKey)); } catch {}
	}

	async function clearAll() {
		memory.clear();
		const files = await io.listFiles(io.dir);
		for (const f of files) {
			if (f.name && f.name.endsWith(".json")) {
				try { await io.removeFile(f.path); } catch {}
			}
		}
	}

	async function getStyleUsage(docKey, styleHash) {
		const doc = await loadDoc(docKey);
		const buckets = getMatchingBuckets(doc, styleHash);
		const combined = createEmptyUsageTotals();
		for (const b of buckets) mergeUsageInto(combined, b?.usage);
		return combined;
	}

	async function recordCallUsage(docKey, styleHash, usage, meta = {}) {
		if (!usage) return;
		const doc = await loadDoc(docKey);
		const bucket = consolidateLegacyIntoCanonical(doc, styleHash, meta);
		addUsageTotals(bucket.usage, usage);
		bucket.updatedAt = Date.now();
		await saveDoc(docKey, doc);
	}

	async function stats() {
		const files = await io.listFiles(io.dir);
		let count = 0;
		let totalBytes = 0;
		let totalFormulas = 0;
		const usage = createEmptyUsageTotals();
		for (const f of files) {
			if (!f.name || !f.name.endsWith(".json")) continue;
			count++;
			totalBytes += Number(f.size) || 0;
			try {
				const raw = await io.readText(f.path);
				const parsed = raw ? JSON.parse(raw) : null;
				if (parsed && parsed.styles && typeof parsed.styles === "object") {
					for (const bucket of Object.values(parsed.styles)) {
						if (bucket?.formulas) totalFormulas += Object.keys(bucket.formulas).length;
						if (bucket?.usage && bucket.usage.calls > 0) {
							usage.calls += Number(bucket.usage.calls) || 0;
							usage.exactCalls += Number(bucket.usage.exactCalls) || 0;
							usage.estimatedCalls += Number(bucket.usage.estimatedCalls) || 0;
							usage.inputTokens += Number(bucket.usage.inputTokens) || 0;
							usage.cachedInputTokens += Number(bucket.usage.cachedInputTokens) || 0;
							usage.uncachedInputTokens += Number(bucket.usage.uncachedInputTokens) || 0;
							usage.outputTokens += Number(bucket.usage.outputTokens) || 0;
							usage.reasoningTokens += Number(bucket.usage.reasoningTokens) || 0;
							usage.totalTokens += Number(bucket.usage.totalTokens) || 0;
							if (bucket.usage.hasCostUsd) {
								usage.costUsd += Number(bucket.usage.costUsd) || 0;
								usage.hasCostUsd = true;
							}
						}
					}
				}
			} catch {}
		}
		return { count, totalBytes, totalFormulas, usage, dir: io.dir };
	}

	function evictMemory(docKey) {
		if (docKey) memory.delete(docKey);
		else memory.clear();
	}

	function memorySize() {
		return memory.size;
	}

	return {
		loadDoc,
		getStyleEntries,
		getStyleFormulaRecords,
		getStyleCounts,
		getStyleUsage,
		getVisualIndex,
		getDocNotation,
		setDocNotation,
		putFormulas,
		recordCallUsage,
		flush,
		clearDoc,
		clearAll,
		stats,
		evictMemory,
		memorySize,
	};
}

// Default Zotero IOUtils/PathUtils adapter
function createZoteroCacheStore(dirPath) {
	return createCacheStore({
		dir: dirPath,
		joinPath: (a, b) => PathUtils.join(a, b),
		ensureDir: (d) => IOUtils.makeDirectory(d, { ignoreExisting: true }),
		readText: async (p) => {
			try {
				return await IOUtils.readUTF8(p);
			} catch (e) {
				if (e && e.name === "NotFoundError") return null;
				throw e;
			}
		},
		writeText: (p, text) => IOUtils.writeUTF8(p, text, { tmpPath: `${p}.tmp` }),
		removeFile: (p) => IOUtils.remove(p, { ignoreAbsent: true }),
		listFiles: async (d) => {
			try {
				const children = await IOUtils.getChildren(d);
				const out = [];
				for (const child of children) {
					try {
						const info = await IOUtils.stat(child);
						out.push({ path: child, name: PathUtils.filename(child), size: info.size || 0 });
					} catch {}
				}
				return out;
			} catch {
				return [];
			}
		},
	});
}

if (typeof module !== "undefined" && module.exports) {
	module.exports = {
		CACHE_SCHEMA_VERSION,
		MAX_MEMORY_DOCS,
		sanitizeDocKey,
		createEmptyUsageTotals,
		addUsageTotals,
		formatTokenCount,
		formatUsageSummary,
		createCacheStore,
		createZoteroCacheStore,
	};
}
