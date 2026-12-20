// Conduit SharedWorker: holds the EpoxyClient (Rust/WASM) and proxies
// fetch and WebSocket requests from the service worker and page bridge.
//
// Started as: new SharedWorker('conduit-worker.js', { type: 'module', name: 'dynamo-conduit' })
// All pages and the SW share one EpoxyClient instance through this worker.

let client = null;
let epoxyModule = null;
let ready = false;
let initPromise = null;
const pending = [];

async function init(config) {
	const epoxy = await import(config.module || '@mercuryworkshop/epoxy-tls/epoxy-bundled');
	await epoxy.default();
	epoxyModule = epoxy;
	const opts = new epoxy.EpoxyClientOptions();
	opts.wisp_v2 = true;
	if (typeof navigator !== 'undefined') opts.user_agent = navigator.userAgent;
	client = new epoxy.EpoxyClient(config.wisp, opts);
	ready = true;
	for (const fn of pending) fn();
	pending.length = 0;
}

function whenReady(fn) {
	if (ready) fn();
	else pending.push(fn);
}

const portSockets = new WeakMap();
function getSockets(port) {
	let m = portSockets.get(port);
	if (!m) { m = new Map(); portSockets.set(port, m); }
	return m;
}

function handleMessage(port, msg) {
	if (msg.type === 'init') {
		if (!initPromise) {
			initPromise = init(msg.config).catch((e) => {
				initPromise = null;
				port.postMessage({ type: 'error', error: String(e) });
			});
		}
		whenReady(() => port.postMessage({ type: 'ready' }));
		return;
	}

	if (msg.type === 'port') {
		const incoming = msg.port;
		incoming.onmessage = (ev) => handleMessage(incoming, ev.data);
		incoming.start?.();
		return;
	}

	if (msg.type === 'fetch') {
		whenReady(async () => {
			try {
				const headers = {};
				if (msg.headers) for (const [k, v] of msg.headers) headers[k] = v;
				const res = await client.fetch(msg.url, {
					method: msg.method || 'GET',
					headers,
					body: msg.body ?? undefined,
					redirect: 'manual',
				});
				const resHeaders = [];
				for (const [k, v] of res.headers) resHeaders.push([k, v]);
				const body = await res.arrayBuffer();
				port.postMessage({ type: 'fetch-res', id: msg.id, status: res.status, statusText: res.statusText || '', headers: resHeaders, body }, [body]);
			} catch (e) {
				port.postMessage({ type: 'fetch-res', id: msg.id, error: String(e) });
			}
		});
		return;
	}

	if (msg.type === 'ws-open') {
		whenReady(async () => {
			const id = msg.id;
			try {
				const handlers = new epoxyModule.EpoxyHandlers(
					() => port.postMessage({ type: 'ws-event', id, event: 'open' }),
					(code, reason) => {
						getSockets(port).delete(id);
						port.postMessage({ type: 'ws-event', id, event: 'close', code, reason });
					},
					(err) => port.postMessage({ type: 'ws-event', id, event: 'error', error: String(err) }),
					(data) => {
						if (data instanceof ArrayBuffer) port.postMessage({ type: 'ws-event', id, event: 'message', data }, [data]);
						else port.postMessage({ type: 'ws-event', id, event: 'message', data });
					},
				);
				const headers = {};
				if (msg.headers) for (const [k, v] of Object.entries(msg.headers)) headers[k] = v;
				const ws = await client.connect_websocket(handlers, msg.url, msg.protocols || [], headers);
				getSockets(port).set(id, ws);
			} catch (e) {
				port.postMessage({ type: 'ws-event', id, event: 'error', error: String(e) });
				port.postMessage({ type: 'ws-event', id, event: 'close', code: 1006, reason: String(e) });
			}
		});
		return;
	}

	if (msg.type === 'ws-send') {
		const ws = getSockets(port).get(msg.id);
		if (ws) ws.send(msg.data);
		return;
	}

	if (msg.type === 'ws-close') {
		const ws = getSockets(port).get(msg.id);
		if (ws) ws.close(msg.code ?? 1000, msg.reason ?? '');
		return;
	}
}

self.onconnect = (e) => {
	const port = e.ports[0];
	port.onmessage = (ev) => handleMessage(port, ev.data);
	port.start();
};
