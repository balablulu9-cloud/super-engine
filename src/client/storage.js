import { CookieJar, site } from '../shared/cookie.js';
import { KEY } from './core.js';
// Storage: every proxied site shares the proxy's real origin, so each
// storage API gets a partition per emulated origin.
import { accessor, method, domException } from './core.js';

const SEP = '\u0001';

export function installStorage(env) {
	const { win, h, codec } = env;
	// Chrome partitions storage by the top-level site and whether any
	// ancestor is cross-site; so does this
	const siteOf = (o) => {
		try {
			const u = new URL(o);
			return `${u.protocol}//${site(u.hostname)}`;
		} catch {
			return o;
		}
	};
	const context = () => {
		const own = siteOf(env.origin());
		let topSite = own;
		let cross = false;
		let w = win;
		for (let i = 0; i < 64; i++) {
			const e = w[KEY];
			if (!e || e.isTop()) break;
			w = e.realParent();
			const s = siteOf(w[KEY].origin());
			if (s !== own) cross = true;
			topSite = s;
		}
		return { own, topSite, cross };
	};
	let ctxCache = null;
	let ctxFor = null;
	const pfx = () => {
		const o = env.origin();
		if (ctxFor !== o) {
			ctxFor = o;
			ctxCache = env.isWindow ? context() : null;
		}
		if (!ctxCache || (ctxCache.topSite === ctxCache.own && !ctxCache.cross)) return o + SEP;
		return `${o}^${ctxCache.topSite}${ctxCache.cross ? '!' : ''}${SEP}`;
	};
	env.crossSite = () => {
		pfx();
		return !!ctxCache && ctxCache.cross;
	};
	const NativeBC = win.BroadcastChannel;
	const deny = (what) =>
		domException(win, `Failed to read the '${what}' property from 'Window': The document is sandboxed and lacks the 'allow-same-origin' flag.`, 'SecurityError');

	// --- Web Storage -------------------------------------------------------------
	const wrapStorage = (native) => {
		const S = win.Storage.prototype;
		const nGet = S.getItem;
		const nSet = S.setItem;
		const nRemove = S.removeItem;
		const nKey = S.key;
		const nLength = Object.getOwnPropertyDescriptor(S, 'length').get;
		const keys = () => {
			const p = pfx();
			const out = [];
			const n = nLength.call(native);
			for (let i = 0; i < n; i++) {
				const k = nKey.call(native, i);
				if (k !== null && k.startsWith(p)) out.push(k.slice(p.length));
			}
			return out;
		};
		const api = {
			getItem: (k) => nGet.call(native, pfx() + k),
			setItem: (k, v) => nSet.call(native, pfx() + k, String(v)),
			removeItem: (k) => nRemove.call(native, pfx() + k),
			clear: () => {
				for (const k of keys()) nRemove.call(native, pfx() + k);
			},
			key: (i) => keys()[i] ?? null,
		};
		for (const [k, f] of Object.entries(api)) h.disguise(f, S[k]);
		const target = Object.create(S);
		return new Proxy(target, {
			get(t, p) {
				if (p === 'length') return keys().length;
				if (typeof p === 'symbol') return Reflect.get(S, p, native);
				if (Object.hasOwn(api, p)) return api[p];
				if (p in S) return Reflect.get(S, p, native);
				const v = nGet.call(native, pfx() + p);
				return v === null ? undefined : v;
			},
			set(t, p, v) {
				if (typeof p === 'symbol') return false;
				nSet.call(native, pfx() + p, String(v));
				return true;
			},
			has(t, p) {
				if (typeof p === 'symbol' || p in S) return p in S;
				return nGet.call(native, pfx() + p) !== null;
			},
			deleteProperty(t, p) {
				if (typeof p !== 'symbol') nRemove.call(native, pfx() + p);
				return true;
			},
			ownKeys() {
				return keys();
			},
			getOwnPropertyDescriptor(t, p) {
				if (typeof p === 'symbol') return undefined;
				const v = nGet.call(native, pfx() + p);
				return v === null ? undefined : { value: v, writable: true, enumerable: true, configurable: true };
			},
			defineProperty(t, p, d) {
				if ('value' in d) nSet.call(native, pfx() + p, String(d.value));
				return true;
			},
			getPrototypeOf: () => S,
		});
	};
	const wrapped = new WeakMap();
	for (const name of ['localStorage', 'sessionStorage']) {
		const d = Object.getOwnPropertyDescriptor(win, name);
		if (!d?.get) continue;
		Object.defineProperty(win, name, {
			configurable: true,
			enumerable: d.enumerable,
			get: h.disguise(
				function () {
					if (env.origin() === 'null') throw deny(name);
					const native = d.get.call(win);
					let w = wrapped.get(native);
					if (!w) wrapped.set(native, (w = wrapStorage(native)));
					return w;
				},
				d.get,
			),
		});
	}
	// storage events: only this origin's keys, as this origin sees them
	if (env.isWindow && win.StorageEvent) {
		const SE = win.StorageEvent.prototype;
		const nKey = Object.getOwnPropertyDescriptor(SE, 'key').get;
		win.addEventListener(
			'storage',
			(e) => {
				const k = nKey.call(e);
				if (k !== null && !k.startsWith(pfx())) e.stopImmediatePropagation();
			},
			true,
		);
		accessor(h, SE, 'key', function (g) {
			const k = g.call(this);
			return k === null ? null : k.slice(k.indexOf(SEP) + 1);
		});
		accessor(h, SE, 'url', function (g) {
			return env.unwrap(g.call(this));
		});
		accessor(h, SE, 'storageArea', function (g) {
			const a = g.call(this);
			return a ? (wrapped.get(a) ?? a) : a;
		});
	}

	// --- IndexedDB -------------------------------------------------------------------
	if (win.IDBFactory) {
		const F = win.IDBFactory.prototype;
		const guard = () => {
			if (env.origin() === 'null') throw domException(win, 'Access to the IndexedDB API is denied in this context.', 'SecurityError');
		};
		method(h, F, 'open', function (n, name, ...rest) {
			guard();
			return n.call(this, pfx() + name, ...rest);
		});
		method(h, F, 'deleteDatabase', function (n, name) {
			guard();
			return n.call(this, pfx() + name);
		});
		method(h, F, 'databases', async function (n) {
			guard();
			const p = pfx();
			return (await n.call(this)).filter((d) => d.name.startsWith(p)).map((d) => ({ ...d, name: d.name.slice(p.length) }));
		});
		accessor(h, win.IDBDatabase.prototype, 'name', function (g) {
			const v = g.call(this);
			return v.slice(v.indexOf(SEP) + 1);
		});
	}

	// --- Cache Storage --------------------------------------------------------------
	if (win.CacheStorage) {
		const C = win.CacheStorage.prototype;
		for (const m of ['open', 'has', 'delete'])
			method(h, C, m, function (n, name, ...rest) {
				return n.call(this, pfx() + name, ...rest);
			});
		method(h, C, 'keys', async function (n) {
			const p = pfx();
			return (await n.call(this)).filter((k) => k.startsWith(p)).map((k) => k.slice(p.length));
		});
		method(h, C, 'match', async function (n, req, o = {}) {
			if (o.cacheName !== undefined) return n.call(this, req, { ...o, cacheName: pfx() + o.cacheName });
			for (const k of await this.keys()) {
				const r = await (await this.open(k)).match(req, o);
				if (r) return r;
			}
			return undefined;
		});
	}

	// --- BroadcastChannel and Web Locks ------------------------------------------
	if (win.BroadcastChannel) {
		const NB = win.BroadcastChannel;
		const B = function BroadcastChannel(name) {
			if (!new.target) throw new win.TypeError("Failed to construct 'BroadcastChannel': Please use the 'new' operator.");
			if (arguments.length < 1) throw new win.TypeError("Failed to construct 'BroadcastChannel': 1 argument required, but only 0 present.");
			return Reflect.construct(NB, [pfx() + name], new.target);
		};
		h.disguise(B, NB);
		B.prototype = NB.prototype;
		Object.setPrototypeOf(B, Object.getPrototypeOf(NB));
		Object.defineProperty(NB.prototype, 'constructor', { value: B, writable: true, configurable: true });
		Object.defineProperty(win, 'BroadcastChannel', { value: B, writable: true, configurable: true, enumerable: false });
		accessor(h, NB.prototype, 'name', function (g) {
			const v = g.call(this);
			return v.slice(v.indexOf(SEP) + 1);
		});
	}
	if (win.LockManager) {
		const L = win.LockManager.prototype;
		method(h, L, 'request', function (n, name, ...rest) {
			return n.call(this, pfx() + name, ...rest);
		});
		method(h, L, 'query', async function (n) {
			const p = pfx();
			const r = await n.call(this);
			const strip = (list) => (list || []).filter((l) => l.name.startsWith(p)).map((l) => ({ ...l, name: l.name.slice(p.length) }));
			return { held: strip(r.held), pending: strip(r.pending) };
		});
	}

	// --- cookies: a synchronous mirror of the service worker's jar -------------
	// (in localStorage under a key no page partition can reach)
	const MIRROR = '\u0002dy-cookies';
	const nLS = Object.getOwnPropertyDescriptor(win, 'localStorage')?.get;
	const S = win.Storage?.prototype;
	let ls = null;
	try {
		ls = env.isWindow && nLS ? nLS.call(win) : null;
	} catch {}
	const jars = env.parent?.cookies;
	const ck = jars ?? {
		jar: new CookieJar(),
		v: -1,
		pending: [],
		load(list, v) {
			const j = new CookieJar();
			j.load(list);
			const now = Date.now();
			ck.pending = ck.pending.filter((p) => now - p.t < 3000);
			for (const p of ck.pending) j.set(p.line, p.url, { http: false });
			ck.jar = j;
			ck.v = v;
		},
		sync() {
			if (!ls) return;
			try {
				const v = Number(S.getItem.call(ls, `${MIRROR}v`) ?? -1);
				if (v !== ck.v) {
					const raw = S.getItem.call(ls, MIRROR);
					ck.load(raw ? JSON.parse(raw) : [], v);
				}
			} catch {}
		},
		save() {
			if (!ls) return;
			try {
				S.setItem.call(ls, MIRROR, JSON.stringify(ck.jar.dump()));
				S.setItem.call(ls, `${MIRROR}v`, String(ck.v));
			} catch {}
		},
	};
	env.cookies = ck;
	if (!jars) {
		if (env.cfg.ck) ck.load(env.cfg.ck, -2); // a worker: the snapshot it was served with
		ck.sync();
		if (env.isWindow && typeof env.cfg.v === 'number' && ck.v < env.cfg.v) {
			// the mirror is behind the worker: ask for a fresh dump, and until it
			// comes trust what this document was served with
			ck.stale = env.cfg.c ?? '';
			try {
				env.swc?.postMessage({ dy: 'cookies?' });
			} catch {}
		}
		try {
			const bc = new NativeBC('dynamo');
			bc.onmessage = (e) => {
				const d = e.data;
				if (!d || d.t !== 'cookies') return;
				ck.load(d.list, d.v);
				ck.stale = undefined;
				ck.save();
			};
			env.cookieChannel = bc;
		} catch {}
	}
	/** the Cookie header a request from here to url would carry (HttpOnly too) */
	env.cookieHeader = (url) => {
		ck.sync();
		return ck.jar.header(url, { sameSite: 'strict' });
	};
	if (!env.isWindow) return;
	const D = win.Document.prototype;
	const cookieUrl = () => {
		const u = env.href();
		return u.startsWith('http') ? u : env.parent ? env.parent.href() : u;
	};
	accessor(
		h,
		D,
		'cookie',
		function (g) {
			if (this !== win.document) return g.call(this);
			if (env.origin() === 'null') throw domException(win, "Failed to read the 'cookie' property from 'Document': The document is sandboxed and lacks the 'allow-same-origin' flag.", 'SecurityError');
			if (ck.stale !== undefined) return ck.stale;
			ck.sync();
			try {
				return ck.jar.header(cookieUrl(), { http: false, sameSite: env.crossSite() ? 'none' : 'strict' });
			} catch {
				return '';
			}
		},
		function (s, v) {
			if (this !== win.document) return s.call(this, v);
			if (env.origin() === 'null') throw domException(win, "Failed to set the 'cookie' property on 'Document': The document is sandboxed and lacks the 'allow-same-origin' flag.", 'SecurityError');
			const line = String(v);
			const url = cookieUrl();
			ck.sync();
			try {
				if (ck.stale !== undefined) {
					// fold what this document was served with in first
					for (const part of ck.stale.split('; ')) if (part && !ck.jar.header(url, { http: false }).includes(part)) ck.jar.set(part, url, { http: false });
					ck.stale = undefined;
				}
				if (!ck.jar.set(line, url, { http: false, sameSiteContext: env.crossSite() ? 'none' : 'strict' })) return;
			} catch {
				return;
			}
			ck.pending.push({ line, url, t: Date.now() });
			ck.save();
			try {
				env.swc?.postMessage({ dy: 'cookie', line, url });
			} catch {}
		},
	);
}
