// The multiplexed relay: many requests over one WebSocket, for deployments
// that reach the browser over HTTP/1.1 (where it allows six connections per
// host, which a proxied page fills at once). Over HTTP/2 or HTTP/3 the
// service worker uses plain fetch() to the relay instead.
//
// Frames, both ways: [type u8][stream id u32][payload]
//   client -> server: 1 REQ (JSON { u, m, h: [[k, v]], ae }), 2 BODY (bytes),
//                     3 REQ_END, 8 CANCEL
//   server -> client: 4 HEAD (JSON { s, t, h }), 5 DATA (bytes), 6 END,
//                     7 ERR (JSON { e })
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** accept a WebSocket upgrade; returns { send(buf), onmessage, onclose, close() } */
export function acceptWebSocket(req, socket) {
	const key = req.headers['sec-websocket-key'];
	if (!key) {
		socket.destroy();
		return null;
	}
	const accept = createHash('sha1').update(key + GUID).digest('base64');
	socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
	socket.setNoDelay(true);
	const ws = { onmessage: null, onclose: null, closed: false };
	let buf = Buffer.alloc(0);
	let parts = [];
	socket.on('data', (chunk) => {
		buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
		for (;;) {
			if (buf.length < 2) return;
			const b0 = buf[0];
			const b1 = buf[1];
			const fin = (b0 & 0x80) !== 0;
			const op = b0 & 0x0f;
			const masked = (b1 & 0x80) !== 0;
			let len = b1 & 0x7f;
			let off = 2;
			if (len === 126) {
				if (buf.length < 4) return;
				len = buf.readUInt16BE(2);
				off = 4;
			} else if (len === 127) {
				if (buf.length < 10) return;
				len = Number(buf.readBigUInt64BE(2));
				off = 10;
			}
			const need = off + (masked ? 4 : 0) + len;
			if (buf.length < need) return;
			let payload = buf.subarray(off + (masked ? 4 : 0), need);
			if (masked) {
				const m = buf.subarray(off, off + 4);
				payload = Buffer.from(payload);
				for (let i = 0; i < payload.length; i++) payload[i] ^= m[i & 3];
			}
			buf = buf.subarray(need);
			if (op === 8) return ws.close();
			if (op === 9) {
				frame(10, payload);
				continue;
			}
			if (op === 10) continue;
			parts.push(payload);
			if (fin) {
				const msg = parts.length === 1 ? parts[0] : Buffer.concat(parts);
				parts = [];
				ws.onmessage?.(msg);
			}
		}
	});
	const frame = (op, payload) => {
		if (ws.closed) return false;
		const len = payload.length;
		let head;
		if (len < 126) head = Buffer.from([0x80 | op, len]);
		else if (len < 65536) {
			head = Buffer.alloc(4);
			head[0] = 0x80 | op;
			head[1] = 126;
			head.writeUInt16BE(len, 2);
		} else {
			head = Buffer.alloc(10);
			head[0] = 0x80 | op;
			head[1] = 127;
			head.writeBigUInt64BE(BigInt(len), 2);
		}
		socket.write(head);
		return socket.write(payload);
	};
	ws.send = (payload) => frame(2, payload);
	ws.socket = socket;
	ws.close = () => {
		if (ws.closed) return;
		ws.closed = true;
		try {
			socket.end(Buffer.from([0x88, 0]));
		} catch {}
		ws.onclose?.();
	};
	socket.on('close', () => {
		if (!ws.closed) {
			ws.closed = true;
			ws.onclose?.();
		}
	});
	socket.on('error', () => socket.destroy());
	return ws;
}

/**
 * serve the mux protocol on an accepted socket
 * @param {ReturnType<typeof acceptWebSocket>} ws
 * @param {(meta: object, body: Buffer | null, out: object) => void} start
 *   starts an upstream request; out has head(obj), data(buf), end(), error(msg)
 *   and onabort
 */
export function serveMux(ws, start) {
	const streams = new Map();
	const send = (type, id, payload) => {
		const p = typeof payload === 'string' ? Buffer.from(payload) : (payload ?? Buffer.alloc(0));
		const b = Buffer.allocUnsafe(5 + p.length);
		b[0] = type;
		b.writeUInt32BE(id, 1);
		p.copy(b, 5);
		return ws.send(b);
	};
	ws.onmessage = (msg) => {
		if (msg.length < 5) return;
		const type = msg[0];
		const id = msg.readUInt32BE(1);
		const payload = msg.subarray(5);
		if (type === 1) {
			let meta;
			try {
				meta = JSON.parse(payload.toString('utf8'));
			} catch {
				return send(7, id, JSON.stringify({ e: 'bad request' }));
			}
			streams.set(id, { meta, chunks: [], out: null });
		} else if (type === 2) {
			streams.get(id)?.chunks.push(Buffer.from(payload));
		} else if (type === 3) {
			const s = streams.get(id);
			if (!s) return;
			const out = {
				head: (o) => send(4, id, JSON.stringify(o)),
				data: (b) => send(5, id, b),
				end: () => {
					streams.delete(id);
					send(6, id);
				},
				error: (e) => {
					streams.delete(id);
					send(7, id, JSON.stringify({ e: String(e) }));
				},
				onabort: null,
				// backpressure: the socket's
				drain: (fn) => ws.socket.once('drain', fn),
			};
			s.out = out;
			start(s.meta, s.chunks.length ? Buffer.concat(s.chunks) : null, out);
		} else if (type === 8) {
			const s = streams.get(id);
			streams.delete(id);
			s?.out?.onabort?.();
		}
	};
	ws.onclose = () => {
		for (const s of streams.values()) s.out?.onabort?.();
		streams.clear();
	};
}
