// node build.js [--dev]
import { build } from 'esbuild';
import { mkdirSync, statSync } from 'node:fs';
import { brotliCompressSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const dev = process.argv.includes('--dev');
mkdirSync('dist', { recursive: true });
const common = {
	bundle: true,
	minify: !dev,
	sourcemap: dev ? 'inline' : false,
	target: ['chrome110', 'firefox115', 'safari16'],
	legalComments: 'none',
	logLevel: 'warning',
};
// the client first: its hash goes into the worker, which asks for
// client.js?v=<hash> (so the file can be cached forever)
await build({ ...common, entryPoints: ['src/client/index.js'], outfile: 'dist/client.js', format: 'iife' });
const version = createHash('sha256').update(readFileSync('dist/client.js')).digest('hex').slice(0, 12);
await Promise.all([
	build({ ...common, entryPoints: ['src/sw/index.js'], outfile: 'dist/sw.js', format: 'iife', banner: { js: 'self.dynamoAuthUrl="/api/proxy-token";' }, define: { __CLIENT_VERSION__: JSON.stringify(version) } }),
	build({ ...common, entryPoints: ['src/host/index.js'], outfile: 'dist/host.js', format: 'iife' }),
	build({ ...common, entryPoints: ['src/host/index.js'], outfile: 'dist/host.mjs', format: 'esm' }),
	// conduit: opt-in transport through epoxy-tls (SharedWorker + SW adapter + page bridge)
	build({ ...common, entryPoints: ['src/conduit/worker.js'], outfile: 'dist/conduit-worker.js', format: 'esm', external: ['@mercuryworkshop/epoxy-tls', '@mercuryworkshop/epoxy-tls/*'] }),
	build({ ...common, entryPoints: ['src/conduit/bridge.js'], outfile: 'dist/conduit-bridge.js', format: 'iife' }),
]);
let total = 0;
for (const f of ['client.js', 'sw.js', 'host.js']) {
	const b = readFileSync(`dist/${f}`);
	const br = brotliCompressSync(b).length;
	total += br;
	console.log(`dist/${f.padEnd(10)} ${(statSync(`dist/${f}`).size / 1024).toFixed(1).padStart(6)} KB  ${(br / 1024).toFixed(1).padStart(5)} KB brotli`);
}
console.log(`total ${(total / 1024).toFixed(1)} KB brotli`);
