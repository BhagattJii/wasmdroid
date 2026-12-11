// The wasmdroid.dev Worker: serves the private R2 bucket's two kinds of file
// on the page's own origin. Exactly one bucket call per request (head or get).
// Reference behaviour: unkernel/web/server/range.ts distroReply.
// The `wd` cookie cannot be revoked one by one: rotating COOKIE_KEY ends every session (everyone signs in again), and
// the cookie is not bound to an IP address.

// The image: v1's name, or one named by its image id, so that two releases' images can share the bucket.
const IMAGE_PATH = /^\/files\/(distros\/android(?:-[0-9a-f]{16})?\.erofs)$/;

const ISOLATION = {
	"cross-origin-opener-policy": "same-origin",
	"cross-origin-embedder-policy": "require-corp",
	"cross-origin-resource-policy": "same-origin",
	// Marks the Worker's own answers, so the page can tell them from Cloudflare's over-limit page.
	"x-wasmdroid": "1",
};

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const COOKIE_NAME = "wd";
const COOKIE_TTL = 43200;
const enc = new TextEncoder();

async function hmac(env, data) {
	const key = await crypto.subtle.importKey("raw", enc.encode(env.COOKIE_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function unb64u(text) {
	try {
		const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
		return Uint8Array.from(bin, (c) => c.charCodeAt(0));
	} catch {
		return null;
	}
}

function equalBytes(a, b) {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
	return diff === 0;
}

/** True when the request carries a `wd` cookie with a good signature that has not expired. */
async function hasSession(request, env) {
	const header = request.headers.get("cookie") ?? "";
	const part = header.split(";").map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE_NAME}=`));
	if (!part) return false;
	const [payload, sig, ...extra] = part.slice(COOKIE_NAME.length + 1).split(".");
	if (!payload || !sig || extra.length) return false;
	const given = unb64u(sig);
	if (!given || !equalBytes(given, await hmac(env, payload))) return false;
	try {
		const exp = JSON.parse(new TextDecoder().decode(unb64u(payload)))?.exp;
		return typeof exp === "number" && exp > Date.now() / 1000;
	} catch {
		return false;
	}
}

function json(status, body, extra = {}) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { ...ISOLATION, "cache-control": "no-store", "content-type": "application/json", ...extra },
	});
}

/** POST /session: verify the Turnstile token, then hand out the signed cookie. */
async function openSession(request, env) {
	// Public/proxy mode needs no Turnstile secret, signing key or cookie.
	if (env.REQUIRE_TURNSTILE !== "1") return json(200, { ok: true });
	let token;
	try {
		token = (await request.json())?.token;
	} catch {}
	if (typeof token !== "string" || token === "") return json(403, { ok: false });
	const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
	const ip = request.headers.get("cf-connecting-ip");
	if (ip) form.set("remoteip", ip);
	let verdict;
	try {
		const r = await globalThis.fetch(SITEVERIFY, { method: "POST", body: form });
		verdict = await r.json();
	} catch {
		return json(403, { ok: false });
	}
	if (verdict?.success !== true) return json(403, { ok: false });
	const payload = b64u(enc.encode(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + COOKIE_TTL })));
	const cookie = `${COOKIE_NAME}=${payload}.${b64u(await hmac(env, payload))}; Path=/; Max-Age=${COOKIE_TTL}; HttpOnly; Secure; SameSite=Strict`;
	return json(200, { ok: true }, { "set-cookie": cookie });
}

const WISP_UPSTREAM = "https://wisp.wasmdroid.dev/wisp/";

// The only visitor headers the Wisp server gets (the WebSocket handshake and the Origin).
const WISP_PASS = ["upgrade", "connection", "sec-websocket-key", "sec-websocket-version", "sec-websocket-protocol", "sec-websocket-extensions", "origin"];

/** The rate-limit key for a visitor address: an IPv4 address as is, an IPv6 address as its canonical /64 prefix. */
export function limitKey(ip) {
	if (!ip.includes(":")) return ip;
	let text = ip.toLowerCase();
	const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
	if (dotted) {
		const [a, b, c, d] = dotted.slice(1).map(Number);
		text = text.slice(0, dotted.index) + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
	}
	const halves = text.split("::");
	if (halves.length > 2) return ip;
	const head = halves[0] ? halves[0].split(":") : [];
	const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
	const groups = [...head, ...Array(Math.max(fill, 0)).fill("0"), ...tail];
	if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return ip;
	return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

/** GET /wisp/: pass the page's WebSocket through to the Wisp server, for visitors with the cookie and the site's own Origin. */
async function openWisp(request, env) {
	const method = request.method;
	if (method !== "GET") return fail(405, "GET only", method, { allow: "GET" });
	if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return fail(426, "websocket only", method);
	if (request.headers.get("origin") !== new URL(request.url).origin) return fail(403, "forbidden", method);
	if (env.REQUIRE_TURNSTILE === "1" && !(await hasSession(request, env))) return fail(403, "forbidden", method);
	if (!env.WISP_KEY) return fail(503, "unavailable", method);
	const ip = request.headers.get("cf-connecting-ip")?.trim();
	if (!ip) return fail(503, "unavailable", method);
	const headers = new Headers();
	for (const name of WISP_PASS) {
		const value = request.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	headers.set("x-wisp-key", env.WISP_KEY);
	headers.set("x-real-ip", limitKey(ip));
	let upstream;
	try {
		upstream = await globalThis.fetch(WISP_UPSTREAM, { headers });
	} catch {
		return fail(502, "bad gateway", method);
	}
	return upstream.status === 101 ? upstream : fail(502, "bad gateway", method);
}

/** Files that need the cookie: the image, and everything under /lineage except json. */
function needsSession(pathname) {
	return pathname.startsWith("/files/") || (pathname.startsWith("/lineage/") && !pathname.endsWith(".json"));
}

/** The R2 key for a URL path, or null when the path names nothing we serve. */
export function keyFor(pathname) {
	const image = IMAGE_PATH.exec(pathname);
	if (image) return image[1];
	if (!pathname.startsWith("/lineage/")) return null;
	let key;
	try {
		key = decodeURIComponent(pathname.slice(1));
	} catch {
		return null;
	}
	const rest = key.slice("lineage/".length).split("/");
	if (rest.some((s) => s === "" || s === "." || s === ".." || /[\\\0]/.test(s))) return null;
	return key;
}

function fail(status, text, method, extra = {}) {
	return new Response(method === "HEAD" ? null : `${text}\n`, {
		status,
		headers: { ...ISOLATION, "cache-control": "no-store", "content-type": "text/plain; charset=utf-8", ...extra },
	});
}

/**
 * A single `bytes=` range: {offset, length?} for `a-b` and `a-`, {suffix} for
 * `-n`; null when absent, malformed or multi-range (the reference then answers
 * the whole file, which RFC 9110 allows); "bad" for `a-b` with b < a.
 */
function parseRange(value) {
	const m = /^bytes=(\d*)-(\d*)$/.exec((value ?? "").trim());
	if (!m || (!m[1] && !m[2])) return null;
	if (!m[1]) return { suffix: Number(m[2]) };
	const offset = Number(m[1]);
	if (!m[2]) return { offset };
	const end = Number(m[2]);
	return end < offset ? "bad" : { offset, length: end - offset + 1 };
}

function notModified(obj) {
	return new Response(null, { status: 304, headers: { ...ISOLATION, etag: obj.httpEtag, "cache-control": "no-cache" } });
}

function headers(size, etag, key, extra) {
	return {
		...ISOLATION,
		"accept-ranges": "bytes",
		etag,
		"cache-control": "no-cache",
		"content-type": key.endsWith(".json") ? "application/json" : "application/octet-stream",
		"content-length": String(size),
		...extra,
	};
}

/** Stream the public Android image through the Worker's origin, without an R2 binding or buffering the file. */
async function proxyImage(request, env, method) {
	if (!env.ANDROID_IMAGE_URL) return fail(503, "unavailable", method);
	const headers = new Headers();
	for (const name of ["range", "if-none-match", "if-modified-since"]) {
		const value = request.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	let upstream;
	try {
		upstream = await globalThis.fetch(env.ANDROID_IMAGE_URL, { method, headers, redirect: "follow" });
	} catch {
		return fail(502, "bad gateway", method);
	}
	const out = new Headers({
		...ISOLATION,
		"accept-ranges": "bytes",
		"cache-control": "no-cache",
		"content-type": "application/octet-stream",
	});
	for (const name of ["content-length", "content-range", "etag", "last-modified"]) {
		const value = upstream.headers.get(name);
		if (value !== null) out.set(name, value);
	}
	return new Response(method === "HEAD" || upstream.status === 304 ? null : upstream.body, {
		status: upstream.status,
		statusText: upstream.statusText,
		headers: out,
	});
}

export default {
	async fetch(request, env) {
		const method = request.method;
		const pathname = new URL(request.url).pathname;
		if (pathname === "/session") {
			if (method !== "POST") return fail(405, "POST only", method, { allow: "POST" });
			return openSession(request, env);
		}
		if (pathname === "/wisp/") return openWisp(request, env);
		if (method !== "GET" && method !== "HEAD") return fail(405, "GET or HEAD only", method, { allow: "GET, HEAD" });
		if (env.REQUIRE_TURNSTILE === "1" && needsSession(pathname) && !(await hasSession(request, env))) return fail(403, "forbidden", method);
		const key = keyFor(pathname);
		if (key === null) return fail(404, "not found", method);
		if (!env.BUCKET && IMAGE_PATH.test(pathname)) return proxyImage(request, env, method);
		if (!env.BUCKET) return fail(503, "unavailable", method);

		if (method === "HEAD") {
			const obj = await env.BUCKET.head(key);
			if (!obj) return fail(404, "not found", method);
			return new Response(null, { status: 200, headers: headers(obj.size, obj.httpEtag, key) });
		}

		const range = parseRange(request.headers.get("range"));
		if (range === null) {
			const obj = await env.BUCKET.get(key, { onlyIf: request.headers });
			if (!obj) return fail(404, "not found", method);
			if (!("body" in obj)) return notModified(obj);
			return new Response(obj.size === 0 ? null : obj.body, { status: 200, headers: headers(obj.size, obj.httpEtag, key) });
		}
		if (range === "bad" || range.suffix === 0) {
			// Unsatisfiable whatever the size; one head call gives the size for Content-Range.
			const obj = await env.BUCKET.head(key);
			if (!obj) return fail(404, "not found", method);
			return fail(416, "range not satisfiable", method, { "content-range": `bytes */${obj.size}`, etag: obj.httpEtag });
		}

		let obj;
		try {
			obj = await env.BUCKET.get(key, { onlyIf: request.headers, range });
		} catch (e) {
			// R2 refuses a range that starts past the end of the object.
			if (/range/i.test(String(e?.message)) || e?.code === 10039) return fail(416, "range not satisfiable", method);
			throw e;
		}
		if (!obj) return fail(404, "not found", method);
		if (!("body" in obj)) return notModified(obj);
		const size = obj.size;
		const start = range.suffix !== undefined ? Math.max(0, size - range.suffix) : range.offset;
		if (start >= size) {
			await obj.body?.cancel();
			return fail(416, "range not satisfiable", method, { "content-range": `bytes */${size}`, etag: obj.httpEtag });
		}
		const end = range.length !== undefined ? Math.min(start + range.length - 1, size - 1) : size - 1;
		return new Response(obj.body, {
			status: 206,
			headers: headers(end - start + 1, obj.httpEtag, key, { "content-range": `bytes ${start}-${end}/${size}` }),
		});
	},
};
