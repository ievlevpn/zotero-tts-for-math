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
	tableStylePreset: "explain",
	tableCustomPrompt: "",
	imageStylePreset: "explain",
	imageCustomPrompt: "",
	extraInstructions: "",
	includeDisplay: true,
	includeInline: true,
	includeTables: true,
	includeImages: false,
	useLocalLexicon: true,
	paperNotationEnabled: true,
	paperNotationUseLlm: false,
	customPronunciationsJson: "[]",
	autoJit: true,
	batchSize: 28,
	concurrency: 3,
	prefetchPages: 2,
	cropScale: 1.65,
	slowdownDisplay: false,
	slowdownInlineHeavy: false,
	slowdownTables: false,
	slowdownFigures: false,
	slowdownMode: "relative",
	slowdownFactor: 0.75,
	slowdownMaxSpeed: 1.25,
	pauseAroundBlocks: false,
	pauseAroundBlocksMs: 350,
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
// Per-internalReader overlay fingerprint from the most recent Read Aloud build.
// Used to invalidate OpenReader v1.18.3+'s per-tab segment cache ONLY when our
// overlay actually changed (preserving instant cache hits on unchanged replays).
const lastSegmentedOverlayFingerprint = new WeakMap();
// Per-internalReader re-entrancy depth for our own internal `_loadSDT()` calls
// so our `_loadSDT` hook never recurses during enhancement or popover scans.
const internalSdtLoadDepth = new WeakMap();
// Per-internalReader flag indicating we already prepared the overlay for the
// current pending Read Aloud start (`mgr.active && !mgr.segments`), preventing
// double preparation when both `_requestReadAloudSegments` and `_loadSDT` fire.
const preparedForActivePlay = new WeakSet();
// Per-internalReader in-flight Read Aloud overlay preparation promise
const activeReadAloudPrep = new WeakMap();
// Per-internalReader precomputed slowdown lookup index (pageIndex -> topBlock -> targets)
const readerSlowdownIndex = new WeakMap();
const speedSyncInProgress = new WeakSet();
// Per-internalReader pending breathing-pause timer & last transition pos (for OpenReader)
const activeBreathTimers = new WeakMap();
const lastOpenReaderBreathPos = new WeakMap();
// Per-sdt.structure cached formula discovery (keyed by `${includeDisplay}:${includeInline}:${includeTables}`)
// so checking cache coverage on a 164-page book is instant and never disturbs an active overlay.
const extractedFormulaCache = new WeakMap();
// Per-sdt.structure in-flight async discovery promises (single-flight deduplication)
const extractedFormulaInFlight = new WeakMap();
// Per-reader active enhancement job { abortController, promise, status }
const activeJobs = new WeakMap();
// All active AbortControllers across manual jobs, JIT prefetch, and startup enhance
const activeAbortControllers = new Set();
// Per-reader active AbortControllers so tab close cancels in-flight work cleanly
const readerAbortControllers = new WeakMap();
const readerUnloadHooked = new WeakSet();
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

	const customPronunciations = mods?.parseCustomPronunciations
		? mods.parseCustomPronunciations(String(getPref("customPronunciationsJson") || "[]"))
		: [];
	const customPronunciationRules = mods?.compileCustomPronunciationRules
		? mods.compileCustomPronunciationRules(customPronunciations)
		: [];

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
		tableStylePreset: String(getPref("tableStylePreset") || PREF_DEFAULTS.tableStylePreset),
		tableCustomPrompt: String(getPref("tableCustomPrompt") || ""),
		imageStylePreset: String(getPref("imageStylePreset") || PREF_DEFAULTS.imageStylePreset),
		imageCustomPrompt: String(getPref("imageCustomPrompt") || ""),
		extraInstructions: String(getPref("extraInstructions") || ""),
		includeDisplay: getPref("includeDisplay") !== false,
		includeInline: getPref("includeInline") !== false,
		includeTables: getPref("includeTables") !== false,
		includeImages: getPref("includeImages") === true,
		useLocalLexicon: getPref("useLocalLexicon") !== false,
		paperNotationEnabled: getPref("paperNotationEnabled") !== false,
		paperNotationUseLlm: getPref("paperNotationUseLlm") === true,
		customPronunciations,
		customPronunciationRules,
		autoJit: getPref("autoJit") !== false,
		batchSize: Math.max(4, Math.min(48, Number(getPref("batchSize")) || PREF_DEFAULTS.batchSize)),
		concurrency: Math.max(1, Math.min(6, Number(getPref("concurrency")) || PREF_DEFAULTS.concurrency)),
		prefetchPages: Math.max(0, Math.min(5, Number(getPref("prefetchPages")) ?? PREF_DEFAULTS.prefetchPages)),
		cropScale: Math.max(1.25, Math.min(3.5, Number(getPref("cropScale")) || PREF_DEFAULTS.cropScale)),
		slowdownDisplay: getPref("slowdownDisplay") === true,
		slowdownInlineHeavy: getPref("slowdownInlineHeavy") === true,
		slowdownTables: getPref("slowdownTables") === true,
		slowdownFigures: getPref("slowdownFigures") === true,
		slowdownMode: ["relative", "capped", "both"].includes(String(getPref("slowdownMode") || ""))
			? String(getPref("slowdownMode"))
			: PREF_DEFAULTS.slowdownMode,
		slowdownFactor: Math.max(0.4, Math.min(1.0, Number(getPref("slowdownFactor")) || PREF_DEFAULTS.slowdownFactor)),
		slowdownMaxSpeed: Math.max(0.5, Math.min(3.0, Number(getPref("slowdownMaxSpeed")) || PREF_DEFAULTS.slowdownMaxSpeed)),
		pauseAroundBlocks: getPref("pauseAroundBlocks") === true,
		pauseAroundBlocksMs: Math.max(100, Math.min(1200, Math.round(Number(getPref("pauseAroundBlocksMs")) || PREF_DEFAULTS.pauseAroundBlocksMs))),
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
				// Drain stdout/stderr concurrently with writing & closing stdin to
				// eliminate OS pipe buffer deadlocks on large CLI prompts/outputs.
				const writeStdin = (async () => {
					if (!proc.stdin) return;
					try {
						if (stdin !== undefined && stdin !== null) {
							await proc.stdin.write(String(stdin));
						}
					} finally {
						try { await proc.stdin.close(); } catch {}
					}
				})();
				const [stdout, stderr, waitRes] = await Promise.all([
					readPipeAll(proc.stdout),
					readPipeAll(proc.stderr),
					proc.wait(),
					writeStdin.catch(() => {}),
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

function clearBreathTimer(internal) {
	if (!internal) return;
	const tid = activeBreathTimers.get(internal);
	if (tid) {
		try { clearTimeout(tid); } catch {}
		activeBreathTimers.delete(internal);
	}
	lastOpenReaderBreathPos.delete(internal);
}

function restoreOverlay(internal) {
	clearBreathTimer(internal);
	readerSlowdownIndex.delete(internal);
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

async function getCachedFormulasForSDT(internal, sdt, cfg, pageFilter = null) {
	const structure = waive(sdt?.structure);
	if (!structure) return [];
	const optKey = `${cfg.includeDisplay ? 1 : 0}:${cfg.includeInline ? 1 : 0}:${cfg.includeTables ? 1 : 0}:${cfg.includeImages ? 1 : 0}`;
	let byOpt = extractedFormulaCache.get(structure);
	if (!byOpt) {
		byOpt = new Map();
		extractedFormulaCache.set(structure, byOpt);
	}
	let all = byOpt.get(optKey);
	if (!all) {
		let inFlightByOpt = extractedFormulaInFlight.get(structure);
		if (!inFlightByOpt) {
			inFlightByOpt = new Map();
			extractedFormulaInFlight.set(structure, inFlightByOpt);
		}
		let scanPromise = inFlightByOpt.get(optKey);
		if (!scanPromise) {
			const hadOv = activeOverlays.has(internal);
			if (hadOv) restoreOverlay(internal);
			scanPromise = mods.extractFormulasFromSDTAsync(structure, {
				includeDisplay: cfg.includeDisplay,
				includeInline: cfg.includeInline,
				includeTables: cfg.includeTables,
				includeImages: cfg.includeImages,
			}).then((found) => {
				byOpt.set(optKey, found);
				return found;
			}).finally(() => {
				if (inFlightByOpt.get(optKey) === scanPromise) inFlightByOpt.delete(optKey);
			});
			inFlightByOpt.set(optKey, scanPromise);
		}
		all = await scanPromise;
	}
	return pageFilter ? all.filter((f) => pageFilter.has(f.pageIndex)) : all;
}

function resolveStylesForConfig(cfg) {
	const formulaStyle = mods.resolveStylePrompt(cfg);
	const tableStyle = mods.resolveTableStylePrompt(cfg, formulaStyle);
	const imageStyle = mods.resolveImageStylePrompt(cfg);
	return { formulaStyle, tableStyle, imageStyle };
}

function getStyleForKind(kind, stylesInfo) {
	if (kind === "table") return stylesInfo.tableStyle;
	if (kind === "image") return stylesInfo.imageStyle;
	return stylesInfo.formulaStyle;
}

async function loadCachedEntriesForItems(docKey, formulas, stylesInfo) {
	const { formulaStyle, tableStyle, imageStyle } = stylesInfo;
	const formulaMap = await cacheStore.getStyleEntries(docKey, formulaStyle.styleHash);
	const needTables = tableStyle.styleHash !== formulaStyle.styleHash && formulas.some((f) => f.kind === "table");
	const needImages = formulas.some((f) => f.kind === "image");
	if (!needTables && !needImages) {
		return formulaMap;
	}
	const tableMap = needTables ? await cacheStore.getStyleEntries(docKey, tableStyle.styleHash) : formulaMap;
	const imageMap = needImages ? await cacheStore.getStyleEntries(docKey, imageStyle.styleHash) : {};
	const merged = {};
	for (const f of formulas) {
		const src = f.kind === "table" ? tableMap : f.kind === "image" ? imageMap : formulaMap;
		if (Object.prototype.hasOwnProperty.call(src, f.key)) {
			merged[f.key] = src[f.key];
		}
	}
	return merged;
}

async function loadCachedRecordsForItems(docKey, formulas, stylesInfo) {
	const { formulaStyle, tableStyle, imageStyle } = stylesInfo;
	const formulaRecs = await cacheStore.getStyleFormulaRecords(docKey, formulaStyle.styleHash);
	const needTables = tableStyle.styleHash !== formulaStyle.styleHash && formulas.some((f) => f.kind === "table");
	const needImages = formulas.some((f) => f.kind === "image");
	if (!needTables && !needImages) {
		return formulaRecs;
	}
	const tableRecs = needTables ? await cacheStore.getStyleFormulaRecords(docKey, tableStyle.styleHash) : formulaRecs;
	const imageRecs = needImages ? await cacheStore.getStyleFormulaRecords(docKey, imageStyle.styleHash) : {};
	const merged = {};
	for (const f of formulas) {
		const src = f.kind === "table" ? tableRecs : f.kind === "image" ? imageRecs : formulaRecs;
		if (Object.prototype.hasOwnProperty.call(src, f.key)) {
			merged[f.key] = src[f.key];
		}
	}
	return merged;
}

async function loadCombinedStyleUsage(docKey, stylesInfo, cfg = null) {
	const { formulaStyle, tableStyle, imageStyle } = stylesInfo;
	const hashes = new Set([formulaStyle.styleHash]);
	if (tableStyle.styleHash !== formulaStyle.styleHash) hashes.add(tableStyle.styleHash);
	if (!cfg || cfg.includeImages) hashes.add(imageStyle.styleHash);
	if (hashes.size === 1) return cacheStore.getStyleUsage(docKey, formulaStyle.styleHash);
	const combined = mods.createEmptyUsageTotals();
	for (const h of hashes) {
		const u = await cacheStore.getStyleUsage(docKey, h);
		if (u) mods.addUsageTotals(combined, u);
	}
	return combined;
}

async function putItemsToStyleCaches(docKey, items, stylesInfo, meta = {}) {
	const byBucket = new Map(); // styleHash -> { style, items }
	for (const it of items) {
		const st = getStyleForKind(it.kind, stylesInfo);
		let entry = byBucket.get(st.styleHash);
		if (!entry) {
			entry = { style: st, items: [] };
			byBucket.set(st.styleHash, entry);
		}
		entry.items.push(it);
	}
	let usageRecorded = false;
	for (const { style, items: bucketItems } of byBucket.values()) {
		await cacheStore.putFormulas(docKey, style.styleHash, bucketItems, {
			...meta,
			usage: usageRecorded ? undefined : meta.usage,
			styleLabel: style.label,
		});
		usageRecorded = true;
	}
}

async function loadSdtInternal(internal) {
	if (!internal || typeof internal._loadSDT !== "function") return null;
	const prev = internalSdtLoadDepth.get(internal) || 0;
	internalSdtLoadDepth.set(internal, prev + 1);
	try {
		return waive(await internal._loadSDT());
	} finally {
		const next = (internalSdtLoadDepth.get(internal) || 1) - 1;
		if (next <= 0) internalSdtLoadDepth.delete(internal);
		else internalSdtLoadDepth.set(internal, next);
	}
}

function invalidateOpenReaderCacheIfOverlayChanged(internal, nextFingerprint) {
	if (!internal) return false;
	const prevFingerprint = lastSegmentedOverlayFingerprint.get(internal);
	if (prevFingerprint === nextFingerprint) return false;
	lastSegmentedOverlayFingerprint.set(internal, nextFingerprint);
	// OpenReader v1.18.3+ reuses its cached prepared segments whenever
	// `prepared.collection === internal._readAloudSegments` and `sourceKey`
	// matches. Because our overlay mutates SDT `node.text` in place, clearing
	// `_readAloudSegments` forces a clean rebuild whenever our overlay changed,
	// while leaving it intact on unchanged replays so OpenReader's cache hits.
	try {
		if (internal._readAloudSegments) {
			internal._readAloudSegments = null;
		}
	} catch {}
	return true;
}

async function applyOverlayForReader(reader, internal, sdt) {
	restoreOverlay(internal);
	const cfg = getConfig();
	if (!cfg.enabled) return { applied: 0, total: 0, formulas: [], fingerprint: "off" };

	const structure = waive(sdt?.structure);
	if (!structure) return { applied: 0, total: 0, formulas: [], fingerprint: "off" };

	const formulas = await getCachedFormulasForSDT(internal, sdt, cfg);
	const docKey = await getDocKey(reader);
	const stylesInfo = resolveStylesForConfig(cfg);
	const descriptions = formulas.length
		? await loadCachedEntriesForItems(docKey, formulas, stylesInfo)
		: {};

	// Guard against concurrent overlay races across awaits
	restoreOverlay(internal);
	readerSlowdownIndex.set(internal, mods.buildSlowdownIndex(formulas, descriptions));
	const useEnglishBuiltins = mods.shouldUseEnglishLexicon(cfg);
	const customRules = cfg.customPronunciationRules || [];
	const findProseFixes = (useEnglishBuiltins || customRules.length)
		? (text) => mods.findProsePronunciationFixes(text, customRules, useEnglishBuiltins)
		: null;
	const fingerprint = mods.computeOverlayFingerprint(cfg, stylesInfo, descriptions, { useEnglishBuiltins });
	const result = await mods.applyDescriptionsToSDTAsync(structure, formulas, descriptions, {
		clone: (val) => cloneIntoReader(val, reader),
		findProseFixes,
	});
	if (result.totalApplied > 0 || result.unmaskedRefs > 0 || result.proseFixed > 0) {
		activeOverlays.set(internal, {
			restore: result.restore,
			styleHash: `${stylesInfo.formulaStyle.styleHash}|${stylesInfo.tableStyle.styleHash}|${stylesInfo.imageStyle.styleHash}`,
		});
		try {
			waive(sdt.mapper)?.clearCache?.();
		} catch {}
	}
	return { applied: result.totalApplied, total: formulas.length, formulas, fingerprint };
}

function yieldToEventLoop() {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

function trackAbortController(reader, controller) {
	activeAbortControllers.add(controller);
	if (reader) {
		let set = readerAbortControllers.get(reader);
		if (!set) {
			set = new Set();
			readerAbortControllers.set(reader, set);
		}
		set.add(controller);
	}
	return () => {
		activeAbortControllers.delete(controller);
		if (reader) readerAbortControllers.get(reader)?.delete(controller);
	};
}

function abortReaderControllers(reader) {
	const set = readerAbortControllers.get(reader);
	if (!set) return;
	for (const ac of [...set]) {
		try { ac.abort(); } catch {}
	}
	set.clear();
}

function hookReaderUnload(reader, win) {
	if (!reader || !win || isDead(win) || readerUnloadHooked.has(reader)) return;
	readerUnloadHooked.add(reader);
	try {
		win.addEventListener("unload", () => {
			abortReaderControllers(reader);
			const intr = waive(reader?._internalReader);
			if (intr) restoreOverlay(intr);
		}, { once: true });
	} catch {}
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

// Load or build paper-level notation consistency table for `docKey`.
// Runs a fast 0-token heuristic pass on the paper's intro/notation section by
// default; optionally runs a single cheap text-only AI extraction pass once per PDF.
async function ensurePaperNotation(docKey, sdt, cfg, options = {}) {
	const saved = await cacheStore.getDocNotation(docKey);
	if (!cfg.paperNotationEnabled && !options.forceLlm) {
		return { auto: [], user: saved.user, llmExtracted: saved.llmExtracted };
	}

	let autoList = saved.auto;
	let llmExtracted = saved.llmExtracted;
	const structure = waive(sdt?.structure);

	// 1. 0-token heuristic scan on first touch
	if (structure && !autoList.length) {
		const heur = mods.extractPaperNotationHeuristic(structure, 20);
		if (heur.length) {
			autoList = heur;
			await cacheStore.setDocNotation(docKey, { auto: autoList });
		}
	}

	// 2. Optional one-time text-only LLM extraction pass
	const wantLlm = (options.forceLlm || cfg.paperNotationUseLlm) && (options.forceLlm || !llmExtracted);
	if (structure && wantLlm && isProviderConfigured(cfg) && !options.signal?.aborted) {
		const excerpt = mods.buildNotationExcerptFromSDT(structure, 3600);
		if (excerpt.length >= 120) {
			try {
				const { systemPrompt, userPrompt } = mods.buildNotationExtractionPrompts(excerpt);
				const res = await mods.callVisionModel({
					protocol: cfg.protocol,
					apiBase: cfg.apiBase,
					apiKey: cfg.apiKey,
					model: cfg.model,
					cliPath: cfg.cliPath,
					codexHome: cfg.codexHome,
					cliRunner,
					systemPrompt,
					userPrompt,
					imageDataUrls: [],
					maxTokens: 640,
					temperature: 0,
					signal: options.signal,
				});
				if (res.usage) {
					const stylesInfo = resolveStylesForConfig(cfg);
					await cacheStore.recordCallUsage(docKey, stylesInfo.formulaStyle.styleHash, res.usage, {
						styleLabel: stylesInfo.formulaStyle.label,
						model: cfg.model,
					});
					if (options.runUsage) mods.addUsageTotals(options.runUsage, res.usage);
				}
				const aiEntries = mods.parseNotationExtractionJson(res.text, 18);
				if (aiEntries.length) {
					const seen = new Set(aiEntries.map((e) => e.symbol));
					autoList = [
						...aiEntries,
						...autoList.filter((e) => !seen.has(e.symbol)),
					].slice(0, 24);
				}
				llmExtracted = true;
				await cacheStore.setDocNotation(docKey, { auto: autoList, llmExtracted: true });
			} catch (e) {
				if (e?.name === "AbortError") throw e;
				Zotero.debug(`TTS for Math: optional AI notation extraction skipped - ${e}`);
			}
		}
	}

	return { auto: autoList, user: saved.user, llmExtracted };
}

function activeJobCoversPage(reader, pageIndex) {
	const job = activeJobs.get(reader);
	if (!job || job.abortController?.signal?.aborted) return false;
	return job.pageFilter === null || (job.pageFilter instanceof Set && job.pageFilter.has(pageIndex));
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
	const onBatchSaved = options.onBatchSaved || (() => {});
	const onQueueReady = options.onQueueReady || (() => {});
	const pageFilter = options.pageFilter || null;
	const formulaKeys = options.formulaKeys || null;
	const force = !!options.force;
	const skipLocalLexicon = !!options.skipLocalLexicon || (force && !!formulaKeys);
	const effectiveStartPage = Number.isInteger(options.startPage)
		? options.startPage
		: (pageFilter === null ? getCurrentPageIndex(reader) : null);

	// Stream newly persisted batches straight into active Read Aloud upcoming
	// segments and notify listeners (popover coverage/preview + toolbar badge).
	const notifyBatchLive = (entries) => {
		if (!entries || !entries.length) return;
		const pages = new Set();
		const byPageMap = new Map();
		const descByKey = {};
		for (const item of entries) {
			const f = item?.formula;
			if (!f || typeof item.spokenText !== "string") continue;
			pages.add(f.pageIndex);
			descByKey[f.key] = item.spokenText;
			let list = byPageMap.get(f.pageIndex);
			if (!list) {
				list = [];
				byPageMap.set(f.pageIndex, list);
			}
			list.push(f);
		}
		try {
			const slowIdx = readerSlowdownIndex.get(internal);
			if (slowIdx) mods.updateSlowdownIndex(slowIdx, entries);
		} catch {}
		try {
			const manager = waive(internal._readAloudManager);
			if (manager?.active) {
				for (const [pIdx, pFormulas] of byPageMap.entries()) {
					hotUpdateUpcomingSegments(reader, internal, pIdx, descByKey, pFormulas);
				}
			}
		} catch {}
		try {
			onBatchSaved({ pages, count: entries.length });
		} catch {}
	};

	// Ensure SDT is loaded and inspect cached formula list (never disturbs active
	// Read Aloud overlay when every formula on the requested pages is already cached).
	const sdt = await loadSdtInternal(internal);
	if (!sdt?.structure) {
		throw new Error("Zotero Structured Document Text (SDT) is not available for this PDF.");
	}

	const hadOverlay = activeOverlays.has(internal);
	const docKey = await getDocKey(reader);
	const stylesInfo = resolveStylesForConfig(cfg);
	const style = stylesInfo.formulaStyle;
	const discovered = await getCachedFormulasForSDT(internal, sdt, cfg, pageFilter);
	const allFormulas = formulaKeys ? discovered.filter((f) => formulaKeys.has(f.key)) : discovered;
	if (hadOverlay && !activeOverlays.has(internal)) {
		try { await applyOverlayForReader(reader, internal, sdt); } catch {}
	}
	const existing = force ? {} : await loadCachedEntriesForItems(docKey, allFormulas, stylesInfo);

	const pendingAll = allFormulas.filter((f) => !Object.prototype.hasOwnProperty.call(existing, f.key));
	if (!pendingAll.length) {
		onProgress({ phase: "done", completedFormulas: 0, totalFormulas: 0, batchesDone: 0, batchesTotal: 0, deduplicated: 0, localResolved: 0 });
		return { enhanced: 0, deduplicated: 0, localResolved: 0, batches: 0, alreadyCached: allFormulas.length, updatedFormulas: [] };
	}

	// Pre-LLM deterministic lexicon pass (0 tokens, consistent pronunciation)
	// Resolves unambiguous simple inline leaves BEFORE rendering any PDF canvases
	// (skipped when user explicitly forces regeneration of a specific formula).
	const localHits = [];
	const pending = [];
	for (const f of pendingAll) {
		const hit = skipLocalLexicon ? null : mods.trySpeakSimpleFormula(f, cfg);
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
		notifyBatchLive(localHits);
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
	let remainingPages = mods.orderPageIndicesFromStart([...byPage.keys()], effectiveStartPage);
	const totalPagesToCrop = remainingPages.length;
	const prioritizePage = (targetPage) => {
		if (!Number.isInteger(targetPage) || remainingPages.length <= 1) return;
		remainingPages = mods.orderPageIndicesFromStart(remainingPages, targetPage);
	};
	try { onQueueReady(prioritizePage); } catch {}

	const renderDoc = pdfInfo.win.document || Zotero.getMainWindow()?.document;
	if (!renderDoc) throw new Error("No document available for offscreen canvas rendering.");

	const visualIndex = force ? new Map() : await cacheStore.getVisualIndex(docKey, style.styleHash);
	const runUsage = mods.createEmptyUsageTotals();
	const paperNotation = await ensurePaperNotation(docKey, sdt, cfg, { signal, runUsage });
	const systemPromptCache = new Map();
	const getSystemPrompt = (hasTables, hasImages) => {
		const k = `${hasTables ? 1 : 0}:${hasImages ? 1 : 0}`;
		if (!systemPromptCache.has(k)) {
			systemPromptCache.set(k, mods.buildSystemPrompt(cfg, { hasTables, hasImages }));
		}
		return systemPromptCache.get(k);
	};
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
	try {
		while (remainingPages.length > 0) {
			checkAborted();
			const chunkCrops = [];

			try {
				while (remainingPages.length > 0 && chunkCrops.length < targetUniquePerChunk) {
					checkAborted();
					const pIdx = remainingPages.shift();
					onProgress({
						phase: "cropping",
						pagesDone,
						pagesTotal: totalPagesToCrop,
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
					await yieldToEventLoop();
				}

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
					notifyBatchLive(reusedFromCache);
				}

				if (!unique.length) continue;

				// Plan 2D shelf-packed contact sheets and group into multi-image calls
				const plannedSheets = mods.planContactSheetBatches(unique, {
					batchSize: cfg.batchSize,
					globalNumbering: sheetsPerCall > 1,
				});

				const callPayloads = [];
				const sheetEncodeOpts = {
					targetWindow: pdfInfo.win,
					exportFunction: Cu ? Cu.exportFunction.bind(Cu) : null,
				};
				for (let s = 0; s < plannedSheets.length; ) {
					// On multi-sheet CLI backends, make the very first call of a multi-sheet
					// run a fast 1-sheet head start so the user's current page becomes ready
					// to read quickly while remaining workers pack full 3-sheet calls in parallel.
					const step = (callsDone === 0 && callPayloads.length === 0 && sheetsPerCall > 1 && plannedSheets.length > 1)
						? 1
						: sheetsPerCall;
					const slice = plannedSheets.slice(s, s + step);
					s += step;
					// Renumber badges cleanly F1..Fk per API call
					let badgeNum = 0;
					const imageDataUrls = [];
					const manifestItems = [];
					for (const sheet of slice) {
						checkAborted();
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
						imageDataUrls.push(await mods.composeContactSheetDataUrlAsync(renderDoc, sheet, sheetEncodeOpts));
						await yieldToEventLoop();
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
					const glossary = mods.buildBatchNotationGlossary(visualIndex, call.manifestItems, 12, paperNotation);
					const userPrompt = mods.buildBatchUserPrompt(call.manifestItems, { glossary });
					const expectedBadges = call.manifestItems.map((m) => m.badge);
					const batchHasTables = call.manifestItems.some((m) => m.kind === "table");
					const batchHasImages = call.manifestItems.some((m) => m.kind === "image");
					const batchSystemPrompt = getSystemPrompt(batchHasTables, batchHasImages);
					const estOutputTokens = call.manifestItems.reduce(
						(sum, m) => sum + (m.kind === "table" || m.kind === "image" ? 420 : 160),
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
					const liveEntries = [];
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
							liveEntries.push({ formula: f, spokenText });
							if (f.kind === "inline" && entry.visualHash && f.rawText && f.rawText.trim().length <= 40) {
								visualIndex.set(`${f.rawText.trim()}\u0000${entry.visualHash}`, spokenText);
							}
						}
					}

					if (toStore.length) {
						await putItemsToStyleCaches(docKey, toStore, stylesInfo, {
							model: cfg.model,
							usage: res.usage,
						});
						enhancedCount += toStore.length;
						for (const entry of liveEntries) updatedFormulas.push(entry.formula);
						notifyBatchLive(liveEntries);
					} else if (res.usage) {
						const onlyKind = call.manifestItems.length && call.manifestItems.every((m) => m.kind === call.manifestItems[0].kind)
							? call.manifestItems[0].kind
							: "inline";
						const usageBucket = getStyleForKind(onlyKind, stylesInfo);
						await cacheStore.recordCallUsage(docKey, usageBucket.styleHash, res.usage, {
							styleLabel: usageBucket.label,
							model: cfg.model,
						});
					}
					if (retryUsage) {
						const onlyKind = call.manifestItems.length && call.manifestItems.every((m) => m.kind === call.manifestItems[0].kind)
							? call.manifestItems[0].kind
							: "inline";
						const retryBucket = getStyleForKind(onlyKind, stylesInfo);
						await cacheStore.recordCallUsage(docKey, retryBucket.styleHash, retryUsage, {
							styleLabel: retryBucket.label,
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

// Update upcoming unplayed segments on a freshly enhanced page in-place
// without disturbing the currently playing segment index (compatible with
// both OpenReader and native Read Aloud).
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

		mods.hotUpdateSegmentsList(segments, activeIdx, pageIndex, descriptionsByKey, pageFormulas, { waive });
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
		let untrackAbort = null;
		try {
			const sdt = await loadSdtInternal(internal);
			const docKey = await getDocKey(reader);
			const stylesInfo = resolveStylesForConfig(cfg);
			const allFormulas = sdt?.structure ? await getCachedFormulasForSDT(internal, sdt, cfg) : null;
			const existing = allFormulas
				? await loadCachedEntriesForItems(docKey, allFormulas, stylesInfo)
				: await cacheStore.getStyleEntries(docKey, stylesInfo.formulaStyle.styleHash);

			const pageHasUncached = (p) => {
				if (!allFormulas) return true;
				return allFormulas.some((f) => f.pageIndex === p && !Object.prototype.hasOwnProperty.call(existing, f.key));
			};

			// On CLI backends, if the immediate next page is already cached (or in-flight /
			// covered by an active background job), wait until we actually approach uncached
			// pages so we batch a full wave instead of firing a separate CLI call per page.
			const isBusyPage = (p) => inFlight.has(p) || activeJobCoversPage(reader, p);
			const nextPage = fromPageIndex + 1;
			if (isCli && nextPage < numPages && !isBusyPage(nextPage) && !pageHasUncached(nextPage)) {
				const secondPage = fromPageIndex + 2;
				if (secondPage >= numPages || (!isBusyPage(secondPage) && !pageHasUncached(secondPage))) {
					return;
				}
			}

			let prioritized = false;
			const scanEnd = Math.min(numPages - 1, fromPageIndex + waveSize + (isCli ? 2 : 0));
			for (let p = fromPageIndex + 1; p <= scanEnd && pagesToQueue.length < waveSize; p++) {
				if (!pageHasUncached(p)) continue;
				if (activeJobCoversPage(reader, p)) {
					if (!prioritized) {
						activeJobs.get(reader)?.prioritizePage?.(p);
						prioritized = true;
					}
					continue;
				}
				if (!inFlight.has(p)) pagesToQueue.push(p);
			}
			if (!pagesToQueue.length) return;

			for (const p of pagesToQueue) inFlight.add(p);

			const pageSet = new Set(pagesToQueue);
			const abortController = createAbortController();
			untrackAbort = trackAbortController(reader, abortController);
			const res = await enhanceReaderFormulas(reader, { pageFilter: pageSet, signal: abortController.signal });
			if (res.enhanced > 0) {
				updateToolbarBadge(reader);
			}
		} catch (e) {
			if (e?.name !== "AbortError") {
				Zotero.debug(`TTS for Math: JIT prefetch error - ${e}`);
			}
		} finally {
			if (untrackAbort) untrackAbort();
			for (const p of pagesToQueue) inFlight.delete(p);
		}
	})();
}

function findInternalByController(ctrl) {
	try {
		for (const r of Zotero.Reader._readers || []) {
			const intr = waive(r?._internalReader);
			if (waive(intr?._readAloudManager?._controller) === ctrl) return intr;
		}
	} catch {}
	return null;
}

// Synchronously apply per-segment playback slowdown and optional breathing
// pauses on the active Read Aloud / OpenReader controller without mutating
// `mgr._speed` or `mgr._paused` (user's saved speed & toolbar Play/Pause state).
function syncReadAloudSegmentSpeed(internal, mgr) {
	if (!internal || !mgr?.active || speedSyncInProgress.has(internal)) return;
	const ctrl = waive(mgr._controller);
	if (!ctrl) return;
	const baseSpeed = Number(mgr._speed);
	if (!Number.isFinite(baseSpeed) || baseSpeed <= 0) return;

	if (mgr._paused) clearBreathTimer(internal);

	// Lazily shadow `_scheduleSpeak` on native Zotero ReadAloudController so
	// optional breathing pauses add exact silence between segments cleanly.
	const schedProto = ownerProtoOf(ctrl, "_scheduleSpeak");
	if (schedProto) {
		shadowMethod(schedProto, "_scheduleSpeak", (original) => function (delay, ...rest) {
			let nextDelay = Number(delay) || 0;
			try {
				if (running) {
					const c = waive(this);
					const segs = waive(c?._segments);
					const pos = Number(c?._position);
					if (segs && Number.isInteger(pos) && pos > 0) {
						const ownerIntr = findInternalByController(c);
						const slowIdx = ownerIntr && readerSlowdownIndex.get(ownerIntr);
						if (slowIdx) {
							const extra = mods.computeBreathingPauseMs(segs[pos - 1], segs[pos], slowIdx, getConfig(), { waive });
							if (extra > 0) nextDelay += extra;
						}
					}
				}
			} catch {}
			return Reflect.apply(original, this, [nextDelay, ...rest]);
		});
	}

	speedSyncInProgress.add(internal);
	try {
		const cfg = getConfig();
		const slowdownIndex = readerSlowdownIndex.get(internal);
		const curCtrlSpeed = Number(ctrl.speed);
		const activeSeg = waive(mgr.activeSegment);

		if (activeSeg) {
			lastOpenReaderBreathPos.delete(internal);
		}

		// Optional breathing pause for OpenReader (whose controller facade does
		// not expose `_scheduleSpeak`): briefly pause the controller at segment
		// end (`activeSeg === null`) without changing `mgr._paused`, then resume.
		if (
			!activeSeg
			&& !schedProto
			&& cfg.pauseAroundBlocks
			&& slowdownIndex
			&& !mgr._paused
			&& !ctrl.paused
		) {
			const segs = waive(mgr.segments);
			const pos = Number(ctrl.position);
			if (segs && Number.isInteger(pos) && pos + 1 < segs.length && lastOpenReaderBreathPos.get(internal) !== pos) {
				const extraMs = mods.computeBreathingPauseMs(segs[pos], segs[pos + 1], slowdownIndex, cfg, { waive });
				if (extraMs > 0) {
					lastOpenReaderBreathPos.set(internal, pos);
					ctrl.paused = true;
					const prevTid = activeBreathTimers.get(internal);
					if (prevTid) { try { clearTimeout(prevTid); } catch {} }
					const tid = setTimeout(() => {
						activeBreathTimers.delete(internal);
						try {
							if (running && mgr.active && !mgr._paused && waive(mgr._controller) === ctrl && ctrl.paused) {
								ctrl.paused = false;
							}
						} catch {}
					}, extraMs);
					activeBreathTimers.set(internal, tid);
				}
			}
		}

		if (!mods.hasAnySlowdownEnabled(cfg) || !slowdownIndex) {
			if (Number.isFinite(curCtrlSpeed) && Math.abs(curCtrlSpeed - baseSpeed) > 1e-3) {
				ctrl.speed = baseSpeed;
			}
			return;
		}

		if (activeSeg) {
			const kind = mods.classifySegmentForSlowdown(activeSeg, slowdownIndex, cfg, { waive });
			const targetSpeed = mods.computeEffectivePlaybackSpeed(baseSpeed, kind, cfg);
			if (!Number.isFinite(curCtrlSpeed) || Math.abs(curCtrlSpeed - targetSpeed) > 1e-3) {
				ctrl.speed = targetSpeed;
			}
			return;
		}

		// Local BrowserReadAloudController pre-set between utterances so the next
		// SpeechSynthesisUtterance starts at the target speed without cancelling.
		if (Object.prototype.hasOwnProperty.call(ctrl, "_currentUtterance")) {
			const segs = waive(mgr.segments);
			const pos = Number(ctrl._position ?? ctrl.position);
			if (segs && Number.isInteger(pos)) {
				const peekIdx = ctrl._segmentStartTime === null ? pos : pos + 1;
				const nextSeg = waive(segs[peekIdx]);
				if (nextSeg) {
					const nextKind = mods.classifySegmentForSlowdown(nextSeg, slowdownIndex, cfg, { waive });
					ctrl._speed = mods.computeEffectivePlaybackSpeed(baseSpeed, nextKind, cfg);
				}
			}
		}
	} catch (e) {
		Zotero.debug(`TTS for Math: syncReadAloudSegmentSpeed - ${e}`);
	} finally {
		speedSyncInProgress.delete(internal);
	}
}

// --- Read Aloud Prototype Hooks (OpenReader + Native Compatible) -----------

async function prepareOverlayForReadAloud(ownerReader, self, preloadedSdt = null) {
	if (!ownerReader || !self) return preloadedSdt;
	const existingPrep = activeReadAloudPrep.get(self);
	if (existingPrep) return await existingPrep;

	const task = (async () => {
		const cfg = getConfig();
		if (!running || !cfg.enabled) {
			restoreOverlay(self);
			invalidateOpenReaderCacheIfOverlayChanged(self, "off");
			preparedForActivePlay.add(self);
			return preloadedSdt;
		}
		try {
			const sdt = preloadedSdt || await loadSdtInternal(self);
			if (sdt?.structure) {
				const startPage = getStartPageForReadAloud(ownerReader, self);
				// If a background enhancement job (e.g. Whole PDF) already covers
				// startPage, prioritize startPage in its queue and start Read Aloud
				// immediately with everything already cached — newly completed batches
				// stream into upcoming segments live via hotUpdateUpcomingSegments.
				if (activeJobCoversPage(ownerReader, startPage)) {
					activeJobs.get(ownerReader)?.prioritizePage?.(startPage);
				} else if (cfg.autoJit && isProviderConfigured(cfg)) {
					let untrackStartAbort = null;
					try {
						const docKey = await getDocKey(ownerReader);
						const stylesInfo = resolveStylesForConfig(cfg);
						const startFormulas = await getCachedFormulasForSDT(self, sdt, cfg, new Set([startPage]));
						const existing = await loadCachedEntriesForItems(docKey, startFormulas, stylesInfo);
						const startNeedsWork = startFormulas.some((f) => !Object.prototype.hasOwnProperty.call(existing, f.key));
						if (startNeedsWork) {
							const startupPages = new Set([startPage]);
							if (mods.isCliProtocol(cfg.protocol) && cfg.prefetchPages > 0) {
								const pdfInfo = getPdfApp(ownerReader);
								const numPages = Number(pdfInfo?.app?.pdfDocument?.numPages) || 0;
								if (startPage + 1 < numPages && !activeJobCoversPage(ownerReader, startPage + 1)) {
									startupPages.add(startPage + 1);
								}
							}
							const startAbort = createAbortController();
							untrackStartAbort = trackAbortController(ownerReader, startAbort);
							setToolbarBusy(ownerReader, true);
							await enhanceReaderFormulas(ownerReader, {
								pageFilter: startupPages,
								signal: startAbort.signal,
							});
						}
					} catch (e) {
						if (e?.name !== "AbortError") {
							Zotero.debug(`TTS for Math: JIT start-page enhance skipped - ${e}`);
						}
					} finally {
						if (untrackStartAbort) untrackStartAbort();
						if (!activeJobs.has(ownerReader)) setToolbarBusy(ownerReader, false);
					}
				}

				const applied = await applyOverlayForReader(ownerReader, self, sdt);
				invalidateOpenReaderCacheIfOverlayChanged(self, applied.fingerprint);
				updateToolbarBadge(ownerReader);
				lastSpokenPage.set(ownerReader, startPage);
				scheduleJitPrefetch(ownerReader, self, startPage);
			}
			preparedForActivePlay.add(self);
			return sdt;
		} catch (e) {
			Zotero.debug(`TTS for Math: Read Aloud overlay prep error - ${e}`);
			return preloadedSdt;
		}
	})();

	activeReadAloudPrep.set(self, task);
	try {
		return await task;
	} finally {
		if (activeReadAloudPrep.get(self) === task) activeReadAloudPrep.delete(self);
	}
}

function attachReadAloudHooks(reader) {
	const internal = waive(reader?._internalReader);
	if (!internal || internal._type !== "pdf") return false;

	// Hook `_loadSDT` so our math overlay runs BEFORE OpenReader v1.18.3+'s
	// `buildBatchedSegments` and per-tab cache check even when OpenReader loads
	// or updates after TTS for Math (when OpenReader's `_requestReadAloudSegments`
	// wrapper sits outside ours and invokes `original` on a synthetic `isolatedReader`).
	const loadProto = ownerProtoOf(internal, "_loadSDT");
	if (loadProto) {
		shadowMethod(loadProto, "_loadSDT", (original) => function (...args) {
			const pending = Reflect.apply(original, this, args);
			if (!running) return pending;
			const self = waive(this);
			if (!self || self._type !== "pdf") return pending;
			if ((internalSdtLoadDepth.get(self) || 0) > 0) return pending;
			if (preparedForActivePlay.has(self)) return pending;

			const mgr = waive(self._readAloudManager);
			if (!mgr?.active || mgr.segments) return pending;

			const ownerReader = getReaderByInternal(self);
			const win = ownerReader?._iframeWindow;
			if (!ownerReader || !win || isDead(win)) return pending;

			const run = async () => {
				const rawSdt = await pending;
				const sdt = waive(rawSdt);
				const curMgr = waive(self._readAloudManager);
				if (sdt && curMgr?.active && !curMgr.segments && !preparedForActivePlay.has(self)) {
					await prepareOverlayForReadAloud(ownerReader, self, sdt);
				}
				return rawSdt;
			};

			return Cu
				? new win.Promise(Cu.exportFunction((resolve, reject) => {
					run().then(resolve, reject);
				}, win))
				: run();
		});
	}

	const reqProto = ownerProtoOf(internal, "_requestReadAloudSegments");
	if (reqProto) {
		shadowMethod(reqProto, "_requestReadAloudSegments", (original) => function (...args) {
			const self = waive(this);
			const ownerReader = getReaderByInternal(self);
			// OpenReader v1.18.3+ invokes `original` on a synthetic `isolatedReader`
			// inside `buildBatchedSegments` (`ownerReader === null`). Pass straight
			// through without disturbing overlays.
			if (!ownerReader) {
				return Reflect.apply(original, this, args);
			}
			const win = ownerReader._iframeWindow;
			const cfg = getConfig();

			if (!running || !cfg.enabled || !win || isDead(win)) {
				restoreOverlay(self);
				invalidateOpenReaderCacheIfOverlayChanged(self, "off");
				return Reflect.apply(original, this, args);
			}

			// If `_loadSDT` already prepared the overlay for this start (e.g.
			// OpenReader ran outer, awaited `_loadSDT`, then fell back to native
			// for a small document), pass directly through without preparing twice.
			if (preparedForActivePlay.has(self)) {
				return Reflect.apply(original, this, args);
			}

			const run = async () => {
				await prepareOverlayForReadAloud(ownerReader, self);
				try {
					return await Reflect.apply(original, this, args);
				} finally {
					if (!waive(self._readAloudManager)?.segments) {
						preparedForActivePlay.delete(self);
					}
				}
			};

			// Return a Promise owned by the reader iframe's compartment so callers
			// inside reader.js (and OpenReader) can `.then()` it across Xrays.
			return Cu
				? new win.Promise(Cu.exportFunction((resolve, reject) => {
					run().then(resolve, reject);
				}, win))
				: run();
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
						preparedForActivePlay.delete(intr);
						restoreOverlay(intr);
					}
				}
			} catch {}
			return Reflect.apply(original, this, args);
		});
	}

	// Observe active segment transitions to sync per-segment slowdown and JIT prefetch
	const stateProto = ownerProtoOf(internal, "_onReadAloudEngineStateChanged");
	if (stateProto) {
		shadowMethod(stateProto, "_onReadAloudEngineStateChanged", (original) => function (...args) {
			const res = Reflect.apply(original, this, args);
			try {
				if (running) {
					const self = waive(this);
					const mgr = waive(self._readAloudManager);
					if (mgr?.segments) {
						preparedForActivePlay.delete(self);
					}
					if (mgr?.active) {
						syncReadAloudSegmentSpeed(self, mgr);
					}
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
		const cfg = getConfig();
		const docKey = await getDocKey(reader);
		const stylesInfo = resolveStylesForConfig(cfg);
		const formulaEntries = await cacheStore.getStyleEntries(docKey, stylesInfo.formulaStyle.styleHash);
		let count = Object.keys(formulaEntries).length;
		if (stylesInfo.tableStyle.styleHash !== stylesInfo.formulaStyle.styleHash) {
			const tableEntries = await cacheStore.getStyleEntries(docKey, stylesInfo.tableStyle.styleHash);
			count += Object.keys(tableEntries).length;
		}
		if (cfg.includeImages) {
			const imageEntries = await cacheStore.getStyleEntries(docKey, stylesInfo.imageStyle.styleHash);
			count += Object.keys(imageEntries).length;
		}
		ui.dot.dataset.cached = count > 0 ? "1" : "0";
		if (!ui.busy) {
			ui.dot.style.display = count > 0 ? "block" : "none";
			ui.dot.style.background = cfg.enabled ? "#16a34a" : "#9ca3af";
		}
		ui.btn.title = count > 0
			? `TTS for Math (${count} cached descriptions)`
			: "TTS for Math — Enhance formulas for Read Aloud";
	} catch {}
}

function closePopover() {
	if (!openPopover) return;
	try { openPopover.cleanup(); } catch {}
	openPopover = null;
}

const POPOVER_STYLE_ID = "tfm-popover-style";
const POPOVER_CSS = `
#tfm-popover {
	--tfm-bg: var(--material-toolbar, #ffffff);
	--tfm-fg: var(--fill-primary, #1c1e21);
	--tfm-muted: color-mix(in srgb, currentColor 58%, transparent);
	--tfm-surface: color-mix(in srgb, currentColor 5%, transparent);
	--tfm-surface-hover: color-mix(in srgb, currentColor 9.5%, transparent);
	--tfm-border: color-mix(in srgb, currentColor 12%, transparent);
	--tfm-border-strong: color-mix(in srgb, currentColor 20%, transparent);
	--tfm-shadow: 0 12px 32px rgba(0, 0, 0, 0.18), 0 1px 3px rgba(0, 0, 0, 0.08);
	--tfm-accent: #2563eb;
	--tfm-accent-bg: rgba(37, 99, 235, 0.13);
	--tfm-accent-fg: #1d4ed8;
	--tfm-danger: #dc2626;
	--tfm-danger-bg: rgba(220, 38, 38, 0.09);
	position: fixed;
	width: 336px;
	max-height: 82vh;
	overflow-y: auto;
	z-index: 99999;
	background: var(--tfm-bg);
	color: var(--tfm-fg);
	border: 1px solid var(--tfm-border);
	border-radius: 12px;
	box-shadow: var(--tfm-shadow);
	font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
	font-size: 12.5px;
	line-height: 1.4;
	box-sizing: border-box;
}
@media (prefers-color-scheme: dark) {
	#tfm-popover {
		--tfm-bg: var(--material-toolbar, #26272b);
		--tfm-fg: var(--fill-primary, #f1f3f5);
		--tfm-shadow: 0 14px 36px rgba(0, 0, 0, 0.48), 0 1px 3px rgba(0, 0, 0, 0.3);
		--tfm-accent: #3b82f6;
		--tfm-accent-bg: rgba(59, 130, 246, 0.22);
		--tfm-accent-fg: #93c5fd;
		--tfm-danger: #f87171;
		--tfm-danger-bg: rgba(248, 113, 113, 0.14);
	}
}
#tfm-popover *, #tfm-popover *::before, #tfm-popover *::after { box-sizing: border-box; }
#tfm-popover .tfm-sec { padding: 11px 14px; border-bottom: 1px solid var(--tfm-border); }
#tfm-popover .tfm-sec:last-child { border-bottom: none; }
#tfm-popover .tfm-row-between { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
#tfm-popover .tfm-muted { color: var(--tfm-muted); }
#tfm-popover .tfm-tabular { font-variant-numeric: tabular-nums; }
#tfm-popover .tfm-btn {
	display: inline-flex; align-items: center; justify-content: center; gap: 4px;
	padding: 5px 9px; border-radius: 7px; border: 1px solid var(--tfm-border-strong);
	background: var(--tfm-surface); color: var(--tfm-fg); font-size: 12px; font-weight: 500;
	white-space: nowrap; cursor: pointer; font-family: inherit; line-height: 1.25;
	transition: background 120ms ease, border-color 120ms ease;
}
#tfm-popover .tfm-btn:hover:not(:disabled) { background: var(--tfm-surface-hover); }
#tfm-popover .tfm-btn:disabled { opacity: 0.48; cursor: default; }
#tfm-popover .tfm-btn-primary {
	background: var(--tfm-accent); border-color: transparent; color: #ffffff; font-weight: 600;
}
#tfm-popover .tfm-btn-primary:hover:not(:disabled) { background: var(--tfm-accent); filter: brightness(1.07); }
#tfm-popover .tfm-btn-ghost {
	background: transparent; border-color: transparent; color: var(--tfm-muted);
	padding: 3px 7px; font-size: 11.5px; font-weight: 500;
}
#tfm-popover .tfm-btn-ghost:hover:not(:disabled) { background: var(--tfm-surface); color: var(--tfm-fg); }
#tfm-popover .tfm-btn-danger {
	background: var(--tfm-danger-bg); border-color: rgba(220, 38, 38, 0.28);
	color: var(--tfm-danger); padding: 4px 10px; font-size: 11.5px; font-weight: 600;
}
#tfm-popover .tfm-btn-danger:hover:not(:disabled) { background: rgba(220, 38, 38, 0.17); }
#tfm-popover .tfm-pill {
	display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px;
	border-radius: 999px; border: 1px solid transparent; font-size: 11.5px;
	font-weight: 600; cursor: pointer; font-family: inherit; transition: all 120ms ease;
}
#tfm-popover .tfm-pill[data-on="true"] { background: var(--tfm-accent-bg); color: var(--tfm-accent-fg); }
#tfm-popover .tfm-pill[data-on="false"] {
	background: var(--tfm-surface); color: var(--tfm-muted); border-color: var(--tfm-border);
}
#tfm-popover .tfm-dot { width: 6px; height: 6px; border-radius: 999px; background: currentColor; }
#tfm-popover .tfm-field-grid { display: grid; grid-template-columns: 56px minmax(0, 1fr); gap: 8px; align-items: center; }
#tfm-popover .tfm-field-label { font-size: 11.5px; font-weight: 500; color: var(--tfm-muted); }
#tfm-popover .tfm-select-btn {
	width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px;
	padding: 5px 9px; border-radius: 7px; border: 1px solid var(--tfm-border-strong);
	background: var(--tfm-surface); color: var(--tfm-fg); font-size: 12px; font-family: inherit;
	text-align: left; cursor: pointer; min-width: 0;
}
#tfm-popover .tfm-select-btn:hover:not(:disabled) { background: var(--tfm-surface-hover); }
#tfm-popover .tfm-select-btn:disabled { opacity: 0.55; cursor: default; }
#tfm-popover .tfm-select-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#tfm-popover .tfm-menu {
	display: none; position: absolute; top: calc(100% + 4px); left: 0; right: 0;
	max-height: 280px; overflow-y: auto; z-index: 100002;
	background: var(--tfm-bg); color: var(--tfm-fg);
	border: 1px solid var(--tfm-border-strong); border-radius: 8px;
	box-shadow: var(--tfm-shadow); padding: 4px;
}
#tfm-popover .tfm-menu-hdr {
	font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em;
	color: var(--tfm-muted); padding: 5px 8px 2px;
}
#tfm-popover .tfm-menu-item {
	display: block; width: 100%; text-align: left; border: none; border-radius: 5px;
	padding: 5px 8px; font-size: 12px; font-family: inherit; cursor: pointer;
	background: transparent; color: inherit; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
#tfm-popover .tfm-menu-item:hover { background: var(--tfm-surface-hover); }
#tfm-popover .tfm-menu-item[data-active="true"] {
	background: var(--tfm-accent-bg); color: var(--tfm-accent-fg); font-weight: 600;
}
#tfm-popover .tfm-menu-desc {
	margin-top: 4px; padding: 6px 8px 4px; border-top: 1px solid var(--tfm-border);
	font-size: 11px; line-height: 1.35; color: var(--tfm-muted);
	white-space: normal; word-wrap: break-word;
}
#tfm-popover .tfm-input {
	flex: 1; min-width: 0; padding: 4px 8px; font-size: 12px; font-family: inherit;
	border-radius: 6px; border: 1px solid var(--tfm-border-strong);
	background: var(--tfm-bg); color: var(--tfm-fg);
}
#tfm-popover .tfm-bar-track {
	width: 100%; height: 4px; border-radius: 999px; background: var(--tfm-surface-hover); overflow: hidden;
}
#tfm-popover .tfm-bar-fill {
	height: 100%; width: 0%; border-radius: 999px; background: var(--tfm-accent);
	transition: width 220ms ease;
}
#tfm-popover .tfm-action-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
#tfm-popover .tfm-range-row {
	display: flex; align-items: center; gap: 6px; margin-top: 6px;
}
#tfm-popover .tfm-range-input {
	width: 48px; padding: 4px 5px; border-radius: 6px; border: 1px solid var(--tfm-border-strong);
	background: var(--tfm-surface); color: var(--tfm-fg); font-size: 12px; font-family: inherit;
	text-align: center; font-variant-numeric: tabular-nums;
}
#tfm-popover .tfm-range-input:focus { outline: none; border-color: var(--tfm-accent); }
#tfm-popover .tfm-est-hint {
	margin-top: 6px; min-height: 15px; font-size: 11px; color: var(--tfm-muted);
	font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
#tfm-popover .tfm-progress-card {
	border-radius: 8px; padding: 9px 10px; background: var(--tfm-surface);
	border: 1px solid var(--tfm-border); display: flex; flex-direction: column; gap: 7px;
}
#tfm-popover .tfm-error {
	display: none; margin-top: 8px; padding: 7px 9px; border-radius: 7px;
	background: var(--tfm-danger-bg); border: 1px solid rgba(220, 38, 38, 0.25);
	color: var(--tfm-danger); font-size: 11.5px; white-space: normal; word-break: break-word;
}
#tfm-popover .tfm-status-note {
	display: none; margin-top: 7px; font-size: 11px; color: var(--tfm-muted);
	font-variant-numeric: tabular-nums;
}
#tfm-popover .tfm-tok-btn {
	width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px;
	background: transparent; border: none; padding: 0; cursor: pointer;
	font-family: inherit; font-size: 11.5px; color: var(--tfm-muted); text-align: left;
}
#tfm-popover .tfm-tok-btn:hover { color: var(--tfm-fg); }
#tfm-popover .tfm-tok-details {
	display: none; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--tfm-border);
	font-size: 11px; color: var(--tfm-muted); font-variant-numeric: tabular-nums;
	flex-direction: column; gap: 3px;
}
#tfm-popover .tfm-preview-list {
	display: flex; flex-direction: column; gap: 6px; max-height: 220px; overflow-y: auto;
}
#tfm-popover .tfm-card {
	padding: 7px 9px; border-radius: 7px; background: var(--tfm-surface);
	border: 1px solid transparent; transition: border-color 120ms ease, background 120ms ease;
}
#tfm-popover .tfm-card:hover { border-color: var(--tfm-border-strong); background: var(--tfm-surface-hover); }
#tfm-popover .tfm-badge {
	display: inline-block; font-size: 9px; font-weight: 700; letter-spacing: 0.04em;
	padding: 1px 5px; border-radius: 4px; color: #ffffff; margin-right: 6px; vertical-align: 1px;
}
#tfm-popover .tfm-icon-btn {
	display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto;
	width: 20px; height: 20px; padding: 0; border-radius: 5px; border: none;
	background: transparent; color: var(--tfm-muted); font-size: 12px; cursor: pointer;
	opacity: 0.65; transition: opacity 120ms ease, background 120ms ease, color 120ms ease;
}
#tfm-popover .tfm-icon-btn:hover:not(:disabled) {
	opacity: 1; background: var(--tfm-surface-hover); color: var(--tfm-fg);
}
#tfm-popover .tfm-icon-btn:disabled { opacity: 0.3; cursor: default; }
`;

async function togglePopover(reader, doc, anchorBtn) {
	if (openPopover && openPopover.btn === anchorBtn) {
		closePopover();
		return;
	}
	closePopover();

	let styleEl = doc.getElementById(POPOVER_STYLE_ID);
	if (!styleEl) {
		styleEl = h(doc, "style", { id: POPOVER_STYLE_ID });
		(doc.head || doc.documentElement).append(styleEl);
	}
	styleEl.textContent = POPOVER_CSS;

	const win = doc.defaultView;
	const rect = anchorBtn.getBoundingClientRect();
	const panel = h(doc, "div", {
		id: "tfm-popover",
		style: {
			top: `${Math.round(rect.bottom + 6)}px`,
			right: `${Math.max(8, Math.round(win.innerWidth - rect.right))}px`,
		},
	});

	// --- Section 1: Header + On/Off Pill + Coverage Bar ---
	const onPillLabel = h(doc, "span", { textContent: getConfig().enabled ? "On" : "Paused" });
	const onPillBtn = h(doc, "button", {
		type: "button",
		className: "tfm-pill",
		title: "Toggle spoken math & table descriptions for Read Aloud",
	}, [h(doc, "span", { className: "tfm-dot" }), onPillLabel]);
	onPillBtn.dataset.on = String(!!getConfig().enabled);

	const settingsBtn = h(doc, "button", {
		type: "button",
		className: "tfm-btn tfm-btn-ghost",
		textContent: "Settings…",
		onClick: () => {
			closePopover();
			try {
				Zotero.Utilities.Internal.openPreferences(prefPaneID);
			} catch {
				Zotero.getMainWindow()?.openPreferences?.(prefPaneID);
			}
		},
	});

	const headerTop = h(doc, "div", { className: "tfm-row-between" }, [
		h(doc, "strong", { textContent: "TTS for Math", style: { fontSize: "13.5px", letterSpacing: "-0.01em" } }),
		h(doc, "div", { style: { display: "flex", alignItems: "center", gap: "4px" } }, [onPillBtn, settingsBtn]),
	]);

	const summaryTextEl = h(doc, "span", { textContent: "Scanning document…" });
	const summaryPctEl = h(doc, "span", { className: "tfm-tabular", style: { fontWeight: "600" } });
	const coverageRow = h(doc, "div", {
		className: "tfm-row-between tfm-muted",
		style: { fontSize: "11.5px", marginTop: "8px" },
	}, [summaryTextEl, summaryPctEl]);
	const coverageFill = h(doc, "div", { className: "tfm-bar-fill" });
	const coverageTrack = h(doc, "div", { className: "tfm-bar-track", style: { marginTop: "5px" } }, [coverageFill]);
	const otherStyleNoteEl = h(doc, "div", {
		className: "tfm-row-between",
		style: { display: "none", marginTop: "7px", fontSize: "11px", color: "var(--tfm-muted)" },
	});
	const headerSec = h(doc, "div", { className: "tfm-sec" }, [headerTop, coverageRow, coverageTrack, otherStyleNoteEl]);

	// --- Section 2: Model, Style & Auto-enhance ---
	const modelBtnLabel = h(doc, "span", { className: "tfm-select-label", textContent: getConfig().providerLabel });
	const modelBtn = h(doc, "button", { type: "button", className: "tfm-select-btn" }, [
		modelBtnLabel,
		h(doc, "span", { textContent: "▾", style: { opacity: "0.55", flexShrink: "0" } }),
	]);
	const modelMenu = h(doc, "div", { className: "tfm-menu" });

	const customModelInput = h(doc, "input", {
		type: "text",
		className: "tfm-input",
		placeholder: "Model ID (blank = CLI default)",
	});
	const customModelSaveBtn = h(doc, "button", {
		type: "button",
		className: "tfm-btn tfm-btn-primary",
		textContent: "Apply",
		style: { padding: "4px 10px", fontSize: "11.5px" },
	});
	const customModelRow = h(doc, "div", {
		style: { display: "none", gap: "6px", marginTop: "6px", alignItems: "center" },
	}, [customModelInput, customModelSaveBtn]);

	let onModelChanged = null;
	const makeMenuHeader = (text) => h(doc, "div", { className: "tfm-menu-hdr", textContent: text });
	const makeMenuItem = (label, isCur, onClick) => {
		const btn = h(doc, "button", {
			type: "button",
			className: "tfm-menu-item",
			textContent: (isCur ? "✓ " : "   ") + label,
			onClick,
		});
		if (isCur) btn.dataset.active = "true";
		return btn;
	};

	const renderModelMenu = () => {
		const cfg = getConfig();
		modelBtnLabel.textContent = cfg.providerLabel;
		const llmConfigs = mods.readLlmForZoteroConfigs((k) => Zotero.Prefs.get(k, true));
		const fetched = getFetchedModelsForConfig(cfg);
		const { forCurrentBackend, otherBackends } = mods.buildModelChoices(cfg, llmConfigs, fetched);
		const presetObj = mods.getPresetById(cfg.providerPreset);
		const curBackendName = presetObj ? presetObj.label.replace(/\s*\([^)]*\)/g, "") : cfg.protocol;

		modelMenu.replaceChildren();
		modelMenu.append(makeMenuHeader(curBackendName));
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

		if (otherBackends.length) {
			modelMenu.append(makeMenuHeader("Switch backend"));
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
	customModelSaveBtn.addEventListener("click", (ev) => { ev.stopPropagation(); saveCustomModel(); });
	customModelInput.addEventListener("keydown", (ev) => {
		if (ev.key === "Enter") { ev.preventDefault(); saveCustomModel(); }
		else if (ev.key === "Escape") customModelRow.style.display = "none";
	});
	modelBtn.addEventListener("click", (ev) => {
		ev.stopPropagation();
		styleMenu.style.display = "none";
		tableStyleMenu.style.display = "none";
		imageStyleMenu.style.display = "none";
		regenMenu.style.display = "none";
		if (modelMenu.style.display !== "block") {
			renderModelMenu();
			modelMenu.style.display = "block";
		} else {
			modelMenu.style.display = "none";
		}
	});
	const modelWrap = h(doc, "div", { style: { position: "relative", minWidth: "0" } }, [modelBtn, modelMenu]);
	const modelRow = h(doc, "div", { className: "tfm-field-grid" }, [
		h(doc, "span", { className: "tfm-field-label", textContent: "Model" }),
		modelWrap,
	]);

	let selectedStyleId = getConfig().stylePreset;
	const styleBtnLabel = h(doc, "span", {
		className: "tfm-select-label",
		textContent: (mods.STYLE_PRESETS[selectedStyleId] || mods.STYLE_PRESETS.natural).label,
	});
	const styleBtn = h(doc, "button", { type: "button", className: "tfm-select-btn" }, [
		styleBtnLabel,
		h(doc, "span", { textContent: "▾", style: { opacity: "0.55", flexShrink: "0" } }),
	]);
	const styleMenu = h(doc, "div", { className: "tfm-menu" });

	let selectedTableStyleId = getConfig().tableStylePreset;
	const tableStyleBtnLabel = h(doc, "span", {
		className: "tfm-select-label",
		textContent: (mods.TABLE_STYLE_PRESETS[selectedTableStyleId] || mods.TABLE_STYLE_PRESETS.explain).label,
	});
	const tableStyleBtn = h(doc, "button", { type: "button", className: "tfm-select-btn" }, [
		tableStyleBtnLabel,
		h(doc, "span", { textContent: "▾", style: { opacity: "0.55", flexShrink: "0" } }),
	]);
	const tableStyleMenu = h(doc, "div", { className: "tfm-menu" });

	let selectedImageStyleId = getConfig().imageStylePreset;
	const imageStyleBtnLabel = h(doc, "span", {
		className: "tfm-select-label",
		textContent: (mods.IMAGE_STYLE_PRESETS[selectedImageStyleId] || mods.IMAGE_STYLE_PRESETS.explain).label,
	});
	const imageStyleBtn = h(doc, "button", { type: "button", className: "tfm-select-btn" }, [
		imageStyleBtnLabel,
		h(doc, "span", { textContent: "▾", style: { opacity: "0.55", flexShrink: "0" } }),
	]);
	const imageStyleMenu = h(doc, "div", { className: "tfm-menu" });

	let onStyleSelected = null;
	let onTableStyleSelected = null;
	let onImageStyleSelected = null;
	let cachedCountsByPreset = { formula: {}, table: {}, image: {} };
	const renderStyleMenu = (menuEl, order, presets, getSelectedId, setSelectedId, btnEl, btnLabelEl, getOnSelect, getCachedCount) => {
		menuEl.replaceChildren();
		const activeId = getSelectedId();
		const activePreset = presets[activeId] || presets[order[0]];
		if (activePreset?.summary) btnEl.title = activePreset.summary;

		const descEl = h(doc, "div", {
			className: "tfm-menu-desc",
			textContent: activePreset?.summary || "",
		});
		const resetDesc = () => {
			const cur = presets[getSelectedId()] || presets[order[0]];
			descEl.textContent = cur?.summary || "";
		};

		for (const id of order) {
			const preset = presets[id];
			if (!preset) continue;
			const isCur = id === activeId;
			const count = getCachedCount ? (Number(getCachedCount(id)) || 0) : 0;
			const itemLabel = count > 0 ? `${preset.label} (${count})` : preset.label;
			const itemBtn = makeMenuItem(itemLabel, isCur, (ev) => {
				ev.stopPropagation();
				setSelectedId(id);
				btnLabelEl.textContent = preset.label;
				if (preset.summary) btnEl.title = preset.summary;
				menuEl.style.display = "none";
				renderStyleMenu(menuEl, order, presets, getSelectedId, setSelectedId, btnEl, btnLabelEl, getOnSelect, getCachedCount);
				const cb = getOnSelect();
				if (cb) cb(id);
			});
			if (preset.summary) {
				const showSummary = () => { descEl.textContent = preset.summary; };
				itemBtn.addEventListener("mouseenter", showSummary);
				itemBtn.addEventListener("focus", showSummary);
			}
			menuEl.append(itemBtn);
		}
		menuEl.onmouseleave = resetDesc;
		menuEl.append(descEl);
	};

	const renderStyleMenuItems = () => renderStyleMenu(
		styleMenu,
		mods.STYLE_ORDER,
		mods.STYLE_PRESETS,
		() => selectedStyleId,
		(id) => { selectedStyleId = id; },
		styleBtn,
		styleBtnLabel,
		() => onStyleSelected,
		(id) => cachedCountsByPreset.formula[id] || 0
	);
	const renderTableStyleMenuItems = () => renderStyleMenu(
		tableStyleMenu,
		mods.TABLE_STYLE_ORDER,
		mods.TABLE_STYLE_PRESETS,
		() => selectedTableStyleId,
		(id) => { selectedTableStyleId = id; },
		tableStyleBtn,
		tableStyleBtnLabel,
		() => onTableStyleSelected,
		(id) => cachedCountsByPreset.table[id] || 0
	);
	const renderImageStyleMenuItems = () => renderStyleMenu(
		imageStyleMenu,
		mods.IMAGE_STYLE_ORDER,
		mods.IMAGE_STYLE_PRESETS,
		() => selectedImageStyleId,
		(id) => { selectedImageStyleId = id; },
		imageStyleBtn,
		imageStyleBtnLabel,
		() => onImageStyleSelected,
		(id) => cachedCountsByPreset.image[id] || 0
	);
	renderStyleMenuItems();
	renderTableStyleMenuItems();
	renderImageStyleMenuItems();
	styleBtn.addEventListener("click", (ev) => {
		ev.stopPropagation();
		modelMenu.style.display = "none";
		tableStyleMenu.style.display = "none";
		imageStyleMenu.style.display = "none";
		regenMenu.style.display = "none";
		styleMenu.style.display = styleMenu.style.display === "block" ? "none" : "block";
	});
	tableStyleBtn.addEventListener("click", (ev) => {
		ev.stopPropagation();
		modelMenu.style.display = "none";
		styleMenu.style.display = "none";
		imageStyleMenu.style.display = "none";
		regenMenu.style.display = "none";
		tableStyleMenu.style.display = tableStyleMenu.style.display === "block" ? "none" : "block";
	});
	imageStyleBtn.addEventListener("click", (ev) => {
		ev.stopPropagation();
		modelMenu.style.display = "none";
		styleMenu.style.display = "none";
		tableStyleMenu.style.display = "none";
		regenMenu.style.display = "none";
		imageStyleMenu.style.display = imageStyleMenu.style.display === "block" ? "none" : "block";
	});
	panel.addEventListener("click", () => {
		styleMenu.style.display = "none";
		tableStyleMenu.style.display = "none";
		imageStyleMenu.style.display = "none";
		modelMenu.style.display = "none";
		regenMenu.style.display = "none";
	});
	const styleWrap = h(doc, "div", { style: { position: "relative", minWidth: "0" } }, [styleBtn, styleMenu]);
	const styleRow = h(doc, "div", { className: "tfm-field-grid", style: { marginTop: "7px" } }, [
		h(doc, "span", { className: "tfm-field-label", textContent: "Formulas" }),
		styleWrap,
	]);
	const tableStyleWrap = h(doc, "div", { style: { position: "relative", minWidth: "0" } }, [tableStyleBtn, tableStyleMenu]);
	const tableStyleRow = h(doc, "div", {
		className: "tfm-field-grid",
		style: { marginTop: "7px", display: getConfig().includeTables ? "" : "none" },
	}, [
		h(doc, "span", { className: "tfm-field-label", textContent: "Tables" }),
		tableStyleWrap,
	]);
	const imageStyleWrap = h(doc, "div", { style: { position: "relative", minWidth: "0" } }, [imageStyleBtn, imageStyleMenu]);
	const imageStyleRow = h(doc, "div", {
		className: "tfm-field-grid",
		style: { marginTop: "7px", display: getConfig().includeImages ? "" : "none" },
	}, [
		h(doc, "span", { className: "tfm-field-label", textContent: "Figures" }),
		imageStyleWrap,
	]);

	const jitCb = h(doc, "input", { type: "checkbox", style: { margin: "0", accentColor: "#2563eb" } });
	jitCb.checked = getConfig().autoJit;
	const jitRow = h(doc, "label", {
		title: `Automatically enhances the current page and prefetches ${getConfig().prefetchPages} pages ahead when Read Aloud starts.`,
		style: { display: "flex", alignItems: "center", gap: "7px", marginTop: "9px", fontSize: "12px", cursor: "pointer" },
	}, [jitCb, "Auto-enhance while listening"]);

	const configSec = h(doc, "div", { className: "tfm-sec" }, [modelRow, customModelRow, styleRow, tableStyleRow, imageStyleRow, jitRow]);

	// --- Section 3: Pre-cache Actions OR Active Progress Card ---
	const precacheWrap = h(doc, "div");
	const precacheLabel = h(doc, "div", {
		textContent: "PRE-CACHE NOW",
		className: "tfm-muted",
		style: { fontSize: "10px", fontWeight: "700", letterSpacing: "0.05em" },
	});
	const regenBtn = h(doc, "button", {
		type: "button",
		className: "tfm-btn tfm-btn-ghost",
		textContent: "Regenerate ▾",
		title: "Re-generate already-cached items using the currently selected model",
		style: { padding: "1px 6px", fontSize: "11px" },
	});
	const regenMenu = h(doc, "div", {
		className: "tfm-menu",
		style: { left: "auto", right: "0", minWidth: "175px" },
	});
	const regenPageItem = makeMenuItem("Regenerate Page 1", false, (ev) => {
		ev.stopPropagation();
		regenMenu.style.display = "none";
		startJob(new Set([getCurrentPageIndex(reader)]), { force: true });
	});
	const regenRangeItem = makeMenuItem("Regenerate Pages 1–5", false, (ev) => {
		ev.stopPropagation();
		regenMenu.style.display = "none";
		const pages = getSelectedPageRangeSet();
		if (pages.size) startJob(pages, { force: true });
	});
	const regenAllItem = makeMenuItem("Regenerate Whole PDF", false, (ev) => {
		ev.stopPropagation();
		regenMenu.style.display = "none";
		startJob(null, { force: true });
	});
	regenMenu.append(regenPageItem, regenRangeItem, regenAllItem);
	regenBtn.addEventListener("click", (ev) => {
		ev.stopPropagation();
		modelMenu.style.display = "none";
		styleMenu.style.display = "none";
		tableStyleMenu.style.display = "none";
		imageStyleMenu.style.display = "none";
		regenMenu.style.display = regenMenu.style.display === "block" ? "none" : "block";
	});
	const regenWrap = h(doc, "div", { style: { position: "relative", display: "none" } }, [regenBtn, regenMenu]);
	const precacheTopRow = h(doc, "div", { className: "tfm-row-between", style: { marginBottom: "6px" } }, [
		precacheLabel,
		regenWrap,
	]);
	const enhancePageBtn = h(doc, "button", { type: "button", className: "tfm-btn tfm-btn-primary", textContent: "Page 1" });
	const enhanceAllBtn = h(doc, "button", { type: "button", className: "tfm-btn", textContent: "Whole PDF" });
	const btnGrid = h(doc, "div", { className: "tfm-action-grid" }, [enhancePageBtn, enhanceAllBtn]);

	let rangeTouchedByUser = false;
	let lastKnownNumPages = 1;
	let lastViewState = null;
	const rangeFromIn = h(doc, "input", {
		type: "number",
		min: "1",
		step: "1",
		className: "tfm-range-input",
		"aria-label": "Start page",
	});
	const rangeToIn = h(doc, "input", {
		type: "number",
		min: "1",
		step: "1",
		className: "tfm-range-input",
		"aria-label": "End page",
	});
	const enhanceRangeBtn = h(doc, "button", {
		type: "button",
		className: "tfm-btn",
		textContent: "Enhance range",
		style: { flex: "1", minWidth: "0" },
	});
	const rangeRow = h(doc, "div", { className: "tfm-range-row" }, [
		h(doc, "span", { className: "tfm-muted", textContent: "Pages", style: { fontSize: "11.5px" } }),
		rangeFromIn,
		h(doc, "span", { className: "tfm-muted", textContent: "–" }),
		rangeToIn,
		enhanceRangeBtn,
	]);
	const hoverEstEl = h(doc, "div", {
		className: "tfm-est-hint",
		textContent: "Hover a button to preview estimated tokens",
	});
	precacheWrap.append(precacheTopRow, btnGrid, rangeRow, hoverEstEl);

	const getSelectedPageRange = () => {
		const maxP = Math.max(1, lastKnownNumPages);
		let from = parseInt(rangeFromIn.value, 10);
		let to = parseInt(rangeToIn.value, 10);
		if (!Number.isFinite(from) || from < 1) from = 1;
		if (!Number.isFinite(to) || to < 1) to = from;
		from = Math.max(1, Math.min(maxP, from));
		to = Math.max(1, Math.min(maxP, to));
		if (from > to) [from, to] = [to, from];
		return { from, to };
	};
	const getSelectedPageRangeSet = () => {
		const { from, to } = getSelectedPageRange();
		const pages = new Set();
		for (let p = from - 1; p <= to - 1; p++) pages.add(p);
		return pages;
	};
	const computeEstimateLine = (items, { force = false, skipLocalLexicon = false } = {}) => {
		if (!lastViewState) return "";
		const est = mods.estimateBatchTokenUsage(items, {
			cfg: lastViewState.cfg,
			cachedRecords: lastViewState.cachedRecords,
			force,
			skipLocalLexicon,
			trySpeakSimpleFormula: mods.trySpeakSimpleFormula,
			buildSystemPrompt: mods.buildSystemPrompt,
		});
		return mods.formatPreRunEstimate(est, mods.formatTokenCount);
	};
	const updateHoverPreview = (text) => {
		hoverEstEl.textContent = text || "Hover a button to preview estimated tokens";
	};
	const updateRangeButtonAndHints = () => {
		if (!lastViewState) return;
		const { from, to } = getSelectedPageRange();
		const rangeItems = lastViewState.allFormulas.filter((f) => f.pageIndex >= from - 1 && f.pageIndex <= to - 1);
		const rangeEst = computeEstimateLine(rangeItems);
		const rangeRegenEst = computeEstimateLine(rangeItems, { force: true });
		enhanceRangeBtn.textContent = `Enhance (${rangeItems.length})`;
		enhanceRangeBtn.title = `Enhance pages ${from}–${to} · ${rangeEst}`;
		regenRangeItem.textContent = `   Regenerate Pages ${from}–${to} (${rangeItems.length})`;
		regenRangeItem.title = `Regenerate pages ${from}–${to} · ${rangeRegenEst}`;
		return { from, to, rangeEst, rangeRegenEst };
	};
	const bindHoverEstimate = (el, getText) => {
		const show = () => {
			const msg = getText();
			if (msg) {
				el.title = msg;
				updateHoverPreview(msg);
			}
		};
		const clear = () => updateHoverPreview("");
		el.addEventListener("mouseenter", show);
		el.addEventListener("focus", show);
		el.addEventListener("mouseleave", clear);
		el.addEventListener("blur", clear);
	};
	const onRangeInputEdited = () => {
		rangeTouchedByUser = true;
		const info = updateRangeButtonAndHints();
		if (info) updateHoverPreview(`Pages ${info.from}–${info.to}: ${info.rangeEst}`);
	};
	rangeFromIn.addEventListener("input", onRangeInputEdited);
	rangeToIn.addEventListener("input", onRangeInputEdited);
	rangeFromIn.addEventListener("change", () => {
		const { from, to } = getSelectedPageRange();
		rangeFromIn.value = String(from);
		rangeToIn.value = String(to);
		onRangeInputEdited();
	});
	rangeToIn.addEventListener("change", () => {
		const { from, to } = getSelectedPageRange();
		rangeFromIn.value = String(from);
		rangeToIn.value = String(to);
		onRangeInputEdited();
	});
	const onRangeKeyDown = (ev) => {
		if (ev.key === "Enter") {
			ev.preventDefault();
			const pages = getSelectedPageRangeSet();
			if (pages.size) startJob(pages);
		}
	};
	rangeFromIn.addEventListener("keydown", onRangeKeyDown);
	rangeToIn.addEventListener("keydown", onRangeKeyDown);
	bindHoverEstimate(enhancePageBtn, () => {
		if (!lastViewState) return "";
		const est = computeEstimateLine(lastViewState.pageFormulas);
		return `Page ${lastViewState.curPage + 1}: ${est}`;
	});
	bindHoverEstimate(enhanceRangeBtn, () => {
		const info = updateRangeButtonAndHints();
		return info ? `Pages ${info.from}–${info.to}: ${info.rangeEst}` : "";
	});
	bindHoverEstimate(enhanceAllBtn, () => {
		if (!lastViewState) return "";
		const est = computeEstimateLine(lastViewState.allFormulas);
		return `Whole PDF (${lastViewState.allFormulas.length}): ${est}`;
	});
	bindHoverEstimate(regenPageItem, () => {
		if (!lastViewState) return "";
		const est = computeEstimateLine(lastViewState.pageFormulas, { force: true });
		return `Regenerate Page ${lastViewState.curPage + 1}: ${est}`;
	});
	bindHoverEstimate(regenRangeItem, () => {
		const info = updateRangeButtonAndHints();
		return info ? `Regenerate Pages ${info.from}–${info.to}: ${info.rangeRegenEst}` : "";
	});
	bindHoverEstimate(regenAllItem, () => {
		if (!lastViewState) return "";
		const est = computeEstimateLine(lastViewState.allFormulas, { force: true });
		return `Regenerate Whole PDF: ${est}`;
	});

	const progressWrap = h(doc, "div", { className: "tfm-progress-card", style: { display: "none" } });
	const progressTitleEl = h(doc, "div", { style: { fontSize: "12px", fontWeight: "600" }, textContent: "Preparing…" });
	const progressSubEl = h(doc, "div", { className: "tfm-muted tfm-tabular", style: { fontSize: "11px" } });
	const cancelBtn = h(doc, "button", { type: "button", className: "tfm-btn tfm-btn-danger", textContent: "Cancel" });
	const progressTop = h(doc, "div", { className: "tfm-row-between" }, [
		h(doc, "div", { style: { minWidth: "0" } }, [progressTitleEl, progressSubEl]),
		cancelBtn,
	]);
	const progressFill = h(doc, "div", { className: "tfm-bar-fill" });
	const progressTrack = h(doc, "div", { className: "tfm-bar-track" }, [progressFill]);
	const progressTokEl = h(doc, "div", {
		className: "tfm-muted tfm-tabular",
		style: { fontSize: "10.5px", display: "none" },
	});
	const progressHintEl = h(doc, "div", {
		className: "tfm-muted",
		style: { fontSize: "10.5px" },
		textContent: "Already enhanced pages are ready for Read Aloud now.",
	});
	progressWrap.append(progressTop, progressTrack, progressTokEl, progressHintEl);

	const statusNoteEl = h(doc, "div", { className: "tfm-status-note" });
	const errorEl = h(doc, "div", { className: "tfm-error" });
	const actionSec = h(doc, "div", { className: "tfm-sec" }, [precacheWrap, progressWrap, statusNoteEl, errorEl]);

	// --- Section 4: Collapsible Tokens Summary ---
	let tokensExpanded = false;
	const tokArrowEl = h(doc, "span", {
		textContent: "▸",
		style: { display: "inline-block", transition: "transform 140ms ease" },
	});
	const tokSummaryValEl = h(doc, "span", {
		className: "tfm-tabular",
		style: { fontWeight: "500", color: "var(--tfm-fg)" },
	});
	const tokToggleBtn = h(doc, "button", { type: "button", className: "tfm-tok-btn" }, [
		h(doc, "span", { style: { display: "inline-flex", alignItems: "center", gap: "5px" } }, [tokArrowEl, "Tokens (this PDF)"]),
		tokSummaryValEl,
	]);
	const tokDetailsEl = h(doc, "div", { className: "tfm-tok-details" });
	tokToggleBtn.addEventListener("click", (ev) => {
		ev.stopPropagation();
		tokensExpanded = !tokensExpanded;
		tokDetailsEl.style.display = tokensExpanded ? "flex" : "none";
		tokArrowEl.style.transform = tokensExpanded ? "rotate(90deg)" : "";
	});
	const tokenSec = h(doc, "div", {
		className: "tfm-sec",
		style: { display: "none", paddingTop: "8px", paddingBottom: "8px" },
	}, [tokToggleBtn, tokDetailsEl]);

	// --- Section 4b: Collapsible Paper Notation (this PDF) ---
	let notationExpanded = false;
	const notArrowEl = h(doc, "span", {
		textContent: "▸",
		style: { display: "inline-block", transition: "transform 140ms ease" },
	});
	const notSummaryValEl = h(doc, "span", {
		className: "tfm-tabular",
		style: { fontWeight: "500", color: "var(--tfm-fg)" },
	});
	const notToggleBtn = h(doc, "button", { type: "button", className: "tfm-tok-btn" }, [
		h(doc, "span", { style: { display: "inline-flex", alignItems: "center", gap: "5px" } }, [notArrowEl, "Notation (this PDF)"]),
		notSummaryValEl,
	]);
	const notAutoListEl = h(doc, "div", {
		className: "tfm-muted",
		style: { fontSize: "11px", lineHeight: "1.45" },
	});
	const notUserInput = h(doc, "textarea", {
		rows: "2",
		className: "tfm-input",
		placeholder: "Custom paper notation (one per line):\nH = Hilbert space H\nħ = reduced Planck constant",
		style: { width: "100%", resize: "vertical", fontSize: "11px", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" },
	});
	const notSaveBtn = h(doc, "button", {
		type: "button",
		className: "tfm-btn tfm-btn-primary",
		textContent: "Save",
		style: { fontSize: "11px", padding: "3px 9px" },
	});
	const notExtractAiBtn = h(doc, "button", {
		type: "button",
		className: "tfm-btn tfm-btn-ghost",
		textContent: "Extract with AI",
		title: "Run a one-time text-only AI scan of this paper's notation & preliminaries",
		style: { fontSize: "11px", padding: "3px 8px" },
	});
	const notStatusEl = h(doc, "span", {
		className: "tfm-muted",
		style: { fontSize: "10.5px", marginLeft: "auto" },
	});
	const notBtnRow = h(doc, "div", {
		style: { display: "flex", alignItems: "center", gap: "6px" },
	}, [notSaveBtn, notExtractAiBtn, notStatusEl]);
	const notDetailsEl = h(doc, "div", {
		className: "tfm-tok-details",
		style: { gap: "6px" },
	}, [notAutoListEl, notUserInput, notBtnRow]);
	notToggleBtn.addEventListener("click", (ev) => {
		ev.stopPropagation();
		notationExpanded = !notationExpanded;
		notDetailsEl.style.display = notationExpanded ? "flex" : "none";
		notArrowEl.style.transform = notationExpanded ? "rotate(90deg)" : "";
	});
	notSaveBtn.addEventListener("click", async () => {
		const docKey = await getDocKey(reader);
		const userEntries = mods.parseNotationLines(notUserInput.value);
		await cacheStore.setDocNotation(docKey, { user: userEntries });
		notStatusEl.textContent = `Saved (${userEntries.length})`;
		await refreshView();
	});
	notExtractAiBtn.addEventListener("click", async () => {
		const cfg = getConfig();
		if (!isProviderConfigured(cfg)) {
			notStatusEl.textContent = "Configure AI provider first";
			return;
		}
		notExtractAiBtn.disabled = true;
		notStatusEl.textContent = "Scanning…";
		try {
			const intr = waive(reader?._internalReader);
			const sdt = intr ? await loadSdtInternal(intr) : null;
			const docKey = await getDocKey(reader);
			if (sdt?.structure) {
				const res = await ensurePaperNotation(docKey, sdt, cfg, { forceLlm: true });
				notStatusEl.textContent = `${res.auto.length} terms (AI)`;
				await refreshView();
			}
		} catch (e) {
			notStatusEl.textContent = String(e?.message || e).slice(0, 42);
		} finally {
			notExtractAiBtn.disabled = false;
		}
	});
	const notationSec = h(doc, "div", {
		className: "tfm-sec",
		style: { paddingTop: "8px", paddingBottom: "8px" },
	}, [notToggleBtn, notDetailsEl]);

	// --- Section 5: Current Page Preview ---
	const previewTitleEl = h(doc, "span", { textContent: "Page preview", style: { fontSize: "11.5px", fontWeight: "600" } });
	const clearCacheBtn = h(doc, "button", {
		type: "button",
		className: "tfm-btn tfm-btn-ghost",
		textContent: "Clear cache",
		style: { padding: "1px 6px" },
		onClick: async () => {
			const docKey = await getDocKey(reader);
			await cacheStore.clearDoc(docKey);
			const intr = waive(reader?._internalReader);
			if (intr) restoreOverlay(intr);
			statusNoteEl.style.display = "none";
			await updateToolbarBadge(reader);
			await refreshView();
		},
	});
	const previewHeader = h(doc, "div", { className: "tfm-row-between", style: { marginBottom: "7px" } }, [
		previewTitleEl,
		clearCacheBtn,
	]);
	const previewList = h(doc, "div", { className: "tfm-preview-list" });
	const previewSec = h(doc, "div", { className: "tfm-sec" }, [previewHeader, previewList]);

	panel.append(headerSec, configSec, actionSec, tokenSec, notationSec, previewSec);
	(doc.body || doc.documentElement).append(panel);

	const onOutsideClick = (ev) => {
		if (!panel.contains(ev.target) && !anchorBtn.contains(ev.target)) closePopover();
	};
	const onKeyDown = (ev) => {
		if (ev.key === "Escape") closePopover();
	};
	let popoverClosed = false;
	const bindTimer = win.setTimeout(() => {
		if (popoverClosed) return;
		doc.addEventListener("mousedown", onOutsideClick, true);
		doc.addEventListener("keydown", onKeyDown, true);
	}, 0);

	openPopover = {
		el: panel,
		btn: anchorBtn,
		cleanup: () => {
			popoverClosed = true;
			try { win.clearTimeout(bindTimer); } catch {}
			doc.removeEventListener("mousedown", onOutsideClick, true);
			doc.removeEventListener("keydown", onKeyDown, true);
			panel.remove();
		},
	};

	const auditionSpoken = (text) => {
		const clean = String(text || "").trim();
		if (!clean) return;
		try {
			const synth = win.speechSynthesis || Zotero.getMainWindow()?.speechSynthesis;
			const Utt = win.SpeechSynthesisUtterance || Zotero.getMainWindow()?.SpeechSynthesisUtterance;
			if (!synth || !Utt) return;
			synth.cancel();
			const utt = new Utt(clean);
			const mgrVoice = waive(waive(reader?._internalReader)?._readAloudManager?._voice?.impl);
			if (mgrVoice && mgrVoice.voiceURI) {
				utt.voice = mgrVoice;
			} else {
				const voices = synth.getVoices ? synth.getVoices() : [];
				const en = voices.find((v) => /^en[-_]/i.test(v.lang) && v.default)
					|| voices.find((v) => /^en[-_]/i.test(v.lang));
				if (en) utt.voice = en;
			}
			synth.speak(utt);
		} catch {}
	};

	const renderNotationSection = (docNotation, cfg) => {
		const autoList = cfg.paperNotationEnabled ? (docNotation?.auto || []) : [];
		const userList = docNotation?.user || [];
		const total = autoList.length + userList.length;
		const aiTag = docNotation?.llmExtracted ? " · AI" : "";
		notSummaryValEl.textContent = total > 0 ? `${total} term${total === 1 ? "" : "s"}${aiTag}` : (cfg.paperNotationEnabled ? "Auto" : "Off");
		if (autoList.length) {
			const preview = autoList.slice(0, 8).map((e) => `${e.symbol} → ${e.meaning}`).join(" · ");
			const more = autoList.length > 8 ? ` (+${autoList.length - 8} more)` : "";
			notAutoListEl.textContent = `Auto: ${preview}${more}`;
			notAutoListEl.style.display = "block";
		} else {
			notAutoListEl.textContent = cfg.paperNotationEnabled
				? "Auto-scan runs on enhance (0 tokens), or add overrides below."
				: "Auto-scan is off in Settings; custom overrides below still apply.";
			notAutoListEl.style.display = "block";
		}
		if (doc.activeElement !== notUserInput) {
			notUserInput.value = mods.formatNotationLines(userList);
		}
		notExtractAiBtn.textContent = docNotation?.llmExtracted ? "Re-extract AI" : "Extract with AI";
	};

	const renderTokenSection = (docUsage, cachedCount) => {
		if (!docUsage || !docUsage.calls) {
			tokenSec.style.display = "none";
			return;
		}
		const fmt = mods.formatTokenCount;
		const perItem = cachedCount > 0 ? ` · ${fmt(Math.round(docUsage.totalTokens / cachedCount))}/item` : "";
		const estTag = docUsage.estimatedCalls > 0 ? " (est.)" : "";
		tokSummaryValEl.textContent = `${fmt(docUsage.totalTokens)}${perItem}${estTag}`;

		const detailRow = (label, value) => h(doc, "div", { className: "tfm-row-between" }, [
			h(doc, "span", { textContent: label }),
			h(doc, "span", { textContent: value }),
		]);
		const inDetail = docUsage.cachedInputTokens > 0
			? `${fmt(docUsage.inputTokens)} (${fmt(docUsage.uncachedInputTokens)} new + ${fmt(docUsage.cachedInputTokens)} cached)`
			: fmt(docUsage.inputTokens);
		const outDetail = docUsage.reasoningTokens > 0
			? `${fmt(docUsage.outputTokens)} (${fmt(docUsage.reasoningTokens)} reasoning)`
			: fmt(docUsage.outputTokens);
		const effParts = [];
		if (cachedCount > 0) {
			const newPer = Math.round((docUsage.uncachedInputTokens + docUsage.outputTokens) / cachedCount);
			const totPer = Math.round(docUsage.totalTokens / cachedCount);
			effParts.push(docUsage.cachedInputTokens > 0
				? `${fmt(newPer)} new / ${fmt(totPer)} total per item`
				: `${fmt(totPer)} tok/item`);
		}
		effParts.push(`${docUsage.calls} call${docUsage.calls === 1 ? "" : "s"}`);
		if (docUsage.hasCostUsd && docUsage.costUsd > 0) effParts.push(`$${docUsage.costUsd.toFixed(4)}`);

		tokDetailsEl.replaceChildren(
			detailRow("Input", inDetail),
			detailRow("Output", outDetail),
			detailRow("Summary", effParts.join(" · "))
		);
		tokenSec.style.display = "block";
	};

	async function refreshView() {
		try {
			const cfg = getConfig();
			const internal = waive(reader?._internalReader);
			const sdt = internal ? await loadSdtInternal(internal) : null;
			if (!sdt?.structure) {
				summaryTextEl.textContent = "SDT not ready yet for this PDF.";
				summaryPctEl.textContent = "";
				coverageFill.style.width = "0%";
				return;
			}
			const hadOv = activeOverlays.has(internal);
			const allFormulas = await getCachedFormulasForSDT(internal, sdt, cfg);
			if (hadOv && !activeOverlays.has(internal)) {
				try { await applyOverlayForReader(reader, internal, sdt); } catch {}
			}

			const docKey = await getDocKey(reader);
			const stylesInfo = resolveStylesForConfig(cfg);
			const cachedRecords = await loadCachedRecordsForItems(docKey, allFormulas, stylesInfo);
			const docUsage = await loadCombinedStyleUsage(docKey, stylesInfo, cfg);
			const docNotation = await cacheStore.getDocNotation(docKey);
			if (cfg.paperNotationEnabled && !docNotation.auto.length && sdt?.structure) {
				const heur = mods.extractPaperNotationHeuristic(sdt.structure, 20);
				if (heur.length) {
					docNotation.auto = heur;
					await cacheStore.setDocNotation(docKey, { auto: heur });
				}
			}
			tableStyleRow.style.display = cfg.includeTables ? "" : "none";
			imageStyleRow.style.display = cfg.includeImages ? "" : "none";
			selectedStyleId = cfg.stylePreset;
			const activeFormulaPreset = mods.STYLE_PRESETS[selectedStyleId] || mods.STYLE_PRESETS.natural;
			styleBtnLabel.textContent = activeFormulaPreset.label;
			styleBtn.title = activeFormulaPreset.summary || "";
			selectedTableStyleId = cfg.tableStylePreset;
			const activeTablePreset = mods.TABLE_STYLE_PRESETS[selectedTableStyleId] || mods.TABLE_STYLE_PRESETS.explain;
			tableStyleBtnLabel.textContent = activeTablePreset.label;
			tableStyleBtn.title = activeTablePreset.summary || "";
			selectedImageStyleId = cfg.imageStylePreset;
			const activeImagePreset = mods.IMAGE_STYLE_PRESETS[selectedImageStyleId] || mods.IMAGE_STYLE_PRESETS.explain;
			imageStyleBtnLabel.textContent = activeImagePreset.label;
			imageStyleBtn.title = activeImagePreset.summary || "";
			const cachedCount = allFormulas.filter((f) => Object.prototype.hasOwnProperty.call(cachedRecords, f.key)).length;
			const mathPages = new Set(allFormulas.map((f) => f.pageIndex));
			const curPage = getCurrentPageIndex(reader);
			const pageFormulas = allFormulas.filter((f) => f.pageIndex === curPage);
			const pdfInfo = getPdfApp(reader);
			const numPages = Number(pdfInfo?.app?.pdfDocument?.numPages) || (curPage + 1);
			const end5 = Math.min(numPages, curPage + 5);

			const tableTotal = allFormulas.filter((f) => f.kind === "table").length;
			const imageTotal = allFormulas.filter((f) => f.kind === "image").length;
			const pct = allFormulas.length ? Math.round((cachedCount / allFormulas.length) * 100) : 100;
			const parts = [`${cachedCount} / ${allFormulas.length} enhanced`];
			if (tableTotal > 0) parts.push(`${tableTotal} table${tableTotal === 1 ? "" : "s"}`);
			if (imageTotal > 0) parts.push(`${imageTotal} figure${imageTotal === 1 ? "" : "s"}`);
			parts.push(`${mathPages.size} pp`);
			summaryTextEl.textContent = parts.join(" · ");
			summaryPctEl.textContent = allFormulas.length ? `${pct}%` : "";
			coverageFill.style.width = `${pct}%`;

			// Compute cached item counts per style preset so dropdown options show
			// which styles already have cached data for this PDF (and offer a quick
			// switch if the current style has 0 cached items while another has them).
			const formulaHashes = {};
			const tableHashes = {};
			const imageHashes = {};
			for (const id of mods.STYLE_ORDER) {
				formulaHashes[id] = mods.resolveStylePrompt({ ...cfg, stylePreset: id }).styleHash;
			}
			for (const id of mods.TABLE_STYLE_ORDER) {
				if (id === "match") continue;
				tableHashes[id] = mods.resolveTableStylePrompt({ ...cfg, tableStylePreset: id }, stylesInfo.formulaStyle).styleHash;
			}
			for (const id of mods.IMAGE_STYLE_ORDER) {
				imageHashes[id] = mods.resolveImageStylePrompt({ ...cfg, imageStylePreset: id }).styleHash;
			}
			const allStyleHashes = [...new Set([
				...Object.values(formulaHashes),
				...Object.values(tableHashes),
				...Object.values(imageHashes),
			])];
			const countsByHash = await cacheStore.getStyleCounts(docKey, allStyleHashes);
			cachedCountsByPreset = {
				formula: Object.fromEntries(Object.entries(formulaHashes).map(([id, hsh]) => [id, countsByHash[hsh] || 0])),
				table: Object.fromEntries(Object.entries(tableHashes).map(([id, hsh]) => [id, countsByHash[hsh] || 0])),
				image: Object.fromEntries(Object.entries(imageHashes).map(([id, hsh]) => [id, countsByHash[hsh] || 0])),
			};
			renderStyleMenuItems();
			renderTableStyleMenuItems();
			renderImageStyleMenuItems();

			const altFormulaStyles = mods.STYLE_ORDER
				.filter((id) => id !== selectedStyleId && (cachedCountsByPreset.formula[id] || 0) > 0)
				.map((id) => ({ id, label: mods.STYLE_PRESETS[id].label, count: cachedCountsByPreset.formula[id] }))
				.sort((a, b) => b.count - a.count);
			if (cachedCount === 0 && altFormulaStyles.length) {
				const best = altFormulaStyles[0];
				otherStyleNoteEl.replaceChildren(
					h(doc, "span", { textContent: `${best.count} cached in ${best.label}` }),
					h(doc, "button", {
						type: "button",
						className: "tfm-btn tfm-btn-ghost",
						textContent: "Switch",
						style: { padding: "1px 6px", fontSize: "11px", color: "var(--tfm-accent-fg)" },
						onClick: () => { if (onStyleSelected) onStyleSelected(best.id); },
					})
				);
				otherStyleNoteEl.style.display = "flex";
			} else {
				otherStyleNoteEl.style.display = "none";
			}

			lastKnownNumPages = numPages;
			rangeFromIn.max = String(numPages);
			rangeToIn.max = String(numPages);
			if (!rangeTouchedByUser || !rangeFromIn.value || !rangeToIn.value) {
				rangeFromIn.value = String(curPage + 1);
				rangeToIn.value = String(end5);
			}
			lastViewState = { cfg, allFormulas, pageFormulas, cachedRecords, curPage, numPages };

			const pageEst = computeEstimateLine(pageFormulas);
			const allEst = computeEstimateLine(allFormulas);
			const pageRegenEst = computeEstimateLine(pageFormulas, { force: true });
			const allRegenEst = computeEstimateLine(allFormulas, { force: true });

			enhancePageBtn.textContent = `Page ${curPage + 1} (${pageFormulas.length})`;
			enhancePageBtn.title = `Page ${curPage + 1}: ${pageEst}`;
			enhanceAllBtn.textContent = `Whole PDF (${allFormulas.length})`;
			enhanceAllBtn.title = `Whole PDF (${allFormulas.length} items across ${mathPages.size} pp): ${allEst}`;
			regenWrap.style.display = cachedCount > 0 ? "block" : "none";
			regenPageItem.textContent = `   Regenerate Page ${curPage + 1} (${pageFormulas.length})`;
			regenPageItem.title = `Regenerate Page ${curPage + 1}: ${pageRegenEst}`;
			regenAllItem.textContent = `   Regenerate Whole PDF (${allFormulas.length})`;
			regenAllItem.title = `Regenerate Whole PDF: ${allRegenEst}`;
			updateRangeButtonAndHints();
			previewTitleEl.textContent = `Page ${curPage + 1} preview`;

			onPillBtn.dataset.on = String(!!cfg.enabled);
			onPillLabel.textContent = cfg.enabled ? "On" : "Paused";
			renderModelMenu();
			renderTokenSection(docUsage, cachedCount);
			renderNotationSection(docNotation, cfg);

			if (!isProviderConfigured(cfg)) {
				errorEl.textContent = "AI provider not configured — pick a model above or open Settings…";
				errorEl.style.display = "block";
			}

			// Preserve an open inline edit textarea during live background refreshes
			if (previewList.querySelector("textarea")) return;
			previewList.replaceChildren();
			if (!pageFormulas.length) {
				previewList.append(h(doc, "div", {
					textContent: `No formulas or tables detected on page ${curPage + 1}.`,
					className: "tfm-muted",
					style: { fontSize: "11.5px" },
				}));
				return;
			}

			for (const f of pageFormulas) {
				const rec = cachedRecords[f.key];
				const spoken = rec ? rec.spokenText : undefined;
				const badge = h(doc, "span", {
					className: "tfm-badge",
					textContent: f.kind === "table" ? "TABLE" : f.kind === "image" ? "FIGURE" : f.kind === "display" ? "DISPLAY" : "INLINE",
					style: {
						background: f.kind === "table" ? "#7c3aed" : f.kind === "image" ? "#d97706" : f.kind === "display" ? "#1d4ed8" : "#0f766e",
					},
				});
				const rawTextSpan = h(doc, "span", {
					className: "tfm-muted",
					style: { flex: "1", minWidth: "0", fontSize: "11px", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
				}, [badge, f.rawText]);

				const singleRegenEst = computeEstimateLine([f], { force: true, skipLocalLexicon: true });
				const playItemBtn = spoken ? h(doc, "button", {
					type: "button",
					className: "tfm-icon-btn",
					textContent: "▶",
					title: "Audition spoken text",
					onClick: (ev) => {
						ev.stopPropagation();
						auditionSpoken(spoken);
					},
				}) : null;
				const regenItemBtn = h(doc, "button", {
					type: "button",
					className: "tfm-icon-btn",
					textContent: "↻",
					title: `Regenerate this item with ${cfg.providerLabel} · ${singleRegenEst}`,
					onClick: (ev) => {
						ev.stopPropagation();
						startJob(new Set([f.pageIndex]), {
							force: true,
							formulaKeys: new Set([f.key]),
							skipLocalLexicon: true,
						});
					},
				});
				bindHoverEstimate(regenItemBtn, () => `Regenerate item: ${singleRegenEst}`);
				const cardTop = h(doc, "div", {
					style: { display: "flex", alignItems: "center", gap: "4px", minWidth: "0" },
				}, [rawTextSpan, playItemBtn, regenItemBtn]);

				const sourceHint = !rec
					? "Click to enter spoken description"
					: rec.edited
						? "Click to edit · Manually edited"
						: rec.model === "local-lexicon"
							? "Click to edit · Local lexicon (0 tokens)"
							: rec.model
								? `Click to edit · Generated by ${rec.model}`
								: "Click to edit spoken description";

				const spokenEl = h(doc, "div", {
					textContent: spoken !== undefined ? (spoken || "(skipped / silent)") : "Not enhanced yet",
					title: sourceHint,
					style: {
						fontSize: "12px",
						marginTop: "3px",
						fontStyle: spoken === undefined ? "italic" : "normal",
						color: spoken === undefined ? "var(--tfm-muted)" : "var(--tfm-fg)",
						cursor: "pointer",
					},
				});

				spokenEl.addEventListener("click", () => {
					const input = h(doc, "textarea", {
						rows: "2",
						className: "tfm-input",
						style: { width: "100%", marginTop: "4px", resize: "vertical" },
					});
					input.value = spoken ?? "";
					const saveBtn = h(doc, "button", {
						type: "button",
						className: "tfm-btn tfm-btn-primary",
						textContent: "Save",
						style: { fontSize: "11px", padding: "3px 9px", marginTop: "4px" },
						onClick: async () => {
							const targetStyle = getStyleForKind(f.kind, stylesInfo);
							await cacheStore.putFormulas(docKey, targetStyle.styleHash, [{
								key: f.key,
								kind: f.kind,
								pageIndex: f.pageIndex,
								rawText: f.rawText,
								spokenText: mods.sanitizeSpokenText(input.value),
								edited: true,
							}], { styleLabel: targetStyle.label, model: cfg.model });
							await updateToolbarBadge(reader);
							await refreshView();
						},
					});
					spokenEl.replaceWith(input, saveBtn);
					input.focus();
				});

				previewList.append(h(doc, "div", { className: "tfm-card" }, [cardTop, spokenEl]));
			}
		} catch (e) {
			summaryTextEl.textContent = `Error inspecting formulas: ${e?.message || e}`;
		}
	}

	function renderProgress(p) {
		if (!p || isDead(progressWrap)) return;
		const fmt = mods.formatTokenCount;
		if (p.phase === "preparing") {
			progressFill.style.width = "4%";
			progressTitleEl.textContent = "Preparing crops…";
			progressSubEl.textContent = "";
			progressTokEl.style.display = "none";
		} else if (p.phase === "cropping") {
			const pct = p.pagesTotal ? Math.max(6, Math.round((p.pagesDone / p.pagesTotal) * 35)) : 12;
			progressFill.style.width = `${pct}%`;
			progressTitleEl.textContent = `Cropping page ${p.pagesDone + 1} of ${p.pagesTotal}`;
			progressSubEl.textContent = p.localResolved ? `${p.localResolved} resolved locally (0 tok)` : "";
			progressTokEl.style.display = "none";
		} else if (p.phase === "ai") {
			const pct = p.batchesTotal ? 35 + Math.round((p.batchesDone / p.batchesTotal) * 65) : 50;
			progressFill.style.width = `${Math.min(100, pct)}%`;
			progressTitleEl.textContent = `Batch ${p.batchesDone} of ${p.batchesTotal}`;
			const extras = [`${p.completedFormulas} / ${p.totalFormulas} items`];
			if (p.localResolved) extras.push(`${p.localResolved} local`);
			if (p.deduplicated) extras.push(`${p.deduplicated} deduped`);
			progressSubEl.textContent = extras.join(" · ");
			if (p.usage?.calls) {
				const inPart = p.usage.cachedInputTokens > 0
					? `${fmt(p.usage.uncachedInputTokens)} new + ${fmt(p.usage.cachedInputTokens)} cached in`
					: `${fmt(p.usage.inputTokens)} in`;
				progressTokEl.textContent = `Run: ${inPart} · ${fmt(p.usage.outputTokens)} out · ${p.usage.calls} call${p.usage.calls === 1 ? "" : "s"}`;
				progressTokEl.style.display = "block";
			}
		} else if (p.phase === "cancelling") {
			progressTitleEl.textContent = "Cancelling…";
			progressSubEl.textContent = "Keeping completed batches in cache";
		} else if (p.phase === "done") {
			progressFill.style.width = "100%";
			const extras = [];
			if (p.localResolved) extras.push(`${p.localResolved} local`);
			if (p.deduplicated) extras.push(`${p.deduplicated} deduped`);
			const extraStr = extras.length ? ` (${extras.join(", ")})` : "";
			statusNoteEl.textContent = p.totalFormulas
				? `Done: ${p.completedFormulas} items in ${p.batchesTotal} call${p.batchesTotal === 1 ? "" : "s"}${extraStr}.`
				: "All items on these pages are already cached.";
			statusNoteEl.style.display = "block";
		}
	}

	function setJobControlsRunning(isRunning) {
		if (isDead(precacheWrap)) return;
		precacheWrap.style.display = isRunning ? "none" : "block";
		progressWrap.style.display = isRunning ? "flex" : "none";
		modelBtn.disabled = isRunning;
		styleBtn.disabled = isRunning;
		tableStyleBtn.disabled = isRunning;
		imageStyleBtn.disabled = isRunning;
		clearCacheBtn.disabled = isRunning;
		cancelBtn.disabled = false;
		if (isRunning) statusNoteEl.style.display = "none";
	}

	let liveRefreshInFlight = false;
	let liveRefreshQueued = false;
	async function scheduleLiveRefresh() {
		if (isDead(panel)) return;
		if (liveRefreshInFlight) {
			liveRefreshQueued = true;
			return;
		}
		liveRefreshInFlight = true;
		try {
			await refreshView();
		} finally {
			liveRefreshInFlight = false;
			if (liveRefreshQueued && !isDead(panel)) {
				liveRefreshQueued = false;
				scheduleLiveRefresh();
			}
		}
	}

	function attachToRunningJob(job) {
		setJobControlsRunning(true);
		errorEl.style.display = "none";
		if (job.lastProgress) renderProgress(job.lastProgress);
		const listener = (ev) => {
			if (ev.type === "progress") renderProgress(ev.progress);
			else if (ev.type === "batch") {
				scheduleLiveRefresh();
			} else if (ev.type === "error") {
				if (!isDead(errorEl)) {
					errorEl.textContent = ev.message;
					errorEl.style.display = "block";
				}
			} else if (ev.type === "cancelled") {
				if (!isDead(statusNoteEl)) {
					statusNoteEl.textContent = ev.savedCount > 0
						? `Cancelled — kept ${ev.savedCount} enhanced item${ev.savedCount === 1 ? "" : "s"} in cache.`
						: "Cancelled.";
					statusNoteEl.style.display = "block";
				}
			} else if (ev.type === "cached") {
				if (!isDead(statusNoteEl)) {
					statusNoteEl.textContent = `Already cached (${ev.count} items).`;
					statusNoteEl.style.display = "block";
				}
			} else if (ev.type === "finished") {
				setJobControlsRunning(false);
				if (!isDead(panel)) scheduleLiveRefresh();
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

	async function startJob(pageFilter, jobOpts = {}) {
		const existingJob = activeJobs.get(reader);
		if (existingJob) {
			attachToRunningJob(existingJob);
			return;
		}

		const abortController = createAbortController();
		const untrackAbort = trackAbortController(reader, abortController);
		const job = {
			abortController,
			pageFilter: pageFilter instanceof Set ? new Set(pageFilter) : null,
			prioritizePage: null,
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
				startPage: pageFilter === null ? getCurrentPageIndex(reader) : null,
				force: !!jobOpts.force,
				formulaKeys: jobOpts.formulaKeys || null,
				skipLocalLexicon: !!jobOpts.skipLocalLexicon,
				signal: abortController.signal,
				onQueueReady: (prioritizeFn) => { job.prioritizePage = prioritizeFn; },
				onBatchSaved: ({ pages, count }) => {
					updateToolbarBadge(reader);
					job.emit({ type: "batch", pages, count });
				},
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
				const savedNote = e?.savedCount > 0 ? ` (${e.savedCount} already-completed items were kept in cache.)` : "";
				job.emit({ type: "error", message: `${String(e?.message || e)}${savedNote}` });
			}
			await updateToolbarBadge(reader);
		} finally {
			untrackAbort();
			activeJobs.delete(reader);
			setToolbarBusy(reader, false);
			job.emit({ type: "finished" });
		}
	}

	enhanceAllBtn.addEventListener("click", () => startJob(null));
	enhancePageBtn.addEventListener("click", () => startJob(new Set([getCurrentPageIndex(reader)])));
	enhanceRangeBtn.addEventListener("click", () => {
		const { from, to } = getSelectedPageRange();
		rangeFromIn.value = String(from);
		rangeToIn.value = String(to);
		const pages = getSelectedPageRangeSet();
		if (pages.size) startJob(pages);
	});
	cancelBtn.addEventListener("click", () => {
		const job = activeJobs.get(reader);
		if (!job) {
			setJobControlsRunning(false);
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
	onTableStyleSelected = async (tableStyleId) => {
		setPref("tableStylePreset", tableStyleId);
		await updateToolbarBadge(reader);
		await refreshView();
	};
	onImageStyleSelected = async (imageStyleId) => {
		setPref("imageStylePreset", imageStyleId);
		await updateToolbarBadge(reader);
		await refreshView();
	};
	onPillBtn.addEventListener("click", async () => {
		const next = !getConfig().enabled;
		setPref("enabled", next);
		onPillBtn.dataset.on = String(next);
		onPillLabel.textContent = next ? "On" : "Paused";
		if (!next) {
			const intr = waive(reader?._internalReader);
			if (intr) restoreOverlay(intr);
		}
		await updateToolbarBadge(reader);
	});
	jitCb.addEventListener("change", () => {
		setPref("autoJit", jitCb.checked);
	});

	await refreshView();
}

function removeToolbarElementsFromDoc(doc) {
	if (!doc || isDead(doc)) return;
	try {
		for (const btn of [...doc.querySelectorAll(".tfm-toolbar-btn")]) {
			const parent = btn.parentElement;
			btn.remove();
			if (parent && parent.classList?.contains("section") && (parent.dataset?.tfmSection === "true" || parent.childElementCount === 0)) {
				parent.remove();
			}
		}
		doc.getElementById("tfm-popover")?.remove();
		doc.getElementById(POPOVER_STYLE_ID)?.remove();
	} catch {}
}

function addToolbarButton(reader, doc, append) {
	if (reader.type !== "pdf") return;
	ensureReadAloudHooks(reader);
	hookReaderUnload(reader, doc?.defaultView || reader?._iframeWindow);
	// Clean up any stale button/popover left behind by an earlier plugin version
	removeToolbarElementsFromDoc(doc);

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
	readerUI.set(reader, { btn, dot, doc, busy: false });
	updateToolbarBadge(reader);
}

function getReaderToolbarDocument(reader) {
	const candidates = [
		reader?._iframeWindow?.document,
		waive(reader?._internalReader)?._iframeWindow?.document,
	];
	for (const doc of candidates) {
		if (doc && !isDead(doc)) return doc;
	}
	return null;
}

// Mount the toolbar button into an already-open PDF reader tab (Zotero's
// `renderToolbar` event only fires when a reader tab mounts, not on hot update).
function injectToolbarButtonIntoOpenReader(reader, retry = true) {
	if (!running || !reader || reader.type !== "pdf") return false;
	const existing = readerUI.get(reader);
	if (existing?.btn && !isDead(existing.btn) && existing.btn.isConnected) return true;

	const doc = getReaderToolbarDocument(reader);
	const container = doc?.querySelector(".toolbar .end > .custom-sections")
		|| doc?.querySelector(".toolbar .custom-sections");
	if (doc && container && !isDead(container)) {
		addToolbarButton(reader, doc, (...nodes) => {
			const section = doc.createElementNS(XHTML_NS, "div");
			section.className = "section";
			section.dataset.tfmSection = "true";
			section.append(...nodes);
			container.append(section);
		});
		return true;
	}

	if (retry && reader?._initPromise && typeof reader._initPromise.then === "function") {
		reader._initPromise.then(() => {
			if (running) injectToolbarButtonIntoOpenReader(reader, false);
		}, () => {});
	}
	return false;
}

// --- Plugin Lifecycle ------------------------------------------------------

function ensureReadAloudHooks(reader) {
	hookReaderUnload(reader, reader?._iframeWindow);
	if (attachReadAloudHooks(reader)) return;
	if (reader?._initPromise && typeof reader._initPromise.then === "function") {
		reader._initPromise.then(() => {
			if (running) {
				hookReaderUnload(reader, reader?._iframeWindow);
				attachReadAloudHooks(reader);
			}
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
		if (typeof Services.scriptloader.loadSubScriptWithOptions === "function") {
			Services.scriptloader.loadSubScriptWithOptions(rootURI + file, {
				target: subScope,
				ignoreCache: true,
				allowUnsafeURL: true,
			});
		} else {
			Services.scriptloader.loadSubScript(rootURI + file, subScope);
		}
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

	// Attach hooks & toolbar buttons to any PDF reader tabs already open when
	// the plugin starts or updates in place (no need to close/reopen tabs).
	for (const reader of Zotero.Reader._readers || []) {
		if (reader?.type !== "pdf") continue;
		ensureReadAloudHooks(reader);
		injectToolbarButtonIntoOpenReader(reader);
		// If Read Aloud is already active on an open tab during an update, warm
		// the slowdown index so per-segment speed adjustment works right away.
		try {
			const intr = waive(reader?._internalReader);
			if (intr && waive(intr._readAloudManager)?.active) {
				(async () => {
					const sdt = await loadSdtInternal(intr);
					if (!running || !sdt?.structure) return;
					const cfg = getConfig();
					const formulas = await getCachedFormulasForSDT(intr, sdt, cfg);
					const docKey = await getDocKey(reader);
					const descs = formulas.length
						? await loadCachedEntriesForItems(docKey, formulas, resolveStylesForConfig(cfg))
						: {};
					if (running) readerSlowdownIndex.set(intr, mods.buildSlowdownIndex(formulas, descs));
				})().catch(() => {});
			}
		} catch {}
	}
}

function shutdown({ id }) {
	running = false;
	closePopover();

	// Cancel all in-flight enhancement jobs, JIT prefetches, and startup subprocesses
	for (const ac of [...activeAbortControllers]) {
		try { ac.abort(); } catch {}
	}
	activeAbortControllers.clear();

	for (const reader of Zotero.Reader._readers || []) {
		const job = activeJobs.get(reader);
		if (job?.abortController) {
			try { job.abortController.abort(); } catch {}
		}
		const intr = waive(reader?._internalReader);
		if (intr) {
			// Restore base reading speed if a segment was slowed down mid-playback
			try {
				const mgr = waive(intr._readAloudManager);
				const ctrl = waive(mgr?._controller);
				const baseSpeed = Number(mgr?._speed);
				if (ctrl && Number.isFinite(baseSpeed) && baseSpeed > 0 && Math.abs(Number(ctrl.speed) - baseSpeed) > 1e-3) {
					ctrl.speed = baseSpeed;
				}
			} catch {}
			preparedForActivePlay.delete(intr);
			restoreOverlay(intr);
			try {
				const mgr = waive(intr._readAloudManager);
				if (!mgr?.active && intr._readAloudSegments) {
					intr._readAloudSegments = null;
				}
			} catch {}
		}
		const ui = readerUI.get(reader);
		removeToolbarElementsFromDoc(ui?.doc || getReaderToolbarDocument(reader));
		readerUI.delete(reader);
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
