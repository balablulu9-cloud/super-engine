// blob: URLs carry their creator's origin, which here is the proxy's. Pages
// see blob:<their origin>/<uuid>; everything that takes a URL gets the real
// blob:<proxy origin>/<uuid> back (the uuid is the same, so this is only a
// prefix swap, and it works for blob URLs from any frame).
import { accessor, method } from './core.js';

const UUID = /^blob:(?:https?:\/\/[^/]+|null)\/([0-9a-fA-F-]{36})(.*)$/s;

export function installBlob(env) {
	const { win, h } = env;
	const realPrefix = `blob:${env.nativeLocation.origin}/`; // (the real one: workers see an emulated location by now)
	const fake = () => {
		const o = env.origin();
		return o === 'null' ? null : `blob:${o}/`;
	};

	/** a URL as the browser needs it */
	const blobIn = (v) => {
		if (typeof v !== 'string' || v.charCodeAt(0) !== 98 || !v.startsWith('blob:') || v.startsWith(realPrefix)) return v;
		const m = UUID.exec(v);
		return m ? realPrefix + m[1] + m[2] : v;
	};
	// blob: scripts load straight from the browser, unseen by the worker: a
	// script element or import() pointed at one gets a rewritten copy, and
	// anything reading the URL back sees the page's own
	const rewritten = new Map(); // real blob URL -> its rewritten copy
	const original = new Map(); // and back
	env.blobScript = (real) => {
		if (typeof real !== 'string' || !real.startsWith(realPrefix)) return real;
		const known = rewritten.get(real) ?? (original.has(real) ? real : undefined);
		if (known !== undefined) return known;
		let out = real;
		try {
			const x = new win.XMLHttpRequest();
			x.open('GET', real, false);
			x.send();
			if (x.status === 200) {
				const src = x.responseText;
				const code = env.rw.js(src);
				if (code !== src) {
					out = nCreateUrl.call(win.URL, new win.Blob([code], { type: x.getResponseHeader('content-type') || 'text/javascript' }));
					original.set(out, real);
				}
			}
		} catch {}
		rewritten.set(real, out);
		return out;
	};
	const nCreateUrl = win.URL?.createObjectURL;

	/** and as the page made it */
	const blobOut = (v) => {
		if (typeof v !== 'string' || !v.startsWith(realPrefix)) return v;
		v = original.get(v) ?? v;
		const f = fake();
		return f ? f + v.slice(realPrefix.length) : v;
	};
	/** every blob URL in markup or CSS text, either way */
	const ALL_IN = /blob:(?:https?:\/\/[^/"'\s)<>]+|null)\/(?=[0-9a-fA-F-]{36})/g;
	const blobInAll = (s) => (typeof s === 'string' && s.indexOf('blob:') !== -1 ? s.replace(ALL_IN, realPrefix) : s);
	const blobOutAll = (s) => {
		if (typeof s !== 'string' || s.indexOf(realPrefix) === -1) return s;
		if (original.size) for (const [copy, orig] of original) if (s.indexOf(copy) !== -1) s = s.split(copy).join(orig);
		const f = fake();
		return f ? s.split(realPrefix).join(f) : s;
	};
	env.blobIn = blobIn;
	env.blobOut = blobOut;
	env.blobInAll = blobInAll;
	env.blobOutAll = blobOutAll;

	const U = win.URL;
	if (U?.createObjectURL) {
		const nCreate = U.createObjectURL;
		const nRevoke = U.revokeObjectURL;
		U.createObjectURL = h.disguise(
			function createObjectURL(obj) {
				return blobOut(nCreate.call(this, obj));
			},
			nCreate,
		);
		U.revokeObjectURL = h.disguise(
			function revokeObjectURL(u) {
				return nRevoke.call(this, blobIn(String(u)));
			},
			nRevoke,
		);
	}

	// requests
	if (win.fetch) {
		const nFetch = win.fetch;
		const RP = win.Request?.prototype;
		const reqUrl = RP && Object.getOwnPropertyDescriptor(RP, 'url').get;
		win.fetch = h.disguise(
			function fetch(input, init) {
				if (typeof input === 'string') return nFetch.call(this, blobIn(input), init);
				if (RP && input instanceof win.Request) {
					const u = reqUrl.call(input);
					if (u.startsWith('blob:')) return nFetch.call(this, new win.Request(blobIn(u), input), init);
				}
				return nFetch.call(this, input instanceof win.URL ? blobIn(input.href) : input, init);
			},
			nFetch,
		);
	}
	if (win.XMLHttpRequest)
		method(h, win.XMLHttpRequest.prototype, 'open', function (n, m, url, ...rest) {
			return n.call(this, m, typeof url === 'string' ? blobIn(url) : url instanceof win.URL ? blobIn(url.href) : url, ...rest);
		});
	if (win.FontFace) {
		const NF = win.FontFace;
		const F = function FontFace(family, source, desc) {
			if (!new.target) throw new win.TypeError("Failed to construct 'FontFace': Please use the 'new' operator.");
			return Reflect.construct(NF, [family, typeof source === 'string' ? blobInAll(source) : source, desc], new.target);
		};
		h.disguise(F, NF);
		F.prototype = NF.prototype;
		Object.setPrototypeOf(F, NF);
		Object.defineProperty(win, 'FontFace', { value: F, writable: true, configurable: true, enumerable: false });
	}

	if (!env.isWindow) return;

	// element URLs: the media, image and script kinds a blob usually feeds
	for (const [iface, props] of [
		['HTMLImageElement', ['src']],
		['HTMLMediaElement', ['src']],
		['HTMLSourceElement', ['src']],
		['HTMLTrackElement', ['src']],
		['HTMLLinkElement', ['href']],
		['HTMLVideoElement', ['poster']],
		['HTMLInputElement', ['src']],
	]) {
		const P = win[iface]?.prototype;
		if (!P) continue;
		for (const p of props)
			accessor(
				h,
				P,
				p,
				function (g) {
					return blobOut(g.call(this));
				},
				function (s, v) {
					s.call(this, typeof v === 'string' ? blobIn(v) : v);
				},
			);
	}
	if (win.HTMLScriptElement)
		accessor(
			h,
			win.HTMLScriptElement.prototype,
			'src',
			function (g) {
				return blobOut(g.call(this));
			},
			function (s, v) {
				s.call(this, typeof v === 'string' && v.startsWith('blob:') ? env.blobScript(blobIn(v)) : v);
			},
		);
	for (const [iface, p] of [
		['HTMLImageElement', 'srcset'],
		['HTMLSourceElement', 'srcset'],
	]) {
		const P = win[iface]?.prototype;
		if (P)
			accessor(
				h,
				P,
				p,
				function (g) {
					return blobOutAll(g.call(this));
				},
				function (s, v) {
					s.call(this, blobInAll(String(v)));
				},
			);
	}
	// CSS text
	const CSD = win.CSSStyleDeclaration?.prototype;
	if (CSD) {
		method(h, CSD, 'setProperty', function (n, p, v, ...rest) {
			return n.call(this, p, blobInAll(v), ...rest);
		});
		accessor(
			h,
			CSD,
			'cssText',
			function (g) {
				return blobOutAll(g.call(this));
			},
			function (s, v) {
				s.call(this, blobInAll(v));
			},
		);
	}
	const CSS = win.CSSStyleSheet?.prototype;
	if (CSS) {
		method(h, CSS, 'insertRule', function (n, rule, ...rest) {
			return n.call(this, blobInAll(rule), ...rest);
		});
		for (const m of ['replace', 'replaceSync'])
			method(h, CSS, m, function (n, text) {
				return n.call(this, blobInAll(text));
			});
	}
}
