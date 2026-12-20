// super proxy engine: Dynamo (MIT) behind a shared key.
// Only your Cloudflare Worker knows PROXY_KEY and adds it, so nobody can use this server directly.
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { dynamo } from './server/index.js';

const KEY = process.env.PROXY_KEY || '';
if (KEY.length < 24) {
	console.error('Set PROXY_KEY to a random string of 24+ characters.');
	process.exit(1);
}
const port = Number(process.env.PORT || 8080);
const dy = dynamo({ allowPrivate: process.env.ALLOW_PRIVATE === '1', timeout: 30000 });

function ok(req) {
	const got = Buffer.from(String(req.headers['x-super-key'] || ''));
	const want = Buffer.from(KEY);
	return got.length === want.length && timingSafeEqual(got, want);
}

createServer((req, res) => {
	if (req.url === '/health') return res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
	if (!ok(req)) return res.writeHead(403, { 'content-type': 'text/plain' }).end('forbidden');
	if (dy.handle(req, res)) return;
	res.writeHead(404).end('not found');
})
	.on('upgrade', (req, socket, head) => {
		if (!ok(req)) return socket.destroy();
		dy.upgrade(req, socket, head) || socket.destroy();
	})
	.listen(port, () => console.log('super proxy engine listening on', port));
