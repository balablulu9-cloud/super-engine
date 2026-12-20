# super-engine

The browsing engine behind your site: [Dynamo](https://github.com/x8rr/dynamo) (MIT), with one small change to
`src/sw/transport.js` so it sends a login token, plus `server.js`, which refuses every request that doesn't carry
your secret `PROXY_KEY`. Only your Cloudflare Worker knows that key, so nobody can use this server directly.

It stores nothing, so Render's free plan (which forgets its disk) is fine.

Rebuild after changing anything in `src/`: `npm install && node build.js` (the built files in `dist/` are included).
