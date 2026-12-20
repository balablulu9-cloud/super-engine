// A cookie jar after RFC 6265bis, the way Chrome applies it: host-only and
// domain cookies, default paths, Max-Age/Expires, Secure, HttpOnly,
// SameSite (Lax by default), the __Secure- and __Host- prefixes, and
// "SameSite=None requires Secure".

const isSecureUrl = (u) =>
	u.protocol === 'https:' ||
	u.hostname === 'localhost' ||
	u.hostname.endsWith('.localhost') ||
	u.hostname === '127.0.0.1' ||
	u.hostname === '[::1]';

function defaultPath(u) {
	const p = u.pathname;
	if (!p.startsWith('/')) return '/';
	const i = p.lastIndexOf('/');
	return i <= 0 ? '/' : p.slice(0, i);
}

function domainMatch(host, domain) {
	return host === domain || (host.endsWith(`.${domain}`) && !/^\d+\.\d+\.\d+\.\d+$/.test(host));
}

function pathMatch(reqPath, cookiePath) {
	if (reqPath === cookiePath) return true;
	if (reqPath.startsWith(cookiePath)) {
		return cookiePath.endsWith('/') || reqPath.charCodeAt(cookiePath.length) === 47;
	}
	return false;
}

/** registrable-domain-ish: the last two labels (a public suffix list is out of scope) */
export function site(host) {
	if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith('[')) return host;
	const parts = host.split('.');
	return parts.length <= 2 ? host : parts.slice(-2).join('.');
}

export class CookieJar {
	constructor() {
		/** @type {Map<string, object>} */
		this.map = new Map();
		this.version = 0;
		this.onchange = null;
	}

	/**
	 * store one Set-Cookie line received for `url`
	 * @param {string} line
	 * @param {URL | string} url
	 * @param {{ http?: boolean, sameSiteContext?: 'strict' | 'lax' | 'none' }} [opts]
	 *   http: false when set from script (document.cookie), which can not
	 *   touch HttpOnly cookies
	 */
	set(line, url, opts = {}) {
		const u = typeof url === 'string' ? new URL(url) : url;
		const http = opts.http !== false;
		const parts = String(line).split(';');
		const first = parts.shift();
		const eq = first.indexOf('=');
		let name = eq === -1 ? '' : first.slice(0, eq).trim();
		let value = (eq === -1 ? first : first.slice(eq + 1)).trim();
		if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) {
			/* keep quotes, as browsers do */
		}
		if (!name && !value) return false;
		if (/[\x00-\x08\x0a-\x1f\x7f]/.test(name + value)) return false;
		const now = Date.now();
		let expires = null;
		let maxAgeSeen = false;
		let domain = null;
		let path = null;
		let secure = false;
		let httpOnly = false;
		let sameSite = 'lax';
		let sameSiteGiven = false;
		for (const part of parts) {
			const i = part.indexOf('=');
			const key = (i === -1 ? part : part.slice(0, i)).trim().toLowerCase();
			const val = i === -1 ? '' : part.slice(i + 1).trim();
			switch (key) {
				case 'expires':
					if (!maxAgeSeen) {
						const t = Date.parse(val.replace(/-/g, ' '));
						if (!Number.isNaN(t)) expires = t;
					}
					break;
				case 'max-age': {
					if (/^-?\d+$/.test(val)) {
						const s = Number(val);
						expires = s <= 0 ? 0 : now + s * 1000;
						maxAgeSeen = true;
					}
					break;
				}
				case 'domain':
					if (val) domain = val.replace(/^\./, '').toLowerCase();
					break;
				case 'path':
					if (val.startsWith('/')) path = val;
					break;
				case 'secure':
					secure = true;
					break;
				case 'httponly':
					httpOnly = true;
					break;
				case 'samesite': {
					const v = val.toLowerCase();
					if (v === 'strict' || v === 'lax' || v === 'none') {
						sameSite = v;
						sameSiteGiven = true;
					}
					break;
				}
			}
		}
		const host = u.hostname.toLowerCase();
		let hostOnly = true;
		if (domain !== null) {
			if (!domainMatch(host, domain)) return false;
			if (domain !== host) {
				if (!domain.includes('.')) return false; // a bare TLD
				hostOnly = false;
			}
		}
		if (!hostOnly) {
			/* domain cookie */
		} else domain = host;
		if (path === null) path = defaultPath(u);
		const secureUrl = isSecureUrl(u);
		if (secure && !secureUrl) return false;
		if (sameSite === 'none' && !secure) return false;
		if (httpOnly && !http) return false;
		// a cross-site context may only set SameSite=None cookies
		if (opts.sameSiteContext === 'none' && sameSite !== 'none') return false;
		if (name.startsWith('__Secure-') && !secure) return false;
		if (name.startsWith('__Host-') && (!secure || !hostOnly || path !== '/')) return false;
		const key = `${domain};${path};${name}`;
		const old = this.map.get(key);
		if (old) {
			if (old.httpOnly && !http) return false;
			// a non-secure origin may not overwrite a Secure cookie
			if (old.secure && !secureUrl) return false;
		}
		if (expires !== null && expires <= now) {
			if (old) {
				this.map.delete(key);
				this.changed();
			}
			return true;
		}
		this.map.set(key, {
			name,
			value,
			domain,
			hostOnly,
			path,
			expires,
			secure,
			httpOnly,
			sameSite,
			sameSiteGiven,
			created: old ? old.created : now + this.map.size * 1e-6,
		});
		this.changed();
		return true;
	}

	changed() {
		this.version++;
		this.onchange?.();
	}

	/**
	 * the cookies to send to `url`
	 * @param {URL | string} url
	 * @param {{ http?: boolean, sameSite?: 'strict' | 'lax' | 'none' }} [opts]
	 *   sameSite: how far the request's context lets cookies go: 'strict'
	 *   (same-site), 'lax' (a cross-site top-level navigation), 'none'
	 */
	list(url, opts = {}) {
		const u = typeof url === 'string' ? new URL(url) : url;
		const http = opts.http !== false;
		const ctx = opts.sameSite ?? 'strict';
		const host = u.hostname.toLowerCase();
		const path = u.pathname || '/';
		const secure = isSecureUrl(u);
		const now = Date.now();
		const out = [];
		for (const [key, c] of this.map) {
			if (c.expires !== null && c.expires <= now) {
				this.map.delete(key);
				continue;
			}
			if (c.hostOnly ? host !== c.domain : !domainMatch(host, c.domain)) continue;
			if (!pathMatch(path, c.path)) continue;
			if (c.secure && !secure) continue;
			if (c.httpOnly && !http) continue;
			if (ctx === 'none' && c.sameSite !== 'none') continue;
			if (ctx === 'lax' && c.sameSite === 'strict') continue;
			out.push(c);
		}
		out.sort((a, b) => b.path.length - a.path.length || a.created - b.created);
		return out;
	}

	/** the Cookie header (or document.cookie) value */
	header(url, opts) {
		return this.list(url, opts)
			.map((c) => (c.name ? `${c.name}=${c.value}` : c.value))
			.join('; ');
	}

	toJSON() {
		return [...this.map.values()].filter((c) => c.expires !== null);
	}

	/** all cookies, session ones included, for persistence */
	dump() {
		return [...this.map.values()];
	}

	load(list) {
		for (const c of list || []) this.map.set(`${c.domain};${c.path};${c.name}`, c);
	}
}
