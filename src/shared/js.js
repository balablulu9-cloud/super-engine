// dynamo's JavaScript rewriter.
//
// Every other proxy parses scripts into an AST and rewrites URLs, member
// accesses and imports. dynamo doesn't have to: its service worker sees every
// request a page makes, so URLs stay exactly as the page wrote them. What is
// left is the handful of names a page cannot be lied to about any other way:
//
//   location        (unforgeable on window and document)   -> $dy$loc$
//   top             (unforgeable on window)                -> $dy$top
//   eval(x)         (direct eval has to stay syntactic)    -> eval($dy$e(x))
//   eval / .eval    (indirect references)                  -> $dy$eval
//   import.meta     (module URL of a proxied module)       -> $dy$m(import.meta)
//   x.postMessage   (the sender must be the caller's realm) -> x[$dy$pm]
//   postMessage     (the global function)                  -> $dy$post
//   window[k]       (and document/self/globalThis: a computed name could
//                    be one of the above)                  -> window[$dy$k(k)]
//
// The scanner never walks the script char by char. V8's regex engine jumps
// straight to the next quote, slash or one of the four trigger words; strings,
// comments, templates and regex literals are skipped with indexOf and their
// spans recorded, and the few decisions that need context (is this `/` a
// regex? is this `location` an object key?) look backwards from the spot,
// stepping over the recorded spans. A script with no trigger words is handed
// back as the very same string.
//
// Every edit is reversible (unrewriteJs), so a script reading its own text
// gets back what the server sent.

export const NAMES = {
	location: '$dy$loc$',
	top: '$dy$top',
	eval: '$dy$eval',
	evalCall: '$dy$e',
	meta: '$dy$m',
	pm: '$dy$pm',
	key: '$dy$k',
	post: '$dy$post',
	imp: '$dy$i',
};

const SHORT = '/*$dy$*/:';
const EVAL_CLOSE = ')/*$dy$*/';

// identifier part / whitespace tables
const IDP = new Uint8Array(128);
const WS = new Uint8Array(128);
for (let c = 0; c < 128; c++) {
	const ch = String.fromCharCode(c);
	IDP[c] = /[A-Za-z0-9_$\\]/.test(ch) ? 1 : 0;
	WS[c] = /[ \t\n\r\v\f]/.test(ch) ? 1 : 0;
}
const wide = (c) =>
	c === 0xa0 ||
	c === 0xfeff ||
	c === 0x2028 ||
	c === 0x2029 ||
	c === 0x1680 ||
	(c >= 0x2000 && c <= 0x200a) ||
	c === 0x202f ||
	c === 0x205f ||
	c === 0x3000;
const isId = (c) => (c < 128 ? IDP[c] === 1 : c === c && !wide(c));
const isWs = (c) => (c < 128 ? WS[c] === 1 : wide(c));

// span kinds
const R_COMMENT = 1;
const R_VALUE = 2; // string, regex, whole template
const R_HEAD = 3; // `...${
const R_MID = 4; // }...${
const R_TAIL = 5; // }...`

// outside a template expression we never need braces
// (window & co. only matter right before a `[`)
const JUMP9 = /["'`/]|\b(?:location|top|eval|import|postMessage|(?:window|document|self|globalThis)(?=\s*\[))\b/g;
const JUMP9_TPL = /["'`/{}]|\b(?:location|top|eval|import|postMessage|(?:window|document|self|globalThis)(?=\s*\[))\b/g;
const JUMP = JUMP9;
const JUMP_TPL = JUMP9_TPL;
const KEY_CLOSE = ')/*$dy$k*/';
const IMPORT_CLOSE = ')/*$dy$i*/';
const REGEX_WORDS = new Set([
	'return',
	'typeof',
	'instanceof',
	'in',
	'of',
	'new',
	'delete',
	'void',
	'throw',
	'case',
	'do',
	'else',
	'yield',
	'await',
	'extends',
]);
const WINDOWY = /win|frame|opener|parent|global/i;
const LITERAL_WORDS = new Set(['null', 'undefined', 'true', 'false', 'void', 'typeof', 'NaN', 'Infinity']);
const TOP_MEMBERS = new Set(['location', 'document', 'frames', 'postMessage', 'parent', 'top', 'self', 'window', 'opener', 'closed', 'frameElement', 'history']);
const WINDOWISH = new Set([
	'window',
	'self',
	'globalThis',
	'parent',
	'top',
	'frames',
	'opener',
	'contentWindow',
	'defaultView',
	'source',
]);

/** cheap test: could this source need rewriting at all? */
export const mayNeedRewrite = (src) => {
	JUMP9.lastIndex = 0;
	return /\b(?:location|top|eval|import|postMessage|(?:window|document|self|globalThis)\s*\[)/.test(src);
};

let rS = new Int32Array(1024);
let rE = new Int32Array(1024);
let rK = new Uint8Array(1024);

/**
 * Rewrite a script. Returns the input string itself when nothing changed.
 * @param {string} src
 * @returns {string}
 */
export function rewriteJs(src) {
	const s = src;
	const n = s.length;
	let rn = 0; // recorded spans
	const push = (a, b, k) => {
		if (rn === rS.length) {
			const m = rn * 2;
			const s2 = new Int32Array(m);
			s2.set(rS);
			rS = s2;
			const e2 = new Int32Array(m);
			e2.set(rE);
			rE = e2;
			const k2 = new Uint8Array(m);
			k2.set(rK);
			rK = k2;
		}
		rS[rn] = a;
		rE[rn] = b;
		rK[rn] = k;
		rn++;
	};

	// edits: replace [pos, end) with str, in source order
	let ePos = null;
	let eEnd;
	let eStr;
	// ) / ] positions of wrappers still to be closed (innermost last)
	const closes = [];
	const closeKinds = [];
	const edit = (a, b, str) => {
		while (closes.length && closes[closes.length - 1] <= a) {
			const c = closes.pop();
			ePos.push(c);
			eEnd.push(c);
			eStr.push(closeKinds.pop());
		}
		if (ePos === null) {
			ePos = [];
			eEnd = [];
			eStr = [];
		}
		ePos.push(a);
		eEnd.push(b);
		eStr.push(str);
	};

	// --- looking backwards -------------------------------------------------
	// the last significant position before p (skipping whitespace and
	// comments); backKind is the kind of span it ends, if it ends one
	let backKind = 0;
	const back = (p) => {
		let j = p - 1;
		let k = rn - 1;
		for (;;) {
			while (j >= 0 && isWs(s.charCodeAt(j))) j--;
			while (k >= 0 && rE[k] > j + 1) k--;
			if (k >= 0 && rE[k] === j + 1) {
				if (rK[k] === R_COMMENT) {
					j = rS[k] - 1;
					k--;
					continue;
				}
				backKind = rK[k];
				return j;
			}
			backKind = 0;
			return j;
		}
	};
	// the start of the identifier ending at j (inclusive)
	const wordStart = (j) => {
		while (j > 0 && isId(s.charCodeAt(j - 1))) j--;
		return j;
	};
	const wordAt = (j) => s.slice(wordStart(j), j + 1);
	// the bracket that encloses p: its index, -2 for a template expression,
	// -1 for none
	const opener = (p) => {
		let depth = 0;
		let k = rn - 1;
		for (let j = p - 1; j >= 0; j--) {
			while (k >= 0 && rS[k] > j) k--;
			if (k >= 0 && rE[k] > j) {
				// inside a span: step over it
				const kind = rK[k];
				if (kind === R_HEAD || kind === R_MID) {
					if (depth === 0) return -2;
					depth--;
				}
				if (kind === R_MID || kind === R_TAIL) depth++;
				j = rS[k];
				k--;
				continue;
			}
			const c = s.charCodeAt(j);
			if (c === 41 || c === 93 || c === 125) depth++;
			else if (c === 40 || c === 91 || c === 123) {
				if (depth === 0) return j;
				depth--;
			}
		}
		return -1;
	};

	// is a `/` at p the start of a regex literal?
	const regexAt = (p) => {
		const j = back(p);
		if (j < 0) return true;
		if (backKind === R_VALUE || backKind === R_TAIL) return false;
		if (backKind === R_HEAD || backKind === R_MID) return true;
		const c = s.charCodeAt(j);
		if (isId(c)) {
			const a = wordStart(j);
			const d = s.charCodeAt(a);
			if (d >= 48 && d <= 57) return false; // a number
			if (!REGEX_WORDS.has(s.slice(a, j + 1))) return false;
			const b = back(a);
			return !(b >= 0 && backKind === 0 && s.charCodeAt(b) === 46); // x.in / 2
		}
		if (c === 41) {
			// ) : a regex only after if (...) / while (...) / for (...) / with (...)
			const o = opener(j);
			if (o < 0 || s.charCodeAt(o) !== 40) return false;
			const b = back(o);
			if (b < 0 || backKind !== 0 || !isId(s.charCodeAt(b))) return false;
			const w = wordAt(b);
			return w === 'if' || w === 'while' || w === 'for' || w === 'with';
		}
		if (c === 93) return false;
		if (c === 125) return true; // after a block
		if ((c === 43 || c === 45) && s.charCodeAt(j - 1) === c) {
			// a++ / b
			const b = back(j - 1);
			if (b < 0) return true;
			const d = s.charCodeAt(b);
			return !(backKind === R_VALUE || isId(d) || d === 41 || d === 93);
		}
		return true;
	};

	// --- looking forwards --------------------------------------------------
	const nextSig = (j) => {
		for (;;) {
			while (j < n && isWs(s.charCodeAt(j))) j++;
			if (s.charCodeAt(j) === 47) {
				const d = s.charCodeAt(j + 1);
				if (d === 47) {
					const e = s.indexOf('\n', j + 2);
					j = e === -1 ? n : e + 1;
					continue;
				}
				if (d === 42) {
					const e = s.indexOf('*/', j + 2);
					j = e === -1 ? n : e + 2;
					continue;
				}
			}
			return j;
		}
	};

	// --- the scan -----------------------------------------------------------
	let i = 0;
	if (s.charCodeAt(0) === 35 && s.charCodeAt(1) === 33) {
		const nl = s.indexOf('\n');
		i = nl === -1 ? n : nl;
	}
	// open template expressions: brace depth inside each
	const tpl = [];
	let re = JUMP;
	let nextBs = 0; // the next backslash at or after the last string start

	while (i < n) {
		re.lastIndex = i;
		if (!re.test(s)) break;
		const end = re.lastIndex;
		const c = s.charCodeAt(end - 1);

		if (c === 34 || c === 39) {
			// a string
			const p = end - 1;
			let j = s.indexOf(c === 34 ? '"' : "'", end);
			if (j === -1) j = n;
			if (nextBs !== -1 && nextBs < end) nextBs = s.indexOf('\\', end);
			const bs = nextBs;
			if (bs !== -1 && bs < j) {
				j = bs;
				while (j < n) {
					const d = s.charCodeAt(j);
					if (d === 92) j += 2;
					else if (d === c || d === 10) break;
					else j++;
				}
				if (j > n) j = n;
			}
			push(p, j + 1, R_VALUE);
			i = j + 1;
			continue;
		}

		if (c === 96) {
			i = template(end - 1, end, R_VALUE, R_HEAD);
			continue;
		}

		if (c === 47) {
			const p = end - 1;
			const d = s.charCodeAt(end);
			if (d === 47) {
				let e = s.indexOf('\n', end + 1);
				if (e === -1) e = n;
				push(p, e, R_COMMENT);
				i = e;
				continue;
			}
			if (d === 42) {
				let e = s.indexOf('*/', end + 1);
				e = e === -1 ? n : e + 2;
				push(p, e, R_COMMENT);
				i = e;
				continue;
			}
			if (!regexAt(p)) {
				i = end;
				continue;
			}
			let j = end;
			let cls = false;
			let ok = false;
			while (j < n) {
				const e = s.charCodeAt(j);
				if (e === 92) j += 2;
				else if (e === 10 || e === 13) break;
				else if (cls) {
					if (e === 93) cls = false;
					j++;
				} else if (e === 91) {
					cls = true;
					j++;
				} else if (e === 47) {
					ok = true;
					j++;
					break;
				} else j++;
			}
			if (!ok) {
				i = end; // a division after all
				continue;
			}
			while (j < n && isId(s.charCodeAt(j))) j++;
			push(p, j, R_VALUE);
			i = j;
			continue;
		}

		if (c === 123) {
			tpl[tpl.length - 1]++;
			i = end;
			continue;
		}
		if (c === 125) {
			if (tpl[tpl.length - 1] > 0) {
				tpl[tpl.length - 1]--;
				i = end;
				continue;
			}
			// the end of a template expression
			tpl.pop();
			if (tpl.length === 0) re = JUMP;
			i = template(end - 1, end, R_TAIL, R_MID);
			continue;
		}

		// a trigger word ending at `end`
		let a;
		let w;
		switch (c) {
			case 110: // locatio(n)
				a = end - 8;
				w = 1;
				break;
			case 112: // to(p)
				a = end - 3;
				w = 2;
				break;
			case 108: // eva(l)
				a = end - 4;
				w = 3;
				break;
			case 101: // postMessag(e)
				a = end - 11;
				w = 5;
				break;
			case 119: // windo(w)
				a = end - 6;
				w = 6;
				break;
			case 102: // sel(f)
				a = end - 4;
				w = 6;
				break;
			case 115: // globalThi(s)
				a = end - 10;
				w = 6;
				break;
			default: // impor(t) / documen(t)
				if (s.charCodeAt(end - 2) === 114) {
					a = end - 6;
					w = 4;
				} else {
					a = end - 8;
					w = 6;
				}
		}
		i = end;
		// \b treats $ and \ (and non-ASCII letters) as boundaries; identifiers do not
		if (a > 0) {
			const d = s.charCodeAt(a - 1);
			if (d === 36 || d === 92 || d === 35 || (d > 127 && !wide(d))) continue;
		}
		const after = s.charCodeAt(end);
		if (after === 36 || after === 92 || (after > 127 && !wide(after))) continue;
		word(a, end, w);
	}

	if (ePos === null) return src;
	while (closes.length) {
		const c = closes.pop();
		ePos.push(c);
		eEnd.push(c);
		eStr.push(closeKinds.pop());
	}
	let out = '';
	let last = 0;
	for (let k = 0; k < ePos.length; k++) {
		out += s.slice(last, ePos[k]) + eStr[k];
		last = eEnd[k];
	}
	return out + s.slice(last);

	// a template literal body from j; p is the ` or } it started at.
	// Returns where to continue.
	function template(p, j, endKind, openKind) {
		while (j < n) {
			const d = s.charCodeAt(j);
			if (d === 96) {
				push(p, j + 1, endKind);
				return j + 1;
			}
			if (d === 92) j += 2;
			else if (d === 36 && s.charCodeAt(j + 1) === 123) {
				push(p, j + 2, openKind);
				tpl.push(0);
				re = JUMP_TPL;
				return j + 2;
			} else j++;
		}
		push(p, n, endKind);
		return n;
	}

	// a trigger identifier at [a, b): 1 location, 2 top, 3 eval, 4 import,
	// 5 postMessage, 6 window/document/self/globalThis
	function word(a, b, w) {
		if (w === 6) {
			// window[k]: only a computed member access matters
			const k = nextSig(b);
			if (s.charCodeAt(k) !== 91) return;
			const j0 = back(a);
			if (j0 >= 0 && backKind === 0 && s.charCodeAt(j0) === 46 && s.charCodeAt(j0 - 1) !== 46) return; // x.window[...]
			const close = closeParen(k, 93);
			if (close < 0) return;
			const inner = s.slice(k + 1, close).trim();
			// a plain number or a string that is not one of ours needs nothing
			if (/^\d+$/.test(inner)) return;
			if (/^(["'])[\w$-]*\1$/.test(inner) && !/^.(?:location|top|eval|postMessage).$/.test(inner)) return;
			edit(k + 1, k + 1, `${NAMES.key}(`);
			closes.push(close);
			closeKinds.push(KEY_CLOSE);
			i = k + 1;
			return;
		}
		const j = back(a);
		const pk = backKind;
		const pc = j >= 0 ? s.charCodeAt(j) : -1;

		// a member: x.location, x?.location (but not ...spread)
		if (pc === 46 && pk === 0 && s.charCodeAt(j - 1) !== 46) {
			if (w === 5) {
				const opt = s.charCodeAt(j - 1) === 63;
				edit(opt ? j - 1 : j, b, opt ? `?.[${NAMES.pm}]` : `[${NAMES.pm}]`);
				return;
			}
			if (w === 1) edit(a, b, NAMES.location);
			else if (w === 3) edit(a, b, NAMES.eval);
			else if (w === 2) {
				const o = s.charCodeAt(j - 1) === 63 ? j - 1 : j; // ?.
				const q = back(o);
				const idObj = q >= 0 && backKind === 0 && isId(s.charCodeAt(q));
				// window, self, parent... and names that say they hold one;
				// or a .top used the way only a window's is: compared for
				// identity (w !== w.top), or followed by a window's member.
				// (A miss leaks the real top; a false hit only costs a getter
				// call, which answers this.top for anything but a window.)
				if (idObj) {
					const name = wordAt(q);
					if (WINDOWISH.has(name) || WINDOWY.test(name)) {
						edit(a, b, NAMES.top);
						return;
					}
				}
				if (windowTopAfter(b) || (idObj && comparedBefore(q))) edit(a, b, NAMES.top);
			}
			return;
		}

		if (w === 4) {
			// import.meta
			const k = nextSig(b);
			if (s.charCodeAt(k) === 46 && s.charCodeAt(k + 1) !== 46) {
				const m = nextSig(k + 1);
				if (s.startsWith('meta', m) && !isId(s.charCodeAt(m + 4))) {
					edit(a, m + 4, `${NAMES.meta}(import.meta)`);
					i = m + 4;
				}
			}
			// import(specifier[, options]): blob: specifiers need the page's
			// blob URL mapped to the real (and rewritten) one
			if (s.charCodeAt(k) === 40) {
				if (pk === 0 && pc >= 0 && isId(pc)) {
					const pw = wordAt(j);
					if (pw === 'get' || pw === 'set' || pw === 'static' || pw === 'async') return; // a method
				}
				const close = closeParen(k);
				if (close < 0) return;
				if (s.charCodeAt(nextSig(close + 1)) === 123) return; // import() { : a method
				const arg = closeParen(k, 41, true);
				if (arg < 0 || nextSig(k + 1) === arg) return;
				if (/^(["'])(?!blob:)[^"'\\\n]*\1$/.test(s.slice(k + 1, arg).trim())) return; // import("./x.js")
				edit(k + 1, k + 1, `${NAMES.imp}(`);
				closes.push(arg);
				closeKinds.push(IMPORT_CLOSE);
				i = k + 1;
			}
			return;
		}

		const pw = pk === 0 && pc >= 0 && isId(pc) ? wordAt(j) : '';
		if (pw === 'break' || pw === 'continue') return; // labels stay as written
		if (
			pw === 'get' ||
			pw === 'set' ||
			pw === 'static' ||
			pw === 'async' ||
			pw === 'accessor'
		)
			return; // a class or object member's name
		const nk = nextSig(b);
		const nc = s.charCodeAt(nk);
		const keyPos =
			pk === 0 &&
			(pc === 123 ||
				pc === 44 ||
				pc === 42 ||
				pw === 'get' ||
				pw === 'set' ||
				pw === 'static' ||
				pw === 'async' ||
				pw === 'accessor');

		if (w === 5) {
			if (keyPos && nc === 58) return;
			if (nc === 40 && (keyPos || pc === 59 || pc === 125 || pc < 0)) {
				const close = closeParen(nk);
				if (close > 0 && s.charCodeAt(nextSig(close + 1)) === 123) return; // a method
			}
			if (keyPos && (nc === 44 || nc === 125)) {
				const k = shorthand(a);
				if (k === 2) return;
				if (k === 1) {
					edit(b, b, SHORT + NAMES.post);
					return;
				}
			}
			edit(a, b, NAMES.post);
			return;
		}

		if (w === 3) {
			if (nc === 40 && pw !== 'function') {
				// direct eval: wrap its argument (unless this is a method
				// named eval: `eval(a) {`)
				const close = closeParen(nk);
				if (close > 0 && !(keyPos && s.charCodeAt(nextSig(close + 1)) === 123)) {
					edit(nk + 1, nk + 1, `${NAMES.evalCall}(`);
					closes.push(close);
					closeKinds.push(EVAL_CLOSE);
					i = nk + 1;
				}
				return;
			}
			if (keyPos && (nc === 58 || nc === 40)) return;
			if (keyPos && (nc === 44 || nc === 125)) {
				const k = shorthand(a);
				if (k === 2) return;
				if (k === 1) {
					edit(b, b, SHORT + NAMES.eval);
					return;
				}
			}
			edit(a, b, NAMES.eval);
			return;
		}

		const name = w === 1 ? NAMES.location : NAMES.top;
		// a method's name (location and top are never callable)
		if (nc === 40 && (keyPos || pc === 59 || pc === 125 || pc < 0)) return;
		if (nc === 58) {
			// a key, a label, or a ternary branch
			if (keyPos) {
				if (declPattern(a)) edit(a, b, name);
				return;
			}
			if (pk === 0 && (pc === 59 || pc === 125 || pc === 41 || pc < 0)) return; // label
		}
		if (
			pk === 0 &&
			(pc === 59 || pc === 125) &&
			(nc === 61 || nc === 59 || nc === 125) &&
			s.charCodeAt(nk + 1) !== 61 &&
			shorthand(a) === 2
		)
			return; // class A { x; location = 1 }
		if (keyPos && (nc === 44 || nc === 125 || nc === 61 || nc === 59)) {
			const k = shorthand(a);
			if (k === 2) return; // a class field
			if (k === 1) {
				edit(b, b, SHORT + name);
				return;
			}
		}
		edit(a, b, name);
	}

	// an identifier at a, in key position and followed by , } or =: is it a
	// shorthand property of an object literal (not a block, an argument list,
	// an array, or a declaration's pattern)?
	function shorthand(a) {
		const o = opener(a);
		if (o < 0 || s.charCodeAt(o) !== 123) return 0;
		const j = back(o);
		if (j < 0) return 0;
		if (backKind === R_VALUE || backKind === R_TAIL) return 0;
		if (backKind === R_HEAD || backKind === R_MID) return 1;
		const c = s.charCodeAt(j);
		if (isId(c)) {
			const ws = wordStart(j);
			const w = s.slice(ws, j + 1);
			if (w === 'var' || w === 'let' || w === 'const') return 0; // pattern
			if (REGEX_WORDS.has(w)) return w === 'else' || w === 'do' ? 0 : 1;
			// class A {  /  class A extends B {
			const q = back(ws);
			if (q >= 0 && backKind === 0 && isId(s.charCodeAt(q))) {
				const v = wordAt(q);
				if (v === 'class' || v === 'extends') return 2;
			}
			return w === 'class' ? 2 : 0;
		}
		if (c === 41 || c === 59 || c === 123 || c === 125) return 0; // block
		if (c === 62 && s.charCodeAt(j - 1) === 61) return 0; // => {
		if (c === 58) {
			// { a: { location } } or case x: { location }
			const o2 = opener(j);
			if (o2 < 0) return 0;
			return s.charCodeAt(o2) !== 123 || !blockBrace(o2) ? 1 : 0;
		}
		return 1;
	}
	// x.top followed by an identity comparison with something that is not a
	// literal, or by a member only a window has
	function windowTopAfter(b) {
		const k = nextSig(b);
		const c = s.charCodeAt(k);
		if ((c === 61 || c === 33) && s.charCodeAt(k + 1) === 61) {
			let m = k + 2;
			if (s.charCodeAt(m) === 61) m++;
			m = nextSig(m);
			const d = s.charCodeAt(m);
			if ((d >= 48 && d <= 57) || d === 34 || d === 39 || d === 96 || d === 45 || d === 46 || d === 43) return false;
			if (isId(d)) {
				let e = m;
				while (e < n && isId(s.charCodeAt(e))) e++;
				if (LITERAL_WORDS.has(s.slice(m, e))) return false;
			}
			return true;
		}
		if (c === 46 && s.charCodeAt(k + 1) !== 46) {
			const m = nextSig(k + 1);
			let e = m;
			while (e < n && isId(s.charCodeAt(e))) e++;
			return TOP_MEMBERS.has(s.slice(m, e));
		}
		return false;
	}
	// x.y.top whose whole member chain is the right side of == != === !==
	function comparedBefore(q) {
		let st = wordStart(q);
		for (;;) {
			const p = back(st);
			if (p > 0 && backKind === 0 && s.charCodeAt(p) === 46 && s.charCodeAt(p - 1) !== 46 && s.charCodeAt(p - 1) !== 63) {
				const p2 = back(p);
				if (p2 >= 0 && backKind === 0 && isId(s.charCodeAt(p2))) {
					st = wordStart(p2);
					continue;
				}
			}
			break;
		}
		const p = back(st);
		if (p < 1 || backKind !== 0 || s.charCodeAt(p) !== 61) return false;
		const c = s.charCodeAt(p - 1);
		return c === 61 || c === 33;
	}
	// is the { at o a block rather than an object?
	function blockBrace(o) {
		const j = back(o);
		if (j < 0) return true;
		if (backKind !== 0) return false;
		const c = s.charCodeAt(j);
		if (isId(c)) {
			const w = wordAt(j);
			return !REGEX_WORDS.has(w) || w === 'else' || w === 'do';
		}
		return (
			c === 41 ||
			c === 59 ||
			c === 123 ||
			c === 125 ||
			(c === 62 && s.charCodeAt(j - 1) === 61)
		);
	}
	// is the identifier at a a key of a var/let/const object pattern?
	function declPattern(a) {
		let o = opener(a);
		while (o >= 0 && s.charCodeAt(o) === 123) {
			const j = back(o);
			if (j < 0 || backKind !== 0) return false;
			const c = s.charCodeAt(j);
			if (isId(c)) {
				const w = wordAt(j);
				return w === 'var' || w === 'let' || w === 'const';
			}
			if (c !== 58 && c !== 44) return false;
			o = opener(j); // nested: const {a: {location: x}} = ...
		}
		return false;
	}
	// the ) closing the ( at p, skipping strings, comments, templates and
	// regex literals (a small local lexer: this only runs for direct eval)
	// (with firstArg: the , ending the first argument, or the closing ))
	function closeParen(p, closer = 41, firstArg = false) {
		let depth = 0;
		let prev = 40;
		for (let j = p; j < n; j++) {
			const d = s.charCodeAt(j);
			if (d === 34 || d === 39) {
				for (j++; j < n; j++) {
					const e = s.charCodeAt(j);
					if (e === 92) j++;
					else if (e === d) break;
				}
				prev = 34;
			} else if (d === 96) {
				let tdepth = 0;
				for (j++; j < n; j++) {
					const e = s.charCodeAt(j);
					if (e === 92) j++;
					else if (tdepth === 0 && e === 96) break;
					else if (e === 36 && s.charCodeAt(j + 1) === 123) {
						tdepth++;
						j++;
					} else if (tdepth > 0 && e === 125) tdepth--;
				}
				prev = 34;
			} else if (d === 47 && s.charCodeAt(j + 1) === 47) {
				const e = s.indexOf('\n', j);
				j = e === -1 ? n : e;
			} else if (d === 47 && s.charCodeAt(j + 1) === 42) {
				const e = s.indexOf('*/', j + 2);
				j = e === -1 ? n : e + 1;
			} else if (
				d === 47 &&
				!(isId(prev) || prev === 41 || prev === 93 || prev === 34)
			) {
				let cls = false;
				for (j++; j < n; j++) {
					const e = s.charCodeAt(j);
					if (e === 92) j++;
					else if (cls) cls = e !== 93;
					else if (e === 91) cls = true;
					else if (e === 47) break;
				}
				prev = 34;
			} else if (d === 40 || d === 91 || d === 123) {
				depth++;
				prev = d;
			} else if (d === 41 || d === 93 || d === 125) {
				depth--;
				if (depth === 0) return d === closer ? j : -1;
				prev = d;
			} else if (firstArg && depth === 1 && d === 44) {
				return j;
			} else if (!isWs(d)) prev = d;
		}
		return -1;
	}
}

const UNDO =
	/\$dy\$k\(|\)\/\*\$dy\$k\*\/|\$dy\$i\(|\)\/\*\$dy\$i\*\/|\$dy\$e\(|\)\/\*\$dy\$\*\/|\/\*\$dy\$\*\/:\$dy\$(?:loc\$|top|eval|post)|\$dy\$m\(import\.meta\)|\?\.\[\$dy\$pm\]|\[\$dy\$pm\]|\$dy\$loc\$|\$dy\$top|\$dy\$eval|\$dy\$post/g;

/** the source a rewritten script came from */
export function unrewriteJs(s) {
	if (typeof s !== 'string' || s.indexOf('$dy$') === -1) return s;
	return s.replace(UNDO, (m) => {
		switch (m) {
			case '$dy$m(import.meta)':
				return 'import.meta';
			case '$dy$loc$':
				return 'location';
			case '$dy$top':
				return 'top';
			case '$dy$eval':
				return 'eval';
			case '[$dy$pm]':
				return '.postMessage';
			case '?.[$dy$pm]':
				return '?.postMessage';
			case '$dy$post':
				return 'postMessage';
			default:
				return ''; // eval's wrapper, a shorthand's added value
		}
	});
}
