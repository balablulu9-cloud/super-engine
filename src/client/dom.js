// The DOM: URL reflection, navigation attributes, markup sinks, script text,
// documents and frames.
import { refresh, SANDBOX_MARK, srcset, css } from '../shared/html.js';
import { KEY, accessor, method } from './core.js';

// navigation attributes (written in proxy form, read back as written)
const NAV = {
	a: ['href'],
	area: ['href'],
	base: ['href'],
	form: ['action'],
	button: ['formaction'],
	input: ['formaction'],
	iframe: ['src'],
	frame: ['src'],
	object: ['data'],
	embed: ['src'],
};
const FRAMES = new Set(['iframe', 'frame', 'object', 'embed']);
// subresource attributes, rewritten only where no service worker sees requests
const SUB = {
	img: ['src', 'srcset'],
	source: ['src', 'srcset'],
	script: ['src'],
	video: ['src', 'poster'],
	audio: ['src'],
	track: ['src'],
	input: ['src'],
	link: ['href'],
	image: ['href'],
	use: ['href'],
	body: ['background'],
};

export function installDom(env) {
	const { win, h, rw, codec } = env;
	if (!env.isWindow) return;
	const E = win.Element.prototype;
	const N = win.Node.prototype;
	const D = win.Document.prototype;
	const nGetAttr = E.getAttribute;
	const nSetAttr = E.setAttribute;
	const origin = () => env.origin();
	const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
	const formsRe = new RegExp(
		`(?:${esc(codec.full)}|//${esc(codec.host + codec.prefix)}|${esc(codec.prefix)})([^/?#\\s"'<>]+)`,
		'g',
	);
	const injectRe = /<script src="[^"]*\/client\.js(?:\?v=\w+)?" data-dy="[^"]*"><\/script>/g;

	/** markup as the page wrote it, from what the rewriters made of it */
	const unHtml = (s) => {
		if (typeof s !== 'string') return s;
		if (s.indexOf(codec.prefix) !== -1) {
			s = s.replace(injectRe, '').replace(formsRe, (m, t, off) => {
				const o = codec.untoken(t);
				if (o === null) return m;
				if (m.startsWith(codec.full)) return o;
				if (m.startsWith('//')) return o.replace(/^https?:/, '');
				return o === origin() ? '' : o;
			});
		}
		if (s.indexOf(SANDBOX_MARK) !== -1) s = s.split(SANDBOX_MARK).join('');
		if (env.blobOutAll) s = env.blobOutAll(s);
		return rw.unjs(s);
	};
	env.unHtml = unHtml;

	// the proxy form of a navigation URL set on element `el`
	const navValue = (el, value) => {
		const v = env.blobIn(String(value));
		const tag = el.localName;
		if (FRAMES.has(tag)) {
			const t = v.trim();
			if (/^data:/i.test(t)) return `${codec.full}!/data?u=${encodeURIComponent(t)}`;
			if (/^blob:/i.test(t)) return blobDocument(t);
		}
		return rw.nav(v, env.baseHref(), tag) ?? v;
	};
	// a blob: document would load with no runtime and no worker: read it,
	// rewrite it whole, and load that instead
	const blobs = new Map();
	const blobDocument = (url) => {
		const known = blobs.get(url);
		if (known) return known;
		try {
			const x = new win.XMLHttpRequest();
			x.open('GET', url, false);
			x.send();
			const type = x.getResponseHeader('content-type') ?? '';
			if (!/html|xml/i.test(type)) return url;
			const r = rw.document(url, { inject: injectTag({ u: 'about:blank', base: env.baseHref(), r: env.href() }), full: true });
			const html = r.write(x.responseText) + r.end();
			const out = env.blobIn(win.URL.createObjectURL(new win.Blob([html], { type })));
			blobs.set(url, out);
			return out;
		} catch {
			return url;
		}
	};
	const injectTag = (extra) => {
		const cfg = JSON.stringify({ ...env.cfg, c: undefined, ...extra });
		return `<script src="${env.cfg.s ?? `${env.nativeLocation.origin}${env.base}client.js`}" data-dy="${cfg.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></script>`;
	};
	env.injectTag = injectTag;
	// the document a frame's javascript: URL evaluates to
	Object.defineProperty(win, '$dy$jsr', {
		value: (v) => {
			if (typeof v !== 'string') return v;
			const r = rw.document('about:blank', { inject: injectTag({ u: 'about:blank', base: env.baseHref() }), full: true });
			return r.write(v) + r.end();
		},
		configurable: false,
		enumerable: false,
	});
	const fragment = (html) => rw.fragment(env.blobInAll(String(html)), env.baseHref(), !env.controlled);
	// a srcdoc document: rewritten whole (no worker controls it), with the
	// runtime, its base and referrer the creator's
	const srcdocMarkup = (html) => {
		const r = rw.document('about:srcdoc', {
			inject: injectTag({ u: 'about:srcdoc', base: env.baseHref(), r: env.origin() === 'null' ? '' : `${env.origin()}/`, t: 0 }),
			full: true,
		});
		return r.write(String(html)) + r.end();
	};

	/** an attribute's value on the way in */
	const attrIn = (el, name, value) => {
		const tag = el.localName;
		const n = name.toLowerCase();
		if (typeof value === 'string' && value.indexOf('blob:') !== -1) {
			value = n === 'srcset' || n === 'style' ? env.blobInAll(value) : env.blobIn(value);
			if (tag === 'script' && n === 'src' && env.blobScript) value = env.blobScript(value);
		}
		if (n.charCodeAt(0) === 111 && n.charCodeAt(1) === 110 && n.length > 2) return rw.js(String(value));
		const nav = NAV[tag];
		if (nav && nav.includes(n)) return navValue(el, value);
		if (tag === 'iframe' || tag === 'frame') {
			if (n === 'srcdoc') return srcdocMarkup(value);
			if (n === 'sandbox' && !/(?:^|\s)allow-same-origin(?:\s|$)/i.test(String(value))) return String(value) + SANDBOX_MARK;
		}
		if (tag === 'a' && n === 'ping') return String(value).split(/\s+/).map((u) => (u ? navValue(el, u) : u)).join(' ');
		if (tag === 'meta' && n === 'content' && /^\s*refresh\s*$/i.test(nGetAttr.call(el, 'http-equiv') ?? ''))
			return refresh(String(value), (u) => rw.nav(u, env.baseHref()));
		if (tag === 'meta' && n === 'http-equiv' && /content-security-policy/i.test(String(value))) return 'x-dy-csp';
		if (tag === 'script' && n === 'integrity') return '';
		if (!env.controlled && SUB[tag]?.includes(n)) return n === 'srcset' ? srcset(String(value), (u) => env.sub(u)) : env.sub(value);
		if (!env.controlled && n === 'style') return css(String(value), (u) => env.sub(u));
		return value;
	};
	/** and on the way out */
	const attrOut = (el, name, value) => {
		if (value === null || typeof value !== 'string') return value;
		if (value.indexOf('blob:') !== -1) value = env.blobOutAll(value);
		const n = name.toLowerCase();
		if (value.indexOf('$dy$') !== -1 && n.startsWith('on')) return rw.unjs(value);
		const tag = el.localName;
		const nav = NAV[tag];
		if (nav && nav.includes(n)) {
			if (value.startsWith(`${codec.full}!/data?u=`)) return decodeURIComponent(value.slice(codec.full.length + 9));
			return rw.unnav(value, origin());
		}
		if (n === 'sandbox' || n === 'srcdoc' || n === 'ping') return unHtml(value);
		if (tag === 'meta' && n === 'content') return refresh(value, (u) => rw.unnav(u, origin()));
		return value;
	};
	env.attrIn = attrIn;

	method(h, E, 'setAttribute', function (n, name, value) {
		return n.call(this, name, attrIn(this, String(name), value));
	});
	method(h, E, 'setAttributeNS', function (n, ns, name, value) {
		const local = String(name).replace(/^.*:/, '');
		return n.call(this, ns, name, attrIn(this, local, value));
	});
	method(h, E, 'getAttribute', function (n, name) {
		return attrOut(this, String(name), n.call(this, name));
	});
	method(h, E, 'getAttributeNS', function (n, ns, name) {
		return attrOut(this, String(name), n.call(this, ns, name));
	});
	const A = win.Attr.prototype;
	const nOwner = Object.getOwnPropertyDescriptor(A, 'ownerElement').get;
	for (const prop of ['value', 'nodeValue', 'textContent']) {
		const target = Object.getOwnPropertyDescriptor(A, prop) ? A : N;
		if (target !== A && prop !== 'value') continue;
		accessor(
			h,
			A,
			prop,
			function (g) {
				const v = g.call(this);
				const el = nOwner.call(this);
				return el ? attrOut(el, this.localName, v) : v;
			},
			function (s, v) {
				const el = nOwner.call(this);
				s.call(this, el ? attrIn(el, this.localName, v) : v);
			},
		);
	}
	for (const m of ['setAttributeNode', 'setAttributeNodeNS']) {
		method(h, E, m, function (n, attr) {
			try {
				const v = Object.getOwnPropertyDescriptor(A, 'value').get.call(attr);
				const r = attrIn(this, attr.localName, v);
				if (r !== v) Object.getOwnPropertyDescriptor(A, 'value').set.call(attr, r);
			} catch {}
			return n.call(this, attr);
		});
	}

	// --- URL-reflecting properties -------------------------------------------
	const unwrap = env.unwrap;
	const getters = [
		['HTMLImageElement', ['src', 'currentSrc']],
		['HTMLScriptElement', ['src']],
		['HTMLLinkElement', ['href']],
		['HTMLSourceElement', ['src']],
		['HTMLTrackElement', ['src']],
		['HTMLMediaElement', ['src', 'currentSrc']],
		['HTMLVideoElement', ['poster']],
		['HTMLInputElement', ['src']],
		['HTMLQuoteElement', ['cite']],
		['HTMLModElement', ['cite']],
		['StyleSheet', ['href']],
		['SVGImageElement', []],
	];
	for (const [iface, props] of getters) {
		const P = win[iface]?.prototype;
		if (!P) continue;
		for (const p of props)
			accessor(h, P, p, function (g) {
				return unwrap(g.call(this));
			});
	}
	const navProps = [
		['HTMLAnchorElement', 'href'],
		['HTMLAreaElement', 'href'],
		['HTMLBaseElement', 'href'],
		['HTMLFormElement', 'action'],
		['HTMLIFrameElement', 'src'],
		['HTMLFrameElement', 'src'],
		['HTMLEmbedElement', 'src'],
		['HTMLObjectElement', 'data'],
		['HTMLInputElement', 'formAction'],
		['HTMLButtonElement', 'formAction'],
	];
	for (const [iface, p] of navProps) {
		const P = win[iface]?.prototype;
		if (!P) continue;
		accessor(
			h,
			P,
			p,
			function (g) {
				const v = g.call(this);
				if (v.startsWith(`${codec.full}!/data?u=`)) return decodeURIComponent(v.slice(codec.full.length + 9));
				return env.blobOut(unwrap(v));
			},
			function (s, v) {
				s.call(this, navValue(this, v));
			},
		);
	}
	if (!env.controlled) {
		for (const [iface, props] of [
			['HTMLImageElement', ['src', 'srcset']],
			['HTMLSourceElement', ['src', 'srcset']],
			['HTMLScriptElement', ['src']],
			['HTMLLinkElement', ['href']],
			['HTMLMediaElement', ['src']],
			['HTMLVideoElement', ['poster']],
			['HTMLTrackElement', ['src']],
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
						const v = g.call(this);
						return p === 'srcset' ? srcset(v, (u) => rw.unnav(u, origin())) : unwrap(v);
					},
					function (s, v) {
						s.call(this, p === 'srcset' ? srcset(String(v), (u) => env.sub(u)) : env.sub(v));
					},
				);
		}
	}

	// a.hostname, a.pathname, ... of the real URL
	for (const iface of ['HTMLAnchorElement', 'HTMLAreaElement']) {
		const P = win[iface]?.prototype;
		if (!P) continue;
		const hrefD = Object.getOwnPropertyDescriptor(P, 'href');
		const realUrl = (el) => {
			try {
				return new URL(hrefD.get.call(el));
			} catch {
				return null;
			}
		};
		for (const part of ['origin', 'protocol', 'username', 'password', 'host', 'hostname', 'port', 'pathname', 'search', 'hash']) {
			accessor(
				h,
				P,
				part,
				function (g) {
					const u = realUrl(this);
					if (u === null) return g.call(this);
					return u[part];
				},
				function (s, v) {
					const u = realUrl(this);
					if (u === null) return s.call(this, v);
					u[part] = v;
					hrefD.set.call(this, u.href);
				},
			);
		}
	}

	// --- documents ---------------------------------------------------------------
	accessor(h, D, 'URL', function (g) {
		return docUrl(this, g.call(this));
	});
	accessor(h, D, 'documentURI', function (g) {
		return docUrl(this, g.call(this));
	});
	function docUrl(doc, v) {
		if (doc === win.document) return env.href();
		return unwrap(v);
	}
	accessor(h, N, 'baseURI', function (g) {
		const v = g.call(this);
		if (v.startsWith('about:') && this.ownerDocument === win.document) return env.baseHref();
		return unwrap(v);
	});
	accessor(h, D, 'referrer', function (g) {
		const referrer = env.cfg.r;
		if (this === win.document && referrer !== undefined) return referrer;
		return unwrap(g.call(this));
	});
	let domain = null;
	env.onreboot = () => {
		domain = null;
	};
	accessor(
		h,
		D,
		'domain',
		function (g) {
			if (this !== win.document) return g.call(this);
			if (domain !== null) return domain;
			try {
				return new URL(env.href()).hostname;
			} catch {
				return '';
			}
		},
		function (s, v) {
			if (this !== win.document) return s.call(this, v);
			const host = new URL(env.href()).hostname;
			const d = String(v).toLowerCase();
			if (d !== host && !host.endsWith(`.${d}`))
				throw new win.DOMException(`Failed to set the 'domain' property on 'Document': '${v}' is not a suffix of '${host}'.`, 'SecurityError');
			domain = d;
		},
	);

	// --- markup sinks ----------------------------------------------------------------
	const isScript = (el) => el && el.localName === 'script';
	for (const P of [E, win.ShadowRoot?.prototype]) {
		if (!P) continue;
		accessor(
			h,
			P,
			'innerHTML',
			function (g) {
				const v = g.call(this);
				return isScript(this) ? rw.unjs(v) : unHtml(v);
			},
			function (s, v) {
				if (isScript(this)) return s.call(this, rw.js(String(v)));
				s.call(this, this.localName === 'template' || !(this instanceof win.HTMLElement || this instanceof win.ShadowRoot) ? fragment(v) : fragment(v));
				adoptFrames(this);
			},
		);
		if (P.setHTMLUnsafe)
			method(h, P, 'setHTMLUnsafe', function (n, html, ...rest) {
				return n.call(this, fragment(html), ...rest);
			});
	}
	accessor(
		h,
		E,
		'outerHTML',
		function (g) {
			return unHtml(g.call(this));
		},
		function (s, v) {
			s.call(this, fragment(v));
		},
	);
	method(h, E, 'insertAdjacentHTML', function (n, pos, html) {
		const r = n.call(this, pos, fragment(html));
		adoptFrames(this.parentNode || this);
		return r;
	});
	if (win.Range)
		method(h, win.Range.prototype, 'createContextualFragment', function (n, html) {
			return n.call(this, fragment(html));
		});
	if (win.DOMParser)
		method(h, win.DOMParser.prototype, 'parseFromString', function (n, str, type) {
			return n.call(this, /html/i.test(String(type)) ? fragment(str) : str, type);
		});
	if (D.parseHTMLUnsafe)
		method(h, win.Document, 'parseHTMLUnsafe', function (n, html, ...rest) {
			return n.call(this, fragment(html), ...rest);
		});

	// document.write: one streaming rewriter per document, so markup split
	// over several calls is still seen whole
	const writers = new WeakMap();
	const writer = (doc) => {
		let w = writers.get(doc);
		if (!w) {
			w = rw.document(env.baseHref(), { inject: '', full: !env.controlled });
			writers.set(doc, w);
		}
		return w;
	};
	for (const m of ['write', 'writeln']) {
		method(h, D, m, function (n, ...parts) {
			let s = env.blobInAll(parts.join(''));
			if (m === 'writeln') s += '\n';
			const out = writer(this).write(s);
			const r = n.call(this, out);
			adoptFrames(this);
			return r;
		});
	}
	method(h, D, 'open', function (n, ...a) {
		writers.delete(this);
		return n.apply(this, a);
	});
	method(h, D, 'close', function (n, ...a) {
		const w = writers.get(this);
		if (w) {
			const rest = w.end();
			writers.delete(this);
			if (rest) Document.prototype.write.call(this, rest);
		}
		return n.apply(this, a);
	});
	const Document = win.Document;

	// iframe.srcdoc
	if (win.HTMLIFrameElement) {
		const IF = win.HTMLIFrameElement.prototype;
		accessor(
			h,
			IF,
			'srcdoc',
			function (g) {
				return unHtml(g.call(this));
			},
			function (s, v) {
				s.call(this, srcdocMarkup(v));
			},
		);
	}

	// integrity: rewritten scripts would never match it; keep what was set
	const integrity = new WeakMap();
	for (const iface of ['HTMLScriptElement', 'HTMLLinkElement']) {
		const P = win[iface]?.prototype;
		if (P)
			accessor(
				h,
				P,
				'integrity',
				function (g) {
					return integrity.get(this) ?? g.call(this);
				},
				function (s, v) {
					if (iface === 'HTMLLinkElement' && !/(?:^|\s)(?:modulepreload|preload)(?:\s|$)/i.test(nGetAttr.call(this, 'rel') ?? '')) return s.call(this, v);
					integrity.set(this, String(v));
				},
			);
	}

	// script text
	const S = win.HTMLScriptElement.prototype;
	accessor(
		h,
		S,
		'text',
		function (g) {
			return rw.unjs(g.call(this));
		},
		function (s, v) {
			s.call(this, rw.js(String(v)));
		},
	);
	accessor(
		h,
		N,
		'textContent',
		function (g) {
			const v = g.call(this);
			return typeof v === 'string' && v.indexOf('$dy$') !== -1 ? rw.unjs(v) : v;
		},
		function (s, v) {
			s.call(this, isScript(this) && v !== null ? rw.js(String(v)) : v);
		},
	);
	// Chrome gives scripts their own textContent/innerText (Trusted Types)
	for (const p of ['textContent', 'innerText'])
		accessor(
			h,
			S,
			p,
			function (g) {
				return rw.unjs(g.call(this));
			},
			function (s, v) {
				s.call(this, v === null ? v : rw.js(String(v)));
			},
		);
	accessor(
		h,
		win.HTMLElement.prototype,
		'innerText',
		function (g) {
			const v = g.call(this);
			return isScript(this) ? rw.unjs(v) : v;
		},
		function (s, v) {
			s.call(this, isScript(this) ? rw.js(String(v)) : v);
		},
	);
	accessor(h, N, 'nodeValue', function (g) {
		const v = g.call(this);
		return typeof v === 'string' && v.indexOf('$dy$') !== -1 && isScript(this.parentNode) ? rw.unjs(v) : v;
	});
	accessor(h, win.CharacterData.prototype, 'data', function (g) {
		const v = g.call(this);
		return v.indexOf('$dy$') !== -1 && isScript(this.parentNode) ? rw.unjs(v) : v;
	});

	// --- insertion: text into scripts, frames into the tree ---------------------------
	const nDataSet = Object.getOwnPropertyDescriptor(win.CharacterData.prototype, 'data').set;
	const nDataGet = Object.getOwnPropertyDescriptor(win.CharacterData.prototype, 'data').get;
	const scriptText = (parent, node) => {
		if (isScript(parent) && node && node.nodeType === 3) {
			const v = nDataGet.call(node);
			const r = rw.js(v);
			if (r !== v) nDataSet.call(node, r);
		}
	};
	const nCW = Object.getOwnPropertyDescriptor(win.HTMLIFrameElement.prototype, 'contentWindow').get;
	const nFCW = win.HTMLFrameElement && Object.getOwnPropertyDescriptor(win.HTMLFrameElement.prototype, 'contentWindow').get;
	const adoptFrame = (f) => {
		try {
			const w = f.localName === 'frame' ? nFCW?.call(f) : nCW.call(f);
			if (w) env.adopt(w);
		} catch {}
	};
	const nGetByTag = E.getElementsByTagName;
	const adoptFrames = (node) => {
		if (!node || (node.nodeType !== 1 && node.nodeType !== 11 && node.nodeType !== 9)) return;
		if (node.localName === 'iframe' || node.localName === 'frame') return adoptFrame(node);
		if (node.nodeType === 1 && node.firstElementChild === null) return;
		const list = node.nodeType === 1 ? nGetByTag.call(node, 'iframe') : node.querySelectorAll('iframe');
		for (let i = 0; i < list.length; i++) adoptFrame(list[i]);
	};
	env.adoptFrames = adoptFrames;
	const ins = (P, name, which) =>
		method(h, P, name, function (n, ...args) {
			if (isScript(this)) for (const a of args) scriptText(this, a);
			const r = n.apply(this, args);
			for (const i of which) {
				const a = args[i];
				if (a && typeof a === 'object') adoptFrames(a);
			}
			return r;
		});
	ins(N, 'appendChild', [0]);
	ins(N, 'insertBefore', [0]);
	ins(N, 'replaceChild', [0]);
	for (const m of ['append', 'prepend', 'after', 'before', 'replaceWith', 'replaceChildren']) {
		for (const P of [E, win.DocumentFragment.prototype, win.CharacterData.prototype, D]) {
			if (Object.getOwnPropertyDescriptor(P, m)) ins(P, m, [0, 1, 2, 3]);
		}
	}
	ins(E, 'insertAdjacentElement', [1]);

	// contentWindow / contentDocument: reach a child through the membrane
	for (const iface of ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement']) {
		const P = win[iface]?.prototype;
		if (!P) continue;
		accessor(h, P, 'contentWindow', function (g) {
			const w = g.call(this);
			if (!w) return w;
			env.adopt(w);
			return env.view(w, env);
		});
		accessor(h, P, 'contentDocument', function (g) {
			const d = g.call(this);
			if (!d) return d;
			const w = d.defaultView;
			if (w) {
				env.adopt(w);
				const te = w[KEY];
				if (te && te.origin() !== env.origin()) return null;
			}
			return d;
		});
	}

	// --- the last line: links and forms that still point outside --------------------
	const nAction = Object.getOwnPropertyDescriptor(win.HTMLFormElement.prototype, 'action');
	const fix = (el, attr) => {
		const v = nGetAttr.call(el, attr);
		if (v === null) return;
		const r = navValue(el, v);
		if (r !== v) nSetAttr.call(el, attr, r);
	};
	const onClick = (e) => {
		let t = e.target;
		for (let i = 0; t && i < 32; i++, t = t.parentNode) {
			const n = t.localName;
			if (n === 'a' || n === 'area') {
				fix(t, 'href');
				break;
			}
		}
	};
	win.addEventListener('click', onClick, true);
	win.addEventListener('auxclick', onClick, true);
	win.addEventListener(
		'submit',
		(e) => {
			const f = e.target;
			if (f && f.localName === 'form') fix(f, 'action');
			if (e.submitter) fix(e.submitter, 'formaction');
		},
		true,
	);
	void nAction;
}
