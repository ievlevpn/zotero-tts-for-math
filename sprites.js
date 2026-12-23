/* Batched formula-crop contact sheet builder & perceptual deduplication.
 *
 * Token-efficient design:
 *  - Renders each needed PDF page once via pdf.js at crisp 1.75x scale (configurable)
 *    with full Xray compartment safety (`cloneInto` for viewport & render params).
 *  - Crops ONLY detected formula bounding boxes with typography-aware padding.
 *  - Deduplicates visually identical recurring inline formulas (both within a run
 *    and against previously cached formulas via persisted 64-bit `visualHash`).
 *  - Uses 2D shelf-packing: short inline crops sit side-by-side in 2–4 columns
 *    per row while wide display equations take full-width rows, cutting blank
 *    white space and vision tokens by ~2–3x.
 */

// Tile-aligned contact sheet defaults:
//   - 1024x1024 fits cleanly inside 2x2 OpenAI 512px tiles (4 tiles vs 9 tiles
//     for 1040x1200 — >2x fewer vision tokens with identical crispness!).
//   - 1.65x crop scale (~120 DPI) keeps tiny subscripts/diacritics sharp while
//     packing ~45% more formulas into each 1024x1024 sheet.
const DEFAULT_CROP_SCALE = 1.65;
const DEFAULT_BATCH_SIZE = 28;
const DEFAULT_MAX_SHEET_WIDTH = 1024;
const DEFAULT_MAX_SHEET_HEIGHT = 1024;
const BADGE_W = 42;
const BADGE_H = 18;
const BADGE_GAP = 5;
const CELL_PAD_X = 8;
const CELL_PAD_Y = 5;
const MIN_ROW_HEIGHT = 24;
const MAX_PNG_BYTES = 260 * 1024;
const MAX_DEDUP_RAW_LEN = 40;
const MAX_VISUAL_HAMMING = 3;

function paddingPtsFor(kind) {
	if (kind === "table") return { left: 8, right: 8, top: 6, bottom: 8 };
	if (kind === "image") return { left: 6, right: 6, top: 6, bottom: 6 };
	return kind === "display"
		? { left: 10, right: 10, top: 8, bottom: 11 }
		: { left: 5, right: 5, top: 4, bottom: 5 };
}

function computeCropBoxPx(pdfRect, kind, viewport, canvasWidth, canvasHeight, cloneFn) {
	const pad = paddingPtsFor(kind);
	const rawRect = [
		Math.min(pdfRect[0], pdfRect[2]) - pad.left,
		Math.min(pdfRect[1], pdfRect[3]) - pad.bottom,
		Math.max(pdfRect[0], pdfRect[2]) + pad.right,
		Math.max(pdfRect[1], pdfRect[3]) + pad.top,
	];

	let vr;
	if (typeof viewport.convertToViewportRectangle === "function") {
		const arg = cloneFn ? cloneFn(rawRect) : rawRect;
		vr = viewport.convertToViewportRectangle(arg);
	} else {
		const scale = viewport.scale || 1;
		const h = viewport.height || canvasHeight;
		vr = [rawRect[0] * scale, h - rawRect[3] * scale, rawRect[2] * scale, h - rawRect[1] * scale];
	}

	const left = Math.max(0, Math.floor(Math.min(vr[0], vr[2])));
	const top = Math.max(0, Math.floor(Math.min(vr[1], vr[3])));
	const right = Math.min(canvasWidth, Math.ceil(Math.max(vr[0], vr[2])));
	const bottom = Math.min(canvasHeight, Math.ceil(Math.max(vr[1], vr[3])));
	const width = Math.max(1, right - left);
	const height = Math.max(1, bottom - top);
	return { x: left, y: top, width, height };
}

// 2D shelf-packing layout planner:
//   - Wide display equations occupy a full-width row.
//   - Compact inline formulas pack side-by-side on the same shelf until the
//     remaining horizontal width runs out, slashing wasted white space.
//   - Badge numbers can continue across multiple sheets in one multi-image call
//     via `startIndex` (e.g., F1..F24 on sheet 1, F25..F48 on sheet 2).
function planContactSheetBatches(crops, options = {}) {
	const maxItems = Math.max(1, Math.min(48, Number(options.batchSize) || DEFAULT_BATCH_SIZE));
	const maxSheetWidth = Math.max(420, Number(options.maxSheetWidth) || DEFAULT_MAX_SHEET_WIDTH);
	const maxSheetHeight = Math.max(300, Number(options.maxSheetHeight) || DEFAULT_MAX_SHEET_HEIGHT);
	const contentMaxW = maxSheetWidth - BADGE_W - BADGE_GAP - CELL_PAD_X * 2;
	const contentMaxH = maxSheetHeight - CELL_PAD_Y * 2;
	const globalNumbering = !!options.globalNumbering;

	const batches = [];
	let cur = null;
	let shelf = null; // { y, x, height, items }
	let globalCounter = Number(options.startIndex) || 0;

	const closeShelf = () => {
		if (!cur || !shelf) return;
		cur.height = shelf.y + shelf.height;
		cur.width = Math.max(cur.width, shelf.x);
		shelf = null;
	};

	const startBatch = () => {
		closeShelf();
		cur = { items: [], shelves: [], width: BADGE_W + CELL_PAD_X * 2, height: CELL_PAD_Y };
		batches.push(cur);
	};

	const openShelf = (initialHeight) => {
		const y = cur.height;
		shelf = { y, x: CELL_PAD_X, height: Math.max(MIN_ROW_HEIGHT, initialHeight), items: [] };
		cur.shelves.push(shelf);
	};

	for (const crop of crops) {
		const scaleW = crop.width > contentMaxW ? contentMaxW / crop.width : 1;
		const scaleH = crop.height > contentMaxH ? contentMaxH / crop.height : 1;
		const scale = Math.min(1, scaleW, scaleH);
		const drawW = Math.max(1, Math.round(crop.width * scale));
		const drawH = Math.max(1, Math.round(crop.height * scale));
		const cellW = BADGE_W + BADGE_GAP + drawW + CELL_PAD_X;
		const cellH = Math.max(MIN_ROW_HEIGHT, drawH + CELL_PAD_Y * 2);
		const isDisplay = crop.formula?.kind === "display" || crop.formula?.kind === "table" || crop.formula?.kind === "image" || cellW > maxSheetWidth * 0.58;

		if (!cur || cur.items.length >= maxItems) {
			startBatch();
		}

		// Try placing an inline crop onto the current shelf if it fits horizontally
		// AND doesn't blow the sheet's max height.
		const canShareShelf = !isDisplay && shelf && !shelf.fullWidth
			&& (shelf.x + cellW <= maxSheetWidth - CELL_PAD_X)
			&& (shelf.y + Math.max(shelf.height, cellH) <= maxSheetHeight);

		if (!canShareShelf) {
			closeShelf();
			if (cur.items.length > 0 && cur.height + cellH > maxSheetHeight) {
				startBatch();
			}
			openShelf(cellH);
			if (isDisplay) shelf.fullWidth = true;
		} else {
			shelf.height = Math.max(shelf.height, cellH);
		}

		const badgeNum = globalNumbering ? (++globalCounter) : (cur.items.length + 1);
		const badge = `F${badgeNum}`;
		const placed = {
			...crop,
			badge,
			x: shelf.x,
			y: shelf.y,
			cellW,
			drawW,
			drawH,
			shelf,
		};
		shelf.items.push(placed);
		shelf.x += cellW + 6;
		cur.items.push(placed);
		cur.width = Math.min(maxSheetWidth, Math.max(cur.width, shelf.x + CELL_PAD_X));
	}

	closeShelf();

	// Finalize rowH on each item from its shelf height
	for (const b of batches) {
		b.height = Math.max(MIN_ROW_HEIGHT + CELL_PAD_Y * 2, b.height + CELL_PAD_Y);
		for (const it of b.items) {
			it.rowH = it.shelf.height;
			delete it.shelf;
		}
		delete b.shelves;
	}

	return batches;
}

const NIBBLE_POPCOUNT = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

function parseVisualHash(hash) {
	if (typeof hash !== "string") return null;
	const colon = hash.indexOf(":");
	if (colon <= 0) return null;
	const aspect = parseInt(hash.slice(0, colon), 10);
	const bits = hash.slice(colon + 1);
	if (!Number.isFinite(aspect) || !bits) return null;
	return { aspect, bits };
}

function visualHashesMatch(a, b, maxHamming = MAX_VISUAL_HAMMING) {
	if (a === b) return true;
	const pa = typeof a === "string" ? parseVisualHash(a) : a;
	const pb = typeof b === "string" ? parseVisualHash(b) : b;
	if (!pa || !pb || pa.bits.length !== pb.bits.length) return false;
	if (Math.abs(pa.aspect - pb.aspect) > 1) return false;
	let dist = 0;
	for (let i = 0; i < pa.bits.length; i++) {
		const va = parseInt(pa.bits[i], 16);
		const vb = parseInt(pb.bits[i], 16);
		if (Number.isNaN(va) || Number.isNaN(vb)) return false;
		dist += NIBBLE_POPCOUNT[va ^ vb];
		if (dist > maxHamming) return false;
	}
	return true;
}

// Deduplicate visually identical short inline formulas:
//  1) First check `cachedByVisual` (Map: `${raw}\0${visualHash}` -> spokenText)
//     for instant 0-token cross-page reuse (exact or ≤3-bit perceptual match
//     on the same raw text, handling ±1px sub-pixel page jitter!).
//  2) Then deduplicate identical occurrences within the current batch run.
function dedupeVisualCrops(crops, cachedByVisual = null) {
	const unique = [];
	const groups = new Map(); // canonical formula.key -> Formula[]
	const seenByRaw = new Map(); // raw -> Array<{ parsedHash, canonicalKey }>
	const reusedFromCache = []; // { formula, spokenText, visualHash }

	// Pre-index cachedByVisual by raw text for O(1) tolerant lookup
	const cacheByRaw = new Map();
	if (cachedByVisual && cachedByVisual.size) {
		for (const [key, spokenText] of cachedByVisual.entries()) {
			const sep = key.indexOf("\u0000");
			if (sep <= 0) continue;
			const raw = key.slice(0, sep);
			const parsedHash = parseVisualHash(key.slice(sep + 1));
			if (!parsedHash) continue;
			let list = cacheByRaw.get(raw);
			if (!list) {
				list = [];
				cacheByRaw.set(raw, list);
			}
			list.push({ parsedHash, spokenText });
		}
	}

	for (const crop of crops) {
		const f = crop.formula;
		const raw = (f.rawText || "").trim();
		const parsedHash = f.kind === "inline" && raw.length > 0 && raw.length <= MAX_DEDUP_RAW_LEN
			? parseVisualHash(crop.visualHash)
			: null;

		if (parsedHash) {
			const exactKey = `${raw}\u0000${crop.visualHash}`;
			if (cachedByVisual && cachedByVisual.has(exactKey)) {
				reusedFromCache.push({
					formula: f,
					spokenText: cachedByVisual.get(exactKey),
					visualHash: crop.visualHash,
				});
				continue;
			}
			const cachedCandidates = cacheByRaw.get(raw);
			if (cachedCandidates) {
				const hit = cachedCandidates.find((c) => visualHashesMatch(parsedHash, c.parsedHash));
				if (hit) {
					reusedFromCache.push({
						formula: f,
						spokenText: hit.spokenText,
						visualHash: crop.visualHash,
					});
					continue;
				}
			}
			const seenCandidates = seenByRaw.get(raw);
			if (seenCandidates) {
				const hit = seenCandidates.find((s) => visualHashesMatch(parsedHash, s.parsedHash));
				if (hit) {
					groups.get(hit.canonicalKey).push({ formula: f, visualHash: crop.visualHash });
					continue;
				}
				seenCandidates.push({ parsedHash, canonicalKey: f.key });
			} else {
				seenByRaw.set(raw, [{ parsedHash, canonicalKey: f.key }]);
			}
		}

		groups.set(f.key, [{ formula: f, visualHash: crop.visualHash }]);
		unique.push(crop);
	}

	return { unique, groups, reusedFromCache };
}

// Find tight non-white content bounds in an RGBA pixel buffer, preserving `pad` px margin.
// Returns `{ x, y, width, height, trimmed }` so huge blank margins (e.g. display equations
// with far-right equation numbers) don't waste vision tokens on white space.
function computeTrimBoundsFromPixels(rgba, width, height, pad = 4, whiteThreshold = 245) {
	let minX = width;
	let minY = height;
	let maxX = -1;
	let maxY = -1;

	for (let y = 0; y < height; y++) {
		const rowOff = y * width * 4;
		for (let x = 0; x < width; x++) {
			const i = rowOff + x * 4;
			const a = rgba[i + 3];
			if (a > 16 && (rgba[i] < whiteThreshold || rgba[i + 1] < whiteThreshold || rgba[i + 2] < whiteThreshold)) {
				if (x < minX) minX = x;
				if (x > maxX) maxX = x;
				if (y < minY) minY = y;
				if (y > maxY) maxY = y;
			}
		}
	}

	if (maxX < minX || maxY < minY) {
		return { x: 0, y: 0, width, height, trimmed: false };
	}

	const left = Math.max(0, minX - pad);
	const top = Math.max(0, minY - pad);
	const right = Math.min(width, maxX + 1 + pad);
	const bottom = Math.min(height, maxY + 1 + pad);
	const trimW = right - left;
	const trimH = bottom - top;
	const savedW = width - trimW;
	const savedH = height - trimH;

	if (trimW < 8 || trimH < 8 || (savedW < 12 && savedH < 8)) {
		return { x: 0, y: 0, width, height, trimmed: false };
	}
	return { x: left, y: top, width: trimW, height: trimH, trimmed: true };
}

function trimCanvasWhitespace(doc, sourceCanvas, pad = 4) {
	try {
		const w = sourceCanvas.width;
		const h = sourceCanvas.height;
		if (w < 24 || h < 16) return sourceCanvas;
		const ctx = sourceCanvas.getContext("2d", { willReadFrequently: true });
		if (!ctx) return sourceCanvas;
		const rgba = ctx.getImageData(0, 0, w, h).data;
		const bounds = computeTrimBoundsFromPixels(rgba, w, h, pad);
		if (!bounds.trimmed) return sourceCanvas;

		const tight = doc.createElement("canvas");
		tight.width = bounds.width;
		tight.height = bounds.height;
		const tctx = tight.getContext("2d");
		if (!tctx) return sourceCanvas;
		tctx.fillStyle = "#ffffff";
		tctx.fillRect(0, 0, bounds.width, bounds.height);
		tctx.drawImage(sourceCanvas, bounds.x, bounds.y, bounds.width, bounds.height, 0, 0, bounds.width, bounds.height);
		sourceCanvas.width = 0;
		sourceCanvas.height = 0;
		return tight;
	} catch {
		return sourceCanvas;
	}
}

// Compute a 64-bit average-hash + aspect bucket for a cropped canvas.
function computeCanvasFingerprint(doc, sourceCanvas) {
	try {
		const w = 8, h = 8;
		const small = doc.createElement("canvas");
		small.width = w;
		small.height = h;
		const ctx = small.getContext("2d", { willReadFrequently: true });
		if (!ctx) return null;
		ctx.fillStyle = "#ffffff";
		ctx.fillRect(0, 0, w, h);
		ctx.drawImage(sourceCanvas, 0, 0, w, h);
		const data = ctx.getImageData(0, 0, w, h).data;
		const grays = new Float32Array(w * h);
		let sum = 0;
		for (let i = 0; i < w * h; i++) {
			const g = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
			grays[i] = g;
			sum += g;
		}
		const mean = sum / (w * h);
		let bits = "";
		for (let i = 0; i < w * h; i += 4) {
			let nibble = 0;
			for (let b = 0; b < 4; b++) {
				if (grays[i + b] < mean - 6) nibble |= (1 << (3 - b));
			}
			bits += nibble.toString(16);
		}
		const aspect = Math.round((sourceCanvas.width / Math.max(1, sourceCanvas.height)) * 4);
		small.width = 0;
		small.height = 0;
		return `${aspect}:${bits}`;
	} catch {
		return null;
	}
}

const MAX_PAGE_CANVAS_PIXELS = 16_000_000;

function computeEffectivePageScale(viewportWidth, viewportHeight, requestedScale, maxPixels = MAX_PAGE_CANVAS_PIXELS) {
	const w = Math.max(1, Math.ceil(Number(viewportWidth) || 0));
	const h = Math.max(1, Math.ceil(Number(viewportHeight) || 0));
	const pixels = w * h;
	if (!Number.isFinite(pixels) || pixels <= maxPixels) return requestedScale;
	// Conservative factor (0.995) keeps ceil(w) * ceil(h) strictly <= maxPixels
	return Math.max(0.1, requestedScale * Math.sqrt(maxPixels / pixels) * 0.995);
}

// Render a single PDF page via pdf.js onto an offscreen canvas in the reader's
// own document (avoiding cross-compartment canvas/viewport Xray errors) and
// crop every formula on that page.
async function renderAndCropPageFormulas(pdfDocument, pageIndex, pageFormulas, doc, options = {}) {
	if (!pageFormulas.length) return [];
	const waive = options.waiveXrays || ((v) => v);
	const cloneInto = options.cloneInto || null;
	const targetWin = options.targetWindow || doc.defaultView || null;
	const requestedScale = Number(options.cropScale) || DEFAULT_CROP_SCALE;
	const maxPagePixels = Number(options.maxPagePixels) || MAX_PAGE_CANVAS_PIXELS;

	const cloneForWin = (val) => {
		if (!cloneInto || !targetWin) return val;
		try {
			return cloneInto(val, targetWin, { cloneFunctions: false, wrapReflectors: true });
		} catch {
			return val;
		}
	};

	const pdfDoc = waive(pdfDocument);
	const page = waive(await pdfDoc.getPage(pageIndex + 1));
	let viewport = waive(page.getViewport(cloneForWin({ scale: requestedScale })));
	const effectiveScale = computeEffectivePageScale(viewport.width, viewport.height, requestedScale, maxPagePixels);
	if (effectiveScale < requestedScale) {
		viewport = waive(page.getViewport(cloneForWin({ scale: effectiveScale })));
	}

	// Prefer creating the canvas inside targetWin.document so pdf.js renders
	// into a same-compartment 2D context.
	const canvasDoc = targetWin?.document || doc;
	const pageCanvas = canvasDoc.createElement("canvas");
	pageCanvas.width = Math.max(1, Math.ceil(viewport.width));
	pageCanvas.height = Math.max(1, Math.ceil(viewport.height));

	const crops = [];
	try {
		const ctx = pageCanvas.getContext("2d");
		if (!ctx) throw new Error("Failed to acquire 2D canvas context for PDF rendering");
		ctx.fillStyle = "#ffffff";
		ctx.fillRect(0, 0, pageCanvas.width, pageCanvas.height);

		const renderParams = cloneForWin({ canvasContext: waive(ctx), viewport });
		const renderTask = page.render(renderParams);
		await (renderTask?.promise || renderTask);

		for (const formula of pageFormulas) {
			const pr = formula.cropRect || formula.pageRects[0];
			if (!pr) continue;
			const pdfRect = pr.length >= 5 ? pr.slice(1, 5) : pr;
			const box = computeCropBoxPx(pdfRect, formula.kind, viewport, pageCanvas.width, pageCanvas.height, cloneForWin);

			const cropCanvas = canvasDoc.createElement("canvas");
			cropCanvas.width = box.width;
			cropCanvas.height = box.height;
			const cctx = cropCanvas.getContext("2d");
			if (!cctx) continue;
			cctx.fillStyle = "#ffffff";
			cctx.fillRect(0, 0, box.width, box.height);
			cctx.drawImage(pageCanvas, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height);

			const trimmedCanvas = trimCanvasWhitespace(canvasDoc, cropCanvas, 4);
			const visualHash = computeCanvasFingerprint(canvasDoc, trimmedCanvas);
			crops.push({
				formula,
				canvas: trimmedCanvas,
				width: trimmedCanvas.width,
				height: trimmedCanvas.height,
				visualHash,
			});
		}
	} finally {
		try { page.cleanup?.(); } catch {}
		pageCanvas.width = 0;
		pageCanvas.height = 0;
	}

	return crops;
}

function drawContactSheet(doc, batch) {
	const sheet = doc.createElement("canvas");
	sheet.width = Math.max(1, Math.ceil(batch.width));
	sheet.height = Math.max(1, Math.ceil(batch.height));

	const ctx = sheet.getContext("2d");
	if (!ctx) {
		sheet.width = 0;
		sheet.height = 0;
		throw new Error("Failed to acquire 2D canvas context for contact sheet");
	}

	ctx.fillStyle = "#ffffff";
	ctx.fillRect(0, 0, sheet.width, sheet.height);

	let lastRowY = -1;
	for (let i = 0; i < batch.items.length; i++) {
		const item = batch.items[i];

		// Subtle horizontal divider between shelves
		if (lastRowY >= 0 && item.y > lastRowY) {
			ctx.strokeStyle = "#e2e6ee";
			ctx.lineWidth = 1;
			ctx.beginPath();
			ctx.moveTo(0, item.y + 0.5);
			ctx.lineTo(sheet.width, item.y + 0.5);
			ctx.stroke();
		}
		lastRowY = item.y;

		// High-contrast compact badge pill on the left of each crop (blue=display, teal=inline, purple=table, orange=figure)
		const pillX = item.x;
		const pillY = item.y + Math.round((item.rowH - BADGE_H) / 2);
		ctx.fillStyle = item.formula.kind === "table"
			? "#7c3aed"
			: item.formula.kind === "image"
				? "#d97706"
				: item.formula.kind === "display" ? "#1d4ed8" : "#0f766e";
		drawRoundedRect(ctx, pillX, pillY, BADGE_W, BADGE_H, 4);
		ctx.fill();

		ctx.fillStyle = "#ffffff";
		ctx.font = "bold 11.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		ctx.fillText(item.badge, pillX + BADGE_W / 2, pillY + BADGE_H / 2 + 0.5);

		// Draw cropped formula right next to its badge
		const drawX = pillX + BADGE_W + BADGE_GAP;
		const drawY = item.y + Math.round((item.rowH - item.drawH) / 2);
		ctx.imageSmoothingEnabled = true;
		ctx.imageSmoothingQuality = "high";
		ctx.drawImage(item.canvas, 0, 0, item.width, item.height, drawX, drawY, item.drawW, item.drawH);
	}

	return sheet;
}

// Draw a 2D shelf-packed batch of cropped canvases into a compact labeled
// contact-sheet data URL (PNG if compact, else high-quality JPEG).
function composeContactSheetDataUrl(doc, batch) {
	const sheet = drawContactSheet(doc, batch);
	try {
		const png = sheet.toDataURL("image/png");
		if (png.length * 0.75 <= MAX_PNG_BYTES) {
			return png;
		}
		return sheet.toDataURL("image/jpeg", 0.88);
	} finally {
		sheet.width = 0;
		sheet.height = 0;
	}
}

async function canvasToDataUrlAsync(doc, canvas, mimeType, quality, options = {}) {
	const win = options.targetWindow || doc?.defaultView || null;
	const FileReaderCtor = win?.FileReader || (typeof FileReader !== "undefined" ? FileReader : null);
	const exportFn = options.exportFunction || null;
	if (typeof canvas.toBlob === "function" && FileReaderCtor) {
		try {
			const blob = await new Promise((resolve) => {
				const rawCb = (b) => resolve(b || null);
				const cb = (exportFn && win) ? exportFn(rawCb, win) : rawCb;
				if (quality !== undefined) canvas.toBlob(cb, mimeType, quality);
				else canvas.toBlob(cb, mimeType);
			});
			if (blob) {
				const url = await new Promise((resolve, reject) => {
					const fr = new FileReaderCtor();
					fr.onload = () => resolve(String(fr.result || ""));
					fr.onerror = () => reject(fr.error || new Error("FileReader failed"));
					fr.readAsDataURL(blob);
				});
				if (url) return url;
			}
		} catch {
			// Fall back to synchronous toDataURL below
		}
	}
	return quality !== undefined ? canvas.toDataURL(mimeType, quality) : canvas.toDataURL(mimeType);
}

// Off-main-thread async variant using canvas.toBlob + FileReader where available
// (with fallback to toDataURL), keeping the Zotero UI responsive while encoding
// multi-sheet contact sheets.
async function composeContactSheetDataUrlAsync(doc, batch, options = {}) {
	const sheet = drawContactSheet(doc, batch);
	try {
		const png = await canvasToDataUrlAsync(doc, sheet, "image/png", undefined, options);
		if (png.length * 0.75 <= MAX_PNG_BYTES) {
			return png;
		}
		return await canvasToDataUrlAsync(doc, sheet, "image/jpeg", 0.88, options);
	} finally {
		sheet.width = 0;
		sheet.height = 0;
	}
}

function drawRoundedRect(ctx, x, y, w, h, r) {
	const rr = Math.min(r, w / 2, h / 2);
	ctx.beginPath();
	ctx.moveTo(x + rr, y);
	ctx.lineTo(x + w - rr, y);
	ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
	ctx.lineTo(x + w, y + h - rr);
	ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
	ctx.lineTo(x + rr, y + h);
	ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
	ctx.lineTo(x, y + rr);
	ctx.quadraticCurveTo(x, y, x + rr, y);
	ctx.closePath();
}

function releaseCrops(crops) {
	for (const c of crops) {
		if (c && c.canvas) {
			c.canvas.width = 0;
			c.canvas.height = 0;
			c.canvas = null;
		}
	}
}

if (typeof module !== "undefined" && module.exports) {
	module.exports = {
		DEFAULT_CROP_SCALE,
		DEFAULT_BATCH_SIZE,
		DEFAULT_MAX_SHEET_WIDTH,
		DEFAULT_MAX_SHEET_HEIGHT,
		MAX_PAGE_CANVAS_PIXELS,
		computeEffectivePageScale,
		paddingPtsFor,
		computeCropBoxPx,
		planContactSheetBatches,
		dedupeVisualCrops,
		visualHashesMatch,
		computeTrimBoundsFromPixels,
		computeCanvasFingerprint,
		renderAndCropPageFormulas,
		composeContactSheetDataUrl,
		composeContactSheetDataUrlAsync,
		releaseCrops,
	};
}
