# Run the engine on your own computer (free, no card, no Render)

1. Install Node.js 18 or newer: https://nodejs.org
2. Install cloudflared (free, no account needed):
   - Windows: open a terminal and run `winget install Cloudflare.cloudflared`
   - Mac: `brew install cloudflared`
   - Linux: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
3. In this folder, copy `config.example.json` to `config.json` and fill in:
   - `workerUrl`: your Worker address
   - `proxyKey`: the same PROXY_KEY you added to the Worker as a secret
4. Double-click `start.bat` (Windows) or run `./start.sh` (Mac/Linux).
   After a few seconds it prints "Your site is connected to this computer".

That's it. The tunnel address changes each time you start it, but the script tells your Worker automatically,
so you never copy it by hand. Keep the window open while people use the site. If you close it or the computer
sleeps, browsing falls back to the old page renderer until you start it again.

Notes: Cloudflare's quick tunnels are free but have no uptime promise, and all browsing traffic goes through your
home internet connection.
