import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHmac } from "node:crypto";
import worker, { limitKey } from "./worker.mjs";
import { fileBucket } from "./file-bucket.mjs";

const dir = mkdtempSync(path.join(tmpdir(), "wasmdroid-worker-"));
mkdirSync(path.join(dir, "set/dark"), { recursive: true });
const data = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
writeFileSync(path.join(dir, "set/dark/home.kwsnap.gz"), data);
writeFileSync(path.join(dir, "set/set.json"), '{"a":1}');
writeFileSync(path.join(dir, "image"), data);
writeFileSync(path.join(dir, "secret"), "no");
const files = {
	"lineage/dark/home.kwsnap.gz": path.join(dir, "set/dark/home.kwsnap.gz"),
	"lineage/set.json": path.join(dir, "set/set.json"),
	"distros/android.erofs": path.join(dir, "image"),
	"distros/other.erofs": path.join(dir, "image"),
	"distros/android-0123456789abcdef.erofs": path.join(dir, "image"),
};
const SIZE = data.length;

const COOKIE_KEY = "00".repeat(32);
const TURNSTILE_SECRET = "1x0000000000000000000000000000000AA";
const b64u = (b) => Buffer.from(b).toString("base64url");
function mint(exp, key = COOKIE_KEY) {
	const payload = b64u(JSON.stringify({ exp }));
	return `${payload}.${b64u(createHmac("sha256", key).update(payload).digest())}`;
}
const now = () => Math.floor(Date.now() / 1000);
const validCookie = () => `wd=${mint(now() + 3600)}`;

// file requests send a valid cookie unless the init says `cookie: null` or gives its own
async function call(pathname, init = {}) {
	const { cookie, ...rest } = init;
	const headers = new Headers(rest.headers);
	const c = cookie === undefined ? validCookie() : cookie;
	if (c !== null) headers.set("cookie", c);
	const bucket = fileBucket((k) => files[k] ?? null);
	const env = { BUCKET: bucket, TURNSTILE_SECRET, COOKIE_KEY, REQUIRE_TURNSTILE: "1" };
	const res = await worker.fetch(new Request(`http://x.test${pathname}`, { ...rest, headers }), env);
	return { res, bucket, bytes: Buffer.from(await res.arrayBuffer()) };
}

async function session(token, ip = "203.0.113.7", verdict = true) {
	const seen = [];
	const real = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		seen.push({ url: String(url), body: new URLSearchParams(String(init.body)), method: init.method });
		return new Response(JSON.stringify({ success: verdict }), { headers: { "content-type": "application/json" } });
	};
	try {
		const headers = { "content-type": "application/json", "cf-connecting-ip": ip };
		const res = await worker.fetch(
			new Request("http://x.test/session", { method: "POST", headers, body: JSON.stringify({ token }) }),
			{ BUCKET: fileBucket(() => null), TURNSTILE_SECRET, COOKIE_KEY, REQUIRE_TURNSTILE: "1" },
		);
		return { res, seen, json: await res.json() };
	} finally {
		globalThis.fetch = real;
	}
}
const SNAP = "/lineage/dark/home.kwsnap.gz";
const isolated = (res) => {
	assert.equal(res.headers.get("cross-origin-opener-policy"), "same-origin");
	assert.equal(res.headers.get("cross-origin-embedder-policy"), "require-corp");
	assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin");
};

test("GET whole file: 200, full body, validators", async () => {
	const { res, bucket, bytes } = await call(SNAP);
	assert.equal(res.status, 200);
	assert.deepEqual(bytes, data);
	assert.equal(res.headers.get("content-length"), String(SIZE));
	assert.match(res.headers.get("etag"), /^"[^"]+"$/);
	assert.equal(res.headers.get("accept-ranges"), "bytes");
	assert.equal(res.headers.get("content-encoding"), null);
	isolated(res);
	assert.equal(bucket.calls.length, 1);
});

test("HEAD: 200, Content-Length, no body", async () => {
	const { res, bucket, bytes } = await call(SNAP, { method: "HEAD" });
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("content-length"), String(SIZE));
	assert.equal(bytes.length, 0);
	isolated(res);
	assert.deepEqual(bucket.calls.map((c) => c[0]), ["head"]);
});

test("Range bytes=0-99: 206 with Content-Range", async () => {
	const { res, bucket, bytes } = await call(SNAP, { headers: { range: "bytes=0-99" } });
	assert.equal(res.status, 206);
	assert.equal(res.headers.get("content-range"), `bytes 0-99/${SIZE}`);
	assert.equal(res.headers.get("content-length"), "100");
	assert.deepEqual(bytes, data.subarray(0, 100));
	assert.equal(res.headers.get("etag"), (await call(SNAP)).res.headers.get("etag"));
	isolated(res);
	assert.equal(bucket.calls.length, 1);
});

test("Range forms: open end, past end clamped, suffix", async () => {
	let r = await call(SNAP, { headers: { range: "bytes=900-" } });
	assert.equal(r.res.headers.get("content-range"), `bytes 900-999/${SIZE}`);
	assert.deepEqual(r.bytes, data.subarray(900));
	r = await call(SNAP, { headers: { range: "bytes=990-5000" } });
	assert.equal(r.res.headers.get("content-range"), `bytes 990-999/${SIZE}`);
	assert.equal(r.res.headers.get("content-length"), "10");
	r = await call(SNAP, { headers: { range: "bytes=-10" } });
	assert.equal(r.res.status, 206);
	assert.equal(r.res.headers.get("content-range"), `bytes 990-999/${SIZE}`);
	assert.deepEqual(r.bytes, data.subarray(990));
	r = await call(SNAP, { headers: { range: "bytes=-5000" } });
	assert.equal(r.res.headers.get("content-range"), `bytes 0-999/${SIZE}`);
	assert.equal(r.bucket.calls.length, 1);
});

test("Range past the end, reversed, or -0: 416 with Content-Range */size", async () => {
	for (const range of [`bytes=${SIZE}-`, `bytes=${SIZE + 5}-${SIZE + 9}`, "bytes=50-10", "bytes=-0"]) {
		const { res, bucket } = await call(SNAP, { headers: { range } });
		assert.equal(res.status, 416, range);
		assert.equal(res.headers.get("content-range"), `bytes */${SIZE}`, range);
		isolated(res);
		assert.equal(bucket.calls.length, 1, range);
	}
});

test("malformed or multi-range: the whole file, as the reference does", async () => {
	for (const range of ["bytes=0-1,5-6", "items=0-1", "bytes=-", "garbage"]) {
		const { res, bytes } = await call(SNAP, { headers: { range } });
		assert.equal(res.status, 200, range);
		assert.equal(bytes.length, SIZE);
	}
});

test("unknown key 404, one bucket call", async () => {
	for (const p of ["/lineage/nope.bin", "/lineage/dark/"]) {
		const { res, bucket } = await call(p);
		assert.equal(res.status, 404, p);
		isolated(res);
		assert.ok(bucket.calls.length <= 1);
	}
	const { res, bucket } = await call("/lineage/nope.bin");
	assert.equal(bucket.calls.length, 1);
	assert.equal((await call("/lineage/nope.bin", { method: "HEAD" })).res.status, 404);
});

test("POST, PUT, DELETE: 405 with Allow, no bucket call", async () => {
	for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
		const { res, bucket } = await call(SNAP, { method, body: method === "DELETE" ? undefined : "x" });
		assert.equal(res.status, 405, method);
		assert.equal(res.headers.get("allow"), "GET, HEAD");
		isolated(res);
		assert.equal(bucket.calls.length, 0);
	}
});

test("/files: only distros/android.erofs and distros/android-<image id>.erofs", async () => {
	let r = await call("/files/distros/android.erofs", { headers: { range: "bytes=0-9" } });
	assert.equal(r.res.status, 206);
	assert.equal(r.bucket.calls[0][1], "distros/android.erofs");
	r = await call("/files/distros/android-0123456789abcdef.erofs", { headers: { range: "bytes=0-9" } });
	assert.equal(r.res.status, 206);
	assert.equal(r.bucket.calls[0][1], "distros/android-0123456789abcdef.erofs");
	for (const p of ["/files/distros/other.erofs", "/files/x", "/files/", "/files/distros/android.erofs/", "/files/../secret",
		"/files/distros/android-0123456789ABCDEF.erofs", "/files/distros/android-0123.erofs", "/files/distros/android-.erofs",
		"/files/distros/android-0123456789abcdef0.erofs", "/files/distros/android-0123456789abcdef.erofs/", "/files/distros/android-%30123456789abcdef.erofs"]) {
		r = await call(p);
		assert.equal(r.res.status, 404, p);
		assert.equal(r.bucket.calls.length, 0, p);
		isolated(r.res);
	}
});

test("path traversal never reaches the bucket", async () => {
	for (const p of ["/lineage/../secret", "/lineage/%2e%2e/secret", "/lineage/dark/%2e%2e/%2e%2e/secret", "/lineage/a%5c..%5csecret", "/lineage/%zz"]) {
		const { res, bucket } = await call(p);
		assert.equal(res.status, 404, p);
		assert.equal(bucket.calls.length, 0, p);
	}
});

test("every answer carries COOP/COEP/CORP; json is application/json", async () => {
	const { res } = await call("/lineage/set.json");
	assert.equal(res.headers.get("content-type"), "application/json");
	isolated(res);
});

test("exactly one bucket call per request", async () => {
	const reqs = [[SNAP], [SNAP, { method: "HEAD" }], [SNAP, { headers: { range: "bytes=0-9" } }], [SNAP, { headers: { range: "bytes=-9" } }],
		[SNAP, { headers: { range: `bytes=${SIZE}-` } }], [SNAP, { headers: { range: "bytes=9-1" } }], ["/lineage/missing"], ["/lineage/missing", { headers: { range: "bytes=0-9" } }]];
	for (const [p, init] of reqs) assert.equal((await call(p, init)).bucket.calls.length, 1, `${p} ${JSON.stringify(init)}`);
});

test("conditional GET: matching If-None-Match -> 304, no body, one call; else 200", async () => {
	const etag = (await call(SNAP, { method: "HEAD" })).res.headers.get("etag");
	for (const init of [{ headers: { "if-none-match": etag } }, { headers: { "if-none-match": `"x", ${etag}` } }, { headers: { "if-none-match": etag, range: "bytes=0-99" } }]) {
		const { res, bucket, bytes } = await call(SNAP, init);
		assert.equal(res.status, 304);
		assert.equal(bytes.length, 0);
		assert.equal(res.headers.get("etag"), etag);
		assert.equal(res.headers.get("cache-control"), "no-cache");
		isolated(res);
		assert.equal(bucket.calls.length, 1);
	}
	const { res, bytes } = await call(SNAP, { headers: { "if-none-match": '"other"' } });
	assert.equal(res.status, 200);
	assert.equal(bytes.length, SIZE);
	const r = await call(SNAP, { headers: { "if-none-match": '"other"', range: "bytes=0-9" } });
	assert.equal(r.res.status, 206);
});

test("POST /session with a passing token sets the wd cookie", async () => {
	const before = now();
	const { res, json, seen } = await session("good");
	assert.equal(res.status, 200);
	assert.deepEqual(json, { ok: true });
	assert.equal(seen.length, 1);
	assert.equal(seen[0].url, "https://challenges.cloudflare.com/turnstile/v0/siteverify");
	assert.equal(seen[0].method, "POST");
	assert.equal(seen[0].body.get("secret"), TURNSTILE_SECRET);
	assert.equal(seen[0].body.get("response"), "good");
	const sc = res.headers.get("set-cookie");
	const m = /^wd=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+); Path=\/; Max-Age=43200; HttpOnly; Secure; SameSite=Strict$/.exec(sc);
	assert.ok(m, sc);
	const { exp } = JSON.parse(Buffer.from(m[1], "base64url").toString());
	assert.ok(exp >= before + 43200 && exp <= now() + 43200, `exp ${exp}`);
	assert.equal(m[2], b64u(createHmac("sha256", COOKIE_KEY).update(m[1]).digest()));
	assert.equal(res.headers.get("x-wasmdroid"), "1");
	isolated(res);
});

test("POST /session with a failing token is 403 and sets no cookie", async () => {
	const { res, json } = await session("bad", "203.0.113.7", false);
	assert.equal(res.status, 403);
	assert.deepEqual(json, { ok: false });
	assert.equal(res.headers.get("set-cookie"), null);
	assert.equal(res.headers.get("x-wasmdroid"), "1");
});

test("POST /session sends remoteip from CF-Connecting-IP", async () => {
	const { seen } = await session("good", "198.51.100.9");
	assert.equal(seen[0].body.get("remoteip"), "198.51.100.9");
});

test("POST /session with a missing token or bad body is 403 without calling siteverify", async () => {
	let called = false;
	const real = globalThis.fetch;
	globalThis.fetch = async () => { called = true; return new Response("{}"); };
	try {
		for (const body of ["not json", "{}", '{"token":5}', '{"token":""}']) {
			const res = await worker.fetch(new Request("http://x.test/session", { method: "POST", body }), { BUCKET: fileBucket(() => null), TURNSTILE_SECRET, COOKIE_KEY, REQUIRE_TURNSTILE: "1" });
			assert.equal(res.status, 403, body);
			assert.equal(res.headers.get("x-wasmdroid"), "1");
		}
	} finally {
		globalThis.fetch = real;
	}
	assert.equal(called, false);
});

test("GET /session is 405", async () => {
	const { res } = await call("/session", { cookie: null });
	assert.equal(res.status, 405);
	assert.equal(res.headers.get("x-wasmdroid"), "1");
});

test("a file without the cookie is 403, no bucket call", async () => {
	for (const p of [SNAP, "/files/distros/android.erofs"]) {
		const { res, bucket } = await call(p, { cookie: null });
		assert.equal(res.status, 403, p);
		assert.equal(bucket.calls.length, 0, p);
		assert.equal(res.headers.get("x-wasmdroid"), "1");
		isolated(res);
	}
});

test("a file with a valid cookie is 206 for a Range", async () => {
	const { res } = await call("/files/distros/android.erofs", { headers: { range: "bytes=0-9" }, cookie: `a=b; ${validCookie()}; c=d` });
	assert.equal(res.status, 206);
});

test("an expired cookie is 403", async () => {
	const { res, bucket } = await call(SNAP, { cookie: `wd=${mint(now() - 1)}` });
	assert.equal(res.status, 403);
	assert.equal(bucket.calls.length, 0);
});

test("a cookie with a wrong signature, wrong key or garbage is 403", async () => {
	const good = mint(now() + 3600);
	const flipped = good.slice(0, -2) + (good.endsWith("AA") ? "BB" : "AA");
	for (const c of [flipped, mint(now() + 3600, "11".repeat(32)), "garbage", "a.b.c", ".", `${b64u("not json")}.x`, `${b64u('{"exp":"soon"}')}.x`]) {
		const { res } = await call(SNAP, { cookie: `wd=${c}` });
		assert.equal(res.status, 403, c);
	}
});

test("json under /lineage needs no cookie", async () => {
	const { res, bytes } = await call("/lineage/set.json", { cookie: null });
	assert.equal(res.status, 200);
	assert.equal(bytes.toString(), '{"a":1}');
});

test("every answer carries x-wasmdroid: 1 (200, 206, 304, 403, 404, 405, 416)", async () => {
	const etag = (await call(SNAP, { method: "HEAD" })).res.headers.get("etag");
	const cases = [
		[200, SNAP, {}], [206, SNAP, { headers: { range: "bytes=0-9" } }], [304, SNAP, { headers: { "if-none-match": etag } }],
		[403, SNAP, { cookie: null }], [404, "/lineage/nope.bin", {}], [405, SNAP, { method: "PUT", body: "x" }],
		[416, SNAP, { headers: { range: `bytes=${SIZE}-` } }], [200, SNAP, { method: "HEAD" }],
	];
	for (const [status, p, init] of cases) {
		const { res } = await call(p, init);
		assert.equal(res.status, status, p);
		assert.equal(res.headers.get("x-wasmdroid"), "1", `${status} ${p}`);
	}
});

// --- GitHub Releases proxy and optional Turnstile bypass ---
const ANDROID_URL = "https://github.com/BhagattJii/wasmdroid/releases/download/artifacts-android-image/android.erofs";

async function proxyCall(pathname, init, respond) {
	const calls = [];
	const real = globalThis.fetch;
	globalThis.fetch = async (url, options = {}) => {
		calls.push({ url: String(url), method: options.method ?? "GET", redirect: options.redirect, headers: new Headers(options.headers) });
		return respond();
	};
	try {
		const res = await worker.fetch(new Request(`http://x.test${pathname}`, init), { ANDROID_IMAGE_URL: ANDROID_URL, REQUIRE_TURNSTILE: "0" });
		const directBody = res.body;
		return { res, calls, directBody, bytes: Buffer.from(await res.arrayBuffer()) };
	} finally {
		globalThis.fetch = real;
	}
}

function assertProxyHeaders(res) {
	assert.equal(res.headers.get("x-wasmdroid"), "1");
	assert.equal(res.headers.get("cache-control"), "no-cache");
	assert.equal(res.headers.get("accept-ranges"), "bytes");
	assert.equal(res.headers.get("content-type"), "application/octet-stream");
	isolated(res);
}

test("proxy GET 200 streams the upstream body without a cookie or R2", async () => {
	const body = new ReadableStream({ start(c) { c.enqueue(data); c.close(); } });
	const { res, calls, directBody, bytes } = await proxyCall("/files/distros/android.erofs", {}, () => new Response(body, {
		status: 200,
		headers: { "content-length": String(SIZE), etag: '"release-etag"' },
	}));
	assert.equal(res.status, 200);
	assert.equal(directBody, body, "the Worker must return the exact upstream stream");
	assert.deepEqual(bytes, data);
	assert.equal(res.headers.get("content-length"), String(SIZE));
	assert.equal(res.headers.get("etag"), '"release-etag"');
	assertProxyHeaders(res);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, ANDROID_URL);
	assert.equal(calls[0].method, "GET");
	assert.equal(calls[0].redirect, "follow");
});

test("proxy 206 forwards Range and validators with Content-Range", async () => {
	const { res, calls, bytes } = await proxyCall("/files/distros/android-0123456789abcdef.erofs", {
		headers: { range: "bytes=0-99", "if-none-match": '"old"', "if-modified-since": "Wed, 09 Dec 2026 00:00:00 GMT" },
	}, () => new Response(data.subarray(0, 100), {
		status: 206,
		headers: { "content-length": "100", "content-range": `bytes 0-99/${SIZE}`, etag: '"release-etag"' },
	}));
	assert.equal(res.status, 206);
	assert.deepEqual(bytes, data.subarray(0, 100));
	assert.equal(res.headers.get("content-range"), `bytes 0-99/${SIZE}`);
	assert.equal(res.headers.get("content-length"), "100");
	assertProxyHeaders(res);
	assert.equal(calls[0].headers.get("range"), "bytes=0-99");
	assert.equal(calls[0].headers.get("if-none-match"), '"old"');
	assert.equal(calls[0].headers.get("if-modified-since"), "Wed, 09 Dec 2026 00:00:00 GMT");
});

test("proxy HEAD preserves status and Content-Length with no body", async () => {
	const { res, calls, bytes } = await proxyCall("/files/distros/android.erofs", { method: "HEAD" }, () => new Response(null, {
		status: 200,
		headers: { "content-length": "948854784", etag: '"release-etag"' },
	}));
	assert.equal(res.status, 200);
	assert.equal(bytes.length, 0);
	assert.equal(res.headers.get("content-length"), "948854784");
	assertProxyHeaders(res);
	assert.equal(calls[0].method, "HEAD");
	assert.equal(calls[0].redirect, "follow");
});

test("proxy preserves 304, 404 and 416 statuses", async () => {
	for (const [status, contentRange] of [[304, null], [404, null], [416, `bytes */${SIZE}`]]) {
		const { res } = await proxyCall("/files/distros/android.erofs", {}, () => new Response(null, {
			status,
			headers: { "content-length": "0", ...(contentRange ? { "content-range": contentRange } : {}) },
		}));
		assert.equal(res.status, status);
		assert.equal(res.headers.get("content-range"), contentRange);
		assertProxyHeaders(res);
	}
});

test("REQUIRE_TURNSTILE=0 returns an open session without secrets or a cookie", async () => {
	const real = globalThis.fetch;
	let called = false;
	globalThis.fetch = async () => { called = true; throw new Error("siteverify must not be called"); };
	try {
		const res = await worker.fetch(new Request("http://x.test/session", { method: "POST", body: "{}" }), { REQUIRE_TURNSTILE: "0" });
		assert.equal(res.status, 200);
		assert.deepEqual(await res.json(), { ok: true });
		assert.equal(res.headers.get("set-cookie"), null);
		assert.equal(res.headers.get("x-wasmdroid"), "1");
		isolated(res);
		assert.equal(called, false);
	} finally {
		globalThis.fetch = real;
	}
});

// --- /wisp/ ---
const WISP_KEY = "test-wisp-key";
const SITE = "https://wasmdroid.test";

// Runs the Worker on /wisp/ with globalThis.fetch stubbed; `stub` answers the upstream call.
async function wisp({ method = "GET", headers = {}, cookie = validCookie(), env = {}, stub = async () => ({ status: 101, webSocket: {} }) } = {}) {
	const calls = [];
	const real = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), headers: new Headers(init?.headers) });
		return stub(url, init);
	};
	try {
		const h = new Headers({ upgrade: "websocket", connection: "Upgrade", origin: SITE, "cf-connecting-ip": "203.0.113.9", ...headers });
		if (cookie !== null) h.set("cookie", cookie);
		const res = await worker.fetch(new Request(`${SITE}/wisp/`, { method, headers: h }), { COOKIE_KEY, WISP_KEY, REQUIRE_TURNSTILE: "1", ...env });
		return { res, calls };
	} finally {
		globalThis.fetch = real;
	}
}

test("/wisp/ without the cookie is 403 and opens no upstream", async () => {
	const { res, calls } = await wisp({ cookie: null });
	assert.equal(res.status, 403);
	assert.equal(calls.length, 0);
});

test("/wisp/ accepts a cookie-less request when Turnstile is disabled", async () => {
	const { res, calls } = await wisp({ cookie: null, env: { REQUIRE_TURNSTILE: "0" } });
	assert.equal(res.status, 101);
	assert.equal(calls.length, 1);
});

test("/wisp/ with another Origin is 403", async () => {
	for (const origin of ["https://evil.example", null]) {
		const headers = origin === null ? { origin: "" } : { origin };
		const { res, calls } = await wisp({ headers });
		assert.equal(res.status, 403, String(origin));
		assert.equal(calls.length, 0);
	}
});

test("/wisp/ without Upgrade: websocket is 426", async () => {
	const { res, calls } = await wisp({ headers: { upgrade: "h2c" } });
	assert.equal(res.status, 426);
	assert.equal(calls.length, 0);
});

test("/wisp/ with POST is 405 and allows GET", async () => {
	const { res } = await wisp({ method: "POST" });
	assert.equal(res.status, 405);
	assert.equal(res.headers.get("allow"), "GET");
});

test("/wisp/ forwards with the key and the visitor address", async () => {
	const stubResponse = { status: 101, webSocket: {} };
	const { res, calls } = await wisp({
		headers: { "cf-connecting-ip": "203.0.113.9", upgrade: "WebSocket", "sec-websocket-protocol": "wisp-v1" },
		stub: async () => stubResponse,
	});
	assert.equal(res, stubResponse);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, "https://wisp.wasmdroid.dev/wisp/");
	assert.equal(calls[0].headers.get("x-wisp-key"), WISP_KEY);
	assert.equal(calls[0].headers.get("x-real-ip"), "203.0.113.9");
	assert.equal(calls[0].headers.get("cookie"), null);
	assert.equal(calls[0].headers.get("upgrade"), "WebSocket");
	assert.equal(calls[0].headers.get("sec-websocket-protocol"), "wisp-v1");
});

test("/wisp/ replaces a visitor's own X-Real-IP and X-Wisp-Key", async () => {
	const { calls } = await wisp({ headers: { "x-real-ip": "6.6.6.6", "x-wisp-key": "forged", "cf-connecting-ip": "203.0.113.9" } });
	assert.equal(calls[0].headers.get("x-real-ip"), "203.0.113.9");
	assert.equal(calls[0].headers.get("x-wisp-key"), WISP_KEY);
});

test("/wisp/ upstream failure is 502", async () => {
	assert.equal((await wisp({ stub: async () => { throw new Error("down"); } })).res.status, 502);
	assert.equal((await wisp({ stub: async () => ({ status: 200 }) })).res.status, 502);
});

test("/wisp/ without WISP_KEY is 503", async () => {
	const { res, calls } = await wisp({ env: { WISP_KEY: undefined } });
	assert.equal(res.status, 503);
	assert.equal(calls.length, 0);
});

test("/wisp/ sends upstream only the allowlisted headers", async () => {
	const { calls } = await wisp({
		headers: {
			"x-forwarded-for": "1.1.1.1", forwarded: "for=1.1.1.1", "true-client-ip": "1.1.1.1", "cf-ray": "abc", "x-evil": "1",
			"sec-websocket-key": "k", "sec-websocket-version": "13", "sec-websocket-protocol": "wisp-v1", "sec-websocket-extensions": "x",
		},
	});
	const h = calls[0].headers;
	for (const name of ["x-forwarded-for", "forwarded", "true-client-ip", "cf-ray", "cookie", "x-evil", "cf-connecting-ip"]) assert.equal(h.get(name), null, name);
	for (const name of ["upgrade", "connection", "sec-websocket-key", "sec-websocket-version", "sec-websocket-protocol", "sec-websocket-extensions", "origin", "x-wisp-key", "x-real-ip"]) {
		assert.notEqual(h.get(name), null, name);
	}
});

test("/wisp/ without a visitor address is 503 and opens no upstream", async () => {
	for (const ip of ["", "  "]) {
		const { res, calls } = await wisp({ headers: { "cf-connecting-ip": ip } });
		assert.equal(res.status, 503);
		assert.equal(calls.length, 0);
	}
});

test("limitKey: IPv4 as is, IPv6 per /64", () => {
	assert.equal(limitKey("203.0.113.7"), "203.0.113.7");
	assert.equal(limitKey("2001:db8::1"), limitKey("2001:0db8:0000:0000:0000:0000:0000:0002"));
	assert.equal(limitKey("2001:db8::1"), "2001:db8:0:0::/64");
	assert.equal(limitKey("2001:db8:1:2:aaaa::1"), limitKey("2001:db8:1:2:bbbb::9"));
	assert.equal(limitKey("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
	assert.notEqual(limitKey("2001:db8:1:3::1"), limitKey("2001:db8:1:2::1"));
	assert.equal(limitKey("2001:DB8:1:2::1"), "2001:db8:1:2::/64");
	assert.equal(limitKey("::1"), "0:0:0:0::/64");
});

test("/wisp/ gives an IPv6 visitor's /64 as X-Real-IP", async () => {
	const { calls } = await wisp({ headers: { "cf-connecting-ip": "2001:db8:1:2:aaaa::1" } });
	assert.equal(calls[0].headers.get("x-real-ip"), "2001:db8:1:2::/64");
});
