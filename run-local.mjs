// Runs the engine on your own computer and shows it to your Worker through a free Cloudflare quick tunnel.
// Needs: Node 18+, and cloudflared (https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
// Config: copy config.example.json to config.json and fill it in.
import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

if (!existsSync(new URL('./config.json', import.meta.url))) {
	console.error('Missing config.json. Copy config.example.json to config.json and fill in workerUrl and proxyKey.');
	process.exit(1);
}
const cfg = JSON.parse(readFileSync(new URL('./config.json', import.meta.url), 'utf8'));
const workerUrl = String(cfg.workerUrl || '').replace(/\/+$/, '');
const key = String(cfg.proxyKey || '');
const port = String(cfg.port || 8080);
if (!/^https:\/\//.test(workerUrl) || key.length < 24) {
	console.error('config.json needs workerUrl (https://...) and proxyKey (24+ characters, same as your Worker secret).');
	process.exit(1);
}

const kids = [];
const stop = () => { for (const k of kids) { try { k.kill(); } catch {} } process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);

const engine = spawn(process.execPath, ['server.js'], { env: { ...process.env, PROXY_KEY: key, PORT: port }, stdio: 'inherit' });
kids.push(engine);
engine.on('exit', (c) => { console.error('engine stopped', c); stop(); });

const bin = cfg.cloudflared || 'cloudflared';
const tunnel = spawn(bin, ['tunnel', '--no-autoupdate', '--url', 'http://localhost:' + port], { stdio: ['ignore', 'pipe', 'pipe'] });
kids.push(tunnel);
tunnel.on('error', (e) => { console.error('Could not start cloudflared (' + e.message + '). Install it first, see START-HERE.md.'); stop(); });
tunnel.on('exit', (c) => { console.error('tunnel stopped', c); stop(); });

let url = null, lastSent = 0;
async function register() {
	if (!url) return;
	try {
		const r = await fetch(workerUrl + '/api/engine/register', { method: 'POST', headers: { 'content-type': 'application/json', 'x-super-key': key }, body: JSON.stringify({ url }) });
		if (r.ok) { lastSent = Date.now(); console.log('Your site is connected to this computer:', url); }
		else console.error('Worker said', r.status, await r.text(), '(check workerUrl and that proxyKey matches the Worker secret)');
	} catch (e) { console.error('Could not reach your Worker:', e.message); }
}
const onData = (d) => {
	const m = String(d).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
	if (m && m[0] !== url) { url = m[0]; setTimeout(register, 3000); }
};
tunnel.stdout.on('data', onData); tunnel.stderr.on('data', onData);
setInterval(() => { if (url && Date.now() - lastSent > 6 * 3600 * 1000) register(); }, 60000);
console.log('Starting. Keep this window open while people use the site.');
