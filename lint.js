#!/usr/bin/env node
"use strict";

/* Static syntax & packaging sanity checker for TTS for Math.
 * Verifies every JS file parses cleanly, manifest.json is valid, and all
 * files referenced by bootstrap.js and prefs.xhtml exist.
 */

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = __dirname;
const JS_FILES = [
	"styles.js",
	"lexicon.js",
	"formulas.js",
	"sprites.js",
	"providers.js",
	"cache.js",
	"bootstrap.js",
	"prefs.js",
	"test.js",
];

let errors = 0;

function fail(msg) {
	console.error(`ERROR: ${msg}`);
	errors++;
}

// 1. Validate manifest.json
try {
	const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
	if (manifest.manifest_version !== 2) fail("manifest_version must be 2");
	if (!manifest.applications?.zotero?.id) fail("manifest.json missing applications.zotero.id");
	if (!manifest.applications?.zotero?.update_url) fail("manifest.json missing applications.zotero.update_url");
	if (!manifest.applications?.zotero?.strict_max_version) fail("manifest.json missing applications.zotero.strict_max_version");
	for (const icon of Object.values(manifest.icons || {})) {
		if (!fs.existsSync(path.join(ROOT, icon))) fail(`manifest icon missing: ${icon}`);
	}
} catch (e) {
	fail(`manifest.json invalid: ${e.message}`);
}

// 2. Syntax-check every JS file
for (const file of JS_FILES) {
	const full = path.join(ROOT, file);
	if (!fs.existsSync(full)) {
		fail(`Missing JS file: ${file}`);
		continue;
	}
	const src = fs.readFileSync(full, "utf8");
	try {
		new vm.Script(src, { filename: file });
	} catch (e) {
		fail(`Syntax error in ${file}: ${e.message}`);
	}
}

// 3. Check prefs.xhtml IDs match prefs.js getElementById calls & ban <html:select>
const xhtml = fs.readFileSync(path.join(ROOT, "prefs.xhtml"), "utf8");
if (/<html:select\b/i.test(xhtml)) {
	fail("prefs.xhtml must use XUL <menulist native=\"true\"><menupopup/></menulist> instead of <html:select> (unclickable in Zotero XUL prefs)");
}
const prefsJs = fs.readFileSync(path.join(ROOT, "prefs.js"), "utf8");
const declaredIds = new Set([...xhtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
for (const m of prefsJs.matchAll(/(?:getElementById|el)\("([^"]+)"\)/g)) {
	if (!declaredIds.has(m[1])) {
		fail(`prefs.js references missing prefs.xhtml id="${m[1]}"`);
	}
}

// 4. Check bootstrap.js required modules and assets exist
const bootSrc = fs.readFileSync(path.join(ROOT, "bootstrap.js"), "utf8");
for (const asset of ["prefs.xhtml", "prefs.js", "prefs.css", "icon.svg", "styles.js", "lexicon.js", "formulas.js", "sprites.js", "providers.js", "cache.js"]) {
	if (!fs.existsSync(path.join(ROOT, asset))) fail(`Missing plugin asset: ${asset}`);
}
if (!/function startup\(/.test(bootSrc) || !/function shutdown\(/.test(bootSrc)) {
	fail("bootstrap.js must define startup() and shutdown()");
}

if (errors > 0) {
	console.error(`\nLint failed with ${errors} error(s).`);
	process.exit(1);
}
console.log(`Lint OK (${JS_FILES.length} JS files, manifest.json, prefs.xhtml verified).`);
