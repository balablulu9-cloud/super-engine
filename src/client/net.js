// Networking: what fetch/XHR responses say about their URL, WebSockets (the
// one request kind a service worker never sees), workers, popups, WebRTC.
import { KEY, accessor, method, domException } from './core.js';

export function installNet(env) {
	const { win, h, codec, rw } = env;
	const unwrap = env.unwrap;

	for (const [iface, prop] of [
		['Request', 'url'],
		['XMLHttpRequest', 'responseURL'],
		['EventSource', 'url'],
	]) {
		const P = win[iface]?.prototype;
		if (P) accessor(h, P, prop, function (g) {
			return unwrap(g.call(this));
		});
	}
	if (win.Response)
		accessor(h, win.Response.prototype, 'url', function (g) {
			const v = unwrap(g.call(this));
			return env.blobOut ? env.blobOut(v) : v;
		});
	if (win.Request) {
		accessor(h, win.Request.prototype, 'referrer', function (g) {
			return unwrap(g.call(this));
		});
	}

	// a realm no worker controls: requests are sent in proxy form, and the
	// relay answers them itself
	if (!env.controlled) {
		const nFetch = win.fetch;
		win.fetch = h.disguise(
			function fetch(input, init) {
				if (win.Request && input instanceof win.Request) {
					const to = env.sub(Object.getOwnPropertyDescriptor(win.Request.prototype, 'url').get.call(input));
					return nFetch.call(this, new win.Request(to, input), init);
				}
				return nFetch.call(this, typeof input === 'string' || input instanceof win.URL ? env.sub(input) : input, init);
			},
			nFetch,
		);
		if (win.XMLHttpRequest)
			method(h, win.XMLHttpRequest.prototype, 'open', function (n, m, url, ...rest) {
				return n.call(this, m, env.sub(url), ...rest);
			});
		if (win.EventSource) {
			const NE = win.EventSource;
			const ES = function EventSource(url, o) {
				if (!new.target) throw new win.TypeError("Failed to construct 'EventSource': Please use the 'new' operator.");
				return Reflect.construct(NE, [env.sub(url), o], new.target);
			};
			h.disguise(ES, NE);
			ES.prototype = NE.prototype;
			Object.setPrototypeOf(ES, NE);
			Object.defineProperty(win, 'EventSource', { value: ES, writable: true, configurable: true, enumerable: false });
		}
	}

	// Response.type as the page's origin would see it: the worker's answers
	// are all same-origin to the browser
	if (win.fetch && win.Response) {
		const corsSet = new WeakSet();
		const opaqueSet = new WeakSet();
		const nFetch2 = win.fetch;
		const RP = win.Request?.prototype;
		const reqUrl = RP && Object.getOwnPropertyDescriptor(RP, 'url').get;
		const reqMode = RP && Object.getOwnPropertyDescriptor(RP, 'mode').get;
		const resUrl = Object.getOwnPropertyDescriptor(win.Response.prototype, 'url').get;
		const crossOrigin = (u) => {
			try {
				const o = new URL(env.unwrap(u), env.baseHref()).origin;
				return o !== env.origin() && /^https?:/.test(o);
			} catch {
				return false;
			}
		};
		win.fetch = h.disguise(
			function fetch(input, init) {
				let mode = init?.mode;
				let url = input;
				if (RP && input instanceof win.Request) {
					url = reqUrl.call(input);
					mode ??= reqMode.call(input);
				}
				mode ??= 'cors';
				const p = nFetch2.call(this, input, init);
				if (mode === 'no-cors') {
					if (!crossOrigin(String(url))) return p;
					return p.then(() => {
						const e = win.Response.error();
						opaqueSet.add(e);
						return e;
					});
				}
				if (mode !== 'cors') return p;
				return p.then((r) => {
					if (crossOrigin(resUrl.call(r) || String(url))) corsSet.add(r);
					return r;
				});
			},
			nFetch2,
		);
		accessor(h, win.Response.prototype, 'type', function (g) {
			if (opaqueSet.has(this)) return 'opaque';
			if (corsSet.has(this)) return 'cors';
			return g.call(this);
		});
	}

	// a synchronous question to the service worker
	const ask = (op, params) => {
		try {
			const x = new win.XMLHttpRequest();
			x.open('GET', `${codec.full}!/${op}?${new URLSearchParams(params)}`, false);
			x.send();
			return x.status === 200 ? x.responseText : '';
		} catch {
			return '';
		}
	};
	env.ask = ask;

	// --- WebSocket: to the relay, which splices the socket to the real server --
	const NWS = win.WebSocket;
	if (NWS) {
		const urls = new WeakMap();
		const wsBase = `${env.nativeLocation.origin.replace(/^http/, 'ws')}${env.base}w?`;
		const directList = String(env.cfg?.d ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
		const direct = (host) => {
			if (!directList.length) return false;
			host = host.toLowerCase();
			return directList.some((d) => (d.startsWith('*.') ? host.endsWith(d.slice(1)) : host === d));
		};
		const WS = function WebSocket(url, protocols) {
			if (!new.target) throw new win.TypeError("Failed to construct 'WebSocket': Please use the 'new' operator, this DOM object constructor cannot be called as a function.");
			let u;
			try {
				u = new URL(String(url), env.baseHref());
			} catch {
				throw domException(win, `Failed to construct 'WebSocket': The URL '${url}' is invalid.`, 'SyntaxError');
			}
			if (u.protocol === 'http:') u.protocol = 'ws:';
			else if (u.protocol === 'https:') u.protocol = 'wss:';
			if (u.protocol !== 'ws:' && u.protocol !== 'wss:')
				throw domException(win, `Failed to construct 'WebSocket': The URL's scheme must be either 'http', 'https', 'ws', or 'wss'. '${u.protocol}' is not allowed.`, 'SyntaxError');
			if (u.hash)
				throw domException(win, `Failed to construct 'WebSocket': The URL contains a fragment identifier ('${u.hash}'). Fragment identifiers are not allowed in WebSocket URLs.`, 'SyntaxError');
			// a host set up for direct WebSockets: the browser connects itself
			// (its own TLS, the proxy's origin as Origin, no relay in between)
			if (direct(u.hostname)) {
				const ws = protocols === undefined ? Reflect.construct(NWS, [u.href], new.target) : Reflect.construct(NWS, [u.href, protocols], new.target);
				urls.set(ws, u.href);
				return ws;
			}
			const cookieFor = (u) => {
				const co = env.origin();
				if (co === 'null') return '';
				try {
					const hu = new URL(u.href);
					hu.protocol = hu.protocol === 'wss:' ? 'https:' : 'http:';
					return env.cookieHeader(hu);
				} catch { return ''; }
			};
			// conduit: Epoxy does TLS in WASM with a browser-like fingerprint
			if (env.cfg?.conduit && self.__dynamoConduit) {
				const co = env.origin();
				const cookie = cookieFor(u);
				const ws = self.__dynamoConduit.createWebSocket(u.href, protocols, {
					'User-Agent': win.navigator.userAgent,
					'Origin': co,
					...(cookie ? { 'Cookie': cookie } : {}),
				});
				urls.set(ws, u.href);
				return ws;
			}
			const o = env.origin();
			const cookie = cookieFor(u);
			const q = new URLSearchParams({ u: u.href, o });
			if (cookie) q.set('c', cookie);
			const ws = protocols === undefined ? Reflect.construct(NWS, [wsBase + q], new.target) : Reflect.construct(NWS, [wsBase + q, protocols], new.target);
			urls.set(ws, u.href);
			return ws;
		};
		h.disguise(WS, NWS);
		WS.prototype = NWS.prototype;
		for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) Object.defineProperty(WS, k, { value: NWS[k], enumerable: true });
		Object.setPrototypeOf(WS, Object.getPrototypeOf(NWS));
		Object.defineProperty(NWS.prototype, 'constructor', { value: WS, writable: true, configurable: true });
		Object.defineProperty(win, 'WebSocket', { value: WS, writable: true, configurable: true, enumerable: false });
		accessor(h, NWS.prototype, 'url', function (g) {
			return urls.get(this) ?? g.call(this);
		});
		env.wsUrl = (ws) => urls.get(ws);
	}

	// --- workers ------------------------------------------------------------------
	const syncText = (url) => {
		const x = new win.XMLHttpRequest();
		x.open('GET', url, false);
		x.send();
		return x.responseText;
	};
	const workerUrl = (url, kind) => {
		const s = env.blobIn(String(url));
		let u;
		try {
			u = new URL(s, env.baseHref());
		} catch {
			throw domException(win, `Failed to construct '${kind}': The URL '${s}' is invalid.`, 'SyntaxError');
		}
		if (u.protocol === 'blob:' || u.protocol === 'data:') {
			// code the service worker never sees: wrap it here
			const code = syncText(u.href);
			const cfg = { ...env.cfg, u: env.blobOut(u.href), w: 1, c: '', ck: env.cookies?.jar.dump() ?? [], o: u.protocol === 'data:' ? 'null' : env.origin(), base: env.baseHref() };
			const runtime = syncText(env.cfg.s ?? `${env.nativeLocation.origin}${env.base}client.js`);
			const blob = new win.Blob([`self.$dy$cfg=${JSON.stringify(cfg)};${runtime}\n${rw.js(code)}`], { type: 'text/javascript' });
			return env.blobIn(win.URL.createObjectURL(blob));
		}
		if (u.protocol !== 'http:' && u.protocol !== 'https:') return s;
		if (u.origin !== env.origin())
			throw domException(win, `Failed to construct '${kind}': Script at '${u.href}' cannot be accessed from origin '${env.origin()}'.`, 'SecurityError');
		return codec.encode(u);
	};
	for (const kind of ['Worker', 'SharedWorker']) {
		const NW = win[kind];
		if (!NW) continue;
		const W = {
			[kind]: function (url, opts) {
				if (!new.target) throw new win.TypeError(`Failed to construct '${kind}': Please use the 'new' operator, this DOM object constructor cannot be called as a function.`);
				const args = [workerUrl(url, kind)];
				if (opts !== undefined) args.push(opts);
				return Reflect.construct(NW, args, new.target);
			},
		}[kind];
		h.disguise(W, NW);
		W.prototype = NW.prototype;
		Object.setPrototypeOf(W, Object.getPrototypeOf(NW));
		Object.defineProperty(NW.prototype, 'constructor', { value: W, writable: true, configurable: true });
		Object.defineProperty(win, kind, { value: W, writable: true, configurable: true, enumerable: false });
	}
	if (!env.isWindow && win.importScripts) {
		const nImport = win.importScripts;
		win.importScripts = h.disguise(function importScripts(...urls) {
			return nImport.apply(this, urls.map((u) => {
				try {
					const r = new URL(String(u), env.href());
					return r.protocol === 'http:' || r.protocol === 'https:' ? codec.encode(r) : u;
				} catch {
					return u;
				}
			}));
		}, nImport);
	}

	// --- service workers: never the real one --------------------------------------
	const nav = win.navigator;
	const NavP = Object.getPrototypeOf(nav);
	// a secure context: a potentially trustworthy URL (about:, data: and
	// blob: ones take after what made them) in a frame whose ancestors are
	// all secure contexts too
	const trustworthy = (href) => {
		try {
			const u = new URL(href);
			if (u.protocol === 'about:' || u.protocol === 'data:') return true;
			if (u.protocol === 'blob:') return trustworthy(u.pathname);
			const host = u.hostname;
			return u.protocol === 'https:' || u.protocol === 'wss:' || host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost');
		} catch {
			return true;
		}
	};
	const secure = (() => {
		if (!trustworthy(env.href())) return false;
		try {
			if (env.isTop()) return true;
			const pe = env.realParent()[KEY];
			return pe ? pe.secure !== false : true;
		} catch {
			return true;
		}
	})();
	env.secure = secure;
	if (Object.getOwnPropertyDescriptor(NavP, 'serviceWorker')) {
		if (!secure || env.origin() === 'null') {
			delete NavP.serviceWorker;
		} else {
			const regs = new Map();
			const SWC = win.ServiceWorkerContainer?.prototype ?? Object.prototype;
			const container = Object.create(SWC);
			const never = new Promise(() => {});
			const fake = (scope, scriptURL) => {
				const r = Object.create(win.ServiceWorkerRegistration?.prototype ?? Object.prototype);
				Object.defineProperties(r, {
					scope: { value: scope, enumerable: true },
					active: { value: null, enumerable: true },
					installing: { value: null, enumerable: true },
					waiting: { value: null, enumerable: true },
					navigationPreload: { value: { enable: async () => {}, disable: async () => {}, setHeaderValue: async () => {}, getState: async () => ({ enabled: false, headerValue: 'true' }) } },
					updateViaCache: { value: 'imports', enumerable: true },
					update: { value: async () => r },
					unregister: { value: async () => regs.delete(scope) },
					addEventListener: { value: () => {} },
					removeEventListener: { value: () => {} },
					showNotification: { value: async () => {} },
					getNotifications: { value: async () => [] },
				});
				void scriptURL;
				return r;
			};
			Object.defineProperties(container, {
				controller: { get: () => null, enumerable: true },
				ready: { get: () => never, enumerable: true },
				oncontrollerchange: { value: null, writable: true },
				onmessage: { value: null, writable: true },
				register: {
					value: async (url, o = {}) => {
						const s = new URL(String(url), env.baseHref());
						if (s.origin !== env.origin()) throw domException(win, "Failed to register a ServiceWorker: The origin of the provided scriptURL does not match the current origin.", 'SecurityError');
						const scope = new URL(o.scope ?? './', s).href;
						let r = regs.get(scope);
						if (!r) regs.set(scope, (r = fake(scope, s.href)));
						return r;
					},
				},
				getRegistration: { value: async (u) => regs.get(new URL(u ?? './', env.href()).href) ?? [...regs.values()][0] },
				getRegistrations: { value: async () => [...regs.values()] },
				startMessages: { value: () => {} },
				addEventListener: { value: () => {} },
				removeEventListener: { value: () => {} },
			});
			Object.defineProperty(NavP, 'serviceWorker', {
				get: h.disguise(() => container, Object.getOwnPropertyDescriptor(NavP, 'serviceWorker').get),
				enumerable: true,
				configurable: true,
			});
		}
	}
	if (!secure) {
		try {
			Object.defineProperty(win, 'isSecureContext', { value: false, configurable: true, enumerable: true, writable: false });
			for (const k of ['caches', 'cookieStore', 'sharedStorage']) delete win[k];
			if (win.crypto) {
				try {
					delete Object.getPrototypeOf(win.crypto).subtle;
				} catch {}
			}
		} catch {}
	}

	// --- WebRTC: no ICE candidates that could leave the proxy ---------------------
	for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
		const N = win[name];
		if (!N) continue;
		const R = {
			[name]: function (cfg = {}, ...rest) {
				if (!new.target) throw new win.TypeError(`Failed to construct '${name}': Please use the 'new' operator.`);
				return Reflect.construct(N, [{ ...cfg, iceServers: [], iceTransportPolicy: 'relay' }, ...rest], new.target);
			},
		}[name];
		h.disguise(R, N);
		R.prototype = N.prototype;
		Object.setPrototypeOf(R, N);
		Object.defineProperty(win, name, { value: R, writable: true, configurable: true, enumerable: false });
	}
	if (win.WebTransport) {
		const N = win.WebTransport;
		const T = function WebTransport() {
			throw domException(win, 'WebTransport is not available through this proxy.', 'NotSupportedError');
		};
		h.disguise(T, N);
		T.prototype = N.prototype;
		Object.defineProperty(win, 'WebTransport', { value: T, writable: true, configurable: true, enumerable: false });
	}

	if (!env.isWindow) return;

	// --- popups ----------------------------------------------------------------
	const nOpen = win.open;
	win.open = h.disguise(
		function open(url, target, features) {
			let to = url === undefined || url === null ? '' : String(url);
			if (to !== '') {
				const u = env.resolve(to);
				if (u.protocol === 'http:' || u.protocol === 'https:') to = codec.encode(u);
				else if (u.protocol === 'blob:') to = env.blobIn(u.href);
				else if (u.protocol === 'javascript:') to = `javascript:${rw.js(decodeURIComponent(u.href.slice(11)))}`;
				else to = u.href;
			}
			let t = target === undefined ? '_blank' : String(target);
			if (t === '_top' || t === '_parent') {
				const w = t === '_top' ? env.topWin() : env.parentWin();
				if (w === win || w[KEY]) {
					if (to) w[KEY].navigate(url, false);
					return env.view(w, env);
				}
				t = '_self';
			}
			const w = nOpen.call(this, to, t, features);
			if (w) {
				try {
					env.adopt(w);
				} catch {}
				return env.view(w, env);
			}
			return w;
		},
		nOpen,
	);
	if (win.navigator.sendBeacon) {
		method(h, NavP, 'sendBeacon', function (n, url, data) {
			try {
				const u = env.resolve(String(url));
				if (u.protocol === 'http:' || u.protocol === 'https:') return n.call(this, codec.encode(u), data);
			} catch {}
			return n.call(this, url, data);
		});
	}
}
