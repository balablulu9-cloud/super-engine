// Conduit service worker transport: wraps the SharedWorker's MessagePort
// into the same { request(url, init) } interface that sw/transport.js uses.
//
// Dynamically imported by sw/index.js when the host sends a conduit port.

export function createConduitTransport(port) {
	let nextId = 1;
	const inflight = new Map();

	port.onmessage = (e) => {
		const msg = e.data;
		if (msg.type === 'fetch-res') {
			const cb = inflight.get(msg.id);
			if (cb) {
				inflight.delete(msg.id);
				cb(msg);
			}
		}
	};

	return {
		async request(url, { method, keyed, loose, body, cache, signal }) {
			const id = nextId++;
			const headers = [...keyed, ...loose];
			return new Promise((resolve, reject) => {
				inflight.set(id, (msg) => {
					if (msg.error) return reject(new Error(msg.error));
					resolve({
						status: msg.status,
						statusText: msg.statusText,
						headers: msg.headers,
						body: new ReadableStream({
							start(c) {
								c.enqueue(new Uint8Array(msg.body));
								c.close();
							}
						}),
						arrayBuffer: () => Promise.resolve(msg.body),
					});
				});
				const transfer = body instanceof ArrayBuffer ? [body] : [];
				port.postMessage({ type: 'fetch', id, url, method, headers, body: body ?? null }, transfer);
				signal?.addEventListener('abort', () => {
					inflight.delete(id);
					reject(new DOMException('aborted', 'AbortError'));
				});
				if (signal?.aborted) {
					inflight.delete(id);
					reject(new DOMException('aborted', 'AbortError'));
				}
			});
		},
		close() {
			inflight.clear();
		},
	};
}
