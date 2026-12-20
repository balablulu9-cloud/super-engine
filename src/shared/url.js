// Proxied URLs keep the real path, query and fragment as they are and encode
// only the origin, as one path segment after the prefix:
//
//   https://example.com/a/b?q#f  ->  <proxy origin><prefix>https:example.com/a/b?q#f
//
// so relative URLs, `..`, query-only links, GET forms and fragments resolve
// correctly in the browser itself, with nothing rewritten. The token can be
// xor-obfuscated (`codec: 'xor'`) for deployments that care what a URL bar
// or a log shows.

const SAFE_PROTOCOLS = /^https?:$/;

function xor(str) {
	let out = '';
	for (let i = 0; i < str.length; i++)
		out += String.fromCharCode(str.charCodeAt(i) ^ (i % 2 ? 0x2a : 0x15));
	return out;
}
const b64u = (s) =>
	btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => atob(s.replace(/-/g, '+').replace(/_/g, '/'));

/**
 * @param {{ prefix: string, origin: string, codec?: 'plain' | 'xor' }} opts
 *   prefix: the proxied path prefix, e.g. '/dynamo/~/'
 *   origin: the proxy's own origin, e.g. 'https://proxy.example'
 */
export function createCodec({ prefix, origin, codec = 'plain' }) {
	const host = new URL(origin).host;
	const full = origin + prefix;
	const tokens = new Map(); // origin -> token
	const origins = new Map(); // token -> origin

	function token(realOrigin) {
		let t = tokens.get(realOrigin);
		if (t === undefined) {
			if (codec === 'xor') t = `x${b64u(xor(realOrigin))}`;
			else t = realOrigin.replace('://', ':');
			if (tokens.size > 4096) {
				tokens.clear();
				origins.clear();
			}
			tokens.set(realOrigin, t);
			origins.set(t, realOrigin);
		}
		return t;
	}

	function untoken(t) {
		let o = origins.get(t);
		if (o !== undefined) return o;
		o = null;
		try {
			if (t.charCodeAt(0) === 120 /* x */ && codec === 'xor') {
				o = xor(unb64u(t.slice(1)));
			} else {
				const m = /^(https?):([^/?#]+)$/.exec(t);
				if (m) o = `${m[1]}://${m[2]}`;
			}
			if (o !== null) {
				const u = new URL(o);
				if (!SAFE_PROTOCOLS.test(u.protocol) || u.origin !== o) o = null;
			}
		} catch {
			o = null;
		}
		if (o !== null) {
			tokens.set(o, t);
			origins.set(t, o);
		}
		return o;
	}

	/** the path a real http(s) URL is proxied at (no proxy origin) */
	function path(real) {
		const u = typeof real === 'string' ? new URL(real) : real;
		return prefix + token(u.origin) + u.pathname + u.search + u.hash;
	}

	return {
		prefix,
		origin,
		full,
		host,
		token,
		untoken,
		path,
		/** proxied absolute URL of a real one; non-http(s) URLs come back as given */
		encode(real) {
			let u;
			try {
				u = typeof real === 'string' ? new URL(real) : real;
			} catch {
				return String(real);
			}
			if (!SAFE_PROTOCOLS.test(u.protocol)) return u.href;
			return origin + path(u);
		},
		/**
		 * the real URL of a proxied one (absolute, or a path on the proxy
		 * origin); null when it is not one of ours
		 */
		decode(url) {
			let s = String(url);
			if (s.startsWith(full)) s = s.slice(full.length);
			else if (s.startsWith(prefix)) s = s.slice(prefix.length);
			else return null;
			let e = 0;
			while (e < s.length) {
				const c = s.charCodeAt(e);
				if (c === 47 || c === 63 || c === 35) break;
				e++;
			}
			const o = untoken(s.slice(0, e));
			if (o === null) return null;
			const rest = s.slice(e);
			return o + (rest.charCodeAt(0) === 47 ? rest : `/${rest}`);
		},
		/** is this absolute URL string on the proxy origin under the prefix? */
		isProxied(url) {
			return String(url).startsWith(full);
		},
	};
}
