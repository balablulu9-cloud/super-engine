// The glue between the codec and the rewriters, shared by the service worker
// and the page runtime: what a navigation URL becomes, and back.
import { HtmlRewriter, rewriteHtml, SANDBOX_MARK } from './html.js';
import { rewriteJs, unrewriteJs } from './js.js';

// browsers drop tabs and newlines anywhere in a URL, and leading/trailing
// C0 controls and spaces
const STRIP = /[\t\n\r]/g;
const TRIM = /^[\u0000- ]+|[\u0000- ]+$/g;
const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const FRAMEISH = new Set(['iframe', 'frame', 'object', 'embed']);
const safeDecode = (s) => {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
};

/**
 * @param {ReturnType<import('./url.js').createCodec>} codec
 * @param {{ inject?: (url: string, extra?: object) => string }} [opts]
 */
export function createRewriter(codec, opts = {}) {
	const { prefix, origin, host } = codec;
	const protoRel = `//${host}${prefix}`;

	/**
	 * a navigation URL as written in a document whose real base is `base`:
	 * its proxy form, or null when it can stay as it is
	 */
	function nav(value, base, kind) {
		const v = String(value).replace(TRIM, '').replace(STRIP, '');
		const m = SCHEME.exec(v);
		if (m) {
			const scheme = m[1].toLowerCase();
			if (scheme === 'javascript') {
				const code = v.slice(m[0].length);
				if (kind && FRAMEISH.has(kind)) {
					// a frame's javascript: URL makes a document of its result:
					// run it through the runtime so that document is rewritten too
					// (the browser percent-decodes the URL first, and # would end it)
					const json = JSON.stringify(rewriteJs(safeDecode(code))).replace(/%/g, '%25').replace(/#/g, '%23');
					return `javascript:$dy$jsr(eval(${json}))`;
				}
				const r = rewriteJs(code);
				return r === code ? null : `javascript:${r}`;
			}
			if (scheme === 'data' && kind && FRAMEISH.has(kind) && /^data:\s*text\/html/i.test(v)) {
				// a data: document, served (and rewritten) by the worker
				return `${codec.full}!/data?u=${encodeURIComponent(v)}`;
			}
			if (scheme !== 'http' && scheme !== 'https') return null;
			if (v.startsWith(origin)) return null; // already ours
			try {
				return codec.encode(new URL(v, base));
			} catch {
				return null;
			}
		}
		const c0 = v.charCodeAt(0);
		const c1 = v.charCodeAt(1);
		if (c0 === 47 || c0 === 92) {
			if (v.startsWith(prefix)) return null;
			let u;
			try {
				u = new URL(v, base);
			} catch {
				return null;
			}
			if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
			if (c1 === 47 || c1 === 92) return protoRel + codec.token(u.origin) + u.pathname + u.search + u.hash;
			return codec.path(u);
		}
		return null; // relative: resolves under the proxy by itself
	}

	/** a navigation attribute's value as the page wrote it, from its proxy form */
	function unnav(value, docOrigin) {
		if (typeof value !== 'string') return value;
		if (value.startsWith('javascript:$dy$jsr(eval(')) {
			try {
				return `javascript:${unrewriteJs(JSON.parse(safeDecode(value.slice(24, -2))))}`;
			} catch {}
		}
		if (value.startsWith('javascript:')) return `javascript:${unrewriteJs(value.slice(11))}`;
		if (value.startsWith(`${codec.full}!/data?u=`)) return safeDecode(value.slice(codec.full.length + 9));
		if (value.startsWith(codec.full)) return codec.decode(value) ?? value;
		if (value.startsWith(protoRel)) {
			const r = codec.decode(value.slice(2 + host.length));
			return r ? r.replace(/^https?:/, '') : value;
		}
		if (value.startsWith(prefix)) {
			const r = codec.decode(value);
			if (!r) return value;
			if (docOrigin && r.startsWith(docOrigin)) {
				const rest = r.slice(docOrigin.length);
				if (rest.charCodeAt(0) === 47) return rest;
			}
			return r;
		}
		return value;
	}

	/** real URL of an absolute URL string (proxied or not) */
	function real(url) {
		return codec.decode(url) ?? url;
	}

	function htmlContext(url, extra) {
		const ctx = {
			url,
			nav,
			js: rewriteJs,
			full: !!extra?.full,
			// a srcdoc document is never controlled by the worker: full mode
			srcdoc: (html, base) =>
				rewriteHtml(html, {
					url: base,
					nav,
					js: rewriteJs,
					full: true,
					srcdoc: ctx.srcdoc,
					// (its referrer: the creator, cut to its origin as the default policy does for about:srcdoc)
					inject: opts.inject
						? opts.inject('about:srcdoc', { base, r: /^https?:/.test(url) ? `${new URL(url).origin}/` : '', ...extra, full: undefined, inject: undefined })
						: '',
				}),
			inject: extra?.inject ?? (opts.inject ? opts.inject(url, extra) : ''),
		};
		return ctx;
	}

	return {
		codec,
		nav,
		unnav,
		real,
		js: rewriteJs,
		unjs: unrewriteJs,
		/** streaming rewriter for a document at `url` */
		document(url, extra) {
			return new HtmlRewriter(htmlContext(url, extra));
		},
		/** one-shot rewrite of a fragment (no injection); full: every URL */
		fragment(html, base, full) {
			return rewriteHtml(html, { ...htmlContext(base, { inject: '', full }), inject: '' });
		},
		/** a URL a document no worker controls asks for */
		sub(value, base) {
			return nav(value, base, 'sub');
		},
		SANDBOX_MARK,
	};
}
