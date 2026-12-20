// The service worker's side of the relay (see server/index.js, server/mux.js).
//
// A transport is anything with request(url, init) -> { status, statusText,
// headers: [name, value][], body, arrayBuffer() }; swap it out with
// self.dynamoTransport before the worker's first fetch.
//
// Two channels to the same relay:
//   http  fetch() per request: the browser's HTTP cache and decompressor do
//         their work, and over HTTP/2 or HTTP/3 it all shares a connection
//   mux   one WebSocket carrying many requests: used when the relay is
//         reached over HTTP/1.1, whose six connections per host a proxied
//         page fills at once
// mode 'auto' (the default) probes the protocol of the first relay fetch.

const enc = (list) => encodeURIComponent(JSON.stringify(list));
const te = new TextEncoder();
const td = new TextDecoder();

const decoders = (() => {
	const ok = [];
	for (const [name, format] of [
		['gzip', 'gzip'],
		['deflate', 'deflate'],
		['br', 'brotli'],
		['zstd', 'zstd'],
	]) {
		try {
			new DecompressionStream(format);
			ok.push([name, format]);
		} catch {}
	}
	return new Map(ok);
})();
const acceptEncoding = [...decoders.keys()].join(', ') || 'identity';


// super: the relay sits behind a login. The page's own cookie is never sent here (credentials: 'omit'), so the
// worker asks the site for a short-lived signed token and sends it as a header. Without
// globalThis.dynamoAuthUrl this does nothing and stock behaviour is unchanged.
let authTok = null;
let authExp = 0;
let authP = null;
async function withAuth(headers) {
	const url = globalThis.dynamoAuthUrl;
	if (!url) return headers;
	if (!authTok || Date.now() > authExp) {
		authP ||= fetch(url, { credentials: 'same-origin', cache: 'no-store' })
			.then((r) => (r.ok ? r.json() : Promise.reject(new Error('login required'))))
			.then((d) => {
				authTok = d.token;
				authExp = Date.now() + Math.max(30, d.ttl - 60) * 1000;
				return authTok;
			})
			.finally(() => {
				authP = null;
			});
		await authP;
	}
	headers['x-super-auth'] = authTok;
	return headers;
}

export function createTransport({ relay, mux: muxUrl, mode = 'auto' }) {
	if (globalThis.dynamoTransport) return globalThis.dynamoTransport;
	let useMux = mode === 'mux';
	let probed = mode !== 'auto';
	let inflight = 0;
	let mux = null;

	async function viaHttp(url, { method, keyed, loose, body, cache, signal }) {
		inflight++;
		let r;
		try {
			r = await fetch(`${relay}?u=${encodeURIComponent(url)}`, {
				method,
				headers: await withAuth({ 'x-dy': enc(keyed), 'x-dy-n': enc(loose) }),
				body,
				cache: cache || 'default',
				signal,
				redirect: 'manual',
				credentials: 'omit',
				mode: 'same-origin',
			});
		} finally {
			inflight--;
		}
		if (!probed) {
			probed = true;
			probe();
		}
		const error = r.headers.get('x-dy-error');
		if (error !== null) throw new Error(error);
		const raw = r.headers.get('x-dy-h');
		let headers = [];
		if (raw !== null) {
			try {
				headers = JSON.parse(decodeURIComponent(raw));
			} catch {}
		} else {
			for (const [k, v] of r.headers) if (!k.startsWith('x-dy')) headers.push([k, v]);
		}
		const st = r.headers.get('x-dy-st');
		return {
			status: Number(r.headers.get('x-dy-status')) || r.status,
			statusText: st !== null ? decodeURIComponent(st) : r.statusText,
			headers,
			body: r.body,
			arrayBuffer: () => r.arrayBuffer(),
		};
	}

	function probe() {
		try {
			const e = performance.getEntriesByType('resource').find((x) => x.name.startsWith(relay));
			if (e && e.nextHopProtocol === 'http/1.1' && muxUrl) useMux = true;
			performance.clearResourceTimings();
		} catch {}
	}

	return {
		async request(url, init) {
			// over HTTP/1.1: plain fetches while there is room (they can be
			// cached), the shared socket beyond that
			if (useMux && (inflight >= 4 || init.method !== 'GET' || init.cache === 'no-store')) {
				mux ??= new Mux(muxUrl);
				try {
					return await mux.request(url, init);
				} catch (e) {
					if (!e.retry || (init.method !== 'GET' && init.method !== 'HEAD')) throw e;
				}
			}
			return viaHttp(url, init);
		},
		close() {
			mux?.ws?.close();
		},
	};
}

class Mux {
	constructor(url) {
		this.url = url;
		this.ws = null;
		this.opening = null;
		this.next = 1;
		this.streams = new Map();
	}

	open() {
		if (this.ws && this.ws.readyState === 1) return Promise.resolve(this.ws);
		if (this.opening) return this.opening;
		this.opening = new Promise((resolve, reject) => {
			const ws = new WebSocket(this.url);
			ws.binaryType = 'arraybuffer';
			ws.onopen = () => {
				this.ws = ws;
				this.opening = null;
				resolve(ws);
			};
			ws.onerror = () => {
				this.opening = null;
				const e = new Error('mux unavailable');
				e.retry = true;
				reject(e);
			};
			ws.onclose = () => {
				if (this.ws === ws) this.ws = null;
				for (const s of this.streams.values()) s.fail(Object.assign(new Error('mux closed'), { retry: !s.started }));
				this.streams.clear();
			};
			ws.onmessage = (e) => this.message(new Uint8Array(e.data));
		});
		return this.opening;
	}

	frame(type, id, payload) {
		const p = typeof payload === 'string' ? te.encode(payload) : (payload ?? new Uint8Array(0));
		const b = new Uint8Array(5 + p.length);
		b[0] = type;
		new DataView(b.buffer).setUint32(1, id);
		b.set(p, 5);
		this.ws.send(b);
	}

	message(b) {
		if (b.length < 5) return;
		const type = b[0];
		const id = new DataView(b.buffer, b.byteOffset).getUint32(1);
		const s = this.streams.get(id);
		if (!s) return;
		const payload = b.subarray(5);
		if (type === 4) s.head(JSON.parse(td.decode(payload)));
		else if (type === 5) s.data(payload);
		else if (type === 6) {
			this.streams.delete(id);
			s.end();
		} else if (type === 7) {
			this.streams.delete(id);
			s.fail(new Error(JSON.parse(td.decode(payload)).e));
		}
	}

	async request(url, { method, keyed, loose, body, signal }) {
		const ws = await this.open();
		const id = this.next++;
		if (this.next > 0xfffffff0) this.next = 1;
		return new Promise((resolve, reject) => {
			let ctrl;
			const stream = new ReadableStream({
				start(c) {
					ctrl = c;
				},
				cancel: () => {
					if (this.streams.delete(id) && ws.readyState === 1) this.frame(8, id);
				},
			});
			const s = {
				started: false,
				head: (h) => {
					s.started = true;
					let headers = h.h;
					let out = stream;
					const ce = headers.find(([k]) => k.toLowerCase() === 'content-encoding')?.[1]?.trim().toLowerCase();
					const format = ce && decoders.get(ce);
					if (format) {
						out = stream.pipeThrough(new DecompressionStream(format));
						headers = headers.filter(([k]) => !/^content-(?:encoding|length)$/i.test(k));
					}
					resolve({
						status: h.s,
						statusText: h.t,
						headers,
						body: out,
						arrayBuffer: () => new Response(out).arrayBuffer(),
					});
				},
				data: (p) => ctrl.enqueue(p.slice()),
				end: () => ctrl.close(),
				fail: (e) => {
					if (!s.started) reject(e);
					else ctrl.error(e);
				},
			};
			this.streams.set(id, s);
			signal?.addEventListener('abort', () => {
				if (this.streams.delete(id) && ws.readyState === 1) this.frame(8, id);
				s.fail(new DOMException('aborted', 'AbortError'));
			});
			this.frame(1, id, JSON.stringify({ u: url, m: method, h: keyed.concat(loose), ae: acceptEncoding }));
			if (body && body.byteLength) {
				const bytes = new Uint8Array(body);
				for (let o = 0; o < bytes.length; o += 1 << 20) this.frame(2, id, bytes.subarray(o, o + (1 << 20)));
			}
			this.frame(3, id);
		});
	}
}
