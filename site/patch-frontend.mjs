#!/usr/bin/env node
// Apply wasmdroid's small, reviewed frontend patch to an unkernel/web tree.
// This runs only in the site build's working copy; the unkernel gitlink is unchanged.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = process.argv[2];
if (!root) throw new Error("usage: node site/patch-frontend.mjs /path/to/unkernel/web");
const MARKER = "wasmdroid-custom: frontend-v1";
const logs = [];

function once(text, anchor, replacement, label) {
	const count = text.split(anchor).length - 1;
	if (count !== 1) throw new Error(`${label}: expected exactly one anchor, found ${count}`);
	return text.replace(anchor, replacement);
}

function many(text, anchor, replacement, expected, label) {
	const count = text.split(anchor).length - 1;
	if (count !== expected) throw new Error(`${label}: expected ${expected} anchors, found ${count}`);
	return text.replaceAll(anchor, replacement);
}

function edit(relative, comment, transform) {
	const file = path.join(root, relative);
	const before = readFileSync(file, "utf8");
	if (before.includes(MARKER)) {
		logs.push(`${relative}: already patched`);
		return;
	}
	const after = transform(before);
	if (after === before) throw new Error(`${relative}: patch made no changes`);
	writeFileSync(file, `${after}\n${comment.replace("MARKER", MARKER)}\n`);
	logs.push(`${relative}: patched`);
}

const COMPANION = String.raw`
// wasmdroid: these flags are build-time constants after patching.
const kwTurnstileOff = SITE.turnstileKey.trim() === "" || SITE.turnstileKey === "none";
const KW_LOCAL_WISP = "ws://127.0.0.1:8765";
const KW_COMPANION_APK = "https://github.com/BhagattJii/wasmdroid/releases/download/companion-apk/wasmdroid-companion.apk";
const kwLocalOnly = wispServers.length === 1 && wispServers[0] === KW_LOCAL_WISP && q.get("wisp") !== "0";
let kwCompanionDismissed = false;

const kwCompanion = document.createElement("div");
kwCompanion.className = "kw-companion";
kwCompanion.hidden = true;
kwCompanion.setAttribute("role", "status");
kwCompanion.innerHTML = "<strong>Enable Free Unlimited Internet</strong><span>Use the local Companion for unrestricted guest networking.</span>";
const kwCompanionActions = document.createElement("div");
kwCompanionActions.className = "kw-companion-actions";
const kwDownload = document.createElement("a");
kwDownload.href = KW_COMPANION_APK;
kwDownload.target = "_blank";
kwDownload.rel = "noreferrer";
kwDownload.textContent = "Download Companion APK";
const kwRetry = document.createElement("button");
kwRetry.type = "button";
kwRetry.textContent = "Retry";
const kwOffline = document.createElement("button");
kwOffline.type = "button";
kwOffline.textContent = "Continue Offline";
kwCompanionActions.append(kwDownload, kwRetry, kwOffline);
kwCompanion.append(kwCompanionActions);

const kwBack = document.createElement("button");
kwBack.type = "button";
kwBack.className = "kw-mobile-back";
kwBack.textContent = "←";
kwBack.setAttribute("aria-label", "Back");
kwBack.onclick = () => $("row-back").click();

const kwMenu = document.createElement("button");
kwMenu.type = "button";
kwMenu.className = "kw-mobile-menu";
kwMenu.textContent = "⋮";
kwMenu.setAttribute("aria-label", "Phone options");
const kwPanel = document.createElement("div");
kwPanel.className = "kw-mobile-menu-panel";
kwPanel.hidden = true;
kwMenu.onclick = () => { kwPanel.hidden = !kwPanel.hidden; };
function kwMenuButton(label: string, action: () => void) {
	const button = document.createElement("button");
	button.type = "button";
	button.textContent = label;
	button.onclick = () => { kwPanel.hidden = true; action(); };
	kwPanel.append(button);
	return button;
}
kwMenuButton("Install APK", () => $("row-apk").click());
kwMenuButton("Save my phone", () => $("row-save").click());
let kwResetArmed = false;
let kwReset: HTMLButtonElement;
kwReset = kwMenuButton("Reset phone", () => {
	if (!kwResetArmed) {
		kwResetArmed = true;
		kwReset.textContent = "Reset phone? Tap again to erase";
		return;
	}
	const url = new URL(location.href);
	url.searchParams.set("reset", "1");
	url.searchParams.set("fresh", "1");
	url.searchParams.set("start", "1");
	location.assign(url.href);
});
const kwCompanionStatus = kwMenuButton("Companion: not checked", () => {
	kwCompanionDismissed = false;
	kwCompanion.hidden = false;
	probeWisp(KW_LOCAL_WISP);
});

function kwCompanionOnline() {
	if (!kwLocalOnly) return;
	kwCompanion.hidden = true;
	kwCompanionStatus.textContent = "Companion: online";
}
function kwCompanionOffline() {
	if (!kwLocalOnly) return;
	kwCompanionStatus.textContent = "Companion: offline";
	if (!kwCompanionDismissed) kwCompanion.hidden = false;
}
kwRetry.onclick = () => {
	kwCompanionDismissed = false;
	kwCompanion.hidden = false;
	probeWisp(KW_LOCAL_WISP);
};
kwOffline.onclick = () => {
	kwCompanionDismissed = true;
	kwCompanion.hidden = true;
};
$("left").append(kwCompanion, kwBack, kwMenu, kwPanel);
`;

edit("src/android.ts", "// MARKER", (text) => {
	let out = once(text,
		"\tawait resetDataDisk(GPU_DATA);",
		`\tif (q.get("reset") === "1") {
		await resetDataDisk(GPU_DATA);
		// Reset is one-shot: an ordinary reload now reuses the newly seeded disk.
		q.delete("reset");
		const clean = new URL(location.href);
		clean.searchParams.delete("reset");
		history.replaceState(null, "", clean.href);
	}`,
		"persistent data reset");
	out = many(out, "a fresh data disk", "the persistent data disk", 2, "persistent boot text");
	out = once(out, "A fresh boot on a reset data disk", "A boot on the persistent data disk", "persistent boot comment");

	out = once(out,
		"// The human check, then the session; a dev server fetches directly.\n\tif (!DEV) {",
		"// The human check, then the session; a dev server or no-key build fetches directly.\n\tif (!DEV && !kwTurnstileOff) {",
		"Turnstile bypass");

	const beginAnchor = "function probeWisp(url: string) {";
	const endAnchor = "\n}\n// A snapshot is taken";
	const begin = out.indexOf(beginAnchor);
	if (begin < 0) throw new Error("probeWisp: function anchor missing");
	const end = out.indexOf(endAnchor, begin);
	if (end < 0) throw new Error("probeWisp: end anchor missing");
	let probe = out.slice(begin, end);
	probe = many(probe, "setNet(\"off\");", "setNet(\"off\"); kwCompanionOffline();", 2, "Wisp offline hooks");
	probe = once(probe, "setNet(\"on\");", "setNet(\"on\"); kwCompanionOnline();", "Wisp online hook");
	out = out.slice(0, begin) + probe + out.slice(end);
	out = once(out, endAnchor, `\n}\n${COMPANION}\n// A snapshot is taken`, "Companion insertion");

	out = once(out,
		"if (net) probeWisp(wispServers[0]!);",
		"if (net) probeWisp(kwLocalOnly ? KW_LOCAL_WISP : wispServers[0]!);",
		"automatic local Wisp probe");
	return out;
});

const CSS = `
/* wasmdroid: quiet overlays and an aspect-preserving, full-viewport phone. */
.kw-mobile-back, .kw-mobile-menu, .kw-mobile-menu-panel { display: none; }
.kw-mobile-back, .kw-mobile-menu {
	position: fixed; z-index: 10001; width: 40px; height: 40px; place-items: center;
	border: 1px solid rgb(255 255 255 / 18%); border-radius: 50%; background: rgb(0 0 0 / 42%);
	color: #fff; font: 24px/1 system-ui, sans-serif; backdrop-filter: blur(8px);
}
.kw-mobile-back { top: calc(env(safe-area-inset-top) + 8px); left: calc(env(safe-area-inset-left) + 8px); }
.kw-mobile-menu { top: calc(env(safe-area-inset-top) + 8px); right: calc(env(safe-area-inset-right) + 8px); }
.kw-mobile-menu-panel {
	position: fixed; z-index: 10002; top: calc(env(safe-area-inset-top) + 54px); right: calc(env(safe-area-inset-right) + 8px);
	flex-direction: column; width: min(260px, calc(100vw - 16px)); padding: 8px; gap: 4px;
	border: 1px solid rgb(255 255 255 / 16%); border-radius: 12px; background: rgb(12 12 12 / 92%); backdrop-filter: blur(12px);
}
.kw-mobile-menu-panel button { min-height: 38px; padding: 8px 10px; text-align: left; color: #eee; background: transparent; border: 0; border-radius: 8px; }
.kw-mobile-menu-panel button:hover { background: rgb(255 255 255 / 10%); }
.kw-companion {
	position: fixed; z-index: 10000; top: calc(env(safe-area-inset-top) + 58px); left: 50%; translate: -50% 0;
	display: flex; flex-direction: column; gap: 8px; width: min(440px, calc(100vw - 24px)); padding: 14px;
	border: 1px solid rgb(255 255 255 / 18%); border-radius: 14px; background: rgb(12 16 20 / 94%); color: #f2f4f7;
	box-shadow: 0 10px 32px rgb(0 0 0 / 35%); backdrop-filter: blur(12px); font: 13px/1.45 system-ui, sans-serif;
}
.kw-companion strong { font-size: 15px; }
.kw-companion-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.kw-companion-actions :is(a, button) { min-height: 34px; padding: 7px 10px; border: 1px solid rgb(255 255 255 / 16%); border-radius: 8px; color: #fff; background: rgb(255 255 255 / 8%); text-decoration: none; }
.kw-companion-actions a { background: #176b3a; }
.kw-companion[hidden], .kw-mobile-menu-panel[hidden] { display: none !important; }

@media (max-width: 639.98px) {
	#android[data-phase="phone"] { padding: 0; background: #000; }
	#android[data-phase="phone"] #left {
		position: fixed; inset: 0; width: 100vw; height: 100dvh; padding: 0;
		border-radius: 0; background: #000; box-shadow: none;
	}
	#android[data-phase="phone"] .android-frame {
		--bezel: 0px; width: min(100cqw, calc(100cqh * var(--pw) / var(--ph)));
		margin: 0; padding: 0; border-radius: 0; box-shadow: none;
	}
	#android[data-phase="phone"] .android-screen { border-radius: 0; }
	#android[data-phase="phone"] #android-column { display: none; }
	#android[data-phase="phone"] .kw-mobile-back, #android[data-phase="phone"] .kw-mobile-menu { display: grid; }
	#android[data-phase="phone"] .kw-mobile-menu-panel:not([hidden]) { display: flex; }
}

#android #left:fullscreen {
	position: fixed; inset: 0; width: 100vw; height: 100dvh; padding: 0; border-radius: 0; background: #000; box-shadow: none;
}
#android #left:fullscreen .android-frame {
	--bezel: 0px; width: min(100cqw, calc(100cqh * var(--pw) / var(--ph)));
	margin: 0; padding: 0; border-radius: 0; box-shadow: none;
}
#android #left:fullscreen .android-screen { border-radius: 0; }
#android #left:fullscreen .kw-mobile-back, #android #left:fullscreen .kw-mobile-menu { display: grid; }
#android #left:fullscreen .kw-mobile-menu-panel:not([hidden]) { display: flex; }
`;

edit("src/android.css", "/* MARKER */", (text) => `${text}\n${CSS}`);
for (const line of logs) console.log(line);
