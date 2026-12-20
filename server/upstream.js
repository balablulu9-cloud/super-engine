// Requests to the real servers: HTTP/2 where a server speaks it (one TLS
// connection per origin, multiplexed, as a browser would), HTTP/1.1
// keep-alive otherwise. Both look the same to the relay:
//   upstream(opts) -> { on('response', r), on('error', e), end(body), destroy(), setTimeout }
//   r: { statusCode, statusMessage, rawHeaders, pipe(), on('data'|'end'|'error'), pause(), resume() }
import { EventEmitter } from 'node:events';
import { connect as h2connect, constants as H2 } from 'node:http2';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

const H2_FORBIDDEN = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'host', 'te', 'http2-settings']);

export function createUpstream({ httpAgent, httpsAgent, lookup, timeout, http2 = true }) {
	const sessions = new Map(); // origin -> ClientHttp2Session
	const h1only = new Map(); // origin -> until (ms)

	function session(url) {
		const key = url.origin;
		let s = sessions.get(key);
		if (s && !s.closed && !s.destroyed) return s;
		s = h2connect(url.origin, {
			lookup,
			servername: isIP(url.hostname) ? undefined : url.hostname,
			ALPNProtocols: ['h2'],
			settings: { enablePush: false },
		});
		s.setMaxListeners?.(0);
		const drop = () => {
			if (sessions.get(key) === s) sessions.delete(key);
		};
		s.on('close', drop);
		s.on('goaway', drop);
		s.on('error', drop);
		// an idle session goes away after a while
		s.setTimeout(60000, () => s.close());
		s.unref?.();
		sessions.set(key, s);
		return s;
	}

	function viaH1(url, method, headers) {
		const secure = url.protocol === 'https:';
		return (secure ? httpsRequest : httpRequest)({
			method,
			host: url.hostname.replace(/^\[|\]$/g, ''),
			port: url.port || (secure ? 443 : 80),
			path: url.pathname + url.search,
			headers,
			agent: secure ? httpsAgent : httpAgent,
			servername: isIP(url.hostname) ? undefined : url.hostname,
			lookup,
			timeout,
		});
	}

	return function upstream(url, method, headers) {
		const until = h1only.get(url.origin);
		if (!http2 || url.protocol !== 'https:' || (until && until > Date.now())) return viaH1(url, method, headers);

		// HTTP/2, falling back to HTTP/1.1 (for this origin, for a while) when
		// the server will not negotiate it
		const out = new EventEmitter();
		let inner = null;
		let h2stream = null;
		const bodiless = method === 'GET' || method === 'HEAD';
		let body;
		let ended = false;
		let destroyed = false;
		const h1 = () => {
			h1only.set(url.origin, Date.now() + 10 * 60 * 1000);
			inner = viaH1(url, method, headers);
			for (const ev of ['response', 'error', 'timeout', 'upgrade']) inner.on(ev, (...a) => out.emit(ev, ...a));
			if (ended) inner.end(body);
		};
		let s;
		try {
			s = session(url);
		} catch {
			h1();
			return wrap();
		}
		const onEarlyError = (e) => {
			if (inner || destroyed) return;
			// no h2 here (or the connection failed before any stream): HTTP/1.1
			if (e && (e.code === 'ERR_HTTP2_ERROR' || /ALPN|protocol|h2/i.test(e.message) || e.code === 'ERR_HTTP2_SESSION_ERROR' || e.code === 'ERR_HTTP2_INVALID_SESSION')) {
				h1();
				return;
			}
			out.emit('error', e);
		};
		const start = () => {
			if (inner || destroyed) return;
			if (s.alpnProtocol !== 'h2') {
				s.destroy();
				h1();
				return;
			}
			const h2h = { [H2.HTTP2_HEADER_METHOD]: method, [H2.HTTP2_HEADER_PATH]: url.pathname + url.search, [H2.HTTP2_HEADER_SCHEME]: 'https', [H2.HTTP2_HEADER_AUTHORITY]: url.host };
			for (const [k, v] of Object.entries(headers)) if (!H2_FORBIDDEN.has(k)) h2h[k] = v;
			let st;
			try {
				// a GET or HEAD ends with its HEADERS frame, as browsers send it
				// (some servers answer 400 to an empty DATA frame after a GET)
				st = s.request(h2h, { endStream: bodiless });
			} catch (e) {
				onEarlyError(e);
				return;
			}
			inner = st;
			h2stream = st;
			let responded = false;
			st.setTimeout(timeout, () => {
				st.close(H2.NGHTTP2_CANCEL);
				if (!responded) out.emit('error', new Error('upstream timeout'));
			});
			st.on('close', () => {
				if (!responded && !destroyed) out.emit('error', new Error(`upstream stream closed (${st.rstCode})`));
			});
			st.on('response', (hs) => {
				responded = true;
				const raw = [];
				for (const [k, v] of Object.entries(hs)) {
					if (k.startsWith(':')) continue;
					if (Array.isArray(v)) for (const x of v) raw.push(k, x);
					else raw.push(k, String(v));
				}
				st.statusCode = Number(hs[H2.HTTP2_HEADER_STATUS]);
				st.statusMessage = '';
				st.rawHeaders = raw;
				st.headers = hs;
				out.emit('response', st);
			});
			st.on('error', (e) => out.emit('error', e));
			if (ended && !bodiless) st.end(body);
		};
		s.once('error', onEarlyError);
		if (s.connecting) s.once('connect', start);
		else start();
		return wrap();

		function wrap() {
			out.end = (b) => {
				ended = true;
				body = b;
				if (inner && !(inner === h2stream && bodiless)) inner.end(b);
			};
			out.destroy = (e) => {
				destroyed = true;
				if (inner) inner.destroy?.(e) ?? inner.close?.();
			};
			out.setTimeout = () => out;
			// a request body streamed in (the relay pipes req into it)
			out.write = (chunk) => {
				body = body ? Buffer.concat([body, chunk]) : Buffer.from(chunk);
				return true;
			};
			out.once = out.once.bind(out);
			return out;
		}
	};
}
