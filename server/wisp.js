import { createConnection, isIP } from 'node:net';

// Packet types
export const CONNECT = 0x01;
export const DATA = 0x02;
export const CONTINUE = 0x03;
export const CLOSE = 0x04;
export const INFO = 0x05;

// Close reasons
const VOLUNTARY = 0x02;
const NETWORK_ERROR = 0x03;
const INVALID_INFO = 0x41;
const UNREACHABLE = 0x42;
const NO_RESPONSE = 0x43;
const REFUSED = 0x44;
const BLOCKED = 0x48;

const STREAM_TCP = 0x01;
const INITIAL_WINDOW = 128;
const MAX_STREAMS = 2048;
const HOSTNAME_RE = /^[a-zA-Z0-9._\-:\[\]]+$/;

export function parsePacket(buf) {
	if (buf.length < 5) return null;
	return {
		type: buf[0],
		streamId: buf.readUInt32LE(1),
		payload: buf.subarray(5),
	};
}

export function buildPacket(type, streamId, payload) {
	const p = payload ?? Buffer.alloc(0);
	const buf = Buffer.allocUnsafe(5 + p.length);
	buf[0] = type;
	buf.writeUInt32LE(streamId, 1);
	if (p.length) p.copy(buf, 5);
	return buf;
}

export function buildInfo() {
	return buildPacket(INFO, 0, Buffer.from([2, 0]));
}

export function buildContinue(streamId, remaining) {
	const p = Buffer.alloc(4);
	p.writeUInt32LE(remaining, 0);
	return buildPacket(CONTINUE, streamId, p);
}

export function buildClose(streamId, reason) {
	return buildPacket(CLOSE, streamId, Buffer.from([reason]));
}

export function parseConnect(payload) {
	if (payload.length < 4) return null;
	return {
		streamType: payload[0],
		port: payload.readUInt16LE(1),
		hostname: payload.subarray(3).toString('utf8'),
	};
}

function validHostname(h) {
	if (!h || h.length > 255) return false;
	if (!HOSTNAME_RE.test(h)) return false;
	if (/^0x/i.test(h) || /^\d+$/.test(h)) return false;
	return true;
}

export function serveWisp(ws, opts = {}) {
	const { lookup: dnsLookup, filter, allowPrivate = false, timeout = 30000, isPrivate } = opts;
	const streams = new Map();
	let handshakeDone = false;

	ws.send(buildInfo());

	const send = (buf) => { if (!ws.closed) ws.send(buf); };

	const closeStream = (id, reason) => {
		const s = streams.get(id);
		if (!s) return;
		streams.delete(id);
		s.socket?.destroy();
		send(buildClose(id, reason));
	};

	const connectStream = (id, info) => {
		if (streams.has(id)) return send(buildClose(id, INVALID_INFO));
		if (streams.size >= MAX_STREAMS) return send(buildClose(id, BLOCKED));
		if (info.streamType !== STREAM_TCP || info.port === 0 || !validHostname(info.hostname))
			return send(buildClose(id, INVALID_INFO));

		if (filter) {
			try {
				if (filter(new URL(`tcp://${info.hostname}:${info.port}`)) === false)
					return send(buildClose(id, BLOCKED));
			} catch {
				return send(buildClose(id, BLOCKED));
			}
		}

		// IP literals skip the custom lookup, so check them here (fail closed without isPrivate)
		const bare = info.hostname.replace(/^\[|\]$/g, '');
		if (!allowPrivate && isIP(bare) && (!isPrivate || isPrivate(bare))) return send(buildClose(id, BLOCKED));

		const stream = { socket: null, buffer: [], connected: false, packets: 0 };
		streams.set(id, stream);

		const connectOpts = {
			host: info.hostname,
			port: info.port,
			timeout,
		};
		if (dnsLookup) connectOpts.lookup = dnsLookup;

		const sock = createConnection(connectOpts);
		stream.socket = sock;
		sock.setNoDelay(true);

		sock.on('connect', () => {
			if (ws.closed) return sock.destroy();
			stream.connected = true;
			send(buildContinue(id, INITIAL_WINDOW));
			for (const chunk of stream.buffer) sock.write(chunk);
			stream.buffer = null;
		});

		sock.on('data', (chunk) => send(buildPacket(DATA, id, chunk)));
		sock.on('end', () => closeStream(id, VOLUNTARY));
		sock.on('timeout', () => { sock.destroy(); closeStream(id, NO_RESPONSE); });
		sock.on('error', (err) => {
			let reason = NETWORK_ERROR;
			if (err.code === 'ECONNREFUSED') reason = REFUSED;
			else if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') reason = UNREACHABLE;
			else if (err.code === 'EDYPRIVATE') reason = BLOCKED;
			else if (err.code === 'ETIMEDOUT') reason = NO_RESPONSE;
			closeStream(id, reason);
		});
	};

	ws.onmessage = (msg) => {
		const pkt = parsePacket(msg);
		if (!pkt) return;

		if (!handshakeDone) {
			if (pkt.type === INFO && pkt.streamId === 0) {
				handshakeDone = true;
				send(buildContinue(0, INITIAL_WINDOW));
				return;
			}
			// v1 fallback: first non-INFO packet means no v2
			handshakeDone = true;
			send(buildContinue(0, INITIAL_WINDOW));
			// fall through to handle this packet
		}

		if (pkt.type === CONNECT) {
			const info = parseConnect(pkt.payload);
			if (!info) return send(buildClose(pkt.streamId, INVALID_INFO));
			connectStream(pkt.streamId, info);
		} else if (pkt.type === DATA) {
			const s = streams.get(pkt.streamId);
			if (!s) return;
			if (s.connected) s.socket.write(Buffer.from(pkt.payload));
			else s.buffer.push(Buffer.from(pkt.payload));
			s.packets++;
			if (s.packets >= INITIAL_WINDOW / 2) {
				send(buildContinue(pkt.streamId, s.packets));
				s.packets = 0;
			}
		} else if (pkt.type === CLOSE) {
			const s = streams.get(pkt.streamId);
			if (s) { streams.delete(pkt.streamId); s.socket?.destroy(); }
		}
	};

	ws.onclose = () => {
		for (const s of streams.values()) s.socket?.destroy();
		streams.clear();
	};
}
