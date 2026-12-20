// dynamo's streaming HTML rewriter.
//
// Subresource URLs are never touched (the service worker sees those requests
// as they are). What changes:
//
//   * navigation targets (a/area href, form action, formaction, iframe/frame
//     src, object data, embed src, meta refresh, a ping) that are absolute,
//     root-relative or protocol-relative get the proxy form; relative ones
//     already resolve under the proxy and are left as written
//   * inline classic/module scripts and on* handlers go through the JS
//     rewriter; srcdoc documents through this one
//   * integrity on rewritten script kinds, CSP <meta>, speculation rules
//   * one parser-blocking <script> is injected before the first element that
//     needs it, and removes itself when it runs
//
// The rewriter works on strings decoded either as UTF-8 or byte-for-byte
// (x-user-defined), so a page's own encoding survives untouched.

const ATTR_NAV = {
	base: 'href',
	a: 'href',
	area: 'href',
	form: 'action',
	iframe: 'src',
	frame: 'src',
	object: 'data',
	embed: 'src',
};
const RAW = new Set([
	'script',
	'style',
	'textarea',
	'title',
	'xmp',
	'iframe',
	'noembed',
	'noframes',
	'noscript',
	'plaintext',
]);
// elements that may come before the injected runtime
const BEFORE_INJECT = new Set([
	'html',
	'head',
	'meta',
	'title',
	'base',
	'link',
	'style',
]);
const JS_TYPE =
	/^\s*(?:module|(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/(?:jscript|livescript|javascript1\.[0-5]))\s*$/i;

const NAMED = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: ' ',
	colon: ':',
	sol: '/',
	period: '.',
	lpar: '(',
	rpar: ')',
	tab: '\t',
	newline: '\n',
	equals: '=',
	quest: '?',
	num: '#',
	semi: ';',
	comma: ',',
};

/** decode character references in an attribute value */
export function decodeAttr(v) {
	if (v.indexOf('&') === -1) return v;
	return v.replace(
		/&(?:#(\d{1,7});?|#[xX]([0-9a-fA-F]{1,6});?|([a-zA-Z]{2,8});?)/g,
		(m, dec, hex, name) => {
			if (dec || hex) {
				const cp = dec ? parseInt(dec, 10) : parseInt(hex, 16);
				if (cp > 0x10ffff || cp === 0) return '�';
				return String.fromCodePoint(cp);
			}
			return NAMED[name] ?? NAMED[name.toLowerCase()] ?? m;
		},
	);
}

/**
 * escape a value for a double-quoted attribute; characters outside ASCII
 * that are not byte stand-ins (U+F780-U+F7FF) become references, so the
 * output is right in any encoding
 */
export function escapeAttr(v) {
	return v.replace(/[&"\u0080--￿]/g, (c) =>
		c === '&' ? '&amp;' : c === '"' ? '&quot;' : `&#${c.charCodeAt(0)};`,
	);
}

const isAlpha = (c) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
const isSpace = (c) =>
	c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

/**
 * parse a start tag at s[lt] === '<'. Returns null when the tag is not
 * complete in s.
 */
function parseTag(s, lt) {
	const n = s.length;
	let i = lt + 1;
	const ns = i;
	while (i < n) {
		const c = s.charCodeAt(i);
		if (isSpace(c) || c === 47 || c === 62) break;
		i++;
	}
	if (i >= n) return null;
	const name = s.slice(ns, i).toLowerCase();
	const attrs = [];
	for (;;) {
		while (i < n) {
			const c = s.charCodeAt(i);
			if (isSpace(c) || c === 47) i++;
			else break;
		}
		if (i >= n) return null;
		if (s.charCodeAt(i) === 62) {
			return { name, attrs, end: i + 1, selfClose: s.charCodeAt(i - 1) === 47 };
		}
		const as = i;
		i++; // the first char may be '='
		while (i < n) {
			const c = s.charCodeAt(i);
			if (isSpace(c) || c === 47 || c === 62 || c === 61) break;
			i++;
		}
		const ae = i;
		let j = i;
		while (j < n && isSpace(s.charCodeAt(j))) j++;
		if (j >= n) return null;
		let vs = -1;
		let ve = -1;
		let q = 0;
		if (s.charCodeAt(j) === 61) {
			j++;
			while (j < n && isSpace(s.charCodeAt(j))) j++;
			if (j >= n) return null;
			const c = s.charCodeAt(j);
			if (c === 34 || c === 39) {
				q = c;
				const e = s.indexOf(c === 34 ? '"' : "'", j + 1);
				if (e === -1) return null;
				vs = j + 1;
				ve = e;
				i = e + 1;
			} else {
				vs = j;
				while (j < n) {
					const d = s.charCodeAt(j);
					if (isSpace(d) || d === 62) break;
					j++;
				}
				if (j >= n) return null;
				ve = j;
				i = j;
			}
		} else i = ae;
		attrs.push({
			name: s.slice(as, ae).toLowerCase(),
			start: as,
			end: i,
			vs,
			ve,
			q,
		});
	}
}

function attrValue(s, a) {
	return a.vs < 0 ? '' : decodeAttr(s.slice(a.vs, a.ve));
}

/**
 * @typedef {object} HtmlContext
 * @property {string} url the document's real URL (its base until a <base>)
 * @property {(url: string, base: string, kind?: string) => string | null} nav
 *   the proxy form of a navigation URL as written, or null to leave it
 * @property {(code: string) => string} js the script rewriter
 * @property {string} [inject] markup to put before the first element that needs it
 * @property {(html: string, base: string) => string} [srcdoc] rewrite a srcdoc document
 */

export class HtmlRewriter {
	/** @param {HtmlContext} ctx */
	constructor(ctx) {
		this.ctx = ctx;
		this.base = ctx.url;
		this.buf = '';
		this.raw = null; // inside this raw text element
		this.rawJs = false; // ... and it is a script to rewrite
		this.injected = !ctx.inject;
		this.plain = false; // after <plaintext>
	}

	write(chunk) {
		this.buf = this.buf ? this.buf + chunk : chunk;
		return this.run(false);
	}

	end() {
		let out = this.run(true);
		if (!this.injected) {
			out = this.ctx.inject + out;
			this.injected = true;
		}
		return out;
	}

	inject() {
		if (this.injected) return '';
		this.injected = true;
		return this.ctx.inject;
	}

	run(final) {
		const s = this.buf;
		const n = s.length;
		let i = 0;
		let out = '';
		if (this.plain) {
			this.buf = '';
			return s;
		}
		while (i < n) {
			if (this.raw !== null) {
				const close = findClose(s, i, this.raw);
				if (close === -1) {
					if (!final) {
						if (this.rawJs || this.rawCss) break; // rewritten whole
						// keep a tail that could start the end tag
						const keep = Math.max(i, n - this.raw.length - 2);
						out += s.slice(i, keep);
						i = keep;
						break;
					}
					const rest = s.slice(i);
					out += this.rawJs ? this.ctx.js(rest) : this.rawCss ? css(rest, (u) => this.ctx.nav(u, this.base, 'sub')) : rest;
					i = n;
					break;
				}
				const body = s.slice(i, close);
				out += this.rawJs ? this.ctx.js(body) : this.rawCss ? css(body, (u) => this.ctx.nav(u, this.base, 'sub')) : body;
				i = close;
				this.raw = null;
				this.rawJs = false;
				this.rawCss = false;
				continue;
			}
			const lt = s.indexOf('<', i);
			if (lt === -1) {
				out += s.slice(i);
				i = n;
				break;
			}
			if (lt > i) out += s.slice(i, lt);
			i = lt;
			if (lt + 1 >= n) {
				if (final) {
					out += '<';
					i = n;
				}
				break;
			}
			const c = s.charCodeAt(lt + 1);
			if (c === 33) {
				// <!-- comment -->, <!doctype>, <![CDATA[
				let e;
				if (s.startsWith('<!--', lt)) {
					e = s.indexOf('-->', lt + 4);
					if (e !== -1) e += 3;
				} else if (s.startsWith('<![CDATA[', lt)) {
					e = s.indexOf(']]>', lt + 9);
					if (e !== -1) e += 3;
				} else {
					e = s.indexOf('>', lt + 2);
					if (e !== -1) e += 1;
				}
				if (e === -1) {
					if (final) {
						out += s.slice(lt);
						i = n;
					}
					break;
				}
				out += s.slice(lt, e);
				i = e;
				continue;
			}
			if (c === 63) {
				// <? bogus comment ?>
				const e = s.indexOf('>', lt + 2);
				if (e === -1) {
					if (final) {
						out += s.slice(lt);
						i = n;
					}
					break;
				}
				out += s.slice(lt, e + 1);
				i = e + 1;
				continue;
			}
			if (c === 47) {
				// an end tag
				if (!isAlpha(s.charCodeAt(lt + 2))) {
					if (lt + 2 >= n && !final) break;
					out += '</';
					i = lt + 2;
					continue;
				}
				const e = s.indexOf('>', lt + 2);
				if (e === -1) {
					if (final) {
						out += s.slice(lt);
						i = n;
					}
					break;
				}
				if (!this.injected && /^<\/(?:head|body|html)[\s>/]/i.test(s.slice(lt, e + 1)))
					out += this.inject();
				out += s.slice(lt, e + 1);
				i = e + 1;
				continue;
			}
			if (!isAlpha(c)) {
				out += '<';
				i = lt + 1;
				continue;
			}
			const tag = parseTag(s, lt);
			if (tag === null) {
				if (final) {
					out += s.slice(lt);
					i = n;
				}
				break;
			}
			if (!this.injected && !BEFORE_INJECT.has(tag.name)) out += this.inject();
			out += this.tag(s, lt, tag);
			i = tag.end;
			if (RAW.has(tag.name) && !tag.selfClose) {
				if (tag.name === 'plaintext') {
					this.plain = true;
					out += s.slice(i);
					i = n;
					break;
				}
				this.raw = tag.name;
				this.rawJs = tag.name === 'script' && this.scriptIsJs;
				this.rawCss = tag.name === 'style' && !!this.ctx.full;
			}
		}
		this.buf = i < n ? s.slice(i) : '';
		return out;
	}

	/** a start tag, rewritten */
	tag(s, lt, tag) {
		const { name, attrs } = tag;
		const ctx = this.ctx;
		let edits = null; // [attr, newRawAttributeText]
		const set = (a, text) => {
			(edits ||= []).push([a, text]);
		};
		const navAttr = ATTR_NAV[name];
		this.scriptIsJs = false;

		if (name === 'base') {
			for (const a of attrs)
				if (a.name === 'href') {
					try {
						this.base = new URL(attrValue(s, a).trim(), this.base).href;
					} catch {}
				}
		}

		let scriptType = null;
		let metaEquiv = null;
		let linkRel = null;
		for (const a of attrs) {
			const an = a.name;
			if (an.charCodeAt(0) === 111 && an.charCodeAt(1) === 110 && an.length > 2) {
				// on* handler
				if (a.vs >= 0) {
					const v = attrValue(s, a);
					const r = ctx.js(v);
					if (r !== v) set(a, `${s.slice(a.start, a.start + an.length)}="${escapeAttr(r)}"`);
				}
				continue;
			}
			if (an === navAttr || an === 'formaction') {
				if (a.vs >= 0) {
					const v = attrValue(s, a);
					const r = ctx.nav(v, this.base, name);
					if (r !== null && r !== v) set(a, `${an}="${escapeAttr(r)}"`);
				}
				continue;
			}
			switch (an) {
				case 'ping':
					if (name === 'a' || name === 'area') {
						const v = attrValue(s, a);
						const r = v
							.split(/\s+/)
							.filter(Boolean)
							.map((u) => ctx.nav(u, this.base, 'ping') ?? u)
							.join(' ');
						if (r !== v) set(a, `ping="${escapeAttr(r)}"`);
					}
					break;
				case 'srcdoc':
					if ((name === 'iframe' || name === 'frame') && ctx.srcdoc) {
						const v = attrValue(s, a);
						set(a, `srcdoc="${escapeAttr(ctx.srcdoc(v, this.base))}"`);
					}
					break;
				case 'sandbox':
					if (name === 'iframe' || name === 'frame') {
						const v = attrValue(s, a);
						if (!/(?:^|\s)allow-same-origin(?:\s|$)/i.test(v))
							set(a, `sandbox="${escapeAttr(`${v}${SANDBOX_MARK}`)}"`);
					}
					break;
				case 'type':
					if (name === 'script') scriptType = attrValue(s, a);
					break;
				case 'http-equiv':
					if (name === 'meta') metaEquiv = attrValue(s, a).trim().toLowerCase();
					break;
				case 'rel':
					if (name === 'link') linkRel = attrValue(s, a).toLowerCase();
					break;
			}
		}

		if (ctx.full) {
			const sub = ATTR_SUB[name];
			const map = (u) => ctx.nav(u, this.base, 'sub');
			for (const a of attrs) {
				if (a.vs < 0) continue;
				if (sub && sub.includes(a.name)) {
					const v = attrValue(s, a);
					const r = a.name === 'srcset' ? srcset(v, map) : map(v);
					if (r !== null && r !== v) set(a, `${s.slice(a.start, a.start + a.name.length)}="${escapeAttr(r)}"`);
				} else if (a.name === 'style') {
					const v = attrValue(s, a);
					const r = css(v, map);
					if (r !== v) set(a, `style="${escapeAttr(r)}"`);
				}
			}
		}

		if (name === 'script') {
			const js = scriptType === null || scriptType === '' || JS_TYPE.test(scriptType);
			this.scriptIsJs = js;
			if (js) {
				for (const a of attrs) if (a.name === 'integrity') set(a, '');
			} else if (scriptType && /^\s*speculationrules\s*$/i.test(scriptType)) {
				for (const a of attrs) if (a.name === 'type') set(a, 'type="text/dy-speculationrules"');
			}
		} else if (name === 'meta' && metaEquiv) {
			for (const a of attrs)
				if (a.name === 'content') {
					const v = attrValue(s, a);
					if (metaEquiv === 'refresh') {
						const r = refresh(v, (u) => ctx.nav(u, this.base, 'refresh'));
						if (r !== v) set(a, `content="${escapeAttr(r)}"`);
					} else if (
						metaEquiv === 'content-security-policy' ||
						metaEquiv === 'content-security-policy-report-only'
					) {
						set(a, 'content=""');
					}
				}
		} else if (name === 'link' && linkRel) {
			const proxy = /(?:^|\s)(?:prefetch|prerender|dns-prefetch|preconnect)(?:\s|$)/.test(
				linkRel,
			);
			const integ = /(?:^|\s)(?:modulepreload|preload)(?:\s|$)/.test(linkRel);
			for (const a of attrs) {
				if (proxy && a.name === 'href' && a.vs >= 0) {
					const v = attrValue(s, a);
					const r = ctx.nav(v, this.base, 'prefetch');
					if (r !== null && r !== v) set(a, `href="${escapeAttr(r)}"`);
				} else if (integ && a.name === 'integrity') set(a, '');
			}
		}

		if (edits === null) return s.slice(lt, tag.end);
		let out = '';
		let last = lt;
		edits.sort((x, y) => x[0].start - y[0].start);
		for (const [a, text] of edits) {
			out += s.slice(last, a.start) + text;
			last = a.end;
		}
		return out + s.slice(last, tag.end);
	}
}

export const SANDBOX_MARK = '\t allow-same-origin';

// in full mode (documents no service worker controls) subresource URLs are
// rewritten too
const ATTR_SUB = {
	img: ['src', 'srcset'],
	source: ['src', 'srcset'],
	script: ['src'],
	video: ['src', 'poster'],
	audio: ['src'],
	track: ['src'],
	input: ['src'],
	link: ['href'],
	image: ['href', 'xlink:href'],
	use: ['href', 'xlink:href'],
	body: ['background'],
	table: ['background'],
	td: ['background'],
};

/** map the URLs of a srcset value */
export function srcset(v, map) {
	return v.replace(/(^|,)(\s*)([^\s,][^\s]*)/g, (m, sep, sp, url) => {
		const r = map(url);
		return r === null ? m : sep + sp + r;
	});
}

/** map url() and @import URLs in CSS text */
export function css(text, map) {
	if (text.indexOf('url') === -1 && text.indexOf('@import') === -1) return text;
	return text
		.replace(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi, (m, q, url) => {
			const r = map(url);
			return r === null ? m : `url(${q}${r}${q})`;
		})
		.replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, url) => {
			const r = map(url);
			return r === null ? m : `@import ${q}${r}${q}`;
		});
}

// the index of `</name` (followed by space, / or >) at or after i, or -1
function findClose(s, i, name) {
	const n = s.length;
	const len = name.length;
	for (;;) {
		const j = s.indexOf('</', i);
		if (j === -1 || j + 2 + len >= n) return -1;
		if (s.substr(j + 2, len).toLowerCase() === name) {
			const c = s.charCodeAt(j + 2 + len);
			if (isSpace(c) || c === 47 || c === 62) return j;
		}
		i = j + 2;
	}
}

/** rewrite the URL of a refresh value ("5; url=...") */
export function refresh(v, nav) {
	const m = /^(\s*\d*(?:\.\d*)?\s*[;,]?\s*(?:url\s*=\s*)?)(['"]?)(.*?)\2(\s*)$/is.exec(v);
	if (!m || !m[3]) return v;
	const r = nav(m[3]);
	return r === null ? v : m[1] + m[2] + r + m[2] + m[4];
}

/** one-shot rewrite (innerHTML, document.write, srcdoc) */
export function rewriteHtml(html, ctx) {
	const r = new HtmlRewriter(ctx);
	return r.write(html) + r.end();
}
