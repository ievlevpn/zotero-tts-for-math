/* Preferences pane controller for TTS for Math.
 * Runs in the Zotero Settings window; deferred via MutationObserver because
 * Zotero loads pane scripts before inserting prefs.xhtml markup.
 */
{
	function formatBytes(n) {
		if (!n) return "0 B";
		if (n < 1024) return `${n} B`;
		if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
		return `${(n / (1024 * 1024)).toFixed(2)} MB`;
	}

	function setMenuValue(menulist, value) {
		if (!menulist) return;
		const strVal = String(value ?? "");
		menulist.setAttribute("value", strVal);
		if (typeof menulist.appendItem === "function") {
			menulist.value = strVal;
			const popup = menulist.menupopup || menulist.querySelector("menupopup");
			if (popup && (!menulist.selectedItem || menulist.selectedItem.getAttribute("value") !== strVal)) {
				const match = [...popup.children].find((m) => m.getAttribute("value") === strVal);
				if (match) menulist.selectedItem = match;
			}
		}
	}

	function setMenuOptions(menulist, items, selectedValue) {
		if (!menulist) return;
		if (typeof menulist.removeAllItems === "function" && typeof menulist.appendItem === "function") {
			menulist.removeAllItems();
			for (const { value, label } of items) {
				menulist.appendItem(label, value);
			}
			if (selectedValue !== undefined) {
				setMenuValue(menulist, selectedValue);
			}
			return;
		}
		// Fallback if MozMenuList custom element hasn't upgraded yet
		let popup = menulist.querySelector("menupopup");
		if (!popup) {
			popup = document.createXULElement("menupopup");
			menulist.appendChild(popup);
		}
		popup.replaceChildren();
		for (const { value, label } of items) {
			const mi = document.createXULElement("menuitem");
			mi.setAttribute("label", label);
			mi.setAttribute("value", value);
			popup.appendChild(mi);
		}
		if (selectedValue !== undefined) {
			setMenuValue(menulist, selectedValue);
		}
	}

	function init() {
		const api = Zotero.TTSForMath;
		if (!api) return;
		const { providers, styles, cache, getConfig, setPref, applyProviderSettings, getFetchedModelsForConfig, fetchAvailableModels, testConnection, clearAllCache, getCacheStats } = api;
		const el = (id) => document.getElementById(id);

		const importRow = el("tfm-import-row");
		const importSel = el("tfm-import-select");
		const importCopyBtn = el("tfm-import-btn");
		const llmHintEl = el("tfm-llmforzotero-hint");
		const customGrid = el("tfm-custom-provider-grid");

		const presetSel = el("tfm-preset");
		const protocolSel = el("tfm-protocol");
		const apiBaseLabel = el("tfm-apibase-label");
		const apiBaseIn = el("tfm-apibase");
		const apiKeyLabel = el("tfm-apikey-label");
		const apiKeyWrap = el("tfm-apikey-wrap");
		const apiKeyIn = el("tfm-apikey");
		const apiKeyToggle = el("tfm-apikey-toggle");
		const cliPathLabel = el("tfm-clipath-label");
		const cliPathIn = el("tfm-clipath");
		const modelIn = el("tfm-model");
		const fetchBtn = el("tfm-fetch-models");
		const modelsPickerRow = el("tfm-models-picker-row");
		const modelsPicker = el("tfm-models-picker");
		const helperEl = el("tfm-provider-helper");
		const testBtn = el("tfm-test-btn");
		const testStatus = el("tfm-test-status");

		const styleSel = el("tfm-style-preset");
		const customPromptIn = el("tfm-custom-prompt");
		const styleSummary = el("tfm-style-summary");
		const tableStyleSel = el("tfm-table-style-preset");
		const tableCustomPromptIn = el("tfm-table-custom-prompt");
		const tableStyleSummary = el("tfm-table-style-summary");
		const imageStyleWrap = el("tfm-image-style-wrap");
		const imageStyleSel = el("tfm-image-style-preset");
		const imageCustomPromptIn = el("tfm-image-custom-prompt");
		const imageStyleSummary = el("tfm-image-style-summary");
		const extraIn = el("tfm-extra-instructions");
		const styleResetBtn = el("tfm-style-reset");

		const enabledCb = el("tfm-enabled");
		const displayCb = el("tfm-include-display");
		const inlineCb = el("tfm-include-inline");
		const tablesCb = el("tfm-include-tables");
		const imagesCb = el("tfm-include-images");
		const localLexiconCb = el("tfm-local-lexicon");
		const paperNotationCb = el("tfm-paper-notation-enabled");
		const paperNotationLlmRow = el("tfm-paper-notation-llm-row");
		const paperNotationLlmCb = el("tfm-paper-notation-llm");
		const autoJitCb = el("tfm-auto-jit");
		const batchSizeIn = el("tfm-batch-size");
		const concurrencyIn = el("tfm-concurrency");
		const prefetchIn = el("tfm-prefetch-pages");
		const scaleIn = el("tfm-crop-scale");

		const slowdownDisplayCb = el("tfm-slowdown-display");
		const slowdownInlineHeavyCb = el("tfm-slowdown-inline-heavy");
		const slowdownTablesCb = el("tfm-slowdown-tables");
		const slowdownFiguresRow = el("tfm-slowdown-figures-row");
		const slowdownFiguresCb = el("tfm-slowdown-figures");
		const slowdownSpeedWrap = el("tfm-slowdown-speed-wrap");
		const slowdownModeSel = el("tfm-slowdown-mode");
		const slowdownFactorLabel = el("tfm-slowdown-factor-label");
		const slowdownFactorIn = el("tfm-slowdown-factor");
		const slowdownCapLabel = el("tfm-slowdown-cap-label");
		const slowdownCapIn = el("tfm-slowdown-cap");
		const slowdownHintEl = el("tfm-slowdown-hint");
		const pauseBlocksCb = el("tfm-pause-around-blocks");
		const pauseMsRow = el("tfm-pause-ms-row");
		const pauseMsIn = el("tfm-pause-ms");

		const pronListEl = el("tfm-pron-list");
		const pronAddBtn = el("tfm-pron-add");
		const pronTestIn = el("tfm-pron-test-in");
		const pronTestBtn = el("tfm-pron-test-btn");
		const pronTestOut = el("tfm-pron-test-out");

		const cacheStatsEl = el("tfm-cache-stats");
		const tokenStatsEl = el("tfm-token-stats");
		const cacheClearBtn = el("tfm-cache-clear");

		// Populate presets, protocols & styles into native XUL <menulist> controls
		setMenuOptions(presetSel, providers.PROVIDER_PRESETS.map((p) => ({ value: p.id, label: p.label })));
		setMenuOptions(protocolSel, Object.entries(providers.PROTOCOL_LABELS).map(([value, label]) => ({ value, label })));
		setMenuOptions(styleSel, styles.STYLE_ORDER.map((id) => ({ value: id, label: styles.STYLE_PRESETS[id].label })));
		setMenuOptions(tableStyleSel, styles.TABLE_STYLE_ORDER.map((id) => ({ value: id, label: styles.TABLE_STYLE_PRESETS[id].label })));
		setMenuOptions(imageStyleSel, styles.IMAGE_STYLE_ORDER.map((id) => ({ value: id, label: styles.IMAGE_STYLE_PRESETS[id].label })));
		setMenuOptions(slowdownModeSel, [
			{ value: "relative", label: "Relative (multiply reading speed)" },
			{ value: "capped", label: "Capped (maximum speed)" },
			{ value: "both", label: "Relative + capped (whichever is slower)" },
		]);

		const llmConfigs = providers.readLlmForZoteroConfigs((k) => Zotero.Prefs.get(k, true));

		function syncProviderUI(cfg) {
			const hasLlm = llmConfigs.length > 0;
			importRow.style.display = hasLlm ? "" : "none";

			if (hasLlm) {
				const defaultChoice = llmConfigs.find((c) => c.isActiveRuntime) || llmConfigs.find((c) => c.isLastUsed) || llmConfigs[0];
				const prevVal = importSel.value || defaultChoice.entryId;
				setMenuOptions(
					importSel,
					llmConfigs.map((item) => ({ value: item.entryId, label: item.label })),
					llmConfigs.some((i) => i.entryId === prevVal) ? prevVal : defaultChoice.entryId
				);
				llmHintEl.textContent = "Imports backend & credentials into TTS for Math's own independent settings below. Never modifies LLM for Zotero — change Model to a faster/cheaper one freely.";
			}

			const preset = providers.getPresetById(cfg.providerPreset);
			const isCli = providers.isCliProtocol(cfg.protocol);
			const canFetch = !isCli || cfg.protocol === "agy_cli" || cfg.protocol === "codex_cli";
			setMenuValue(presetSel, preset.id);
			setMenuValue(protocolSel, cfg.protocol);
			apiBaseIn.value = cfg.apiBase;
			apiKeyIn.value = cfg.apiKey;
			cliPathIn.value = cfg.cliPath || "";
			modelIn.value = cfg.model;
			helperEl.textContent = preset.helperText || "";

			// Hide HTTP-only fields when a keyless CLI protocol is active
			apiBaseLabel.style.display = isCli ? "none" : "";
			apiBaseIn.style.display = isCli ? "none" : "";
			apiKeyLabel.style.display = isCli ? "none" : "";
			apiKeyWrap.style.display = isCli ? "none" : "";
			cliPathLabel.style.display = isCli ? "" : "none";
			cliPathIn.style.display = isCli ? "" : "none";
			fetchBtn.style.display = canFetch ? "" : "none";

			// Always unlocked & independent!
			customGrid.style.opacity = "1";

			// Populate quick-pick suggested / fetched models for the current backend
			const fetched = getFetchedModelsForConfig ? getFetchedModelsForConfig(cfg) : [];
			const { forCurrentBackend } = providers.buildModelChoices(cfg, llmConfigs, fetched);
			if (forCurrentBackend.length) {
				setMenuOptions(
					modelsPicker,
					[
						{ value: "__pick__", label: "Choose a fast / available model…" },
						...forCurrentBackend.map((m) => ({ value: m.id, label: m.label })),
					],
					forCurrentBackend.some((m) => m.id === cfg.model) ? cfg.model : "__pick__"
				);
				modelsPickerRow.style.display = "";
			} else {
				modelsPickerRow.style.display = "none";
			}
		}

		function syncStyleUI(cfg) {
			const preset = styles.STYLE_PRESETS[cfg.stylePreset] || styles.STYLE_PRESETS.natural;
			setMenuValue(styleSel, preset.id);
			const isCustom = preset.id === "custom";
			customPromptIn.value = isCustom ? (cfg.customPrompt || preset.instructions) : preset.instructions;
			customPromptIn.readOnly = !isCustom;
			styleSummary.textContent = isCustom
				? "Edit the full formula prompt instructions above."
				: `${preset.summary} (Select "Custom" to edit the base prompt.)`;

			const tblPreset = styles.TABLE_STYLE_PRESETS[cfg.tableStylePreset] || styles.TABLE_STYLE_PRESETS.explain;
			const resolvedTable = styles.resolveTableStylePrompt(cfg);
			setMenuValue(tableStyleSel, tblPreset.id);
			const isTblCustom = tblPreset.id === "custom";
			tableCustomPromptIn.value = isTblCustom
				? (cfg.tableCustomPrompt || tblPreset.instructions)
				: resolvedTable.prompt;
			tableCustomPromptIn.readOnly = !isTblCustom;
			tableStyleSummary.textContent = isTblCustom
				? "Edit the full table prompt instructions above. Changing table style never invalidates cached formulas."
				: `${tblPreset.summary} (Stored separately so switching table style keeps cached formulas intact.)`;

			const imgPreset = styles.IMAGE_STYLE_PRESETS[cfg.imageStylePreset] || styles.IMAGE_STYLE_PRESETS.explain;
			const resolvedImage = styles.resolveImageStylePrompt(cfg);
			setMenuValue(imageStyleSel, imgPreset.id);
			const isImgCustom = imgPreset.id === "custom";
			imageCustomPromptIn.value = isImgCustom
				? (cfg.imageCustomPrompt || imgPreset.instructions)
				: resolvedImage.prompt;
			imageCustomPromptIn.readOnly = !isImgCustom;
			imageStyleSummary.textContent = isImgCustom
				? "Edit the full figure prompt instructions above. Stored separately from formulas and tables."
				: `${imgPreset.summary} (Decorative publisher logos/icons are skipped automatically.)`;
			imageStyleWrap.style.display = cfg.includeImages ? "" : "none";

			extraIn.value = cfg.extraInstructions || "";
		}

		function speakPreview(text) {
			const clean = String(text || "").trim();
			if (!clean) return;
			try {
				const synth = window.speechSynthesis;
				if (!synth || typeof SpeechSynthesisUtterance === "undefined") return;
				synth.cancel();
				const utt = new SpeechSynthesisUtterance(clean);
				const voices = synth.getVoices ? synth.getVoices() : [];
				const enVoice = voices.find((v) => /^en[-_]/i.test(v.lang) && v.default)
					|| voices.find((v) => /^en[-_]/i.test(v.lang));
				if (enVoice) utt.voice = enVoice;
				synth.speak(utt);
			} catch {}
		}

		let pronEntries = [];

		function saveCustomPronunciations() {
			const clean = pronEntries
				.map((e) => ({
					from: String(e.from || "").trim(),
					to: String(e.to || "").trim(),
					caseSensitive: !!e.caseSensitive,
				}))
				.filter((e) => e.from && e.to);
			setPref("customPronunciationsJson", JSON.stringify(clean));
		}

		function renderPronunciationList() {
			pronListEl.replaceChildren();
			if (!pronEntries.length) {
				const empty = document.createElementNS("http://www.w3.org/1999/xhtml", "div");
				empty.className = "tfm-hint";
				empty.style.margin = "2px 0 4px";
				empty.textContent = "No custom overrides yet. Click “+ Add pronunciation” to override any name or symbol.";
				pronListEl.append(empty);
				return;
			}
			const XHTML = "http://www.w3.org/1999/xhtml";
			pronEntries.forEach((entry, idx) => {
				const row = document.createElementNS(XHTML, "div");
				row.className = "tfm-pron-row";

				const fromIn = document.createElementNS(XHTML, "input");
				fromIn.type = "text";
				fromIn.placeholder = "Word or symbol (e.g. Kähler, ℏ)";
				fromIn.value = entry.from || "";
				fromIn.addEventListener("change", () => {
					pronEntries[idx].from = fromIn.value.trim();
					saveCustomPronunciations();
				});

				const arrow = document.createElementNS(XHTML, "span");
				arrow.className = "tfm-pron-arrow";
				arrow.textContent = "→";

				const toIn = document.createElementNS(XHTML, "input");
				toIn.type = "text";
				toIn.placeholder = "Spoken as (e.g. Kayler, H-bar)";
				toIn.value = entry.to || "";
				toIn.addEventListener("change", () => {
					pronEntries[idx].to = toIn.value.trim();
					saveCustomPronunciations();
				});

				const caseLabel = document.createElementNS(XHTML, "label");
				caseLabel.className = "tfm-pron-case";
				caseLabel.title = "Match exact uppercase/lowercase";
				const caseCb = document.createElementNS(XHTML, "input");
				caseCb.type = "checkbox";
				caseCb.checked = !!entry.caseSensitive;
				caseCb.addEventListener("change", () => {
					pronEntries[idx].caseSensitive = caseCb.checked;
					saveCustomPronunciations();
				});
				caseLabel.append(caseCb, "Aa");

				const testRowBtn = document.createElementNS(XHTML, "button");
				testRowBtn.type = "button";
				testRowBtn.className = "tfm-small-btn";
				testRowBtn.textContent = "▶";
				testRowBtn.title = "Hear spoken pronunciation";
				testRowBtn.addEventListener("click", () => speakPreview(toIn.value || fromIn.value));

				const delBtn = document.createElementNS(XHTML, "button");
				delBtn.type = "button";
				delBtn.className = "tfm-small-btn";
				delBtn.textContent = "×";
				delBtn.title = "Remove pronunciation rule";
				delBtn.addEventListener("click", () => {
					pronEntries.splice(idx, 1);
					saveCustomPronunciations();
					renderPronunciationList();
				});

				row.append(fromIn, arrow, toIn, caseLabel, testRowBtn, delBtn);
				pronListEl.append(row);
			});
		}

		function syncSlowdownUI(cfg) {
			slowdownDisplayCb.checked = !!cfg.slowdownDisplay;
			slowdownInlineHeavyCb.checked = !!cfg.slowdownInlineHeavy;
			slowdownTablesCb.checked = !!cfg.slowdownTables;
			slowdownFiguresCb.checked = !!cfg.slowdownFigures;
			slowdownFiguresRow.style.display = cfg.includeImages ? "" : "none";

			const mode = cfg.slowdownMode || "relative";
			setMenuValue(slowdownModeSel, mode);
			slowdownFactorIn.value = String(cfg.slowdownFactor);
			slowdownCapIn.value = String(cfg.slowdownMaxSpeed);

			const showFactor = mode === "relative" || mode === "both";
			const showCap = mode === "capped" || mode === "both";
			slowdownFactorLabel.style.display = showFactor ? "" : "none";
			slowdownFactorIn.style.display = showFactor ? "" : "none";
			slowdownCapLabel.style.display = showCap ? "" : "none";
			slowdownCapIn.style.display = showCap ? "" : "none";

			const anyChecked = !!(
				cfg.slowdownDisplay
				|| cfg.slowdownInlineHeavy
				|| cfg.slowdownTables
				|| (cfg.includeImages && cfg.slowdownFigures)
			);
			slowdownSpeedWrap.style.opacity = anyChecked ? "1" : "0.55";
			if (!anyChecked) {
				slowdownHintEl.textContent = "Check one or more items above to enable playback slowdown.";
			} else {
				const at2 = api.formulas.computeEffectivePlaybackSpeed(2.0, "display", cfg);
				const at15 = api.formulas.computeEffectivePlaybackSpeed(1.5, "display", cfg);
				slowdownHintEl.textContent = `Example: 2.0× → ${at2.toFixed(2)}× · 1.5× → ${at15.toFixed(2)}× (never speeds up above your base reading speed).`;
			}

			pauseBlocksCb.checked = !!cfg.pauseAroundBlocks;
			pauseMsIn.value = String(cfg.pauseAroundBlocksMs);
			pauseMsRow.style.display = cfg.pauseAroundBlocks ? "" : "none";
		}

		function loadAll() {
			const cfg = getConfig();
			syncProviderUI(cfg);
			syncStyleUI(cfg);
			syncSlowdownUI(cfg);
			enabledCb.checked = cfg.enabled;
			displayCb.checked = cfg.includeDisplay;
			inlineCb.checked = cfg.includeInline;
			tablesCb.checked = cfg.includeTables;
			imagesCb.checked = cfg.includeImages;
			localLexiconCb.checked = cfg.useLocalLexicon;
			paperNotationCb.checked = cfg.paperNotationEnabled;
			paperNotationLlmCb.checked = cfg.paperNotationUseLlm;
			paperNotationLlmRow.style.display = cfg.paperNotationEnabled ? "" : "none";
			autoJitCb.checked = cfg.autoJit;
			batchSizeIn.value = String(cfg.batchSize);
			concurrencyIn.value = String(cfg.concurrency);
			prefetchIn.value = String(cfg.prefetchPages);
			scaleIn.value = String(cfg.cropScale);
			pronEntries = (cfg.customPronunciations || []).map((e) => ({ ...e }));
			renderPronunciationList();
		}

		loadAll();

		// One-shot discovery import from LLM for Zotero (keeps TTS for Math independent)
		importCopyBtn.addEventListener("click", () => {
			const chosen = providers.pickLlmForZoteroConfig((k) => Zotero.Prefs.get(k, true), importSel.value);
			if (!chosen) return;
			applyProviderSettings(chosen);
			loadAll();
			testStatus.className = "tfm-status ok";
			testStatus.textContent = `Imported ${chosen.label}. You can now pick any faster/cheaper model independently.`;
		});

		// Provider listeners (XUL <menulist> fires "command" on selection)
		presetSel.addEventListener("command", () => {
			const preset = providers.getPresetById(presetSel.value);
			applyProviderSettings({
				preset: preset.id,
				protocol: preset.defaultProtocol,
				apiBase: preset.defaultApiBase,
				model: preset.defaultModel,
			});
			loadAll();
		});
		protocolSel.addEventListener("command", () => {
			setPref("protocol", protocolSel.value);
			setPref("settingsInitialized", true);
			loadAll();
		});
		apiBaseIn.addEventListener("change", () => { setPref("apiBase", apiBaseIn.value.trim()); setPref("settingsInitialized", true); });
		apiKeyIn.addEventListener("change", () => { setPref("apiKey", apiKeyIn.value.trim()); setPref("settingsInitialized", true); });
		cliPathIn.addEventListener("change", () => { setPref("cliPath", cliPathIn.value.trim()); setPref("settingsInitialized", true); });
		modelIn.addEventListener("change", () => { setPref("model", modelIn.value.trim()); setPref("settingsInitialized", true); syncProviderUI(getConfig()); });

		apiKeyToggle.addEventListener("click", () => {
			const hidden = apiKeyIn.type === "password";
			apiKeyIn.type = hidden ? "text" : "password";
			apiKeyToggle.textContent = hidden ? "Hide" : "Show";
		});

		fetchBtn.addEventListener("click", async () => {
			const cfg = getConfig();
			fetchBtn.disabled = true;
			testStatus.className = "tfm-status";
			testStatus.textContent = "Fetching models…";
			try {
				const list = await fetchAvailableModels(cfg);
				if (!list.length) {
					testStatus.className = "tfm-status err";
					testStatus.textContent = "No models returned.";
					return;
				}
				syncProviderUI(getConfig());
				testStatus.className = "tfm-status ok";
				testStatus.textContent = `Loaded ${list.length} models into Quick pick below.`;
			} catch (e) {
				testStatus.className = "tfm-status err";
				testStatus.textContent = String(e?.message || e);
			} finally {
				fetchBtn.disabled = false;
			}
		});

		modelsPicker.addEventListener("command", () => {
			if (modelsPicker.value === "__pick__") return;
			modelIn.value = modelsPicker.value;
			setPref("model", modelsPicker.value);
			setPref("settingsInitialized", true);
		});

		testBtn.addEventListener("click", async () => {
			const cfg = getConfig();
			testBtn.disabled = true;
			testStatus.className = "tfm-status";
			testStatus.textContent = "Testing connection…";
			try {
				const res = await testConnection();
				const tok = res.usage ? ` · ${cache.formatUsageSummary(res.usage)}` : "";
				testStatus.className = "tfm-status ok";
				testStatus.textContent = `Connected (${cfg.providerLabel || cfg.model || cfg.protocol}): ${res.text.trim().slice(0, 50)}${tok}`;
			} catch (e) {
				testStatus.className = "tfm-status err";
				testStatus.textContent = String(e?.message || e);
			} finally {
				testBtn.disabled = false;
			}
		});

		// Style listeners
		styleSel.addEventListener("command", () => {
			setPref("stylePreset", styleSel.value);
			syncStyleUI(getConfig());
		});
		customPromptIn.addEventListener("change", () => {
			if (styleSel.value === "custom") {
				setPref("customPrompt", customPromptIn.value);
			}
		});
		tableStyleSel.addEventListener("command", () => {
			setPref("tableStylePreset", tableStyleSel.value);
			syncStyleUI(getConfig());
		});
		tableCustomPromptIn.addEventListener("change", () => {
			if (tableStyleSel.value === "custom") {
				setPref("tableCustomPrompt", tableCustomPromptIn.value);
			}
		});
		imageStyleSel.addEventListener("command", () => {
			setPref("imageStylePreset", imageStyleSel.value);
			syncStyleUI(getConfig());
		});
		imageCustomPromptIn.addEventListener("change", () => {
			if (imageStyleSel.value === "custom") {
				setPref("imageCustomPrompt", imageCustomPromptIn.value);
			}
		});
		extraIn.addEventListener("change", () => setPref("extraInstructions", extraIn.value.trim()));
		styleResetBtn.addEventListener("click", () => {
			setPref("stylePreset", "natural");
			setPref("customPrompt", styles.STYLE_PRESETS.custom.instructions);
			setPref("tableStylePreset", "explain");
			setPref("tableCustomPrompt", styles.TABLE_STYLE_PRESETS.custom.instructions);
			setPref("imageStylePreset", "explain");
			setPref("imageCustomPrompt", styles.IMAGE_STYLE_PRESETS.custom.instructions);
			setPref("extraInstructions", "");
			syncStyleUI(getConfig());
		});

		// Detection & batching listeners
		enabledCb.addEventListener("change", () => setPref("enabled", enabledCb.checked));
		displayCb.addEventListener("change", () => setPref("includeDisplay", displayCb.checked));
		inlineCb.addEventListener("change", () => setPref("includeInline", inlineCb.checked));
		tablesCb.addEventListener("change", () => setPref("includeTables", tablesCb.checked));
		imagesCb.addEventListener("change", () => {
			setPref("includeImages", imagesCb.checked);
			const nextCfg = getConfig();
			syncStyleUI(nextCfg);
			syncSlowdownUI(nextCfg);
		});
		localLexiconCb.addEventListener("change", () => setPref("useLocalLexicon", localLexiconCb.checked));
		paperNotationCb.addEventListener("change", () => {
			setPref("paperNotationEnabled", paperNotationCb.checked);
			paperNotationLlmRow.style.display = paperNotationCb.checked ? "" : "none";
		});
		paperNotationLlmCb.addEventListener("change", () => setPref("paperNotationUseLlm", paperNotationLlmCb.checked));
		autoJitCb.addEventListener("change", () => setPref("autoJit", autoJitCb.checked));
		batchSizeIn.addEventListener("change", () => {
			const v = Math.max(4, Math.min(48, parseInt(batchSizeIn.value, 10) || 28));
			batchSizeIn.value = String(v);
			setPref("batchSize", v);
		});
		concurrencyIn.addEventListener("change", () => {
			const v = Math.max(1, Math.min(6, parseInt(concurrencyIn.value, 10) || 3));
			concurrencyIn.value = String(v);
			setPref("concurrency", v);
		});
		prefetchIn.addEventListener("change", () => {
			const v = Math.max(0, Math.min(5, parseInt(prefetchIn.value, 10) || 2));
			prefetchIn.value = String(v);
			setPref("prefetchPages", v);
		});
		scaleIn.addEventListener("change", () => {
			const v = Math.max(1.25, Math.min(3.5, parseFloat(scaleIn.value) || 1.65));
			scaleIn.value = String(v);
			setPref("cropScale", v);
		});

		// Playback slowdown listeners
		slowdownDisplayCb.addEventListener("change", () => {
			setPref("slowdownDisplay", slowdownDisplayCb.checked);
			syncSlowdownUI(getConfig());
		});
		slowdownInlineHeavyCb.addEventListener("change", () => {
			setPref("slowdownInlineHeavy", slowdownInlineHeavyCb.checked);
			syncSlowdownUI(getConfig());
		});
		slowdownTablesCb.addEventListener("change", () => {
			setPref("slowdownTables", slowdownTablesCb.checked);
			syncSlowdownUI(getConfig());
		});
		slowdownFiguresCb.addEventListener("change", () => {
			setPref("slowdownFigures", slowdownFiguresCb.checked);
			syncSlowdownUI(getConfig());
		});
		slowdownModeSel.addEventListener("command", () => {
			setPref("slowdownMode", slowdownModeSel.value);
			syncSlowdownUI(getConfig());
		});
		slowdownFactorIn.addEventListener("change", () => {
			const v = Math.round(Math.max(0.4, Math.min(1.0, parseFloat(slowdownFactorIn.value) || 0.75)) * 100) / 100;
			slowdownFactorIn.value = String(v);
			setPref("slowdownFactor", v);
			syncSlowdownUI(getConfig());
		});
		slowdownCapIn.addEventListener("change", () => {
			const v = Math.round(Math.max(0.5, Math.min(3.0, parseFloat(slowdownCapIn.value) || 1.25)) * 100) / 100;
			slowdownCapIn.value = String(v);
			setPref("slowdownMaxSpeed", v);
			syncSlowdownUI(getConfig());
		});
		pauseBlocksCb.addEventListener("change", () => {
			setPref("pauseAroundBlocks", pauseBlocksCb.checked);
			syncSlowdownUI(getConfig());
		});
		pauseMsIn.addEventListener("change", () => {
			const v = Math.max(100, Math.min(1200, parseInt(pauseMsIn.value, 10) || 350));
			pauseMsIn.value = String(v);
			setPref("pauseAroundBlocksMs", v);
		});

		// Custom pronunciation dictionary listeners
		pronAddBtn.addEventListener("click", () => {
			pronEntries.push({ from: "", to: "", caseSensitive: false });
			renderPronunciationList();
			const inputs = pronListEl.querySelectorAll(".tfm-pron-row input[type='text']");
			if (inputs.length >= 2) inputs[inputs.length - 2].focus();
		});
		const runPronTest = () => {
			const cfg = getConfig();
			const sample = (pronTestIn.value || "Every bi-Lipschitz map on a Lie group").trim();
			const useBuiltins = api.formulas.shouldUseEnglishLexicon(cfg);
			const customRules = cfg.customPronunciationRules || [];
			const fixes = api.formulas.findProsePronunciationFixes(sample, customRules, useBuiltins);
			let transformed = sample;
			if (fixes.length) {
				let out = "";
				let cur = 0;
				for (const f of fixes) {
					out += sample.slice(cur, f.start) + f.spokenText;
					cur = f.end;
				}
				transformed = out + sample.slice(cur);
			}
			pronTestOut.textContent = transformed === sample
				? `Spoken: “${transformed}” (no rules matched)`
				: `Spoken: “${transformed}”`;
			speakPreview(transformed);
		};
		pronTestBtn.addEventListener("click", runPronTest);
		pronTestIn.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter") {
				ev.preventDefault();
				runPronTest();
			}
		});

		// Cache & lifetime token usage stats
		async function refreshCacheStats() {
			try {
				const st = await getCacheStats();
				cacheStatsEl.textContent = `${st.count} cached document${st.count === 1 ? "" : "s"} · ${st.totalFormulas || 0} cached formulas (${formatBytes(st.totalBytes)}) in ${st.dir}`;
				tokenStatsEl.textContent = st.usage?.calls
					? `Recorded token usage (all cached PDFs): ${cache.formatUsageSummary(st.usage, st.totalFormulas)}`
					: "Recorded token usage: 0 tokens so far.";
			} catch (e) {
				cacheStatsEl.textContent = "Unable to read cache stats.";
			}
		}
		refreshCacheStats();
		cacheClearBtn.addEventListener("click", async () => {
			cacheClearBtn.disabled = true;
			try {
				await clearAllCache();
				await refreshCacheStats();
			} finally {
				cacheClearBtn.disabled = false;
			}
		});
	}

	const start = () => {
		if (!document.getElementById("tfm-preset")) return false;
		try {
			init();
		} catch (e) {
			Zotero.debug("TTS for Math: prefs pane failed - " + ((e && e.stack) || e));
		}
		return true;
	};

	if (!start()) {
		const obs = new MutationObserver(() => {
			if (start()) obs.disconnect();
		});
		obs.observe(document, { childList: true, subtree: true });
		window.addEventListener("unload", () => obs.disconnect(), { once: true });
	}
}
