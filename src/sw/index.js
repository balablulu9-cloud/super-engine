// dynamo's service worker.
//
// Registered from <base>sw.js with the scope <base>~/ (no root file needed),
// it answers every request a proxied page or worker makes:
//
//   <prefix><token>/path   a proxied URL: the real one is in it
//   /anything-else          a root-relative URL that escaped: the real origin
//                           is the requesting client's
//   https://other.example   a cross-origin URL: proxied as it is
//
// and only rewrites what has to be rewritten: HTML documents (streamed) and
// scripts. Everything else passes through as a stream.
import { CookieJar, site } from '../shared/cookie.js';
import { escapeAttr } from '../shared/html.js';
import { rewriteJs } from '../shared/js.js';
import { createRewriter } from '../shared/rewrite.js';
import { createCodec } from '../shared/url.js';
import { createTransport } from './transport.js';
import { createConduitTransport } from '../conduit/index.js';

const sw = self;
const swUrl = new URL(sw.location.href);
const origin = swUrl.origin;
const base = swUrl.pathname.replace(/[^/]*$/, '');
const prefix = `${base}~/`;
const opts = Object.fromEntries(swUrl.searchParams);
const codec = createCodec({ prefix, origin, codec: opts.codec || 'plain' });
const clientUrl = `${origin}${base}client.js?v=${typeof __CLIENT_VERSION__ === 'string' ? __CLIENT_VERSION__ : Date.now()}`;
let transport = createTransport({
	relay: `${origin}${base}r`,
	mux: `${origin.replace(/^http/, 'ws')}${base}m`,
	mode: opts.transport || 'auto',
});

const config = (extra) => ({ p: prefix, b: base, s: clientUrl, x: opts.codec || 'plain', ...(opts.dws ? { d: opts.dws } : {}), ...(opts.conduit ? { conduit: '1' } : {}), ...extra });
const conduitBridgeUrl = opts.conduit ? `${origin}${base}conduit-bridge.js` : null;
const injectFor = (url, extra) => {
	const tag = `<script src="${clientUrl}" data-dy="${escapeAttr(JSON.stringify(config({ u: url, ...extra })))}"></script>`;
	return conduitBridgeUrl ? `<script src="${conduitBridgeUrl}"></script>${tag}` : tag;
};
const rw = createRewriter(codec, { inject: injectFor });
// ?debug=1 on the worker's URL: every refused request says why on the
// "dynamo-debug" BroadcastChannel
const debug = opts.debug ? new BroadcastChannel('dynamo-debug') : null;
const log = [];
const note = (entry) => {
	if (!debug) return;
	entry.t = new Date().toISOString().slice(11, 23);
	log.push(entry);
	if (log.length > 300) log.shift();
};
const fail = (why, url) => {
	debug?.postMessage({ why, url: String(url) });
	note({ fail: why, url: String(url) });
	return Response.error();
};

// --- state ------------------------------------------------------------------
const jar = new CookieJar();
const bc = new BroadcastChannel('dynamo');
let saveTimer = 0;
// pages keep a synchronous mirror of the jar (document.cookie can not wait
// for this worker: Chrome sends synchronous XHR around service workers)
let dumpQueued = false;
jar.onchange = () => {
	if (!dumpQueued) {
		dumpQueued = true;
		queueMicrotask(() => {
			dumpQueued = false;
			bc.postMessage({ t: 'cookies', v: jar.version, list: jar.dump() });
		});
	}
	clearTimeout(saveTimer);
	saveTimer = setTimeout(saveCookies, 50);
};
/** clientId -> { url, origin, top } */
const clientMeta = new Map();
/** real URL -> last known "is the proxied top document" */
const topUrls = new Map();
const preflights = new Map();

function idb() {
	return new Promise((resolve, reject) => {
		const r = indexedDB.open('dynamo', 1);
		r.onupgradeneeded = () => r.result.createObjectStore('kv');
		r.onsuccess = () => resolve(r.result);
		r.onerror = () => reject(r.error);
	});
}
let dbp = null;
const db = () => (dbp ??= idb());
async function saveCookies() {
	try {
		const d = await db();
		d.transaction('kv', 'readwrite').objectStore('kv').put(jar.dump(), 'cookies');
	} catch {}
}
const ready = (async () => {
	try {
		const d = await db();
		const list = await new Promise((resolve) => {
			const r = d.transaction('kv').objectStore('kv').get('cookies');
			r.onsuccess = () => resolve(r.result);
			r.onerror = () => resolve(null);
		});
		const onchange = jar.onchange;
		jar.onchange = null;
		jar.load(list);
		jar.onchange = onchange;
	} catch {}
})();

sw.addEventListener('install', () => sw.skipWaiting());
sw.addEventListener('activate', (e) => e.waitUntil(sw.clients.claim()));

sw.addEventListener('message', (e) => {
	const d = e.data;
	if (!d || typeof d !== 'object' || !d.dy) return;
	if (d.dy === 'cookie' && typeof d.line === 'string') {
		ready.then(() => jar.set(d.line, d.url, { http: false }));
		return;
	}
	if (d.dy === 'cookies?') {
		ready.then(() => bc.postMessage({ t: 'cookies', v: jar.version, list: jar.dump() }));
		return;
	}
	if (d.dy === 'hello' && e.source?.id) {
		clientMeta.set(e.source.id, { url: d.url, origin: d.origin, top: !!d.top });
		if (clientMeta.size > 512) clientMeta.delete(clientMeta.keys().next().value);
		if (d.top) {
			topUrls.set(d.url, true);
			if (topUrls.size > 256) topUrls.delete(topUrls.keys().next().value);
		}
	}
	if (d.dy === 'conduit' && d.port) {
		transport = createConduitTransport(d.port);
	}
});

// --- routing -----------------------------------------------------------------
sw.addEventListener('fetch', (e) => {
	const url = e.request.url;
	if (url.startsWith(origin)) {
		if (url.startsWith(`${origin}${prefix}!/`)) return e.respondWith(internal(e));
		// dynamo's own files come from the network (and the HTTP cache)
		if (url.startsWith(origin + base) && !url.startsWith(origin + prefix)) return;
	}
	e.respondWith(route(e));
});

async function route(e) {
	const req = e.request;
	const url = req.url;
	await ready;
	let real = null;
	let cl = null;
	if (url.startsWith(codec.full)) {
		real = codec.decode(url);
		if (real === null) {
			// ../ climbed past the origin: the rest is a path on the client's origin
			cl = await clientOf(e);
			if (!cl || cl.origin === 'null') return notFound();
			real = cl.origin + url.slice(codec.full.length - 1);
		}
	} else if (url.startsWith(origin)) {
		cl = await clientOf(e);
		if (!cl) return fetch(req); // a page that is not ours
		if (cl.origin === 'null') return fail('opaque client, root-relative', url);
		real = cl.origin + url.slice(origin.length);
	} else {
		cl = await clientOf(e);
		real = url;
		// never the network directly: a client this worker can not place is
		// treated as an opaque origin
		if (!cl && req.mode !== 'navigate') cl = { url: '', origin: 'null', top: false };
		// //host URLs resolve to http: under an http proxy; the page is https,
		// where the browser itself would upgrade them
		if (cl && real.startsWith('http:') && cl.origin.startsWith('https:')) real = `https:${real.slice(5)}`;
	}
	if (cl === null && req.mode !== 'navigate') cl = await clientOf(e);
	try {
		return await proxy(e, real, cl);
	} catch (err) {
		if (req.mode === 'navigate') return errorPage(real, err);
		return fail(`exception: ${err?.stack ?? err}`, real);
	}
}

/** the proxied client a request comes from: { url, origin, top } */
async function clientOf(e) {
	const id = e.clientId;
	if (id) {
		const m = clientMeta.get(id);
		if (m) return m;
		const c = await sw.clients.get(id);
		if (c && c.url.startsWith(`${origin}${prefix}!/data`)) {
			const m2 = { url: new URL(c.url).searchParams.get('u') ?? '', origin: 'null', top: false };
			clientMeta.set(id, m2);
			return m2;
		}
		if (c) {
			const r = codec.decode(c.url);
			if (r) {
				const m2 = { url: r, origin: new URL(r).origin, top: topUrls.get(r) ?? false };
				clientMeta.set(id, m2);
				if (clientMeta.size > 512) clientMeta.delete(clientMeta.keys().next().value);
				return m2;
			}
		}
	}
	const ref = e.request.referrer;
	if (ref) {
		const r = codec.decode(ref);
		if (r) return { url: r, origin: new URL(r).origin, top: topUrls.get(r) ?? false };
	}
	return null;
}

// --- the proxy ------------------------------------------------------------------
const SIMPLE_METHODS = new Set(['GET', 'HEAD', 'POST']);
// headers that never make a request preflighted: safelisted ones, and the
// ones only the browser sets
const SAFE_REQUEST = new Set(['accept', 'accept-language', 'content-language', 'range', 'user-agent', 'accept-encoding', 'accept-charset', 'connection', 'content-length', 'cookie', 'dnt', 'priority', 'upgrade-insecure-requests', 'pragma', 'cache-control', 'x-client-data']);
const SAFELISTED_CT = /^(?:application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)(?:;|$)/i;
const NOT_KEYED = new Set(['referer', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user', 'upgrade-insecure-requests', 'priority']);
const DROP_RESPONSE = new Set([
	'content-security-policy',
	'content-security-policy-report-only',
	'x-frame-options',
	'cross-origin-opener-policy',
	'cross-origin-embedder-policy',
	'cross-origin-resource-policy',
	'clear-site-data',
	'set-cookie',
	'set-cookie2',
	'content-encoding',
	'transfer-encoding',
	'connection',
	'keep-alive',
	'strict-transport-security',
	'alt-svc',
	'nel',
	'report-to',
	'reporting-endpoints',
	'service-worker-allowed',
	'link',
	'origin-agent-cluster',
	'x-dy-h',
]);
const ACCEPT = {
	document: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
	iframe: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
	image: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
	style: 'text/css,*/*;q=0.1',
	script: '*/*',
};

const clientHints = (() => {
	const d = sw.navigator.userAgentData;
	if (!d?.brands) return null;
	return [
		['sec-ch-ua', d.brands.map((b) => `"${b.brand}";v="${b.version}"`).join(', ')],
		['sec-ch-ua-mobile', d.mobile ? '?1' : '?0'],
		['sec-ch-ua-platform', `"${d.platform}"`],
	];
})();
const isSecure = (u) => u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1';

function referrerFor(policy, refUrl, target) {
	if (!refUrl) return '';
	let r;
	try {
		r = new URL(refUrl);
	} catch {
		return '';
	}
	if (r.protocol !== 'http:' && r.protocol !== 'https:') return '';
	r.hash = '';
	r.username = '';
	r.password = '';
	const full = r.href;
	const originOnly = `${r.origin}/`;
	const same = r.origin === target.origin;
	const downgrade = r.protocol === 'https:' && target.protocol !== 'https:';
	switch (policy || 'strict-origin-when-cross-origin') {
		case 'no-referrer':
			return '';
		case 'no-referrer-when-downgrade':
			return downgrade ? '' : full;
		case 'origin':
			return originOnly;
		case 'origin-when-cross-origin':
			return same ? full : originOnly;
		case 'same-origin':
			return same ? full : '';
		case 'strict-origin':
			return downgrade ? '' : originOnly;
		case 'unsafe-url':
			return full;
		default:
			return same ? full : downgrade ? '' : originOnly;
	}
}

/** the real URL the browser computed a referrer from */
function realReferrer(req, cl) {
	const ref = req.referrer;
	if (!ref || ref === 'about:client') return cl?.url ?? '';
	const r = codec.decode(ref);
	if (r) return r;
	if (ref.startsWith(origin)) {
		// truncated by a policy, or a custom same-origin referrer
		if (ref === `${origin}/` && cl) return cl.url;
		return cl && cl.origin !== 'null' ? cl.origin + ref.slice(origin.length) : '';
	}
	return ''; // the host page: a typed navigation
}

async function proxy(e, real, cl) {
	const req = e.request;
	const target = new URL(real);
	const nav = req.mode === 'navigate';
	const dest = req.destination;
	const method = req.method;
	const initiatorOrigin = cl ? cl.origin : null;
	const refUrl = realReferrer(req, cl);
	// a navigation started from the host page, or from the proxied top itself
	const topNav = nav && (dest === 'document' || !refUrl || (cl?.top ?? topUrls.get(refUrl) ?? false));

	let initiator = initiatorOrigin;
	if (nav) initiator = refUrl ? new URL(refUrl).origin : null;
	const sameOrigin = initiator === target.origin;
	const sameSite =
		initiator === null ||
		(initiator !== 'null' &&
			new URL(initiator).protocol === target.protocol &&
			site(new URL(initiator).hostname) === site(target.hostname));
	const fetchSite = initiator === null ? 'none' : sameOrigin ? 'same-origin' : sameSite ? 'same-site' : 'cross-site';

	// CORS: a cross-origin request in cors mode, as the page's origin sees it
	const cors = !nav && req.mode === 'cors' && !sameOrigin && initiator !== null;
	const credentials = req.credentials;
	const sendCookies =
		credentials === 'include' || (credentials === 'same-origin' && (sameOrigin || nav)) || nav;

	// request headers
	const keyed = [];
	const loose = [];
	let hasAccept = false;
	let ct = null;
	const customHeaders = [];
	for (const [k, v] of req.headers) {
		// what the browser added itself describes the proxy, not the page
		if (k === 'origin' || k === 'referer' || k === 'host' || k.startsWith('sec-fetch-')) continue;
		if (k === 'accept') hasAccept = true;
		if (k === 'content-type') ct = v;
		(NOT_KEYED.has(k) ? loose : keyed).push([k, v]);
		if (k === 'content-type') {
			if (!SAFELISTED_CT.test(v)) customHeaders.push(k);
		} else if (!SAFE_REQUEST.has(k) && !k.startsWith('sec-') && !k.startsWith('proxy-')) customHeaders.push(k);
	}
	if (!hasAccept) keyed.push(['accept', ACCEPT[dest] ?? '*/*']);
	if (sendCookies && initiator !== 'null') {
		const ctx = sameSite ? 'strict' : topNav && (method === 'GET' || method === 'HEAD') ? 'lax' : 'none';
		const cookie = jar.header(target, { sameSite: ctx });
		if (cookie) keyed.push(['cookie', cookie]);
	}
	if (initiator !== null && (cors || (method !== 'GET' && method !== 'HEAD'))) {
		keyed.push(['origin', initiator]);
	}
	const referer = referrerFor(req.referrerPolicy, refUrl, target);
	if (referer) loose.push(['referer', referer]);
	if (isSecure(target)) {
		loose.push(['sec-fetch-site', fetchSite]);
		loose.push(['sec-fetch-mode', nav ? 'navigate' : req.mode]);
		loose.push(['sec-fetch-dest', dest === '' ? 'empty' : topNav && dest === 'iframe' ? 'document' : dest]);
		if (nav && fetchSite === 'none') loose.push(['sec-fetch-user', '?1']);
	}
	if (nav) loose.push(['upgrade-insecure-requests', '1']);
	// the low-entropy client hints this browser sends on every secure request;
	// a service worker never sees them on navigations
	if (isSecure(target) && clientHints && !req.headers.has('sec-ch-ua')) for (const h of clientHints) keyed.push(h);

	const body = method === 'GET' || method === 'HEAD' ? undefined : await req.arrayBuffer();

	// a preflight first, when the page's request needs one
	if (cors && (!SIMPLE_METHODS.has(method) || customHeaders.length)) {
		const ok = await preflight(target, initiator, method, customHeaders, credentials === 'include', req);
		if (!ok) return fail(`preflight refused (${method} ${customHeaders})`, real);
	}

	const res = await transport.request(target.href, {
		method,
		keyed,
		loose,
		body,
		cache: req.cache === 'only-if-cached' ? 'default' : req.cache,
		signal: req.signal,
	});
	const status = res.status;
	const raw = res.headers;

	// cookies
	const isCorsFail =
		cors && !corsAllowed(raw, initiator, credentials === 'include');
	if (credentials !== 'omit' && !(cors && credentials !== 'include') && initiator !== 'null') {
		const ctx = sameSite ? 'strict' : topNav ? 'lax' : 'none';
		for (const [k, v] of raw) if (k.toLowerCase() === 'set-cookie') jar.set(v, target, { sameSiteContext: ctx });
	}

	// redirects
	if (status >= 300 && status < 400 && status !== 304) {
		note({ m: method, url: real, status, location: header(raw, 'location') });
		const loc = header(raw, 'location');
		if (loc !== null) {
			if (cors && isCorsFail) return fail('cors redirect refused', real);
			if (req.redirect === 'error') return fail('redirect: error', real);
			let next;
			try {
				next = new URL(loc, target);
			} catch {
				return fail('bad Location', real);
			}
			if (next.protocol !== 'http:' && next.protocol !== 'https:') return fail('redirect to non-http', real);
			const code = [301, 302, 303, 307, 308].includes(status) ? status : 302;
			// navigations follow in proxy form; subresources that were requested
			// by their real cross-origin URL follow the real one, which the
			// browser hands straight back to this worker
			const proxiedRequest = req.url.startsWith(origin);
			const to = nav || proxiedRequest ? codec.encode(next) : next.href;
			const rh = { location: to };
			if (cors) {
				rh['access-control-allow-origin'] = origin;
				if (credentials === 'include') rh['access-control-allow-credentials'] = 'true';
			}
			return new Response(null, { status: code, headers: rh });
		}
	}

	note({ m: method, url: real, mode: req.mode, dest, cors, status, initiator, cred: credentials, acao: header(raw, 'access-control-allow-origin') });
	if (isCorsFail && (req.headers.get('accept') ?? '').includes('text/event-stream')) {
		// an EventSource whose CORS check fails is closed, not retried: a
		// response it can not use does that
		return new Response('', { status: 200, headers: { 'content-type': 'text/plain', 'access-control-allow-origin': origin } });
	}
	if (isCorsFail) return fail(`cors refused (origin ${initiator}, acao ${header(raw, 'access-control-allow-origin')}, credentials ${credentials})`, real);

	const statusText = res.statusText;
	const headers = new Headers();
	let contentType = '';
	let refreshHeader = null;
	for (const [k, v] of raw) {
		const l = k.toLowerCase();
		if (DROP_RESPONSE.has(l)) continue;
		if (l === 'content-type') contentType = v;
		if (l === 'refresh') {
			refreshHeader = v;
			continue;
		}
		if (cors && (l === 'access-control-allow-origin' || l === 'access-control-allow-credentials')) continue;
		try {
			headers.append(k, v);
		} catch {}
	}
	if (cors) {
		// dynamo checked CORS against the page's emulated origin; the browser
		// checks again against the proxy's own, and filters exposed headers
		headers.set('access-control-allow-origin', origin);
		if (credentials === 'include') headers.set('access-control-allow-credentials', 'true');
	}
	if (refreshHeader !== null) {
		const m = /^(\s*[\d.]+\s*[;,]?\s*(?:url\s*=\s*)?)(.*)$/i.exec(refreshHeader);
		const r = m && m[2] ? rw.nav(m[2].replace(/^['"]|['"]$/g, ''), target.href) : null;
		headers.set('refresh', r ? m[1] + r : refreshHeader);
	}
	const nullBody = status === 204 || status === 205 || status === 304 || method === 'HEAD';
	const init = { status: status < 200 || status > 599 ? 200 : status, statusText, headers };
	if (nullBody) return new Response(null, init);

	const isDoc = nav || dest === 'iframe' || dest === 'frame' || dest === 'document';
	const mime = contentType.split(';')[0].trim().toLowerCase();
	let resBody = res.body;
	let html = mime === 'text/html' || mime === 'application/xhtml+xml';
	if (isDoc && mime === '' && nav && resBody) {
		// no Content-Type: the browser sniffs, and only markup becomes HTML
		const sniffed = await sniff(resBody);
		resBody = sniffed.body;
		html = sniffed.html;
	}
	if (isDoc && html) {
		if (mime === '') headers.set('content-type', 'text/html');
		headers.delete('content-length');
		const extra = {
			r: document_referrer(req, refUrl, target, topNav),
			c: jar.header(target, { http: false, sameSite: 'strict' }),
			v: jar.version,
			t: topNav ? 1 : 0,
		};
		return new Response(htmlStream(resBody, target.href, contentType, extra), init);
	}
	if (dest === 'script' || dest === 'worker' || dest === 'sharedworker') {
		if (status >= 200 && status < 300) {
			const buf = await res.arrayBuffer();
			const out = await script(buf, contentType, dest !== 'script', target.href);
			if (out !== buf) headers.delete('content-length');
			if (dest !== 'script' && !/javascript|ecmascript/i.test(mime))
				headers.set('content-type', 'text/javascript');
			return new Response(out, init);
		}
	}
	return new Response(resBody, init);
}

// the HTML signatures of the MIME sniffing standard, over a body's first
// bytes; the bytes read are put back in front of the rest
const HTML_SIGS = /^(?:<!doctype html|<html|<head|<script|<iframe|<h1|<div|<font|<table|<a|<style|<title|<b|<body|<br|<p)[ >]|^<!--/i;
async function sniff(body) {
	const reader = body.getReader();
	const got = [];
	let size = 0;
	let done = false;
	while (size < 512) {
		const r = await reader.read();
		if (r.done) {
			done = true;
			break;
		}
		got.push(r.value);
		size += r.value.byteLength;
	}
	const head = new Uint8Array(Math.min(size, 512));
	let o = 0;
	for (const c of got) {
		if (o >= head.length) break;
		head.set(c.subarray(0, head.length - o), o);
		o += Math.min(c.byteLength, head.length - o);
	}
	let start = 0;
	if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) start = 3;
	while (start < head.length && (head[start] === 9 || head[start] === 10 || head[start] === 12 || head[start] === 13 || head[start] === 32)) start++;
	const text = String.fromCharCode(...head.subarray(start, start + 16));
	const out = new ReadableStream({
		start(c) {
			for (const g of got) c.enqueue(g);
			if (done) c.close();
		},
		async pull(c) {
			if (done) return;
			const r = await reader.read();
			if (r.done) {
				done = true;
				c.close();
			} else c.enqueue(r.value);
		},
		cancel(why) {
			return reader.cancel(why);
		},
	});
	return { html: HTML_SIGS.test(text), body: out };
}

function document_referrer(req, refUrl, target, topNav) {
	// what document.referrer will say: the referrer the browser would send
	if (!refUrl) return '';
	return referrerFor(req.referrerPolicy, refUrl, target);
}

function header(raw, name) {
	for (const [k, v] of raw) if (k.toLowerCase() === name) return v;
	return null;
}

function corsAllowed(raw, originValue, withCredentials) {
	const acao = header(raw, 'access-control-allow-origin');
	if (acao === null) return false;
	if (acao.trim() === '*') return !withCredentials;
	if (acao.trim() !== originValue) return false;
	if (withCredentials) return (header(raw, 'access-control-allow-credentials') ?? '').trim() === 'true';
	return true;
}

async function preflight(target, originValue, method, headers, withCredentials, req) {
	const list = [...new Set(headers)].sort();
	const key = `${originValue} ${target.href} ${method} ${list.join(',')} ${withCredentials}`;
	const hit = preflights.get(key);
	if (hit && hit > Date.now()) return true;
	const keyed = [
		['origin', originValue],
		['access-control-request-method', method],
		['accept', '*/*'],
	];
	if (list.length) keyed.push(['access-control-request-headers', list.join(',')]);
	const res = await transport.request(target.href, { method: 'OPTIONS', keyed, loose: [], cache: 'no-store', signal: req.signal });
	if (res.status < 200 || res.status > 299) return false;
	const raw = res.headers;
	if (!corsAllowed(raw, originValue, withCredentials)) return false;
	const allowM = (header(raw, 'access-control-allow-methods') ?? '').toUpperCase().split(/\s*,\s*/);
	if (!SIMPLE_METHODS.has(method) && !allowM.includes(method) && !(allowM.includes('*') && !withCredentials)) return false;
	const allowH = (header(raw, 'access-control-allow-headers') ?? '').toLowerCase().split(/\s*,\s*/);
	for (const h of list) if (!allowH.includes(h) && !(allowH.includes('*') && !withCredentials)) return false;
	const age = Math.min(Number(header(raw, 'access-control-max-age') ?? 5) || 5, 7200);
	preflights.set(key, Date.now() + age * 1000);
	if (preflights.size > 1024) preflights.delete(preflights.keys().next().value);
	return true;
}

// --- bodies --------------------------------------------------------------------
function charsetOf(contentType) {
	const m = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType);
	return m ? m[1].toLowerCase() : null;
}
const isUtf8 = (cs) => cs === 'utf-8' || cs === 'utf8' || cs === 'unicode-1-1-utf-8';
const bytesDecoder = new TextDecoder('x-user-defined');
function encodeBytes(s) {
	const n = s.length;
	const out = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		const c = s.charCodeAt(i);
		out[i] = c < 0x80 ? c : c >= 0xf780 && c <= 0xf7ff ? c - 0xf700 : 0x3f;
	}
	return out;
}

async function script(buf, contentType, isWorker, url) {
	const cs = charsetOf(contentType);
	const bytes = new Uint8Array(buf);
	const utf8 = cs === null ? !hasHighBytes(bytes) || validUtf8(bytes) : isUtf8(cs);
	const text = utf8 ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) : bytesDecoder.decode(bytes);
	let out = rewriteJs(text);
	if (isWorker) {
		const rt = await runtime();
		const cfg = `self.$dy$cfg=${JSON.stringify(config({ u: url, w: 1, ck: jar.dump() }))};`;
		const m = /^(\s*(?:(['"])use strict\2;?\s*))/.exec(out);
		out = m ? m[1] + cfg + rt + out.slice(m[1].length) : `${cfg + rt}\n${out}`;
	} else if (out === text) return buf;
	return utf8 ? new TextEncoder().encode(out) : encodeBytes(out);
}
function hasHighBytes(b) {
	for (let i = 0; i < b.length; i++) if (b[i] > 127) return true;
	return false;
}
function validUtf8(b) {
	try {
		new TextDecoder('utf-8', { fatal: true }).decode(b);
		return true;
	} catch {
		return false;
	}
}

let runtimeText = null;
async function runtime() {
	if (runtimeText === null) {
		const r = await fetch(clientUrl);
		runtimeText = `${await r.text()}\n`;
	}
	return runtimeText;
}

function htmlStream(body, url, contentType, extra) {
	let rewriter = null;
	let mode = null; // 'utf8' | 'bytes'
	let utf8Decoder = null;
	let pending = null; // bytes before the charset is known
	const enc = new TextEncoder();
	const headerCs = charsetOf(contentType);
	const out = (s, ctrl) => {
		if (!s) return;
		ctrl.enqueue(mode === 'utf8' ? enc.encode(s) : encodeBytes(s));
	};
	const decide = (bytes) => {
		let cs = headerCs;
		if (cs === null) {
			const head = bytesDecoder.decode(bytes.subarray(0, 1024));
			const m = /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9_-]+)/i.exec(head);
			if (m) cs = m[1].toLowerCase();
			else if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) cs = 'utf-8';
		}
		mode = cs !== null && isUtf8(cs) ? 'utf8' : 'bytes';
		if (mode === 'utf8') utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });
		rewriter = rw.document(url, extra);
	};
	const feed = (bytes, ctrl, final) => {
		const s = mode === 'utf8' ? utf8Decoder.decode(bytes, { stream: !final }) : bytesDecoder.decode(bytes);
		out(rewriter.write(s), ctrl);
	};
	return body.pipeThrough(
		new TransformStream({
			transform(chunk, ctrl) {
				if (mode === null) {
					pending = pending ? concat(pending, chunk) : chunk;
					if (pending.length < 1024) return;
					decide(pending);
					const p = pending;
					pending = null;
					feed(p, ctrl, false);
					return;
				}
				feed(chunk, ctrl, false);
			},
			flush(ctrl) {
				if (mode === null) {
					decide(pending ?? new Uint8Array(0));
					if (pending) feed(pending, ctrl, false);
				}
				if (mode === 'utf8') out(rewriter.write(utf8Decoder.decode()), ctrl);
				out(rewriter.end(), ctrl);
			},
		}),
	);
}
function concat(a, b) {
	const c = new Uint8Array(a.length + b.length);
	c.set(a);
	c.set(b, a.length);
	return c;
}

// --- internal routes ---------------------------------------------------------
async function internal(e) {
	await ready;
	const u = new URL(e.request.url);
	const op = u.pathname.slice(prefix.length + 2);
	const target = u.searchParams.get('u');
	const text = (s) => new Response(s, { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
	try {
		switch (op) {
			case 'cookie': {
				// document.cookie for a page at u (reads; POST sets one cookie line)
				if (e.request.method === 'POST') jar.set(await e.request.text(), target, { http: false });
				return text(jar.header(target, { http: false, sameSite: 'strict' }));
			}
			case 'ws': {
				// the Cookie header a WebSocket handshake to u carries
				const t = new URL(target);
				t.protocol = t.protocol === 'wss:' ? 'https:' : 'http:';
				const o = u.searchParams.get('o');
				const ss = o && o !== 'null' && site(new URL(o).hostname) === site(t.hostname);
				return text(jar.header(t, { sameSite: ss ? 'strict' : 'none' }));
			}
			case 'log':
				return new Response(JSON.stringify(log), { headers: { 'content-type': 'application/json' } });
			case 'data': {
				// a data: document in a frame: served under the proxy, opaque origin
				const r = await fetch(target);
				const ct = r.headers.get('content-type') || 'text/html';
				if (!/html/i.test(ct)) return new Response(r.body, { headers: { 'content-type': ct } });
				return new Response(htmlStream(r.body, target, ct, { o: 'null', c: '' }), {
					headers: { 'content-type': ct },
				});
			}
		}
	} catch (err) {
		return new Response(String(err), { status: 500 });
	}
	return notFound();
}

const notFound = () => new Response('not found', { status: 404, statusText: 'Not Found' });

function errorPage(url, err) {
	const msg = String(err?.message ?? err).replace(/[<&]/g, (c) => (c === '<' ? '&lt;' : '&amp;'));
	const u = String(url).replace(/[<&"]/g, (c) => ({ '<': '&lt;', '&': '&amp;', '"': '&quot;' })[c]);
	return new Response(
		`<!doctype html><meta charset="utf-8"><title>Can't reach this page</title><style>body{font:15px system-ui;margin:15vh auto;max-width:36em;padding:0 1em;color:#333}code{word-break:break-all}</style><h1>Can't reach this page</h1><p><code>${u}</code></p><p>${msg}</p>`,
		{ status: 502, headers: { 'content-type': 'text/html; charset=utf-8' } },
	);
}
