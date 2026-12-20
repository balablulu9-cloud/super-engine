// Messaging, history, code from strings, and what stacks, timings and styles
// say about URLs.
import { KEY, accessor, method, hidden, domException } from './core.js';

export function installMisc(env) {
	const { win, h, codec, rw } = env;

	// --- code from strings ---------------------------------------------------------
	const rewriteArgs = (args) => args.map((a) => (typeof a === 'string' ? rw.js(a) : a));
	const F = win.Function;
	const wrapCtor = (C) => {
		if (!C) return C;
		const P = new Proxy(C, {
			apply: (t, self, args) => Reflect.apply(t, self, rewriteArgs(args.map(String))),
			construct: (t, args, nt) => Reflect.construct(t, rewriteArgs(args.map(String)), nt === P ? t : nt),
		});
		h.disguised.set(P, h.fnToString.call(C));
		try {
			Object.defineProperty(C.prototype, 'constructor', { value: P, writable: true, configurable: true });
		} catch {}
		return P;
	};
	const FP = wrapCtor(F);
	Object.defineProperty(win, 'Function', { value: FP, writable: true, configurable: true, enumerable: false });
	try {
		wrapCtor(Object.getPrototypeOf(async () => {}).constructor === F ? null : win.eval('(async function(){})').constructor);
		wrapCtor(win.eval('(function*(){})').constructor);
		wrapCtor(win.eval('(async function*(){})').constructor);
	} catch {}
	for (const name of ['setTimeout', 'setInterval']) {
		const n = win[name];
		if (typeof n !== 'function') continue;
		win[name] = h.disguise(
			{
				[name](fn, ...rest) {
					return n.call(this, typeof fn === 'string' ? rw.js(fn) : fn, ...rest);
				},
			}[name],
			n,
		);
	}

	// --- postMessage ------------------------------------------------------------------
	// Code calls x[$dy$pm](...) (see the rewriter): $dy$pm is this realm's own
	// symbol, so the function that calls the native postMessage is always one
	// of the sender's, and the browser reports the right source.
	const sym = Symbol('postMessage');
	env.pmSym = sym;
	hidden(win, '$dy$pm', { value: sym });
	const nPost = win.postMessage ?? win.DedicatedWorkerGlobalScope?.prototype?.postMessage;
	const posters = new WeakMap();
	const targetOriginOf = (t) => {
		if (t === '*') return '*';
		if (t === '/') return env.origin();
		try {
			return new URL(t).origin;
		} catch {
			throw domException(win, `Failed to execute 'postMessage' on 'Window': Invalid target origin '${t}' in a call to 'postMessage'.`, 'SyntaxError');
		}
	};
	const isWin = (o) => {
		try {
			return o !== null && typeof o === 'object' && o.window === o;
		} catch {
			return true; // a cross-origin WindowProxy
		}
	};
	/** postMessage to window `target`, from this realm */
	env.postTo = (target, message, a2, a3) => {
		let to = '/';
		let transfer = [];
		if (a2 !== null && typeof a2 === 'object' && !Array.isArray(a2)) {
			to = a2.targetOrigin === undefined ? '/' : String(a2.targetOrigin);
			transfer = a2.transfer ?? [];
		} else if (a2 !== undefined) {
			to = String(a2);
			if (a3 !== undefined) transfer = a3;
		} else throw new win.TypeError("Failed to execute 'postMessage' on 'Window': 1 argument required, but only 0 present.".replace('1 argument', '2 arguments').replace('0 present', '1 present'));
		const want = targetOriginOf(to);
		let te = null;
		try {
			te = target[KEY];
		} catch {}
		if (want !== '*') {
			if (te) {
				if (te.origin() !== want) return;
			} else {
				// not ours (the host page): only its real origin matches
				try {
					if (target.location.origin !== want) return;
				} catch {
					return;
				}
			}
		}
		return nPost.call(target, message, { targetOrigin: '*', transfer });
	};
	env.postFrom = (target) => {
		let f = posters.get(target);
		if (!f) {
			f = h.disguise((...a) => env.postTo(target, ...a), nPost, 'postMessage');
			posters.set(target, f);
		}
		return f;
	};
	if (env.isWindow) {
		hidden(win, '$dy$post', { value: h.disguise((...a) => env.postTo(win, ...a), nPost, 'postMessage') });
		// every realm in this tab learns every other realm's symbol
		const reg = registry(env);
		const getterFor = (owner) =>
			owner.h.disguise(
				function () {
					if (isWin(this)) {
						const v = owner.view(this, owner);
						if (v !== this) return v.postMessage; // the membrane's own
						return owner.postFrom(this);
					}
					return this.postMessage;
				},
				null,
				'get postMessage',
			);
		const setter = h.disguise(
			function (v) {
				// x.postMessage = f (rewritten to x[$dy$pm] = f): an own property, as before
				Object.defineProperty(this, 'postMessage', { value: v, writable: true, enumerable: true, configurable: true });
			},
			null,
			'set postMessage',
		);
		const define = (realmEnv, owner) => {
			try {
				Object.defineProperty(realmEnv.win.Object.prototype, owner.pmSym, { get: getterFor(owner), set: setter, configurable: true, enumerable: false });
			} catch {}
		};
		const me = new WeakRef(env);
		const join = () => {
			for (let i = reg.length - 1; i >= 0; i--) if (!reg[i].deref()) reg.splice(i, 1);
			for (const ref of reg) {
				const other = ref.deref();
				if (!other || other === env) continue;
				define(other, env);
				define(env, other);
			}
			define(env, env);
			if (!reg.includes(me)) reg.push(me);
		};
		join();
		win.addEventListener('pagehide', (e) => {
			if (e.persisted) return;
			for (const ref of reg) {
				const other = ref.deref();
				try {
					if (other && other !== env) delete other.win.Object.prototype[sym];
				} catch {}
			}
			const i = reg.indexOf(me);
			if (i !== -1) reg.splice(i, 1);
		});
		// a reused Window (about:blank -> a document) joins again
		const prev = env.onreboot;
		env.onreboot = () => {
			prev?.();
			join();
		};
		env.symFor = (s) => {
			for (const ref of reg) {
				const o = ref.deref();
				if (o && o.pmSym === s) return o;
			}
			return null;
		};
	} else {
		hidden(win, '$dy$post', { value: nPost ? h.disguise((...a) => nPost.apply(win, a), nPost, 'postMessage') : undefined });
		Object.defineProperty(win.Object.prototype, sym, {
			get() {
				return this.postMessage;
			},
			set(v) {
				Object.defineProperty(this, 'postMessage', { value: v, writable: true, enumerable: true, configurable: true });
			},
			configurable: true,
		});
	}

	// what a message event says about where it came from
	if (win.MessageEvent) {
		const ME = win.MessageEvent.prototype;
		const nSource = Object.getOwnPropertyDescriptor(ME, 'source').get;
		accessor(h, ME, 'origin', function (g) {
			const o = g.call(this);
			const src = nSource.call(this);
			if (src && isWin(src)) {
				try {
					const se = src[KEY];
					if (se) return se.origin();
				} catch {}
				return o;
			}
			const t = this.target ?? this.currentTarget;
			if (t && env.wsUrl && win.WebSocket && t instanceof win.WebSocket) {
				const u = env.wsUrl(t);
				if (u) return new URL(u).origin.replace(/^http/, 'ws');
			}
			if (t && win.EventSource && t instanceof win.EventSource) {
				try {
					return new URL(env.unwrap(t.url)).origin;
				} catch {}
			}
			if (o === env.nativeLocation.origin) return env.origin();
			return o;
		});
		accessor(h, ME, 'source', function (g) {
			const s = g.call(this);
			return s && isWin(s) ? env.view(s, env) : s;
		});
	}

	if (!env.isWindow) {
		installErrors(env);
		return;
	}

	// --- history and the Navigation API --------------------------------------------
	const HP = win.History.prototype;
	for (const m of ['pushState', 'replaceState']) {
		method(h, HP, m, function (n, state, title, url) {
			if (url === undefined || url === null) return n.call(this, state, title);
			let u;
			try {
				u = env.resolve(String(url));
			} catch {
				throw domException(win, `Failed to execute '${m}' on 'History': A history state object with URL '${url}' cannot be created in a document with origin '${env.origin()}' and URL '${env.href()}'.`, 'SecurityError');
			}
			const cur = new URL(env.href());
			if (u.origin !== cur.origin || (u.protocol !== 'http:' && u.protocol !== 'https:'))
				throw domException(win, `Failed to execute '${m}' on 'History': A history state object with URL '${u.href}' cannot be created in a document with origin '${env.origin()}' and URL '${env.href()}'.`, 'SecurityError');
			return n.call(this, state, title, codec.encode(u));
		});
	}
	const NHE = win.NavigationHistoryEntry?.prototype;
	if (NHE) accessor(h, NHE, 'url', function (g) {
		return env.unwrap(g.call(this));
	});
	const ND = win.NavigationDestination?.prototype;
	const nDestUrl = ND && Object.getOwnPropertyDescriptor(ND, 'url')?.get;
	if (ND) accessor(h, ND, 'url', function (g) {
		return env.unwrap(g.call(this));
	});
	const NP = win.Navigation?.prototype;
	if (NP) {
		method(h, NP, 'navigate', function (n, url, opts) {
			const u = env.resolve(String(url));
			return n.call(this, u.protocol.startsWith('http') ? codec.encode(u) : u.href, opts);
		});
	}
	const HCE = win.HashChangeEvent?.prototype;
	if (HCE)
		for (const p of ['oldURL', 'newURL'])
			accessor(h, HCE, p, function (g) {
				return env.unwrap(g.call(this));
			});

	// the safety net: a navigation of this frame to anywhere outside the
	// proxy is stopped and sent through it
	if (win.navigation && nDestUrl) {
		win.navigation.addEventListener('navigate', (e) => {
			const dest = nDestUrl.call(e.destination);
			if (codec.isProxied(dest) || !e.cancelable || e.hashChange) return;
			let real;
			try {
				const u = new URL(dest);
				if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
				if (u.origin === env.nativeLocation.origin) {
					if (u.pathname.startsWith(env.base)) return; // ours
					real = env.origin() + u.pathname + u.search + u.hash; // an escaped root-relative URL
				} else real = u.href;
			} catch {
				return;
			}
			e.preventDefault();
			const to = codec.encode(real);
			if (e.formData) {
				const f = win.document.createElement('form');
				f.method = 'post';
				f.action = real;
				const src = e.sourceElement;
				if (src?.enctype) f.enctype = src.enctype;
				for (const [k, v] of e.formData) {
					const i = win.document.createElement('input');
					i.type = v instanceof win.File ? 'file' : 'hidden';
					i.name = k;
					if (v instanceof win.File) {
						const dt = new win.DataTransfer();
						dt.items.add(v);
						i.files = dt.files;
					} else i.value = v;
					f.appendChild(i);
				}
				f.style.display = 'none';
				win.document.documentElement.appendChild(f);
				f.submit();
				f.remove();
			} else if (e.navigationType === 'replace') env.nativeLocation.replace(to);
			else env.nativeLocation.assign(to);
		});
	}

	// tell the host page where the proxied top is now (same-document
	// navigations fire no load event in the host's iframe)
	if (env.isTop()) {
		const host = env.realParent();
		let last = '';
		const tell = () => {
			const u = env.href();
			if (u === last || host === win) return;
			last = u;
			try {
				nPost.call(host, { dynamo: 'url', url: u, title: win.document.title }, '*');
			} catch {}
		};
		win.addEventListener('popstate', tell);
		win.addEventListener('hashchange', tell);
		win.navigation?.addEventListener('navigatesuccess', tell);
		const nPush = HP.pushState;
		const nReplace = HP.replaceState;
		HP.pushState = h.disguise(function (...a) {
			const r = nPush.apply(this, a);
			tell();
			return r;
		}, nPush);
		HP.replaceState = h.disguise(function (...a) {
			const r = nReplace.apply(this, a);
			tell();
			return r;
		}, nReplace);
	}

	installErrors(env);

	// --- what timings and computed styles say about URLs ------------------------------
	const PE = win.PerformanceEntry?.prototype;
	if (PE) accessor(h, PE, 'name', function (g) {
		return env.unwrap(g.call(this));
	});
	// computed styles answer named properties through an interceptor, with
	// no accessor to hook: their URLs are fixed on the way out instead
	const nGCS = win.getComputedStyle;
	if (nGCS) {
		const views = new WeakMap();
		const proxyOrigin = env.nativeLocation.origin;
		win.getComputedStyle = h.disguise(
			function getComputedStyle(...a) {
				const cs = nGCS.apply(this, a);
				let v = views.get(cs);
				if (v) return v;
				const bound = new Map();
				v = new Proxy(cs, {
					get(t, p) {
						const r = Reflect.get(t, p, t);
						if (typeof r === 'function') {
							let b = bound.get(p);
							if (!b) bound.set(p, (b = r.bind(t)));
							return b;
						}
						return typeof r === 'string' && r.indexOf(proxyOrigin) !== -1 ? env.unwrapAll(r) : r;
					},
					set: (t, p, val) => Reflect.set(t, p, val, t),
				});
				views.set(cs, v);
				return v;
			},
			nGCS,
		);
	}
	const CSD = win.CSSStyleDeclaration?.prototype;
	if (CSD) {
		const fix = (v) => (typeof v === 'string' && (v.indexOf(codec.full) !== -1 || v.indexOf(env.nativeLocation.origin) !== -1) ? env.unwrapAll(v) : v);
		method(h, CSD, 'getPropertyValue', function (n, p) {
			return fix(n.call(this, p));
		});
		// (Chrome keeps the named properties on CSSStyleProperties now)
		const CSP = win.CSSStyleProperties?.prototype;
		if (CSP)
			for (const p of ['background', 'backgroundImage', 'background-image', 'borderImage', 'borderImageSource', 'border-image-source', 'listStyle', 'listStyleImage', 'list-style-image', 'content', 'cursor', 'mask', 'maskImage', 'mask-image', 'webkitMaskImage'])
				accessor(h, CSP, p, function (g) {
					return fix(g.call(this));
				});
		for (const p of ['background', 'backgroundImage', 'background-image', 'borderImage', 'borderImageSource', 'border-image-source', 'listStyle', 'listStyleImage', 'list-style-image', 'content', 'cursor', 'mask', 'maskImage', 'mask-image', 'webkitMaskImage', 'cssText'])
			accessor(h, CSD, p, function (g) {
				return fix(g.call(this));
			});
	}
}

/** the WeakRef list of every runtime in this tab, found through the frame tree */
function registry(env) {
	if (env.parent?.registry) return (env.registry = env.parent.registry);
	const candidates = [];
	try {
		candidates.push(env.realParent());
	} catch {}
	try {
		candidates.push(env.realOpener());
	} catch {}
	for (const w of candidates) {
		try {
			const e = w && w !== env.win ? w[KEY] : null;
			if (e?.registry) return (env.registry = e.registry);
		} catch {}
	}
	return (env.registry = []);
}

function installErrors(env) {
	const { win } = env;
	const E = win.Error;
	if (typeof E.captureStackTrace === 'function') {
		// V8: format stacks as V8 does, with real URLs
		let user;
		const fmt = (err, frames) => {
			if (user) return user(err, frames);
			let head;
			try {
				head = E.prototype.toString.call(err);
			} catch {
				head = 'Error';
			}
			let s = head;
			for (const f of frames) s += `\n    at ${env.unwrapAll(String(f))}`;
			return s;
		};
		Object.defineProperty(E, 'prepareStackTrace', {
			get: () => (user ? user : undefined),
			set: (f) => {
				user = typeof f === 'function' ? (err, frames) => f(err, frames) : null;
			},
			configurable: true,
			enumerable: false,
		});
		// the engine reads the internal hook: keep ours in place
		try {
			Object.defineProperty(E, 'prepareStackTrace', { value: fmt, writable: true, configurable: true, enumerable: false });
			const real = fmt;
			Object.defineProperty(E, 'prepareStackTrace', {
				get: () => real,
				set: (f) => {
					user = typeof f === 'function' && f !== real ? f : null;
				},
				configurable: true,
				enumerable: false,
			});
		} catch {}
	} else {
		const d = Object.getOwnPropertyDescriptor(E.prototype, 'stack');
		if (d?.get) {
			Object.defineProperty(E.prototype, 'stack', {
				...d,
				get() {
					return env.unwrapAll(d.get.call(this));
				},
			});
		}
	}
}
