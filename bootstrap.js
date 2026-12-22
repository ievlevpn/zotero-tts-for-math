/* TTS for Math — Zotero 7/8 bootstrapped plugin.
 *
 * Enhances Zotero's built-in Read Aloud AND the OpenReader plugin (zotero-tts)
 * with AI-generated spoken descriptions of display and inline mathematical
 * formulas.
 *
 * Architecture:
 *  - Detects display equations (Zotero SDT `type === 'math'` + conservative
 *    fallback) and inline formulas (`formulas.js`).
 *  - Renders each needed PDF page once via pdf.js, crops ONLY formulas,
 *    deduplicates visually identical recurring inline formulas, and packs
 *    batches of 15–20 crops into labeled contact sheets ([F1], [F2], ...)
 *    (`sprites.js`).
 *  - Calls OpenAI-compatible, OpenAI Responses, Anthropic, or Gemini vision
 *    endpoints (`providers.js`) with user-configurable speech styles (`styles.js`).
 *  - Persists results per PDF hash + style hash in Zotero's data directory
 *    (`cache.js`) — never mutates the PDF file on disk.
 *  - Hooks `_requestReadAloudSegments` + `deactivate` on Zotero's PDF reader
 *    (composing cleanly with OpenReader's hooks) to inject spoken descriptions
 *    with `pageRects` highlight fallbacks while keeping prose word-by-word
 *    highlighting intact.
 */

const Cu = typeof Components !== "undefined" ? Components.utils : null;
const XHTML_NS = "http://www.w3.org/1999/xhtml";

const PREF_PREFIX = "extensions.zotero.ttsForMath.";
const PREF_DEFAULTS = {
	enabled: true,
	settingsInitialized: false,
	useLlmForZotero: false,
	llmForZoteroEntryId: "",
	providerPreset: "codex_cli",
	protocol: "codex_cli",
	apiBase: "",
	apiKey: "",
	model: "",
	cliPath: "",
	codexHome: "",
	fetchedModelsJson: "{}",
	stylePreset: "natural",
	customPrompt: "",
	extraInstructions: "",
	includeDisplay: true,
	includeInline: true,
	includeTables: true,
	useLocalLexicon: true,
	autoJit: true,
	batchSize: 28,
	concurrency: 3,
	prefetchPages: 2,
	cropScale: 1.65,
};

let running = false;
let pluginRootURI = "";
let mods = null;
let cacheStore = null;
let prefPaneID = null;
let onRenderToolbar = null;

// Patched reader prototypes so shutdown() restores every shadow cleanly.
const protoPatches = []; // { proto, name, original }
// Per-internalReader active SDT overlay restore handles
const activeOverlays = new WeakMap();
// Per-sdt.structure cached formula discovery (keyed by `${includeDisplay}:${includeInline}`)
// so checking cache coverage on a 164-page book is instant and never disturbs an active overlay.
const extractedFormulaCache = new WeakMap();
// Per-reader active enhancement job { abortController, promise, status }
const activeJobs = new WeakMap();
// Per-reader toolbar button & popover references
const readerUI = new WeakMap();
// Per-reader last seen Read Aloud page index (for JIT page-ahead prefetch)
const lastSpokenPage = new WeakMap();
// Per-reader in-flight JIT page set (Set<number>)
const jitInFlight = new WeakMap();
// Single open popover across windows
let openPopover = null;

// --- Preferences -----------------------------------------------------------

function getPref(key) {
	const full = PREF_PREFIX + key;
	try {
		const val = Zotero.Prefs.get(full, true);
		if (val !== undefined && val !== null) return val;
	} catch {}
	return PREF_DEFAULTS[key];
}

function setPref(key, value) {
	Zotero.Prefs.set(PREF_PREFIX + key, value, true);
}

function getRawPref(key) {
	try {
		return Zotero.Prefs.get(PREF_PREFIX + key, true);
	} catch {
		return undefined;
	}
}

// Seed TTS for Math's own independent provider settings ONCE from llm-for-zotero
// (on fresh install, or migrating an earlier install that had live-sync enabled).
// Never modifies llm-for-zotero prefs and never overwrites changes made here.
function ensureIndependentSettingsSeeded() {
	if (getRawPref("settingsInitialized") === true) return;
	try {
		const hadCustomPreset = getRawPref("providerPreset") !== undefined;
		const hadLegacySync = getRawPref("useLlmForZotero") === true;
		const shouldSeed = !hadCustomPreset || hadLegacySync;
		if (shouldSeed && mods?.pickLlmForZoteroConfig) {
			const preferredId = String(getRawPref("llmForZoteroEntryId") || "");
			const discovered = mods.pickLlmForZoteroConfig((k) => Zotero.Prefs.get(k, true), preferredId);
			if (discovered) {
				setPref("providerPreset", discovered.preset);
				setPref("protocol", discovered.protocol);
				setPref("apiBase", discovered.apiBase || "");
				setPref("apiKey", discovered.apiKey || "");
				setPref("cliPath", discovered.cliPath || "");
				setPref("codexHome", discovered.codexHome || "");
				setPref("model", discovered.model || "");
			}
		}
		if (hadLegacySync) setPref("useLlmForZotero", false);
		setPref("settingsInitialized", true);
	} catch {}
}

function applyProviderSettings(entry) {
	if (!entry || typeof entry !== "object") return;
	if (entry.preset !== undefined) setPref("providerPreset", String(entry.preset));
	if (entry.protocol !== undefined) setPref("protocol", String(entry.protocol));
	if (entry.apiBase !== undefined) setPref("apiBase", String(entry.apiBase || ""));
	if (entry.apiKey !== undefined) setPref("apiKey", String(entry.apiKey || ""));
	if (entry.cliPath !== undefined) setPref("cliPath", String(entry.cliPath || ""));
	if (entry.codexHome !== undefined) setPref("codexHome", String(entry.codexHome || ""));
	if (entry.model !== undefined) setPref("model", String(entry.model || ""));
	setPref("useLlmForZotero", false);
	setPref("settingsInitialized", true);
}

function fetchedModelsBucketKey(cfg) {
	const base = mods?.normalizeApiBase ? mods.normalizeApiBase(cfg?.apiBase || "") : String(cfg?.apiBase || "");
	return `${cfg?.protocol || ""}|${base}`;
}

function getFetchedModelsForConfig(cfg) {
	try {
		const map = JSON.parse(String(getPref("fetchedModelsJson") || "{}"));
		const list = map[fetchedModelsBucketKey(cfg)];
		return Array.isArray(list) ? list : [];
	} catch {
		return [];
	}
}

function saveFetchedModelsForConfig(cfg, list) {
	try {
		let map = {};
		try { map = JSON.parse(String(getPref("fetchedModelsJson") || "{}")); } catch {}
		if (!map || typeof map !== "object") map = {};
		map[fetchedModelsBucketKey(cfg)] = (list || []).slice(0, 80);
		setPref("fetchedModelsJson", JSON.stringify(map));
	} catch {}
}

async function fetchAvailableModels(cfgOverride = null) {
	const cfg = cfgOverride || getConfig();
	const list = await mods.fetchModelList({
		protocol: cfg.protocol,
		apiBase: cfg.apiBase,
		apiKey: cfg.apiKey,
		cliPath: cfg.cliPath,
		codexHome: cfg.codexHome,
		cliRunner,
	});
	if (list.length) saveFetchedModelsForConfig(cfg, list);
	return list;
}

function getConfig() {
	ensureIndependentSettingsSeeded();

	const providerPreset = String(getPref("providerPreset") || PREF_DEFAULTS.providerPreset);
	const protocol = String(getPref("protocol") || PREF_DEFAULTS.protocol);
	const apiBase = String(getPref("apiBase") || PREF_DEFAULTS.apiBase);
	const apiKey = String(getPref("apiKey") || "");
	const model = String(getPref("model") || PREF_DEFAULTS.model);
	const cliPath = String(getPref("cliPath") || "");
	const codexHome = String(getPref("codexHome") || "");
	const presetObj = mods?.getPresetById ? mods.getPresetById(providerPreset) : null;
	const shortBackend = presetObj ? presetObj.label.replace(/\s*\([^)]*\)/g, "") : protocol;
	const providerLabel = model ? `${model} · ${shortBackend}` : `${shortBackend} (default)`;

	return {
		enabled: !!getPref("enabled"),
		providerSource: "independent",
		providerLabel,
		providerPreset,
		protocol,
		apiBase,
		apiKey,
		model,
		cliPath,
		codexHome,
		stylePreset: String(getPref("stylePreset") || PREF_DEFAULTS.stylePreset),
		customPrompt: String(getPref("customPrompt") || ""),
		extraInstructions: String(getPref("extraInstructions") || ""),
		includeDisplay: getPref("includeDisplay") !== false,
		includeInline: getPref("includeInline") !== false,
		includeTables: getPref("includeTables") !== false,
		useLocalLexicon: getPref("useLocalLexicon") !== false,
		autoJit: getPref("autoJit") !== false,
		batchSize: Math.max(4, Math.min(48, Number(getPref("batchSize")) || PREF_DEFAULTS.batchSize)),
		concurrency: Math.max(1, Math.min(6, Number(getPref("concurrency")) || PREF_DEFAULTS.concurrency)),
		prefetchPages: Math.max(0, Math.min(5, Number(getPref("prefetchPages")) ?? PREF_DEFAULTS.prefetchPages)),
		cropScale: Math.max(1.25, Math.min(3.5, Number(getPref("cropScale")) || PREF_DEFAULTS.cropScale)),
	};
}

function isProviderConfigured(cfg) {
	if (mods?.isCliProtocol?.(cfg.protocol)) return true;
	if (!cfg.apiBase.trim() || !cfg.model.trim()) return false;
	const lower = cfg.apiBase.toLowerCase();
	const isLocal = lower.includes("127.0.0.1") || lower.includes("localhost") || lower.includes("0.0.0.0");
	return isLocal || !!cfg.apiKey.trim();
}

// --- Keyless CLI Subprocess Runner (Codex / Claude Code / Gemini CLI) ------

function loadSubprocessModule() {
	if (typeof ChromeUtils !== "undefined") {
		if (ChromeUtils.importESModule) {
			try {
				const m = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
				if (m?.Subprocess?.call) return m.Subprocess;
			} catch {}
		}
		if (ChromeUtils.import) {
			try {
				const m = ChromeUtils.import("resource://gre/modules/Subprocess.jsm");
				if (m?.Subprocess?.call) return m.Subprocess;
			} catch {}
		}
	}
	throw new Error("Gecko Subprocess module is unavailable in this Zotero environment.");
}

function getHomeDir() {
	try {
		return Services.dirsvc.get("Home", Components.interfaces.nsIFile).path;
	} catch {
		return "";
	}
}

async function resolveCliBinary(Subprocess, binaryName, overridePath, env) {
	const home = getHomeDir();
	const searchDirs = [];
	if (home) {
		searchDirs.push(
			PathUtils.join(home, ".local", "bin"),
			PathUtils.join(home, ".antigravity", "antigravity", "bin"),
			PathUtils.join(home, ".npm-global", "bin"),
			PathUtils.join(home, ".bun", "bin"),
			PathUtils.join(home, ".volta", "bin"),
			PathUtils.join(home, ".cargo", "bin"),
			PathUtils.join(home, "bin")
		);
	}
	searchDirs.push("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin");

	const findByName = async (name) => {
		for (const dir of searchDirs) {
			const p = PathUtils.join(dir, name);
			try {
				if (await IOUtils.exists(p)) return p;
			} catch {}
		}
		try {
			return await Subprocess.pathSearch(name, env);
		} catch {}
		return null;
	};

	const rawOverride = String(overridePath || "").trim();
	if (rawOverride) {
		const expanded = rawOverride.startsWith("~/") && home
			? PathUtils.join(home, rawOverride.slice(2))
			: rawOverride;
		const isBareName = !expanded.includes("/") && !expanded.includes("\\");
		if (isBareName) {
			const foundOverride = await findByName(expanded);
			if (foundOverride) return foundOverride;
		} else {
			try {
				if (await IOUtils.exists(expanded)) return expanded;
			} catch {}
		}
	}

	const found = await findByName(binaryName);
	if (found) return found;
	const target = rawOverride || binaryName;
	throw new Error(`Could not find \`${target}\` CLI binary. Install it or set its full path in Settings → TTS for Math.`);
}

async function readPipeAll(pipe) {
	let out = "";
	try {
		while (pipe && pipe.readString) {
			const chunk = await pipe.readString();
			if (!chunk) break;
			out += chunk;
		}
	} catch {}
	return out;
}

function createZoteroCliRunner(tmpDir) {
	let seq = 0;

	async function ensureTmp() {
		await IOUtils.makeDirectory(tmpDir, { ignoreExisting: true });
	}

	async function createTempPath(prefix, ext) {
		await ensureTmp();
		const id = `${Date.now()}-${++seq}-${Math.random().toString(36).slice(2, 8)}`;
		return PathUtils.join(tmpDir, `${prefix}-${id}${ext}`);
	}

	return {
		createTempPath,
		async writeTempBinary(prefix, ext, bytes) {
			const p = await createTempPath(prefix, ext);
			await IOUtils.write(p, bytes);
			return p;
		},
		async readTempText(p) {
			try {
				return await IOUtils.readUTF8(p);
			} catch {
				return "";
			}
		},
		async removeTempFile(p) {
			try {
				await IOUtils.remove(p, { ignoreAbsent: true });
			} catch {}
		},
		dirname: (p) => PathUtils.parent(p),
		basename: (p) => PathUtils.filename(p),
		async readCodexModelsCache(codexHomeOverride = "") {
			const home = getHomeDir();
			const base = String(codexHomeOverride || "").trim() || (home ? PathUtils.join(home, ".codex") : "");
			if (!base) return "";
			const p = PathUtils.join(base, "models_cache.json");
			try {
				return await IOUtils.readUTF8(p);
			} catch {
				return "";
			}
		},
		async run({ binaryName, binaryOverride, args, stdin, workdir, extraEnv, timeoutMs = 120000, signal }) {
			if (signal?.aborted) {
				const err = new Error("Request cancelled");
				err.name = "AbortError";
				throw err;
			}
			const Subprocess = loadSubprocessModule();
			const baseEnv = Subprocess.getEnvironment();
			const home = getHomeDir();
			const extraPaths = [
				home && PathUtils.join(home, ".local", "bin"),
				home && PathUtils.join(home, ".antigravity", "antigravity", "bin"),
				"/opt/homebrew/bin",
				"/usr/local/bin",
				home && PathUtils.join(home, ".npm-global", "bin"),
				home && PathUtils.join(home, ".bun", "bin"),
				baseEnv.PATH || "/usr/bin:/bin",
			].filter(Boolean);
			const env = {
				PATH: [...new Set(extraPaths.join(":").split(":").filter(Boolean))].join(":"),
				...(extraEnv || {}),
			};
			const command = await resolveCliBinary(Subprocess, binaryName, binaryOverride, { ...baseEnv, ...env });

			const proc = await Subprocess.call({
				command,
				arguments: args || [],
				environment: env,
				environmentAppend: true,
				stderr: "pipe",
				...(workdir ? { workdir } : {}),
			});

			let timedOut = false;
			let timer = null;
			const killProc = () => {
				try { proc.kill?.(500); } catch {}
			};
			const onAbort = () => killProc();
			if (signal) signal.addEventListener("abort", onAbort, { once: true });
			if (timeoutMs > 0) {
				timer = setTimeout(() => {
					timedOut = true;
					killProc();
				}, timeoutMs);
			}

			try {
				if (stdin !== undefined && stdin !== null && proc.stdin) {
					await proc.stdin.write(String(stdin));
					await proc.stdin.close();
				} else if (proc.stdin) {
					await proc.stdin.close();
				}
				const [stdout, stderr, waitRes] = await Promise.all([
					readPipeAll(proc.stdout),
					readPipeAll(proc.stderr),
					proc.wait(),
				]);
				if (signal?.aborted) {
					const err = new Error("Request cancelled");
					err.name = "AbortError";
					throw err;
				}
				if (timedOut) {
					throw new Error(`${binaryName} timed out after ${Math.round(timeoutMs / 1000)}s`);
				}
				return {
					stdout,
					stderr,
					exitCode: typeof waitRes?.exitCode === "number" ? waitRes.exitCode : 0,
				};
			} finally {
				if (timer) clearTimeout(timer);
				if (signal) signal.removeEventListener("abort", onAbort);
			}
		},
	};
}

let cliRunner = null;

// --- Safe Xray / compartment helpers ---------------------------------------

function waive(obj) {
	if (!obj || (typeof obj !== "object" && typeof obj !== "function")) return obj;
	try {
		return Cu ? Cu.waiveXrays(obj) : obj;
	} catch {
		return obj;
	}
}

function isDead(obj) {
	try {
		return !obj || (Cu && Cu.isDeadWrapper(obj));
	} catch {
		return true;
	}
}

function ownerProtoOf(obj, methodName) {
	let proto = obj && typeof obj === "object" ? Object.getPrototypeOf(obj) : null;
	for (let depth = 0; depth < 8 && proto && proto !== Object.prototype; depth++) {
		if (Object.prototype.hasOwnProperty.call(proto, methodName) && typeof proto[methodName] === "function") {
			return proto;
		}
		proto = Object.getPrototypeOf(proto);
	}
	return null;
}

function shadowMethod(proto, name, wrapFn) {
	if (!proto || protoPatches.some((p) => p.proto === proto && p.name === name)) return false;
	const original = proto[name];
	if (typeof original !== "function") return false;
	const replacement = wrapFn(original);
	proto[name] = Cu ? Cu.exportFunction(replacement, proto) : replacement;
	protoPatches.push({ proto, name, original });
	return true;
}

function restoreAllShadows() {
	for (let i = protoPatches.length - 1; i >= 0; i--) {
		const { proto, name, original } = protoPatches[i];
		if (isDead(proto)) continue;
		try {
			proto[name] = original;
		} catch (e) {
			Zotero.debug(`TTS for Math: failed to restore ${name} - ${e}`);
		}
	}
	protoPatches.length = 0;
}

function cloneIntoReader(value, reader) {
	const win = reader?._iframeWindow;
	if (!Cu || !win || isDead(win)) return value;
	try {
		return Cu.cloneInto(value, win);
	} catch {
		return value;
	}
}

// --- Reader & PDF helpers --------------------------------------------------

function getPdfApp(reader) {
	const internal = waive(reader?._internalReader);
	const views = [internal?._lastView, internal?._primaryView, internal?._secondaryView, reader];
	for (const v of views) {
		if (!v || isDead(v)) continue;
		const win = waive(v._iframeWindow || v._iframe?.contentWindow || v._window);
		if (win && !isDead(win) && win.PDFViewerApplication?.pdfDocument) {
			return { app: waive(win.PDFViewerApplication), win };
		}
	}
	return null;
}

function getCurrentPageIndex(reader) {
	const found = getPdfApp(reader);
	if (!found) return 0;
	const app = found.app;
	const num = Number(app?.pdfViewer?.currentPageNumber || app?.page || 1);
	return Number.isFinite(num) && num >= 1 ? Math.floor(num) - 1 : 0;
}

async function getDocKey(reader) {
	try {
		const item = await Zotero.Items.getAsync(reader.itemID);
		if (item) {
			const hash = await item.attachmentHash;
			if (hash) return hash;
			if (item.key) return `${item.libraryID || 0}_${item.key}`;
		}
	} catch {}
	return `item_${reader.itemID || "unknown"}`;
}

function getReaderByInternal(internal) {
	try {
		const readers = Zotero.Reader._readers || [];
		for (const r of readers) {
			if (waive(r?._internalReader) === internal) return r;
		}
	} catch {}
	return null;
}

function getStartPageForReadAloud(reader, internal) {
	try {
		const sel = waive(internal?._lastView)?.getSelectionPosition?.();
		if (sel && Number.isInteger(sel.pageIndex)) return sel.pageIndex;
	} catch {}
	return getCurrentPageIndex(reader);
}

// --- Overlay lifecycle on SDT ----------------------------------------------

function restoreOverlay(internal) {
	const handle = activeOverlays.get(internal);
	if (!handle) return;
	activeOverlays.delete(internal);
	try {
		handle.restore();
		waive(internal?._sdt)?.mapper?.clearCache?.();
	} catch (e) {
		Zotero.debug(`TTS for Math: restoreOverlay error - ${e}`);
	}
}

function getCachedFormulasForSDT(internal, sdt, cfg, pageFilter = null) {
	const structure = waive(sdt?.structure);
	if (!structure) return [];
	const optKey = `${cfg.includeDisplay ? 1 : 0}:${cfg.includeInline ? 1 : 0}:${cfg.includeTables ? 1 : 0}`;
	let byOpt = extractedFormulaCache.get(structure);
	if (!byOpt) {
		byOpt = new Map();
		extractedFormulaCache.set(structure, byOpt);
	}
	let all = byOpt.get(optKey);
	if (!all) {
		const hadOv = activeOverlays.has(internal);
		if (hadOv) restoreOverlay(internal);
		try {
			all = mods.extractFormulasFromSDT(structure, {
				includeDisplay: cfg.includeDisplay,
				includeInline: cfg.includeInline,
				includeTables: cfg.includeTables,
			});
			byOpt.set(optKey, all);
		} finally {
			// Caller re-applies overlay if needed
		}
	}
	return pageFilter ? all.filter((f) => pageFilter.has(f.pageIndex)) : all;
}

async function applyOverlayForReader(reader, internal, sdt) {
	restoreOverlay(internal);
	const cfg = getConfig();
	if (!cfg.enabled) return { applied: 0, total: 0, formulas: [] };

	const structure = waive(sdt?.structure);
	if (!structure) return { applied: 0, total: 0, formulas: [] };

	const formulas = getCachedFormulasForSDT(internal, sdt, cfg);
	if (!formulas.length) return { applied: 0, total: 0, formulas: [] };

	const docKey = await getDocKey(reader);
	const style = mods.resolveStylePrompt(cfg);
	const descriptions = await cacheStore.getStyleEntries(docKey, style.styleHash);
	if (!Object.keys(descriptions).length) {
		return { applied: 0, total: formulas.length, formulas };
	}

	const result = mods.applyDescriptionsToSDT(structure, formulas, descriptions, {
		clone: (val) => cloneIntoReader(val, reader),
	});
	if (result.totalApplied > 0) {
		activeOverlays.set(internal, {
			restore: result.restore,
			styleHash: style.styleHash,
		});
		try {
			waive(sdt.mapper)?.clearCache?.();
		} catch {}
	}
	return { applied: result.totalApplied, total: formulas.length, formulas };
}

// Pure JS AbortController that works identically in Zotero's XPCOM bootstrap
// sandbox (where global `AbortController` is not defined) and in window scopes.
function createAbortController() {
	const listeners = new Set();
	const signal = {
		aborted: false,
		addEventListener(type, fn) {
			if (type !== "abort" || typeof fn !== "function") return;
			if (signal.aborted) { try { fn(); } catch {} return; }
			listeners.add(fn);
		},
		removeEventListener(type, fn) {
			if (type === "abort") listeners.delete(fn);
		},
	};
	return {
		signal,
		abort() {
			if (signal.aborted) return;
			signal.aborted = true;
			for (const fn of [...listeners]) {
				listeners.delete(fn);
				try { fn(); } catch {}
			}
		},
	};
}

// --- Core Batched Enhancement Pipeline -------------------------------------

async function runWithConcurrency(items, limit, worker, signal) {
	let next = 0;
	let firstError = null;
	const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			if (signal?.aborted) {
				if (!firstError) {
					const err = new Error("Cancelled");
					err.name = "AbortError";
					firstError = err;
				}
				return;
			}
			const idx = next++;
			try {
				await worker(items[idx], idx);
			} catch (err) {
				if (!firstError) firstError = err;
				if (err?.name === "AbortError" || signal?.aborted) return;
			}
		}
	});
	// Wait for ALL workers to settle so any worker that already received an AI
	// response finishes persisting its batch to disk before we unwind on abort.
	await Promise.allSettled(runners);
	if (firstError) throw firstError;
}

// Enhance uncached formulas for a reader (either the entire PDF or a Set of
// page indices). Renders each needed page once, crops only formulas, deduplicates
// visually identical recurring inline formulas, packs into labeled contact sheets,
// and calls the configured AI model in parallel batches.
async function enhanceReaderFormulas(reader, options = {}) {
	const cfg = getConfig();
	if (!isProviderConfigured(cfg)) {
		throw new Error("Configure an AI provider, API key (unless local), and model in Settings → TTS for Math.");
	}

	const internal = waive(reader?._internalReader);
	if (!internal || internal._type !== "pdf") {
		throw new Error("TTS for Math currently supports PDF attachments only.");
	}

	const pdfInfo = getPdfApp(reader);
	if (!pdfInfo?.app?.pdfDocument) {
		throw new Error("PDF document is not loaded yet.");
	}

	const signal = options.signal || null;
	const onProgress = options.onProgress || (() => {});
	const pageFilter = options.pageFilter || null;
	const force = !!options.force;

	// Ensure SDT is loaded and inspect cached formula list (never disturbs active
	// Read Aloud overlay when every formula on the requested pages is already cached).
	const sdt = waive(await internal._loadSDT());
	if (!sdt?.structure) {
		throw new Error("Zotero Structured Document Text (SDT) is not available for this PDF.");
	}

	const hadOverlay = activeOverlays.has(internal);
	const docKey = await getDocKey(reader);
	const style = mods.resolveStylePrompt(cfg);
	const allFormulas = getCachedFormulasForSDT(internal, sdt, cfg, pageFilter);
	if (hadOverlay && !activeOverlays.has(internal)) {
		try { await applyOverlayForReader(reader, internal, sdt); } catch {}
	}
	const existing = force ? {} : await cacheStore.getStyleEntries(docKey, style.styleHash);

	const pendingAll = allFormulas.filter((f) => !Object.prototype.hasOwnProperty.call(existing, f.key));
	if (!pendingAll.length) {
		onProgress({ phase: "done", completedFormulas: 0, totalFormulas: 0, batchesDone: 0, batchesTotal: 0, deduplicated: 0, localResolved: 0 });
		return { enhanced: 0, deduplicated: 0, localResolved: 0, batches: 0, alreadyCached: allFormulas.length, updatedFormulas: [] };
	}

	// Pre-LLM deterministic lexicon pass (0 tokens, consistent pronunciation)
	// Resolves unambiguous simple inline leaves BEFORE rendering any PDF canvases!
	const localHits = [];
	const pending = [];
	for (const f of pendingAll) {
		const hit = mods.trySpeakSimpleFormula(f, cfg);
		if (hit) {
			localHits.push({ formula: f, spokenText: hit.spokenText });
		} else {
			pending.push(f);
		}
	}

	const updatedFormulas = [];
	let enhancedCount = 0;
	let localResolvedCount = 0;
	if (localHits.length) {
		await cacheStore.putFormulas(
			docKey,
			style.styleHash,
			localHits.map((h) => ({
				key: h.formula.key,
				kind: h.formula.kind,
				pageIndex: h.formula.pageIndex,
				rawText: h.formula.rawText,
				spokenText: h.spokenText,
			})),
			{ styleLabel: style.label, model: "local-lexicon" }
		);
		localResolvedCount = localHits.length;
		enhancedCount += localResolvedCount;
		for (const h of localHits) updatedFormulas.push(h.formula);
	}

	if (!pending.length) {
		try {
			const manager = waive(internal._readAloudManager);
			if (manager?.active && enhancedCount > 0) {
				await applyOverlayForReader(reader, internal, sdt);
			}
		} catch {}
		onProgress({
			phase: "done",
			completedFormulas: enhancedCount,
			totalFormulas: pendingAll.length,
			batchesDone: 0,
			batchesTotal: 0,
			deduplicated: 0,
			localResolved: localResolvedCount,
			usage: mods.createEmptyUsageTotals(),
		});
		return {
			enhanced: enhancedCount,
			deduplicated: 0,
			localResolved: localResolvedCount,
			batches: 0,
			alreadyCached: allFormulas.length - pendingAll.length,
			updatedFormulas,
			usage: mods.createEmptyUsageTotals(),
		};
	}

	// Group pending formulas by pageIndex so each PDF page is rendered once
	const byPage = new Map();
	for (const f of pending) {
		let list = byPage.get(f.pageIndex);
		if (!list) {
			list = [];
			byPage.set(f.pageIndex, list);
		}
		list.push(f);
	}
	const pageIndices = [...byPage.keys()].sort((a, b) => a - b);

	const renderDoc = pdfInfo.win.document || Zotero.getMainWindow()?.document;
	if (!renderDoc) throw new Error("No document available for offscreen canvas rendering.");

	const visualIndex = force ? new Map() : await cacheStore.getVisualIndex(docKey, style.styleHash);
	const systemPromptFormulaOnly = mods.buildSystemPrompt(cfg, { hasTables: false });
	const systemPromptWithTables = mods.buildSystemPrompt(cfg, { hasTables: true });
	// For keyless CLI backends (e.g. Codex/Claude CLI), send up to 3 tile-aligned
	// 1024x1024 contact sheets per call (~60–84 formulas) to amortize the CLI
	// harness system-prompt overhead across far fewer calls.
	const sheetsPerCall = mods.isCliProtocol(cfg.protocol) ? 3 : 1;
	const targetUniquePerChunk = cfg.batchSize * sheetsPerCall * cfg.concurrency;

	let pagesDone = 0;
	let reusedCacheCount = 0;
	let dedupedInRun = 0;
	let callsDone = 0;
	let callsTotalEst = Math.max(1, Math.ceil(pending.length / (cfg.batchSize * sheetsPerCall)));
	const runUsage = mods.createEmptyUsageTotals();
	const unknownSymbolsSeen = new Set();

	const checkAborted = () => {
		if (signal?.aborted) {
			const err = new Error("Cancelled");
			err.name = "AbortError";
			throw err;
		}
	};

	// Process pages in streaming chunks so large books (100+ pages) begin
	// producing & caching AI descriptions within seconds rather than cropping
	// all 164 pages up front. Wrap in try/finally so every completed batch is
	// guaranteed flushed to disk and applied even when aborted mid-run.
	let pageCursor = 0;
	try {
		while (pageCursor < pageIndices.length) {
			checkAborted();
			const chunkCrops = [];

			while (pageCursor < pageIndices.length && chunkCrops.length < targetUniquePerChunk) {
				checkAborted();
				const pIdx = pageIndices[pageCursor++];
				onProgress({
					phase: "cropping",
					pagesDone,
					pagesTotal: pageIndices.length,
					totalFormulas: pendingAll.length,
					completedFormulas: enhancedCount,
					localResolved: localResolvedCount,
				});
				const pageCrops = await mods.renderAndCropPageFormulas(
					pdfInfo.app.pdfDocument,
					pIdx,
					byPage.get(pIdx),
					renderDoc,
					{
						cropScale: cfg.cropScale,
						waiveXrays: waive,
						cloneInto: Cu ? Cu.cloneInto.bind(Cu) : null,
						targetWindow: pdfInfo.win,
					}
				);
				chunkCrops.push(...pageCrops);
				pagesDone++;
			}

			try {
				const { unique, groups, reusedFromCache } = mods.dedupeVisualCrops(chunkCrops, visualIndex);
				reusedCacheCount += reusedFromCache.length;
				dedupedInRun += (chunkCrops.length - unique.length - reusedFromCache.length);

				// Persist 0-token visual-cache hits immediately
				if (reusedFromCache.length) {
					await cacheStore.putFormulas(
						docKey,
						style.styleHash,
						reusedFromCache.map((r) => ({
							key: r.formula.key,
							kind: r.formula.kind,
							pageIndex: r.formula.pageIndex,
							rawText: r.formula.rawText,
							spokenText: r.spokenText,
							visualHash: r.visualHash,
						})),
						{ styleLabel: style.label, model: cfg.model }
					);
					enhancedCount += reusedFromCache.length;
					for (const r of reusedFromCache) updatedFormulas.push(r.formula);
				}

				if (!unique.length) continue;

				// Plan 2D shelf-packed contact sheets and group into multi-image calls
				const plannedSheets = mods.planContactSheetBatches(unique, {
					batchSize: cfg.batchSize,
					globalNumbering: sheetsPerCall > 1,
				});

				const callPayloads = [];
				for (let s = 0; s < plannedSheets.length; s += sheetsPerCall) {
					const slice = plannedSheets.slice(s, s + sheetsPerCall);
					// Renumber badges cleanly F1..Fk per API call
					let badgeNum = 0;
					const imageDataUrls = [];
					const manifestItems = [];
					for (const sheet of slice) {
						for (const it of sheet.items) {
							it.badge = `F${++badgeNum}`;
							manifestItems.push({
								badge: it.badge,
								kind: it.formula.kind,
								context: it.formula.context,
								rawText: it.formula.rawText,
								formula: it.formula,
							});
						}
						imageDataUrls.push(mods.composeContactSheetDataUrl(renderDoc, sheet));
					}
					callPayloads.push({ imageDataUrls, manifestItems });
				}
				mods.releaseCrops(chunkCrops);

				callsTotalEst = Math.max(callsDone + callPayloads.length, callsTotalEst);
				onProgress({
					phase: "ai",
					batchesDone: callsDone,
					batchesTotal: callsTotalEst,
					completedFormulas: enhancedCount,
					totalFormulas: pendingAll.length,
					deduplicated: reusedCacheCount + dedupedInRun,
					localResolved: localResolvedCount,
				});

				await runWithConcurrency(callPayloads, cfg.concurrency, async (call) => {
					const glossary = mods.buildBatchNotationGlossary(visualIndex, call.manifestItems, 10);
					const userPrompt = mods.buildBatchUserPrompt(call.manifestItems, { glossary });
					const expectedBadges = call.manifestItems.map((m) => m.badge);
					const batchHasTables = call.manifestItems.some((m) => m.kind === "table");
					const batchSystemPrompt = batchHasTables ? systemPromptWithTables : systemPromptFormulaOnly;
					const estOutputTokens = call.manifestItems.reduce(
						(sum, m) => sum + (m.kind === "table" ? 420 : 160),
						0
					);

					const res = await mods.callVisionModel({
						protocol: cfg.protocol,
						apiBase: cfg.apiBase,
						apiKey: cfg.apiKey,
						model: cfg.model,
						cliPath: cfg.cliPath,
						codexHome: cfg.codexHome,
						cliRunner,
						systemPrompt: batchSystemPrompt,
						userPrompt,
						imageDataUrls: call.imageDataUrls,
						maxTokens: Math.min(8192, Math.max(1024, estOutputTokens)),
						temperature: 0.1,
						signal,
					});

					if (res.usage) {
						mods.addUsageTotals(runUsage, res.usage);
					}

					// Once a model response arrives, ALWAYS parse, run post-check/leak-repair,
					// and persist it to disk even if the user clicked Cancel while it was finishing.
					const parsed = mods.parseBatchResponseJson(res.text, expectedBadges);

					// Targeted micro-retry when a large batch silently omits 1–4 badges
					let retryUsage = null;
					const missingItems = call.manifestItems.filter((m) => !Object.prototype.hasOwnProperty.call(parsed, m.badge));
					if (missingItems.length >= 1 && missingItems.length <= 4 && call.manifestItems.length >= 4 && !signal?.aborted) {
						try {
							const missingBadges = missingItems.map((m) => m.badge);
							const retryPrompt = mods.buildBatchUserPrompt(missingItems, { glossary });
							const retryRes = await mods.callVisionModel({
								protocol: cfg.protocol,
								apiBase: cfg.apiBase,
								apiKey: cfg.apiKey,
								model: cfg.model,
								cliPath: cfg.cliPath,
								codexHome: cfg.codexHome,
								cliRunner,
								systemPrompt: batchSystemPrompt,
								userPrompt: retryPrompt,
								imageDataUrls: call.imageDataUrls,
								maxTokens: Math.min(2048, Math.max(512, missingItems.length * 240)),
								temperature: 0.1,
								signal,
							});
							if (retryRes.usage) {
								retryUsage = retryRes.usage;
								mods.addUsageTotals(runUsage, retryRes.usage);
							}
							const retryParsed = mods.parseBatchResponseJson(retryRes.text, missingBadges);
							for (const b of missingBadges) {
								if (Object.prototype.hasOwnProperty.call(retryParsed, b)) {
									parsed[b] = retryParsed[b];
								}
							}
						} catch (retryErr) {
							Zotero.debug(`TTS for Math: missing-ID retry failed - ${retryErr}`);
						}
					}

					const toStore = [];
					for (const item of call.manifestItems) {
						if (!Object.prototype.hasOwnProperty.call(parsed, item.badge)) continue;
						const checked = mods.inspectAndRepairSpoken(parsed[item.badge], item.formula.rawText, cfg);
						const spokenText = checked.text;
						if (checked.issues.length) {
							Zotero.debug(`TTS for Math: post-check ${item.badge} [${checked.issues.join(", ")}] raw="${item.formula.rawText.slice(0, 60)}" -> "${spokenText.slice(0, 80)}"`);
						}
						for (const sym of checked.unknownSymbols) unknownSymbolsSeen.add(sym);
						const copies = groups.get(item.formula.key) || [{ formula: item.formula, visualHash: null }];
						for (const entry of copies) {
							const f = entry.formula;
							toStore.push({
								key: f.key,
								kind: f.kind,
								pageIndex: f.pageIndex,
								rawText: f.rawText,
								spokenText,
								visualHash: entry.visualHash || undefined,
							});
							if (f.kind === "inline" && entry.visualHash && f.rawText && f.rawText.trim().length <= 40) {
								visualIndex.set(`${f.rawText.trim()}\u0000${entry.visualHash}`, spokenText);
							}
						}
					}

					if (toStore.length) {
						await cacheStore.putFormulas(docKey, style.styleHash, toStore, {
							styleLabel: style.label,
							model: cfg.model,
							usage: res.usage,
						});
						enhancedCount += toStore.length;
						for (const item of call.manifestItems) {
							if (!Object.prototype.hasOwnProperty.call(parsed, item.badge)) continue;
							const copies = groups.get(item.formula.key) || [{ formula: item.formula }];
							for (const entry of copies) updatedFormulas.push(entry.formula);
						}
					} else if (res.usage) {
						await cacheStore.recordCallUsage(docKey, style.styleHash, res.usage, {
							styleLabel: style.label,
							model: cfg.model,
						});
					}
					if (retryUsage) {
						await cacheStore.recordCallUsage(docKey, style.styleHash, retryUsage, {
							styleLabel: style.label,
							model: cfg.model,
						});
					}
					callsDone++;
					onProgress({
						phase: "ai",
						batchesDone: callsDone,
						batchesTotal: Math.max(callsDone, callsTotalEst),
						completedFormulas: enhancedCount,
						totalFormulas: pendingAll.length,
						deduplicated: reusedCacheCount + dedupedInRun,
						localResolved: localResolvedCount,
						usage: { ...runUsage },
					});
				}, signal);
			} finally {
				mods.releaseCrops(chunkCrops);
			}
		}
	} catch (err) {
		if (err && typeof err === "object") {
			err.savedCount = enhancedCount;
			err.usage = { ...runUsage };
		}
		throw err;
	} finally {
		// Always flush serialized cache writes and refresh any active Read Aloud overlay
		// so every description generated before an abort/error is retained on disk and usable.
		try { await cacheStore.flush(docKey); } catch {}
		try {
			const manager = waive(internal._readAloudManager);
			if (manager?.active && enhancedCount > 0) {
				await applyOverlayForReader(reader, internal, sdt);
			}
		} catch {}
	}

	if (unknownSymbolsSeen.size > 0) {
		Zotero.debug(`TTS for Math: unknown fallback symbols encountered: ${[...unknownSymbolsSeen].join(" ")}`);
	}
	const totalDeduped = reusedCacheCount + dedupedInRun;
	onProgress({
		phase: "done",
		batchesDone: callsDone,
		batchesTotal: callsDone,
		completedFormulas: enhancedCount,
		totalFormulas: pendingAll.length,
		deduplicated: totalDeduped,
		localResolved: localResolvedCount,
		usage: { ...runUsage },
	});

	return {
		enhanced: enhancedCount,
		deduplicated: totalDeduped,
		localResolved: localResolvedCount,
		batches: callsDone,
		alreadyCached: allFormulas.length - pendingAll.length,
		updatedFormulas,
		usage: runUsage,
	};
}

// --- Live JIT Page-Ahead Prefetch During Read Aloud ------------------------

// Update upcoming unplayed display-equation segments on a freshly enhanced page
// in-place without disturbing the currently playing segment index (compatible
// with both OpenReader and native Read Aloud).
function hotUpdateUpcomingSegments(reader, internal, pageIndex, descriptionsByKey, pageFormulas) {
	try {
		const manager = waive(internal?._readAloudManager);
		if (!manager?.active) return;
		const segments = waive(manager.segments);
		if (!segments || !segments.length) return;

		const activeSeg = waive(manager.activeSegment);
		let activeIdx = -1;
		for (let i = 0; i < segments.length; i++) {
			if (waive(segments[i]) === activeSeg) { activeIdx = i; break; }
		}

		// Map display formulas by blockRef[0] and inline formulas by rawText for
		// segments strictly beyond activeIdx + 1 (ahead of active playback).
		const displayByTopBlock = new Map();
		const inlineByTopBlock = new Map();
		for (const f of pageFormulas) {
			const spoken = descriptionsByKey[f.key];
			if (typeof spoken !== "string") continue;
			const top = f.blockRef[0];
			if (f.kind === "display" || f.kind === "table") {
				displayByTopBlock.set(top, spoken.trim());
			} else {
				let list = inlineByTopBlock.get(top);
				if (!list) { list = []; inlineByTopBlock.set(top, list); }
				list.push({ rawText: f.rawText, spokenText: spoken.trim(), context: f.context || "" });
			}
		}

		const safeStart = Math.max(0, activeIdx + 2);
		for (let i = safeStart; i < segments.length; i++) {
			const seg = waive(segments[i]);
			if (!seg || typeof seg.text !== "string") continue;
			const sp = waive(seg.sourcePosition);
			if (!sp || sp.pageIndex !== pageIndex) continue;

			const pos = waive(seg.position);
			const topBlock = pos?.start?.[0];
			if (!Number.isInteger(topBlock)) continue;

			if (displayByTopBlock.has(topBlock)) {
				const spoken = displayByTopBlock.get(topBlock);
				seg.text = spoken || " ";
			} else if (inlineByTopBlock.has(topBlock)) {
				let updated = seg.text;
				for (const rep of inlineByTopBlock.get(topBlock)) {
					if (!rep.rawText) continue;
					updated = mods.replaceInlineInSegmentText(updated, rep.rawText, rep.spokenText, rep.context);
				}
				if (updated !== seg.text) seg.text = updated;
			}
		}
	} catch (e) {
		Zotero.debug(`TTS for Math: hotUpdateUpcomingSegments - ${e}`);
	}
}

function scheduleJitPrefetch(reader, internal, fromPageIndex) {
	const cfg = getConfig();
	if (!running || !cfg.enabled || !cfg.autoJit || cfg.prefetchPages <= 0) return;
	if (!isProviderConfigured(cfg)) return;

	const pdfInfo = getPdfApp(reader);
	const numPages = Number(pdfInfo?.app?.pdfDocument?.numPages) || 0;
	if (!numPages) return;

	let inFlight = jitInFlight.get(reader);
	if (!inFlight) {
		inFlight = new Set();
		jitInFlight.set(reader, inFlight);
	}

	// On CLI backends (where each subprocess carries fixed harness overhead), batch
	// at least 3 pages per prefetch wave and avoid firing a 1-page call while the
	// next page is already cached in the buffer.
	const isCli = mods.isCliProtocol(cfg.protocol);
	const waveSize = isCli ? Math.max(cfg.prefetchPages, 3) : cfg.prefetchPages;

	(async () => {
		let pagesToQueue = [];
		try {
			const sdt = waive(await internal._loadSDT());
			const docKey = await getDocKey(reader);
			const style = mods.resolveStylePrompt(cfg);
			const existing = await cacheStore.getStyleEntries(docKey, style.styleHash);
			const allFormulas = sdt?.structure ? getCachedFormulasForSDT(internal, sdt, cfg) : null;

			const pageHasUncached = (p) => {
				if (!allFormulas) return true;
				return allFormulas.some((f) => f.pageIndex === p && !Object.prototype.hasOwnProperty.call(existing, f.key));
			};

			// On CLI backends, if the immediate next page is already cached (or in-flight),
			// wait until we actually approach uncached pages so we batch a full wave instead
			// of firing a separate CLI call on every single page turn.
			const nextPage = fromPageIndex + 1;
			if (isCli && nextPage < numPages && !inFlight.has(nextPage) && !pageHasUncached(nextPage)) {
				const secondPage = fromPageIndex + 2;
				if (secondPage >= numPages || (!inFlight.has(secondPage) && !pageHasUncached(secondPage))) {
					return;
				}
			}

			const scanEnd = Math.min(numPages - 1, fromPageIndex + waveSize + (isCli ? 2 : 0));
			for (let p = fromPageIndex + 1; p <= scanEnd && pagesToQueue.length < waveSize; p++) {
				if (!inFlight.has(p) && pageHasUncached(p)) pagesToQueue.push(p);
			}
			if (!pagesToQueue.length) return;

			for (const p of pagesToQueue) inFlight.add(p);

			const pageSet = new Set(pagesToQueue);
			const res = await enhanceReaderFormulas(reader, { pageFilter: pageSet });
			if (res.enhanced > 0 && res.updatedFormulas?.length) {
				const descriptions = await cacheStore.getStyleEntries(docKey, style.styleHash);
				for (const p of pagesToQueue) {
					const pf = res.updatedFormulas.filter((f) => f.pageIndex === p);
					if (pf.length) hotUpdateUpcomingSegments(reader, internal, p, descriptions, pf);
				}
				updateToolbarBadge(reader);
			}
		} catch (e) {
			if (e?.name !== "AbortError") {
				Zotero.debug(`TTS for Math: JIT prefetch error - ${e}`);
			}
		} finally {
			for (const p of pagesToQueue) inFlight.delete(p);
		}
	})();
}

// --- Read Aloud Prototype Hooks (OpenReader + Native Compatible) -----------

function attachReadAloudHooks(reader) {
	const internal = waive(reader?._internalReader);
	if (!internal || internal._type !== "pdf") return false;

	const reqProto = ownerProtoOf(internal, "_requestReadAloudSegments");
	if (reqProto) {
		shadowMethod(reqProto, "_requestReadAloudSegments", (original) => function (...args) {
			const self = waive(this);
			const ownerReader = getReaderByInternal(self);
			const win = ownerReader?._iframeWindow;
			const cfg = getConfig();

			if (!running || !cfg.enabled || !ownerReader || !win || isDead(win)) {
				restoreOverlay(self);
				return Reflect.apply(original, this, args);
			}

			const run = async () => {
				try {
					const sdt = waive(await self._loadSDT());
					if (sdt?.structure) {
						const startPage = getStartPageForReadAloud(ownerReader, self);
						// If JIT is enabled and the starting page isn't cached yet, enhance
						// it before building segments so the first formula is ready!
						// On CLI backends, bundle [startPage, startPage + 1] together in one
						// call when startPage is uncached so we don't pay a 2nd CLI invocation
						// 10ms later for page 2.
						if (cfg.autoJit && isProviderConfigured(cfg)) {
							try {
								const docKey = await getDocKey(ownerReader);
								const style = mods.resolveStylePrompt(cfg);
								const existing = await cacheStore.getStyleEntries(docKey, style.styleHash);
								const startFormulas = getCachedFormulasForSDT(self, sdt, cfg, new Set([startPage]));
								const startNeedsWork = startFormulas.some((f) => !Object.prototype.hasOwnProperty.call(existing, f.key));
								if (startNeedsWork) {
									const startupPages = new Set([startPage]);
									if (mods.isCliProtocol(cfg.protocol) && cfg.prefetchPages > 0) {
										const pdfInfo = getPdfApp(ownerReader);
										const numPages = Number(pdfInfo?.app?.pdfDocument?.numPages) || 0;
										if (startPage + 1 < numPages) startupPages.add(startPage + 1);
									}
									setToolbarBusy(ownerReader, true);
									await enhanceReaderFormulas(ownerReader, {
										pageFilter: startupPages,
									});
								}
							} catch (e) {
								Zotero.debug(`TTS for Math: JIT start-page enhance skipped - ${e}`);
							} finally {
								setToolbarBusy(ownerReader, false);
							}
						}

						await applyOverlayForReader(ownerReader, self, sdt);
						updateToolbarBadge(ownerReader);
						lastSpokenPage.set(ownerReader, startPage);
						scheduleJitPrefetch(ownerReader, self, startPage);
					}
				} catch (e) {
					Zotero.debug(`TTS for Math: _requestReadAloudSegments prep error - ${e}`);
				}
				return await Reflect.apply(original, this, args);
			};

			// Return a Promise owned by the reader iframe's compartment so callers
			// inside reader.js (and OpenReader) can `.then()` it across Xrays.
			return new win.Promise(Cu.exportFunction((resolve, reject) => {
				run().then(resolve, reject);
			}, win));
		});
	}

	// Restore clean original SDT when Read Aloud deactivates (so SDT Reading Mode stays untouched)
	const manager = waive(internal._readAloudManager);
	const deactProto = manager && ownerProtoOf(manager, "deactivate");
	if (deactProto) {
		shadowMethod(deactProto, "deactivate", (original) => function (...args) {
			try {
				const readers = Zotero.Reader._readers || [];
				for (const r of readers) {
					const intr = waive(r?._internalReader);
					if (waive(intr?._readAloudManager) === waive(this)) {
						restoreOverlay(intr);
					}
				}
			} catch {}
			return Reflect.apply(original, this, args);
		});
	}

	// Observe active segment transitions to trigger JIT page-ahead prefetch
	const stateProto = ownerProtoOf(internal, "_onReadAloudEngineStateChanged");
	if (stateProto) {
		shadowMethod(stateProto, "_onReadAloudEngineStateChanged", (original) => function (...args) {
			const res = Reflect.apply(original, this, args);
			try {
				if (running) {
					const self = waive(this);
					const mgr = waive(self._readAloudManager);
					const activeSeg = waive(mgr?.activeSegment);
					const pageIdx = waive(activeSeg?.sourcePosition)?.pageIndex;
					if (mgr?.active && Number.isInteger(pageIdx)) {
						const ownerReader = getReaderByInternal(self);
						if (ownerReader && lastSpokenPage.get(ownerReader) !== pageIdx) {
							lastSpokenPage.set(ownerReader, pageIdx);
							scheduleJitPrefetch(ownerReader, self, pageIdx);
						}
					}
				}
			} catch {}
			return res;
		});
	}

	return true;
}

// --- Toolbar Button & Floating Popover UI ----------------------------------

function h(doc, tag, attrs = {}, children = []) {
	const el = doc.createElementNS(XHTML_NS, tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (k === "style" && typeof v === "object") {
			Object.assign(el.style, v);
		} else if (k === "className") {
			el.className = v;
		} else if (k === "textContent") {
			el.textContent = v;
		} else if (k.startsWith("on") && typeof v === "function") {
			el.addEventListener(k.slice(2).toLowerCase(), v);
		} else if (v !== undefined && v !== null && v !== false) {
			el.setAttribute(k, v === true ? "" : String(v));
		}
	}
	for (const c of children) {
		if (c !== null && c !== undefined) {
			el.append(typeof c === "string" ? doc.createTextNode(c) : c);
		}
	}
	return el;
}

function setToolbarBusy(reader, busy) {
	const ui = readerUI.get(reader);
	if (!ui || isDead(ui.dot)) return;
	ui.busy = busy;
	ui.dot.style.display = busy ? "block" : ui.dot.dataset.cached === "1" ? "block" : "none";
	ui.dot.style.background = busy ? "#f59e0b" : "#16a34a";
}

async function updateToolbarBadge(reader) {
	const ui = readerUI.get(reader);
	if (!ui || isDead(ui.dot)) return;
	try {
		const docKey = await getDocKey(reader);
		const style = mods.resolveStylePrompt(getConfig());
		const entries = await cacheStore.getStyleEntries(docKey, style.styleHash);
		const count = Object.keys(entries).length;
		ui.dot.dataset.cached = count > 0 ? "1" : "0";
		if (!ui.busy) {
			ui.dot.style.display = count > 0 ? "block" : "none";
			ui.dot.style.background = getConfig().enabled ? "#16a34a" : "#9ca3af";
		}
		ui.btn.title = count > 0
			? `TTS for Math (${count} cached formula descriptions)`
			: "TTS for Math — Enhance formulas for Read Aloud";
	} catch {}
}

function closePopover() {
	if (!openPopover) return;
	try { openPopover.cleanup(); } catch {}
	openPopover = null;
}

async function togglePopover(reader, doc, anchorBtn) {
	if (openPopover && openPopover.btn === anchorBtn) {
		closePopover();
		return;
	}
	closePopover();

	const win = doc.defaultView;
	const rect = anchorBtn.getBoundingClientRect();
	const panel = h(doc, "div", {
		id: "tfm-popover",
		style: {
			position: "fixed",
			top: `${Math.round(rect.bottom + 6)}px`,
			right: `${Math.max(8, Math.round(win.innerWidth - rect.right))}px`,
			width: "360px",
			maxHeight: "75vh",
			overflowY: "auto",
			zIndex: "99999",
			background: "Field",
			color: "FieldText",
			border: "1px solid rgba(128, 128, 128, 0.35)",
			borderRadius: "8px",
			boxShadow: "0 10px 30px rgba(0, 0, 0, 0.22)",
			padding: "12px 14px",
			fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
			fontSize: "12.5px",
			lineHeight: "1.4",
		},
	});

	const titleRow = h(doc, "div", {
		style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" },
	}, [
		h(doc, "strong", { textContent: "TTS for Math", style: { fontSize: "13.5px" } }),
		h(doc, "button", {
			type: "button",
			textContent: "Settings…",
			style: { fontSize: "11.5px", padding: "2px 8px", cursor: "pointer" },
			onClick: () => {
				closePopover();
				try {
					Zotero.Utilities.Internal.openPreferences(prefPaneID);
				} catch {
					Zotero.getMainWindow()?.openPreferences?.(prefPaneID);
				}
			},
		}),
	]);

	const summaryEl = h(doc, "div", {
		textContent: "Scanning document formulas…",
		style: { fontSize: "12px", opacity: "0.85", marginBottom: "6px" },
	});

	const tokenStatsEl = h(doc, "div", {
		style: {
			fontSize: "11px",
			opacity: "0.82",
			padding: "5px 8px",
			marginBottom: "8px",
			borderRadius: "5px",
			background: "rgba(128, 128, 128, 0.1)",
			fontVariantNumeric: "tabular-nums",
			display: "none",
		},
	});

	const progressWrap = h(doc, "div", { style: { display: "none", marginBottom: "10px" } });
	const progressBar = h(doc, "progress", { value: "0", max: "100", style: { width: "100%", height: "6px" } });
	const progressLabel = h(doc, "div", { style: { fontSize: "11.5px", opacity: "0.8", marginTop: "3px" } });
	progressWrap.append(progressBar, progressLabel);

	const errorEl = h(doc, "div", {
		style: { display: "none", color: "#dc2626", fontSize: "11.5px", marginBottom: "8px", whiteSpace: "normal" },
	});

	const enhancePageBtn = h(doc, "button", {
		type: "button",
		textContent: "Enhance This Page",
		style: { flex: "1", padding: "6px 8px", fontWeight: "600", cursor: "pointer" },
	});
	const enhanceNext5Btn = h(doc, "button", {
		type: "button",
		textContent: "Next 5 Pages",
		style: { padding: "6px 8px", cursor: "pointer" },
	});
	const enhanceAllBtn = h(doc, "button", {
		type: "button",
		textContent: "Whole PDF",
		style: { padding: "6px 8px", cursor: "pointer" },
	});
	const cancelBtn = h(doc, "button", {
		type: "button",
		textContent: "Cancel",
		style: { display: "none", padding: "6px 10px", color: "#dc2626", cursor: "pointer" },
	});
	const btnRow = h(doc, "div", {
		style: { display: "flex", gap: "6px", marginBottom: "10px" },
	}, [enhancePageBtn, enhanceNext5Btn, enhanceAllBtn, cancelBtn]);

	// Model selector right inside the PDF viewer popover (independent of LLM for Zotero)
	const modelBtnLabel = h(doc, "span", {
		textContent: getConfig().providerLabel,
		style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
	});
	const modelBtn = h(doc, "button", {
		type: "button",
		style: {
			width: "100%",
			display: "flex",
			alignItems: "center",
			justifyContent: "space-between",
			gap: "6px",
			padding: "4px 8px",
			fontSize: "12px",
			textAlign: "left",
			cursor: "pointer",
		},
	}, [modelBtnLabel, h(doc, "span", { textContent: "▾", style: { opacity: "0.7" } })]);

	const modelMenu = h(doc, "div", {
		style: {
			display: "none",
			position: "absolute",
			top: "calc(100% + 2px)",
			left: "0",
			right: "0",
			maxHeight: "260px",
			overflowY: "auto",
			zIndex: "100002",
			background: "Field",
			color: "FieldText",
			border: "1px solid rgba(128, 128, 128, 0.4)",
			borderRadius: "6px",
			boxShadow: "0 6px 16px rgba(0, 0, 0, 0.22)",
			padding: "3px",
		},
	});

	// Inline custom-model input row (toggled when user clicks "Custom model…" in the popover)
	const customModelInput = h(doc, "input", {
		type: "text",
		placeholder: "Enter model ID (blank = CLI default)",
		style: { flex: "1", minWidth: "0", padding: "3px 6px", fontSize: "11.5px" },
	});
	const customModelSaveBtn = h(doc, "button", {
		type: "button",
		textContent: "Apply",
		style: { padding: "3px 8px", fontSize: "11.5px", cursor: "pointer" },
	});
	const customModelRow = h(doc, "div", {
		style: { display: "none", gap: "5px", marginBottom: "8px", alignItems: "center" },
	}, [customModelInput, customModelSaveBtn]);

	let onModelChanged = null;
	const makeMenuHeader = (text) => h(doc, "div", {
		textContent: text,
		style: {
			fontSize: "10px",
			fontWeight: "700",
			textTransform: "uppercase",
			opacity: "0.6",
			padding: "5px 8px 2px",
			letterSpacing: "0.03em",
		},
	});
	const makeMenuItem = (label, isCur, onClick) => h(doc, "button", {
		type: "button",
		textContent: (isCur ? "✓ " : "   ") + label,
		style: {
			display: "block",
			width: "100%",
			textAlign: "left",
			border: "none",
			borderRadius: "4px",
			padding: "5px 8px",
			fontSize: "11.5px",
			cursor: "pointer",
			background: isCur ? "rgba(59, 130, 246, 0.16)" : "transparent",
			color: "inherit",
			fontWeight: isCur ? "600" : "400",
			overflow: "hidden",
			textOverflow: "ellipsis",
			whiteSpace: "nowrap",
		},
		onClick,
	});

	const renderModelMenu = () => {
		const cfg = getConfig();
		modelBtnLabel.textContent = cfg.providerLabel;
		const llmConfigs = mods.readLlmForZoteroConfigs((k) => Zotero.Prefs.get(k, true));
		const fetched = getFetchedModelsForConfig(cfg);
		const { forCurrentBackend, otherBackends } = mods.buildModelChoices(cfg, llmConfigs, fetched);
		const presetObj = mods.getPresetById(cfg.providerPreset);
		const curBackendName = presetObj ? presetObj.label.replace(/\s*\([^)]*\)/g, "") : cfg.protocol;

		modelMenu.replaceChildren();
		modelMenu.append(makeMenuHeader(`Models (${curBackendName})`));
		for (const choice of forCurrentBackend) {
			const isCur = choice.id === cfg.model;
			modelMenu.append(makeMenuItem(choice.label, isCur, (ev) => {
				ev.stopPropagation();
				setPref("model", choice.id);
				setPref("settingsInitialized", true);
				modelMenu.style.display = "none";
				customModelRow.style.display = "none";
				renderModelMenu();
				if (onModelChanged) onModelChanged();
			}));
		}

		// Quick-switch to other backends discovered in LLM for Zotero (copies independently!)
		if (otherBackends.length) {
			modelMenu.append(makeMenuHeader("Switch backend (discovered)"));
			for (const entry of otherBackends) {
				modelMenu.append(makeMenuItem(entry.label, false, (ev) => {
					ev.stopPropagation();
					applyProviderSettings(entry);
					modelMenu.style.display = "none";
					customModelRow.style.display = "none";
					renderModelMenu();
					if (onModelChanged) onModelChanged();
				}));
			}
		}

		// Utility actions: Fetch live models (HTTP, codex_cli, or agy_cli) + Custom model ID
		modelMenu.append(makeMenuHeader("More"));
		if (!mods.isCliProtocol(cfg.protocol) || cfg.protocol === "agy_cli" || cfg.protocol === "codex_cli") {
			modelMenu.append(makeMenuItem("Refresh available models…", false, async (ev) => {
				ev.stopPropagation();
				modelBtnLabel.textContent = "Fetching models…";
				modelMenu.style.display = "none";
				try {
					await fetchAvailableModels(cfg);
				} catch (e) {
					errorEl.textContent = `Could not fetch models: ${e?.message || e}`;
					errorEl.style.display = "block";
				}
				renderModelMenu();
			}));
		}
		modelMenu.append(makeMenuItem("Enter custom model ID…", false, (ev) => {
			ev.stopPropagation();
			modelMenu.style.display = "none";
			customModelInput.value = getConfig().model;
			customModelRow.style.display = "flex";
			customModelInput.focus();
		}));
	};
	renderModelMenu();

	const saveCustomModel = () => {
		setPref("model", customModelInput.value.trim());
		setPref("settingsInitialized", true);
		customModelRow.style.display = "none";
		renderModelMenu();
		if (onModelChanged) onModelChanged();
	};
	customModelSaveBtn.addEventListener("click", (ev) => {
		ev.stopPropagation();
		saveCustomModel();
	});
	customModelInput.addEventListener("keydown", (ev) => {
		if (ev.key === "Enter") {
			ev.preventDefault();
			saveCustomModel();
		} else if (ev.key === "Escape") {
			customModelRow.style.display = "none";
		}
	});

	modelBtn.addEventListener("click", (ev) => {
		ev.stopPropagation();
		styleMenu.style.display = "none";
		if (modelMenu.style.display === "none") {
			renderModelMenu();
			modelMenu.style.display = "block";
		} else {
			modelMenu.style.display = "none";
		}
	});

	const modelWrap = h(doc, "div", { style: { position: "relative", flex: "1", minWidth: "0" } }, [modelBtn, modelMenu]);
	const modelRow = h(doc, "div", {
		style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px" },
	}, [
		h(doc, "span", { textContent: "Model:", style: { fontWeight: "500", minWidth: "40px" } }),
		modelWrap,
	]);

	// Style selector (custom HTML menu — avoids Gecko's non-interactive <select> popup in chrome documents)
	let selectedStyleId = getConfig().stylePreset;
	const styleBtnLabel = h(doc, "span", {
		textContent: (mods.STYLE_PRESETS[selectedStyleId] || mods.STYLE_PRESETS.natural).label,
		style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
	});
	const styleBtn = h(doc, "button", {
		type: "button",
		style: {
			width: "100%",
			display: "flex",
			alignItems: "center",
			justifyContent: "space-between",
			gap: "6px",
			padding: "4px 8px",
			fontSize: "12px",
			textAlign: "left",
			cursor: "pointer",
		},
	}, [styleBtnLabel, h(doc, "span", { textContent: "▾", style: { opacity: "0.7" } })]);

	const styleMenu = h(doc, "div", {
		style: {
			display: "none",
			position: "absolute",
			top: "calc(100% + 2px)",
			left: "0",
			right: "0",
			zIndex: "100001",
			background: "Field",
			color: "FieldText",
			border: "1px solid rgba(128, 128, 128, 0.4)",
			borderRadius: "6px",
			boxShadow: "0 6px 16px rgba(0, 0, 0, 0.2)",
			padding: "3px",
		},
	});

	let onStyleSelected = null;
	const renderStyleMenuItems = () => {
		styleMenu.replaceChildren();
		for (const id of mods.STYLE_ORDER) {
			const isCur = id === selectedStyleId;
			const itemBtn = h(doc, "button", {
				type: "button",
				textContent: (isCur ? "✓ " : "   ") + mods.STYLE_PRESETS[id].label,
				style: {
					display: "block",
					width: "100%",
					textAlign: "left",
					border: "none",
					borderRadius: "4px",
					padding: "5px 8px",
					fontSize: "12px",
					cursor: "pointer",
					background: isCur ? "rgba(59, 130, 246, 0.16)" : "transparent",
					color: "inherit",
					fontWeight: isCur ? "600" : "400",
				},
				onClick: (ev) => {
					ev.stopPropagation();
					selectedStyleId = id;
					styleBtnLabel.textContent = mods.STYLE_PRESETS[id].label;
					styleMenu.style.display = "none";
					renderStyleMenuItems();
					if (onStyleSelected) onStyleSelected(id);
				},
			});
			styleMenu.append(itemBtn);
		}
	};
	renderStyleMenuItems();

	styleBtn.addEventListener("click", (ev) => {
		ev.stopPropagation();
		modelMenu.style.display = "none";
		styleMenu.style.display = styleMenu.style.display === "none" ? "block" : "none";
	});
	panel.addEventListener("click", () => {
		if (styleMenu.style.display !== "none") styleMenu.style.display = "none";
		if (modelMenu.style.display !== "none") modelMenu.style.display = "none";
	});

	const styleWrap = h(doc, "div", { style: { position: "relative", flex: "1", minWidth: "0" } }, [styleBtn, styleMenu]);
	const styleRow = h(doc, "div", {
		style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "8px" },
	}, [
		h(doc, "span", { textContent: "Style:", style: { fontWeight: "500", minWidth: "40px" } }),
		styleWrap,
	]);

	// Quick toggles (placed above manual batch buttons so users immediately see
	// they can just press Read Aloud without pre-enhancing the entire PDF)
	const enabledCb = h(doc, "input", { type: "checkbox" });
	enabledCb.checked = getConfig().enabled;
	const jitCb = h(doc, "input", { type: "checkbox" });
	jitCb.checked = getConfig().autoJit;

	const modeHintEl = h(doc, "div", {
		style: { fontSize: "11px", opacity: "0.75", marginTop: "2px", marginBottom: "8px" },
	});
	const updateModeHint = () => {
		const cfg = getConfig();
		if (!cfg.enabled) {
			modeHintEl.textContent = "Paused: Read Aloud will read raw PDF math text.";
		} else if (cfg.autoJit) {
			modeHintEl.textContent = `Ready: just start Read Aloud — pages enhance automatically as you listen (current page + ${cfg.prefetchPages} ahead), or pre-cache below.`;
		} else {
			modeHintEl.textContent = "Manual mode: only pre-cached pages below will use enhanced descriptions.";
		}
	};
	updateModeHint();

	const togglesWrap = h(doc, "div", {
		style: { display: "flex", flexDirection: "column", gap: "4px", marginBottom: "4px" },
	}, [
		h(doc, "label", { style: { display: "flex", alignItems: "center", gap: "6px", cursor: "pointer", fontWeight: "500" } }, [
			enabledCb, "Enable formula descriptions for Read Aloud",
		]),
		h(doc, "label", { style: { display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" } }, [
			jitCb, "Auto-enhance pages as you listen (no full-PDF run needed)",
		]),
	]);

	// Preview list for current page formulas (with click-to-edit)
	const previewHeader = h(doc, "div", {
		style: { display: "flex", alignItems: "center", justifyContent: "space-between", borderTop: "1px solid rgba(128,128,128,0.22)", paddingTop: "8px", marginTop: "4px", marginBottom: "6px" },
	}, [
		h(doc, "strong", { textContent: "Current page formulas", style: { fontSize: "12px" } }),
		h(doc, "button", {
			type: "button",
			textContent: "Clear PDF cache",
			style: { fontSize: "11px", padding: "2px 6px", cursor: "pointer" },
			onClick: async () => {
				const docKey = await getDocKey(reader);
				await cacheStore.clearDoc(docKey);
				const intr = waive(reader?._internalReader);
				if (intr) restoreOverlay(intr);
				await updateToolbarBadge(reader);
				await refreshView();
			},
		}),
	]);
	const previewList = h(doc, "div", {
		style: { display: "flex", flexDirection: "column", gap: "6px", maxHeight: "230px", overflowY: "auto" },
	});

	panel.append(titleRow, summaryEl, tokenStatsEl, togglesWrap, modeHintEl, progressWrap, errorEl, btnRow, modelRow, customModelRow, styleRow, previewHeader, previewList);
	(doc.body || doc.documentElement).append(panel);

	const onOutsideClick = (ev) => {
		if (!panel.contains(ev.target) && !anchorBtn.contains(ev.target)) closePopover();
	};
	const onKeyDown = (ev) => {
		if (ev.key === "Escape") closePopover();
	};
	win.setTimeout(() => {
		doc.addEventListener("mousedown", onOutsideClick, true);
		doc.addEventListener("keydown", onKeyDown, true);
	}, 0);

	openPopover = {
		el: panel,
		btn: anchorBtn,
		cleanup: () => {
			doc.removeEventListener("mousedown", onOutsideClick, true);
			doc.removeEventListener("keydown", onKeyDown, true);
			panel.remove();
		},
	};

	async function refreshView() {
		try {
			const cfg = getConfig();
			const internal = waive(reader?._internalReader);
			const sdt = internal ? waive(await internal._loadSDT()) : null;
			if (!sdt?.structure) {
				summaryEl.textContent = "SDT not ready yet for this PDF.";
				return;
			}
			const hadOv = activeOverlays.has(internal);
			const allFormulas = getCachedFormulasForSDT(internal, sdt, cfg);
			if (hadOv && !activeOverlays.has(internal)) {
				try { await applyOverlayForReader(reader, internal, sdt); } catch {}
			}

			const docKey = await getDocKey(reader);
			const style = mods.resolveStylePrompt(cfg);
			const cachedMap = await cacheStore.getStyleEntries(docKey, style.styleHash);
			const docUsage = await cacheStore.getStyleUsage(docKey, style.styleHash);
			const cachedCount = allFormulas.filter((f) => Object.prototype.hasOwnProperty.call(cachedMap, f.key)).length;
			const mathPages = new Set(allFormulas.map((f) => f.pageIndex));
			const curPage = getCurrentPageIndex(reader);
			const pageFormulas = allFormulas.filter((f) => f.pageIndex === curPage);
			const pdfInfo = getPdfApp(reader);
			const numPages = Number(pdfInfo?.app?.pdfDocument?.numPages) || (curPage + 1);
			const end5 = Math.min(numPages, curPage + 5);

			const tableTotal = allFormulas.filter((f) => f.kind === "table").length;
			const formulaTotal = allFormulas.length - tableTotal;
			const itemDesc = tableTotal > 0
				? `${formulaTotal} formula${formulaTotal === 1 ? "" : "s"}, ${tableTotal} table${tableTotal === 1 ? "" : "s"}`
				: `${allFormulas.length} formula${allFormulas.length === 1 ? "" : "s"}`;
			enhancePageBtn.textContent = `Enhance Page ${curPage + 1} (${pageFormulas.length})`;
			enhanceNext5Btn.textContent = `Pages ${curPage + 1}–${end5}`;
			enhanceAllBtn.title = `Batch-process all ${itemDesc} across ${mathPages.size} pages`;
			const displayModel = cfg.providerLabel || cfg.model || cfg.protocol;
			const modelNote = isProviderConfigured(cfg)
				? `AI: ${displayModel}`
				: "AI model not configured — pick a model below or open Settings…";
			summaryEl.textContent = `${itemDesc} across ${mathPages.size} page${mathPages.size === 1 ? "" : "s"} · ${cachedCount} cached (${style.label})\n${modelNote}`;
			summaryEl.style.whiteSpace = "pre-line";
			renderModelMenu();

			if (docUsage.calls > 0) {
				tokenStatsEl.textContent = `Tokens (this PDF): ${mods.formatUsageSummary(docUsage, cachedCount)}`;
				tokenStatsEl.style.display = "block";
			} else {
				tokenStatsEl.style.display = "none";
			}

			previewList.replaceChildren();
			if (!pageFormulas.length) {
				previewList.append(h(doc, "div", {
					textContent: `No formulas or tables detected on page ${curPage + 1}.`,
					style: { opacity: "0.7", fontSize: "11.5px" },
				}));
				return;
			}

			for (const f of pageFormulas) {
				const spoken = cachedMap[f.key];
				const badge = h(doc, "span", {
					textContent: f.kind === "table" ? "TABLE" : f.kind === "display" ? "DISPLAY" : "INLINE",
					style: {
						fontSize: "9.5px",
						fontWeight: "700",
						padding: "1px 5px",
						borderRadius: "3px",
						color: "#fff",
						background: f.kind === "table" ? "#7c3aed" : f.kind === "display" ? "#1d4ed8" : "#0f766e",
						marginRight: "6px",
					},
				});
				const rawEl = h(doc, "div", {
					style: { fontSize: "11px", opacity: "0.75", fontFamily: "monospace", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
				}, [badge, f.rawText]);

				const spokenEl = h(doc, "div", {
					textContent: spoken !== undefined ? (spoken || "(skipped / silent)") : "Not enhanced yet",
					title: "Click to edit spoken description",
					style: {
						fontSize: "11.5px",
						marginTop: "2px",
						fontStyle: spoken === undefined ? "italic" : "normal",
						opacity: spoken === undefined ? "0.6" : "1",
						cursor: "pointer",
					},
				});

				// Click-to-edit spoken description inline
				spokenEl.addEventListener("click", () => {
					const input = h(doc, "textarea", {
						rows: "2",
						style: { width: "100%", boxSizing: "border-box", fontSize: "11.5px", marginTop: "3px" },
					});
					input.value = spoken ?? "";
					const saveBtn = h(doc, "button", {
						type: "button",
						textContent: "Save",
						style: { fontSize: "11px", padding: "2px 8px", marginTop: "3px", cursor: "pointer" },
						onClick: async () => {
							await cacheStore.putFormulas(docKey, style.styleHash, [{
								key: f.key,
								kind: f.kind,
								pageIndex: f.pageIndex,
								rawText: f.rawText,
								spokenText: mods.sanitizeSpokenText(input.value),
								edited: true,
							}], { styleLabel: style.label, model: cfg.model });
							await updateToolbarBadge(reader);
							await refreshView();
						},
					});
					spokenEl.replaceWith(input, saveBtn);
					input.focus();
				});

				const card = h(doc, "div", {
					style: {
						padding: "6px 8px",
						borderRadius: "5px",
						border: "1px solid rgba(128,128,128,0.22)",
					},
				}, [rawEl, spokenEl]);
				previewList.append(card);
			}
		} catch (e) {
			summaryEl.textContent = `Error inspecting formulas: ${e?.message || e}`;
		}
	}

	function renderProgress(p) {
		if (!p || isDead(progressWrap)) return;
		progressWrap.style.display = "block";
		if (p.phase === "preparing") {
			progressBar.value = 0;
			progressLabel.textContent = "Preparing formula crops…";
		} else if (p.phase === "cropping") {
			const pct = p.pagesTotal ? Math.round((p.pagesDone / p.pagesTotal) * 35) : 10;
			progressBar.value = pct;
			progressLabel.textContent = `Cropping formulas (page ${p.pagesDone + 1}/${p.pagesTotal})…`;
		} else if (p.phase === "ai") {
			const pct = p.batchesTotal ? 35 + Math.round((p.batchesDone / p.batchesTotal) * 65) : 50;
			progressBar.value = pct;
			const dedupNote = p.deduplicated ? ` · ${p.deduplicated} deduped` : "";
			const tokNote = p.usage?.calls ? `\nRun tokens: ${mods.formatUsageSummary(p.usage, p.completedFormulas)}` : "";
			progressLabel.style.whiteSpace = "pre-line";
			progressLabel.textContent = `Describing batch ${p.batchesDone}/${p.batchesTotal} (${p.completedFormulas}/${p.totalFormulas} formulas${dedupNote})…${tokNote}`;
		} else if (p.phase === "cancelling") {
			progressLabel.textContent = "Cancelling…";
		} else if (p.phase === "done") {
			progressBar.value = 100;
			const extras = [];
			if (p.localResolved) extras.push(`${p.localResolved} local (0 tok)`);
			if (p.deduplicated) extras.push(`${p.deduplicated} deduped`);
			const extraStr = extras.length ? ` (${extras.join(", ")})` : "";
			const tokNote = p.usage?.calls ? `\nRun tokens: ${mods.formatUsageSummary(p.usage, p.completedFormulas)}` : "";
			progressLabel.style.whiteSpace = "pre-line";
			progressLabel.textContent = p.totalFormulas
				? `Done: ${p.completedFormulas} formulas in ${p.batchesTotal} call${p.batchesTotal === 1 ? "" : "s"}${extraStr}.${tokNote}`
				: "All formulas are already cached! (0 tokens)";
		}
	}

	function setJobControlsRunning(isRunning) {
		if (isDead(enhanceAllBtn)) return;
		enhanceAllBtn.disabled = isRunning;
		enhancePageBtn.disabled = isRunning;
		enhanceNext5Btn.disabled = isRunning;
		cancelBtn.style.display = isRunning ? "" : "none";
		cancelBtn.disabled = false;
	}

	function attachToRunningJob(job) {
		setJobControlsRunning(true);
		errorEl.style.display = "none";
		if (job.lastProgress) renderProgress(job.lastProgress);
		const listener = (ev) => {
			if (ev.type === "progress") renderProgress(ev.progress);
			else if (ev.type === "error") {
				if (!isDead(errorEl)) {
					errorEl.textContent = ev.message;
					errorEl.style.display = "block";
					progressWrap.style.display = "none";
				}
			} else if (ev.type === "cancelled") {
				if (!isDead(progressLabel)) {
					const tokNote = ev.usage?.calls ? `\nRun tokens: ${mods.formatUsageSummary(ev.usage, ev.savedCount)}` : "";
					progressLabel.style.whiteSpace = "pre-line";
					progressLabel.textContent = ev.savedCount > 0
						? `Cancelled — kept ${ev.savedCount} enhanced formula${ev.savedCount === 1 ? "" : "s"} in cache.${tokNote}`
						: `Cancelled.${tokNote}`;
				}
			} else if (ev.type === "cached") {
				if (!isDead(progressLabel)) progressLabel.textContent = `Already cached (${ev.count} formulas).`;
			} else if (ev.type === "finished") {
				setJobControlsRunning(false);
				if (!isDead(panel)) refreshView();
			}
		};
		job.listeners.add(listener);
		const prevCleanup = openPopover?.cleanup;
		if (openPopover && prevCleanup) {
			openPopover.cleanup = () => {
				job.listeners.delete(listener);
				prevCleanup();
			};
		}
	}

	async function startJob(pageFilter) {
		const existingJob = activeJobs.get(reader);
		if (existingJob) {
			attachToRunningJob(existingJob);
			return;
		}

		const abortController = createAbortController();
		const job = {
			abortController,
			lastProgress: { phase: "preparing" },
			listeners: new Set(),
			emit(ev) {
				if (ev.type === "progress") this.lastProgress = ev.progress;
				for (const fn of [...this.listeners]) {
					try { fn(ev); } catch {}
				}
			},
		};
		activeJobs.set(reader, job);
		attachToRunningJob(job);
		setToolbarBusy(reader, true);

		try {
			const res = await enhanceReaderFormulas(reader, {
				pageFilter,
				signal: abortController.signal,
				onProgress: (p) => job.emit({ type: "progress", progress: p }),
			});
			await updateToolbarBadge(reader);
			if (res.enhanced === 0 && res.alreadyCached > 0) {
				job.emit({ type: "cached", count: res.alreadyCached });
			}
		} catch (e) {
			Zotero.debug(`TTS for Math: enhance job error - ${(e && e.stack) || e}`);
			if (e?.name === "AbortError") {
				job.emit({ type: "cancelled", savedCount: Number(e.savedCount) || 0, usage: e.usage || null });
			} else {
				const savedNote = e?.savedCount > 0 ? ` (${e.savedCount} already-completed formulas were kept in cache.)` : "";
				job.emit({ type: "error", message: `${String(e?.message || e)}${savedNote}` });
			}
			await updateToolbarBadge(reader);
		} finally {
			activeJobs.delete(reader);
			setToolbarBusy(reader, false);
			job.emit({ type: "finished" });
		}
	}

	enhanceAllBtn.addEventListener("click", () => startJob(null));
	enhancePageBtn.addEventListener("click", () => startJob(new Set([getCurrentPageIndex(reader)])));
	enhanceNext5Btn.addEventListener("click", () => {
		const start = getCurrentPageIndex(reader);
		const numPages = Number(getPdfApp(reader)?.app?.pdfDocument?.numPages) || (start + 5);
		const pages = new Set();
		for (let p = start; p < Math.min(numPages, start + 5); p++) pages.add(p);
		startJob(pages);
	});
	cancelBtn.addEventListener("click", () => {
		const job = activeJobs.get(reader);
		if (!job) {
			setJobControlsRunning(false);
			progressWrap.style.display = "none";
			return;
		}
		cancelBtn.disabled = true;
		job.emit({ type: "progress", progress: { phase: "cancelling" } });
		job.abortController.abort();
	});

	// If a job is already running when the popover is reopened, reconnect to it
	const runningJob = activeJobs.get(reader);
	if (runningJob) attachToRunningJob(runningJob);
	onModelChanged = async () => {
		errorEl.style.display = "none";
		await refreshView();
	};
	onStyleSelected = async (styleId) => {
		setPref("stylePreset", styleId);
		await updateToolbarBadge(reader);
		await refreshView();
	};
	enabledCb.addEventListener("change", async () => {
		setPref("enabled", enabledCb.checked);
		if (!enabledCb.checked) {
			const intr = waive(reader?._internalReader);
			if (intr) restoreOverlay(intr);
		}
		updateModeHint();
		await updateToolbarBadge(reader);
	});
	jitCb.addEventListener("change", () => {
		setPref("autoJit", jitCb.checked);
		updateModeHint();
	});

	await refreshView();
}

function addToolbarButton(reader, doc, append) {
	if (reader.type !== "pdf") return;
	ensureReadAloudHooks(reader);

	const btn = h(doc, "button", {
		className: "toolbar-button tfm-toolbar-btn",
		type: "button",
		title: "TTS for Math — Enhance formulas for Read Aloud",
		style: {
			position: "relative",
			display: "inline-flex",
			alignItems: "center",
			justifyContent: "center",
			width: "28px",
			height: "28px",
			padding: "0",
			cursor: "pointer",
		},
	});

	// Inline SVG matching icon.svg so it inherits Zotero light/dark theme stroke color
	const svgNS = "http://www.w3.org/2000/svg";
	const svg = doc.createElementNS(svgNS, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("width", "16");
	svg.setAttribute("height", "16");
	svg.setAttribute("fill", "none");
	svg.setAttribute("stroke", "currentColor");
	svg.setAttribute("stroke-width", "1.9");
	svg.setAttribute("stroke-linecap", "round");
	svg.setAttribute("stroke-linejoin", "round");
	for (const d of ["M5 5h9l-4.5 7L14 19H5", "M16.5 9.5a3.5 3.5 0 0 1 0 5", "M19 7a7 7 0 0 1 0 10"]) {
		const path = doc.createElementNS(svgNS, "path");
		path.setAttribute("d", d);
		svg.append(path);
	}

	const dot = h(doc, "span", {
		style: {
			position: "absolute",
			right: "3px",
			bottom: "3px",
			width: "6px",
			height: "6px",
			borderRadius: "50%",
			background: "#16a34a",
			display: "none",
			pointerEvents: "none",
		},
	});

	btn.append(svg, dot);
	btn.addEventListener("click", (ev) => {
		ev.stopPropagation();
		togglePopover(reader, doc, btn);
	});

	append(btn);
	readerUI.set(reader, { btn, dot, busy: false });
	updateToolbarBadge(reader);
}

// --- Plugin Lifecycle ------------------------------------------------------

function ensureReadAloudHooks(reader) {
	if (attachReadAloudHooks(reader)) return;
	if (reader?._initPromise && typeof reader._initPromise.then === "function") {
		reader._initPromise.then(() => {
			if (running) attachReadAloudHooks(reader);
		}, () => {});
	}
}

function loadModules(rootURI) {
	const merged = {};
	const mainWin = Zotero.getMainWindow?.() || null;
	const pickGlobal = (name, fallback) => {
		try {
			if (typeof globalThis !== "undefined" && globalThis[name] !== undefined) return globalThis[name];
		} catch {}
		if (mainWin && mainWin[name] !== undefined) return mainWin[name];
		return fallback;
	};
	const files = ["styles.js", "lexicon.js", "formulas.js", "sprites.js", "providers.js", "cache.js"];
	for (const file of files) {
		const subScope = {
			module: { exports: {} },
			Zotero,
			IOUtils: pickGlobal("IOUtils"),
			PathUtils: pickGlobal("PathUtils"),
			fetch: pickGlobal("fetch"),
			AbortController: pickGlobal("AbortController"),
			setTimeout: pickGlobal("setTimeout"),
			clearTimeout: pickGlobal("clearTimeout"),
			atob: pickGlobal("atob"),
			URL: pickGlobal("URL"),
		};
		Services.scriptloader.loadSubScript(rootURI + file, subScope);
		Object.assign(merged, subScope.module.exports);
	}
	return merged;
}

function install() {}
function uninstall() {}

async function startup({ id, version, rootURI }) {
	pluginRootURI = rootURI;
	running = true;
	mods = loadModules(rootURI);

	const cacheDir = PathUtils.join(Zotero.DataDirectory.dir, "tts-for-math-cache");
	cacheStore = mods.createZoteroCacheStore(cacheDir);
	cliRunner = createZoteroCliRunner(PathUtils.join(cacheDir, "_tmp"));

	async function testConnection() {
		const cfg = getConfig();
		return mods.callVisionModel({
			protocol: cfg.protocol,
			apiBase: cfg.apiBase,
			apiKey: cfg.apiKey,
			model: cfg.model,
			cliPath: cfg.cliPath,
			codexHome: cfg.codexHome,
			cliRunner,
			systemPrompt: 'Reply with ONLY valid JSON: {"ok": true}.',
			userPrompt: "Ping.",
			imageDataUrl: null,
			maxTokens: 64,
			temperature: 0,
			timeoutMs: 30000,
			maxRetries: 0,
		});
	}

	// Seed independent settings once from llm-for-zotero if fresh/migrating,
	// and preload real Codex CLI models from ~/.codex/models_cache.json (0 subprocesses).
	ensureIndependentSettingsSeeded();
	fetchAvailableModels({ protocol: "codex_cli", apiBase: "", codexHome: getConfig().codexHome }).catch(() => {});

	// Expose clean API for prefs.js and diagnostics
	Zotero.TTSForMath = {
		version,
		providers: mods,
		styles: mods,
		formulas: mods,
		cache: mods,
		getConfig,
		setPref,
		applyProviderSettings,
		getFetchedModelsForConfig,
		fetchAvailableModels,
		testConnection,
		clearAllCache: () => cacheStore.clearAll(),
		getCacheStats: () => cacheStore.stats(),
		enhanceReaderFormulas,
	};

	prefPaneID = await Zotero.PreferencePanes.register({
		pluginID: id,
		src: rootURI + "prefs.xhtml",
		label: "TTS for Math",
		image: rootURI + "icon.svg",
		scripts: [rootURI + "prefs.js"],
		stylesheets: [rootURI + "prefs.css"],
	});

	onRenderToolbar = (event) => {
		try {
			const { reader, doc, append } = event;
			if (!reader || reader.type !== "pdf") return;
			addToolbarButton(reader, doc, append);
		} catch (e) {
			Zotero.debug(`TTS for Math: renderToolbar error - ${(e && e.stack) || e}`);
		}
	};
	Zotero.Reader.registerEventListener("renderToolbar", onRenderToolbar, id);

	// Attach hooks to any PDF reader tabs already open when plugin starts
	for (const reader of Zotero.Reader._readers || []) {
		if (reader?.type === "pdf") {
			ensureReadAloudHooks(reader);
		}
	}
}

function shutdown({ id }) {
	running = false;
	closePopover();

	// Cancel any in-flight enhancement jobs
	for (const reader of Zotero.Reader._readers || []) {
		const job = activeJobs.get(reader);
		if (job?.abortController) {
			try { job.abortController.abort(); } catch {}
		}
		const intr = waive(reader?._internalReader);
		if (intr) restoreOverlay(intr);
	}

	restoreAllShadows();

	if (onRenderToolbar) {
		try {
			Zotero.Reader.unregisterEventListener("renderToolbar", onRenderToolbar);
		} catch {}
		onRenderToolbar = null;
	}

	if (prefPaneID) {
		try {
			Zotero.PreferencePanes.unregister(prefPaneID);
		} catch {}
		prefPaneID = null;
	}

	if (Zotero.TTSForMath) {
		delete Zotero.TTSForMath;
	}
	mods = null;
	cacheStore = null;
	cliRunner = null;
}

function onMainWindowLoad() {}
function onMainWindowUnload() {}
