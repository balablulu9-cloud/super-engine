// dynamo's server half: the relay and the static files, with no dependencies.
//
//   import { dynamo } from 'dynamo-proxy';
//   const dy = dynamo();                       // serves /dynamo/
//   http.createServer((req, res) => dy.handle(req, res) || app(req, res))
//       .on('upgrade', (req, sock, head) => dy.upgrade(req, sock, head) || sock.destroy());
//
// or with express: app.use(dy.middleware) and server.on('upgrade', dy.upgrade).
//
// The relay is deliberately dumb and stateless. The service worker sends
// GET|POST|... <base>r?u=<url> with the page's request headers in `x-dy`
// (the ones that may change a response) and `x-dy-n` (the ones that may not:
// referer, sec-fetch-*). The upstream response comes back with its status,
// its cache headers and its Content-Encoding as real headers, so the
// browser's own HTTP cache and decompressor do their work, and with every
// header it had, Set-Cookie included, listed in `x-dy-h` for the worker.
// Redirects are answered with 200 and `x-dy-status`, so the worker decides
// what a redirect means for the page.
import { readFileSync, existsSync, statSync } from 'node:fs';
import { request as httpRequest, Agent as HttpAgent } from 'node:http';
import { request as httpsRequest, Agent as HttpsAgent } from 'node:https';
import dns from 'node:dns';
import { isIP } from 'node:net';
import { brotliCompressSync, gzipSync, constants as zc } from 'node:zlib';
import { createHash } from 'node:crypto';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCodec } from '../src/shared/url.js';
import { acceptWebSocket, serveMux } from './mux.js';
import { createUpstream } from './upstream.js';
import { serveWisp } from './wisp.js';

export const distPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');

const HOP = new Set([
	'connection',
	'keep-alive',
	'proxy-connection',
	'transfer-encoding',
	'te',
	'trailer',
	'upgrade',
	'host',
]);
// response headers the browser itself should see on the relay's response
const PASS = new Set([
	'content-type',
	'content-encoding',
	'content-length',
	'cache-control',
	'expires',
	'etag',
	'last-modified',
	'age',
	'date',
	'content-range',
	'accept-ranges',
	'content-language',
	'pragma',
]);
const MIME = {
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.map': 'application/json',
	'.html': 'text/html; charset=utf-8',
	'.json': 'application/json',
	'.css': 'text/css',
	'.wasm': 'application/wasm',
};

function isPrivate(ip) {
	if (ip.includes(':')) {
		const v = ip.toLowerCase();
		if (v === '::1' || v === '::') return true;
		if (v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')) return true;
		const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
		return m ? isPrivate(m[1]) : false;
	}
	const [a, b] = ip.split('.').map(Number);
	return (
		a === 10 ||
		a === 127 ||
		a === 0 ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 100 && b >= 64 && b <= 127) ||
		a >= 224
	);
}

/**
 * @param {object} [opts]
 * @param {string} [opts.base] the URL directory dynamo is served from ('/dynamo/')
 * @param {boolean} [opts.allowPrivate] let pages reach private/loopback addresses
 * @param {string} [opts.dist] where the built client files are
 * @param {number} [opts.timeout] upstream timeout in ms (30000)
 * @param {(url: URL, req: import('node:http').IncomingMessage) => boolean} [opts.filter]
 *   return false to refuse a destination
 */
export function dynamo(opts = {}) {
	const base = opts.base ?? '/dynamo/';
	const allowPrivate = !!opts.allowPrivate;
	const dist = opts.dist ?? distPath;
	const timeout = opts.timeout ?? 30000;
	const prefix = `${base}~/`;
	const codecs = new Map();
	const codecFor = (codec) => {
		let c = codecs.get(codec);
		if (!c) codecs.set(codec, (c = createCodec({ prefix, origin: 'http://dynamo.invalid', codec })));
		return c;
	};
	const agentOpts = { keepAlive: true, maxSockets: 256, keepAliveMsecs: 15000, scheduling: 'lifo' };
	const lookup = (host, o, cb) =>
		dns.lookup(host, o, (err, addr, family) => {
			if (err) return cb(err);
			const list = Array.isArray(addr) ? addr : [{ address: addr, family }];
			if (!allowPrivate && list.some((x) => isPrivate(x.address))) {
				const e = new Error(`refusing private address for ${host}`);
				e.code = 'EDYPRIVATE';
				return cb(e);
			}
			cb(null, addr, family);
		});
	const http = new HttpAgent({ ...agentOpts, lookup });
	// these connections speak HTTP/1.1, and say so in the TLS handshake
	const https = new HttpsAgent({ ...agentOpts, lookup, ALPNProtocols: ['http/1.1'] });
	const upstream = createUpstream({ httpAgent: http, httpsAgent: https, lookup, timeout, http2: opts.http2 !== false });

	// --- static files ------------------------------------------------------
	const files = new Map();
	function file(name) {
		let f = files.get(name);
		if (f !== undefined && !opts.watch) return f;
		const path = join(dist, name);
		if (!name || name.includes('..') || !existsSync(path) || !statSync(path).isFile()) return null;
		const body = readFileSync(path);
		f = {
			body,
			br: body.length > 512 ? brotliCompressSync(body, { params: { [zc.BROTLI_PARAM_QUALITY]: 11 } }) : null,
			gz: body.length > 512 ? gzipSync(body, { level: 9 }) : null,
			type: MIME[extname(name)] ?? 'application/octet-stream',
			etag: `"${createHash('sha1').update(body).digest('base64url').slice(0, 16)}"`,
		};
		files.set(name, f);
		return f;
	}
	function serveFile(req, res, name, versioned) {
		const f = file(name);
		if (!f) return false;
		res.setHeader('content-type', f.type);
		res.setHeader('etag', f.etag);
		res.setHeader('vary', 'accept-encoding');
		// the service worker must always be checked; the rest is versioned by etag
		res.setHeader(
			'cache-control',
			name === 'sw.js' ? 'no-cache' : versioned ? 'public, max-age=31536000, immutable' : 'public, max-age=60, stale-while-revalidate=3600',
		);
		if (name === 'sw.js') res.setHeader('service-worker-allowed', base);
		if (req.headers['if-none-match'] === f.etag) {
			res.statusCode = 304;
			res.end();
			return true;
		}
		const ae = String(req.headers['accept-encoding'] ?? '');
		let body = f.body;
		if (f.br && /\bbr\b/.test(ae)) {
			res.setHeader('content-encoding', 'br');
			body = f.br;
		} else if (f.gz && /\bgzip\b/.test(ae)) {
			res.setHeader('content-encoding', 'gzip');
			body = f.gz;
		}
		res.setHeader('content-length', body.length);
		res.end(req.method === 'HEAD' ? undefined : body);
		return true;
	}

	// --- the relay ---------------------------------------------------------
	function parseMeta(v) {
		if (!v) return [];
		try {
			const list = JSON.parse(decodeURIComponent(v));
			return Array.isArray(list) ? list : [];
		} catch {
			return [];
		}
	}

	function fail(res, status, message) {
		if (res.headersSent) return res.destroy();
		res.writeHead(status, { 'content-type': 'text/plain', 'x-dy-error': message, 'cache-control': 'no-store' });
		res.end(message);
	}

	function relay(req, res, target, direct = false) {
		let url;
		try {
			url = new URL(target);
		} catch {
			return fail(res, 400, 'bad url');
		}
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return fail(res, 400, 'bad scheme');
		if (opts.filter && opts.filter(url, req) === false) return fail(res, 403, 'refused');
		if (!allowPrivate && isIP(url.hostname.replace(/^\[|\]$/g, '')) && isPrivate(url.hostname.replace(/^\[|\]$/g, '')))
			return fail(res, 403, 'refusing private address');

		const headers = {};
		const add = (k, v) => {
			k = String(k).toLowerCase();
			if (HOP.has(k) || k.startsWith('x-dy')) return;
			if (k === 'cookie' && headers.cookie) headers.cookie += `; ${v}`;
			else headers[k] = String(v);
		};
		if (direct) {
			// a request no service worker saw: what the browser sent, minus what
			// describes the proxy
			for (const h of ['accept', 'range', 'content-type', 'accept-language', 'user-agent', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'])
				if (req.headers[h]) add(h, req.headers[h]);
		} else {
			for (const [k, v] of parseMeta(req.headers['x-dy'])) add(k, v);
			for (const [k, v] of parseMeta(req.headers['x-dy-n'])) add(k, v);
		}
		// what the browser itself knows best
		if (!headers['user-agent'] && req.headers['user-agent']) headers['user-agent'] = req.headers['user-agent'];
		if (!headers['accept-language'] && req.headers['accept-language'])
			headers['accept-language'] = req.headers['accept-language'];
		headers['accept-encoding'] = req.headers['accept-encoding'] || 'gzip, deflate, br';
		// the browser revalidating its cached copy of this relay response
		const browserConditional = !!(req.headers['if-none-match'] || req.headers['if-modified-since']);
		if (req.headers['if-none-match']) headers['if-none-match'] = req.headers['if-none-match'];
		if (req.headers['if-modified-since']) headers['if-modified-since'] = req.headers['if-modified-since'];
		if (req.headers['content-length'] && req.method !== 'GET' && req.method !== 'HEAD') headers['content-length'] = req.headers['content-length'];
		if (req.headers['content-type'] && !headers['content-type']) headers['content-type'] = req.headers['content-type'];
		headers.host = url.host;

		const up = upstream(url, req.method, headers);
		up.on('timeout', () => up.destroy(new Error('upstream timeout')));
		up.on('error', (e) => fail(res, 502, e.code === 'EDYPRIVATE' ? 'refusing private address' : `upstream: ${e.code || e.message}`));
		up.on('response', (r) => {
			const status = r.statusCode;
			const out = {};
			const raw = [];
			const vary = ['x-dy'];
			for (let k = 0; k < r.rawHeaders.length; k += 2) {
				const name = r.rawHeaders[k];
				const value = r.rawHeaders[k + 1];
				const lower = name.toLowerCase();
				raw.push([name, value]);
				if (lower === 'vary') vary.push(value);
				else if (PASS.has(lower)) out[lower] = value;
			}
			out.vary = vary.join(', ');
			out['x-dy-h'] = encodeURIComponent(JSON.stringify(raw));
			if (r.statusMessage) out['x-dy-st'] = encodeURIComponent(r.statusMessage);
			let code = status;
			if (direct) {
				delete out['x-dy-h'];
				delete out['x-dy-st'];
				if (status >= 300 && status < 400 && status !== 304) {
					const loc = r.headers.location;
					let to = null;
					try {
						to = loc ? codecFor('plain').path(new URL(loc, url)) : null;
					} catch {}
					r.resume();
					res.writeHead(to ? 302 : 502, to ? { location: to, 'cache-control': 'no-store' } : {});
					return res.end();
				}
			} else if ((status >= 300 && status < 400 && !(status === 304 && browserConditional)) || status < 200) {
				out['x-dy-status'] = String(status);
				code = 200;
			}
			if (status === 304 && browserConditional) {
				// the browser keeps the headers it cached with the full response
				delete out['content-length'];
				delete out['x-dy-h'];
				delete out['x-dy-st'];
			}
			// a HEAD's or a 204/304's body is empty; keep content-length honest
			try {
				res.writeHead(code, out);
			} catch {
				return fail(res, 502, 'bad upstream headers');
			}
			r.pipe(res);
			r.on('error', () => res.destroy());
		});
		// (bodies are small enough to hand over whole, which HTTP/2 prefers)
		if (req.method === 'GET' || req.method === 'HEAD') up.end();
		else {
			const chunks = [];
			req.on('data', (c) => chunks.push(c));
			req.on('end', () => up.end(Buffer.concat(chunks)));
		}
		res.on('close', () => {
			if (!res.writableFinished) up.destroy();
		});
	}

	// --- the multiplexed relay (one WebSocket, many requests) --------------
	function muxStart(req, meta, body, out) {
		let url;
		try {
			url = new URL(meta.u);
		} catch {
			return out.error('bad url');
		}
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return out.error('bad scheme');
		if (opts.filter && opts.filter(url, req) === false) return out.error('refused');
		const host = url.hostname.replace(/^\[|\]$/g, '');
		if (!allowPrivate && isIP(host) && isPrivate(host)) return out.error('refusing private address');
		const headers = {};
		for (const [k0, v] of meta.h || []) {
			const k = String(k0).toLowerCase();
			if (HOP.has(k) || k.startsWith('x-dy')) continue;
			if (k === 'cookie' && headers.cookie) headers.cookie += `; ${v}`;
			else headers[k] = String(v);
		}
		if (!headers['user-agent'] && req.headers['user-agent']) headers['user-agent'] = req.headers['user-agent'];
		if (!headers['accept-language'] && req.headers['accept-language']) headers['accept-language'] = req.headers['accept-language'];
		headers['accept-encoding'] = meta.ae || 'gzip, deflate';
		if (body) headers['content-length'] = String(body.length);
		headers.host = url.host;
		const up = upstream(url, meta.m || 'GET', headers);
		out.onabort = () => up.destroy();
		up.on('timeout', () => up.destroy(new Error('upstream timeout')));
		up.on('error', (e) => out.error(e.code === 'EDYPRIVATE' ? 'refusing private address' : `upstream: ${e.code || e.message}`));
		up.on('response', (r) => {
			const raw = [];
			for (let k = 0; k < r.rawHeaders.length; k += 2) raw.push([r.rawHeaders[k], r.rawHeaders[k + 1]]);
			out.head({ s: r.statusCode, t: r.statusMessage || '', h: raw });
			r.on('data', (chunk) => {
				if (out.data(chunk) === false) {
					r.pause();
					out.drain(() => r.resume());
				}
			});
			r.on('end', () => out.end());
			r.on('error', (e) => out.error(String(e.message)));
		});
		up.end(body ?? undefined);
	}

	// --- websockets: a socket splice after the upstream handshake ----------
	function wsUpgrade(req, socket, head, params) {
		let url;
		try {
			url = new URL(params.get('u'));
		} catch {
			return socket.destroy();
		}
		if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return socket.destroy();
		if (opts.filter && opts.filter(url, req) === false) return socket.destroy();
		const secure = url.protocol === 'wss:';
		const headers = {
			host: url.host,
			connection: 'Upgrade',
			upgrade: 'websocket',
			'sec-websocket-version': req.headers['sec-websocket-version'] ?? '13',
			'sec-websocket-key': req.headers['sec-websocket-key'],
		};
		for (const h of ['sec-websocket-extensions', 'sec-websocket-protocol', 'user-agent', 'accept-language', 'pragma', 'cache-control'])
			if (req.headers[h]) headers[h] = req.headers[h];
		if (params.get('o')) headers.origin = params.get('o');
		if (params.get('c')) headers.cookie = params.get('c');
		const up = (secure ? httpsRequest : httpRequest)({
			host: url.hostname.replace(/^\[|\]$/g, ''),
			port: url.port || (secure ? 443 : 80),
			path: url.pathname + url.search,
			headers,
			lookup,
			servername: isIP(url.hostname) ? undefined : url.hostname,
			...(secure ? { ALPNProtocols: ['http/1.1'] } : {}),
			timeout,
		});
		up.on('timeout', () => up.destroy());
		up.on('error', () => socket.destroy());
		up.on('response', (r) => {
			socket.end(`HTTP/1.1 ${r.statusCode} ${r.statusMessage}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
			r.resume();
		});
		up.on('upgrade', (r, upSocket, upHead) => {
			let lines = `HTTP/1.1 101 Switching Protocols\r\n`;
			for (let k = 0; k < r.rawHeaders.length; k += 2) {
				const name = r.rawHeaders[k].toLowerCase();
				if (name === 'upgrade' || name === 'connection' || name.startsWith('sec-websocket-'))
					lines += `${r.rawHeaders[k]}: ${r.rawHeaders[k + 1]}\r\n`;
			}
			socket.write(`${lines}\r\n`);
			if (upHead?.length) socket.write(upHead);
			if (head?.length) upSocket.write(head);
			upSocket.setNoDelay(true);
			socket.setNoDelay?.(true);
			upSocket.pipe(socket);
			socket.pipe(upSocket);
			const done = () => {
				upSocket.destroy();
				socket.destroy();
			};
			upSocket.on('error', done);
			socket.on('error', done);
			upSocket.on('close', done);
			socket.on('close', done);
		});
		up.end();
	}

	/** handle a request under base; returns false when it is not ours */
	function handle(req, res) {
		const u = req.url;
		if (!u.startsWith(base)) return false;
		const q = u.indexOf('?');
		const name = u.slice(base.length, q === -1 ? undefined : q);
		if (name === 'r') {
			const params = new URLSearchParams(q === -1 ? '' : u.slice(q + 1));
			relay(req, res, params.get('u'));
			return true;
		}
		if (u.startsWith(prefix)) {
			// a proxied URL the service worker did not answer: a document
			// opened before the worker was installed, or a request from a
			// context it does not control (about:blank, srcdoc, blob:)
			if (req.headers['sec-fetch-mode'] === 'navigate') {
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
				res.end(
					`<!doctype html><meta charset="utf-8"><title>Loading…</title><script>navigator.serviceWorker.register(${JSON.stringify(`${base}sw.js`)},{scope:${JSON.stringify(prefix)}}).then(()=>navigator.serviceWorker.ready).then(()=>location.reload())</script>`,
				);
				return true;
			}
			let real = null;
			for (const c of ['plain', 'xor']) if ((real = codecFor(c).decode(u)) !== null) break;
			if (real === null) {
				res.writeHead(404).end();
				return true;
			}
			relay(req, res, real, true);
			return true;
		}
		if (req.method === 'GET' || req.method === 'HEAD') return serveFile(req, res, name, q !== -1 && u.includes('v=', q));
		return false;
	}

	/** handle an upgrade under base; returns false when it is not ours */
	function upgrade(req, socket, head) {
		const u = req.url;
		if (u === `${base}m` || u.startsWith(`${base}m?`)) {
			const ws = acceptWebSocket(req, socket);
			if (ws) serveMux(ws, (meta, body, out) => muxStart(req, meta, body, out));
			return true;
		}
		if (u === `${base}c` || u.startsWith(`${base}c?`)) {
			const ws = acceptWebSocket(req, socket);
			if (ws) serveWisp(ws, { lookup, filter: opts.filter, allowPrivate, timeout, isPrivate });
			return true;
		}
		if (!u.startsWith(`${base}w?`)) return false;
		wsUpgrade(req, socket, head, new URLSearchParams(u.slice(base.length + 2)));
		return true;
	}

	return {
		base,
		handle,
		upgrade,
		middleware(req, res, next) {
			if (!handle(req, res)) next();
		},
		close() {
			http.destroy();
			https.destroy();
		},
	};
}

export default dynamo;
