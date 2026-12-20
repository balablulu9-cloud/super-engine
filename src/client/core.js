// Hooking helpers shared by every part of the runtime.
//
// A hooked function must stay indistinguishable from the native one where a
// page can look: its name, its length and what Function.prototype.toString
// says about it.

import { unrewriteJs } from '../shared/js.js';

export const KEY = Symbol.for('dynamo');

/** objects hidden() put names on: own-key listings of them leave those out */
export const decorated = new WeakSet();

/** per-realm hook state: native toString and the functions to disguise */
export function realm(win) {
	if (win[KEY]?.hooks) return win[KEY].hooks;
	const fnToString = win.Function.prototype.toString;
	const disguised = new WeakMap();
	const h = {
		fnToString,
		disguised,
		/** make fn look like the native function `like` (or a native named `name`) */
		disguise(fn, like, name) {
			let src;
			try {
				// (like may itself be a disguised wrapper)
				src = like ? (disguised.get(like) ?? fnToString.call(like)) : `function ${name ?? fn.name}() { [native code] }`;
			} catch {
				src = `function ${name ?? fn.name}() { [native code] }`;
			}
			disguised.set(fn, src);
			try {
				Object.defineProperty(fn, 'name', { value: like ? like.name : (name ?? fn.name), configurable: true });
				if (like) Object.defineProperty(fn, 'length', { value: like.length, configurable: true });
			} catch {}
			return fn;
		},
	};
	const toString = {
		toString() {
			const d = disguised.get(this);
			if (d !== undefined) return d;
			// a page function's source as the server sent it
			const src = fnToString.call(this);
			return src.indexOf('$dy$') === -1 ? src : unrewriteJs(src);
		},
	}.toString;
	disguised.set(toString, fnToString.call(fnToString));
	Object.defineProperty(toString, 'name', { value: 'toString' });
	Object.defineProperty(win.Function.prototype, 'toString', {
		value: toString,
		writable: true,
		configurable: true,
		enumerable: false,
	});
	return h;
}

/**
 * replace an accessor's getter and/or setter on obj (keeping the property's
 * flags); get(native) / set(native, value) get `this` as the receiver
 */
export function accessor(h, obj, prop, get, set) {
	const d = obj && Object.getOwnPropertyDescriptor(obj, prop);
	if (!d || !d.get) return false;
	const g = d.get;
	const s = d.set;
	const desc = { configurable: d.configurable, enumerable: d.enumerable };
	desc.get = get
		? h.disguise(
				{
					get [prop]() {
						return get.call(this, g);
					},
				}.__lookupGetter__(prop),
				g,
			)
		: g;
	if (s) {
		desc.set = set
			? h.disguise(
					{
						set [prop](v) {
							set.call(this, s, v);
						},
					}.__lookupSetter__(prop),
					s,
				)
			: s;
	}
	try {
		Object.defineProperty(obj, prop, desc);
		return true;
	} catch {
		return false;
	}
}

/** replace a method on obj; fn(native, ...args) gets `this` as the receiver */
export function method(h, obj, prop, fn) {
	const d = obj && Object.getOwnPropertyDescriptor(obj, prop);
	if (!d || typeof d.value !== 'function') return null;
	const native = d.value;
	const wrapped = {
		[prop](...args) {
			return fn.call(this, native, ...args);
		},
	}[prop];
	h.disguise(wrapped, native);
	try {
		Object.defineProperty(obj, prop, { ...d, value: wrapped });
	} catch {
		return null;
	}
	return native;
}

/** define a hidden (non-enumerable) global */
export function hidden(obj, prop, desc) {
	try {
		Object.defineProperty(obj, prop, { configurable: false, enumerable: false, ...desc });
		decorated.add(obj);
	} catch {}
}

export function domException(win, message, name) {
	try {
		return new win.DOMException(message, name);
	} catch {
		const e = new Error(message);
		e.name = name;
		return e;
	}
}
