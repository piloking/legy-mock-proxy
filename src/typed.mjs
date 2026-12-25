// Typed thrift conversion: fid-keyed plain structs (the wire decode
// shape, ctx.rawArgs) <-> field-name-keyed structs (ctx.args in typed
// mode), plus NestedArray (RpcResult.fields) <-> name-keyed result
// structs. The schema is generated data (src/thrift-schema.mjs, from
// @evex-dev/linejs-types); this module is the converter over it.
//
// Conversion rules (TYPED-THRIFT-DESIGN.md, typed default-on):
// - struct fields rename fid <-> name, recursing into nested structs,
//   list/set elements and map values. Enum values become their name
//   string (also inside list/set/map); an unknown enum value stays
//   numeric, an unknown enum name on the way back is an error.
// - A fid with no schema field keeps its numeric key and its value
//   as-is (plain form); a numeric key in a name-keyed struct passes
//   back through. An unknown *name* key is an error (typo detection).
// - binary fields are Buffer (a wire string that decoded as valid
//   UTF-8 is turned back into the exact bytes); string fields are
//   string, with a Buffer kept as-is (the codec's UTF-8 heuristic).
// - i64 stays number | bigint as given. Type mismatches (string field
//   given a number, struct field given an array, ...) throw TypeError.
// - A struct/enum reference missing from the schema (the generated
//   schema has some, modelled as `any` upstream) passes its value
//   through unconverted; NestedArray output infers its wire type.

import { RPC_SCHEMA_MAP, THRIFT_ENUMS, THRIFT_SCHEMA } from "./thrift-schema.mjs";

/** @typedef {import("./types.mjs").NestedArray} NestedArray */
/** @typedef {import("./types.mjs").ThriftStruct} ThriftStruct */
/** @typedef {import("./types.mjs").RpcResult} RpcResult */

/**
 * One generated schema field. Exactly one of type/struct/list/set/map
 * is normally present; a field with none of them (a few upstream) is
 * passed through unconverted.
 * @typedef {object} ThriftFieldSchema
 * @property {number} fid
 * @property {string} name
 * @property {number} [type] primitive ttype (2 bool, 3 byte, 4 double,
 *   6 i16, 8 i32, 10 i64, 11 string/binary)
 * @property {string} [struct] struct or enum reference by name
 * @property {number | string} [list] element ttype or struct/enum name
 * @property {number | string} [set] element ttype or struct/enum name
 * @property {number | string} [map] value ttype or struct/enum name
 * @property {number} [key] map key ttype
 * @property {boolean} [binary] type-11 (or list-of-11) is binary
 */

/**
 * @typedef {object} RpcSchemaEntry
 * @property {string} args args struct name in THRIFT_SCHEMA
 * @property {string} result result struct name in THRIFT_SCHEMA
 */

const T = {
	BOOL: 2, BYTE: 3, DOUBLE: 4, I16: 6, I32: 8, I64: 10,
	STRING: 11, STRUCT: 12, MAP: 13, SET: 14, LIST: 15,
};

const MAX_DEPTH = 100;

/** @param {any} value @returns {boolean} */
function isPlainObject(value) {
	return value !== null && typeof value === "object"
		&& !Array.isArray(value) && !Buffer.isBuffer(value)
		&& !(value instanceof Uint8Array);
}

/** @param {any} value @returns {string} */
function describe(value) {
	if (value === null) return "null";
	if (Array.isArray(value)) return "an array";
	if (Buffer.isBuffer(value) || value instanceof Uint8Array) return "a Buffer";
	return typeof value;
}

/** @param {string} where @param {string} expected @param {any} value
 * @returns {never} */
function fail(where, expected, value) {
	throw new TypeError(
		`typed thrift: ${where} must be ${expected}, got ${describe(value)}`,
	);
}

/** Schema fields for a struct name, or undefined when the generated
 * schema has no such struct (missing reference / unknown RPC).
 * @param {string} structName @returns {ThriftFieldSchema[] | undefined} */
export function schemaFields(structName) {
	const fields = THRIFT_SCHEMA[structName];
	return Array.isArray(fields) ? fields : undefined;
}

/** @param {string} structName @returns {ThriftFieldSchema[]} */
function requireFields(structName) {
	const fields = schemaFields(structName);
	if (!fields) {
		throw new TypeError(`typed thrift: unknown struct ${JSON.stringify(structName)}`);
	}
	return fields;
}

/** @param {string} name @returns {Record<string, string> | undefined} */
function enumValues(name) {
	const values = THRIFT_ENUMS[name];
	return values && typeof values === "object" && !Array.isArray(values)
		? values
		: undefined;
}

/** @type {Map<string, Map<string, number>>} */
const enumReverseCache = new Map();

/** @param {string} name @returns {Map<string, number>} */
function enumReverse(name) {
	let reverse = enumReverseCache.get(name);
	if (!reverse) {
		reverse = new Map();
		for (const [value, label] of Object.entries(enumValues(name) ?? {})) {
			if (!reverse.has(label)) reverse.set(label, Number(value));
		}
		enumReverseCache.set(name, reverse);
	}
	return reverse;
}

/**
 * The args/result schema for one RPC, keyed by mock service + method
 * ("talk.getProfile", "square.fetchMyEvents"). Undefined when the RPC
 * has no schema (unknown method, unmapped path): the handler then
 * runs in fid form even in typed mode.
 * @param {string} service @param {string} method
 * @returns {RpcSchemaEntry | undefined}
 */
export function rpcSchemaFor(service, method) {
	const entry = RPC_SCHEMA_MAP[`${service}.${method}`];
	if (!entry || !schemaFields(entry.args) || !schemaFields(entry.result)) {
		return undefined;
	}
	return entry;
}

/**
 * Whether a handler return value / delegate result is already an
 * RpcResult (fields/exception/exceptionFields/appException), as
 * opposed to a name-keyed result struct. `aborted` (client gone
 * during a held check) also passes through untouched.
 * @param {any} value @returns {boolean}
 */
export function isRpcResultShape(value) {
	return isPlainObject(value) && (
		"fields" in value
		|| "exception" in value
		|| "exceptionFields" in value
		|| "appException" in value
		|| value.aborted === true
	);
}

// ---------- scalar checks ----------

/** @param {any} value @param {string} where @param {number} min
 * @param {number} max @param {string} label @returns {number} */
function checkInt(value, where, min, max, label) {
	const n = typeof value === "bigint" ? Number(value) : value;
	if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) {
		fail(where, `a ${label} integer in ${min}..${max}`, value);
	}
	return n;
}

/** @param {number} type @param {any} value @param {string} where
 * @param {boolean} binary @param {boolean} wireString binary given as a
 *   wire-decoded string becomes its UTF-8 bytes (fid/NestedArray side)
 * @returns {any} */
function convertPrimitive(type, value, where, binary, wireString) {
	switch (type) {
		case T.BOOL:
			if (typeof value !== "boolean") fail(where, "a boolean", value);
			return value;
		case T.BYTE:
			return checkInt(value, where, -128, 127, "byte");
		case T.I16:
			return checkInt(value, where, -32768, 32767, "i16");
		case T.I32:
			return checkInt(value, where, -2147483648, 2147483647, "i32");
		case T.I64:
			if (typeof value === "bigint") return value;
			if (typeof value === "number" && Number.isInteger(value)) return value;
			return fail(where, "an i64 (integer number or bigint)", value);
		case T.DOUBLE:
			if (typeof value === "number") return value;
			if (typeof value === "bigint") return Number(value);
			return fail(where, "a number", value);
		case T.STRING:
			if (binary) {
				if (Buffer.isBuffer(value)) {
					// The wire side copies, so mutating the name-keyed
					// Buffer cannot rewrite ctx.rawArgs.
					return wireString ? Buffer.from(value) : value;
				}
				if (value instanceof Uint8Array) {
					return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
				}
				if (wireString && typeof value === "string") {
					return Buffer.from(value, "utf8");
				}
				return fail(where, "a Buffer (binary field)", value);
			}
			if (typeof value === "string" || Buffer.isBuffer(value)) return value;
			if (value instanceof Uint8Array) {
				return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
			}
			return fail(where, "a string", value);
		default:
			// A ttype outside the schema vocabulary: pass through
			// rather than guessing (generated data, not user input).
			return value;
	}
}

/** Enum value -> name; unknown values stay numeric.
 * @param {string} enumName @param {any} value @param {string} where
 * @returns {string | number} */
function enumToName(enumName, value, where) {
	const n = checkInt(value, where, -2147483648, 2147483647, "enum");
	return enumValues(enumName)?.[String(n)] ?? n;
}

/** Enum name (or numeric value) -> numeric value.
 * @param {string} enumName @param {any} value @param {string} where
 * @returns {number} */
function enumToValue(enumName, value, where) {
	if (typeof value === "string") {
		const n = enumReverse(enumName).get(value);
		if (n === undefined) {
			throw new TypeError(
				`typed thrift: ${where} is not a ${enumName} value: ${JSON.stringify(value)}`,
			);
		}
		return n;
	}
	return checkInt(value, where, -2147483648, 2147483647, "enum");
}

/** Validate a map key string against the key ttype. Keys stay strings
 * (JS object keys); only their form is checked.
 * @param {number} keyType @param {string} key @param {string} where */
function checkMapKey(keyType, key, where) {
	switch (keyType) {
		case T.STRING:
			return;
		case T.BOOL:
			if (key !== "true" && key !== "false") {
				fail(where, `a boolean map key ("true"/"false")`, key);
			}
			return;
		case T.BYTE:
		case T.I16:
		case T.I32: {
			if (!/^-?\d+$/.test(key)) fail(where, "an integer map key", key);
			const ranges = { [T.BYTE]: [-128, 127], [T.I16]: [-32768, 32767], [T.I32]: [-2147483648, 2147483647] };
			const [min, max] = ranges[keyType];
			if (Number(key) < min || Number(key) > max) {
				fail(where, `a map key in ${min}..${max}`, key);
			}
			return;
		}
		case T.I64:
			if (!/^-?\d+$/.test(key)
				|| BigInt(key) < -(2n ** 63n) || BigInt(key) > 2n ** 63n - 1n) {
				fail(where, "an i64 map key", key);
			}
			return;
		case T.DOUBLE:
			if (key.trim() === "" || !Number.isFinite(Number(key))) {
				fail(where, "a numeric map key", key);
			}
			return;
		default:
			return;
	}
}

// ---------- value descriptors ----------

/**
 * Normalized field/element/value kind.
 * @typedef {{ kind: "primitive", type: number, binary?: boolean }
 *   | { kind: "ref", ref: string }
 *   | { kind: "list" | "set", elem: ValueDesc }
 *   | { kind: "map", keyType: number, value: ValueDesc }
 *   | { kind: "unknown" }} ValueDesc
 */

/** @param {number | string} elem @param {boolean} [binary]
 * @returns {ValueDesc} */
function elemDesc(elem, binary) {
	return typeof elem === "number"
		? { kind: "primitive", type: elem, binary }
		: { kind: "ref", ref: elem };
}

/** @param {ThriftFieldSchema} field @returns {ValueDesc} */
function fieldDesc(field) {
	if (field.type !== undefined) {
		return { kind: "primitive", type: field.type, binary: field.binary };
	}
	if (field.struct !== undefined) return { kind: "ref", ref: field.struct };
	if (field.list !== undefined) return { kind: "list", elem: elemDesc(field.list, field.binary) };
	if (field.set !== undefined) return { kind: "set", elem: elemDesc(field.set, field.binary) };
	if (field.map !== undefined) {
		return { kind: "map", keyType: field.key ?? T.STRING, value: elemDesc(field.map) };
	}
	return { kind: "unknown" };
}

/** Wire ttype for a descriptor, inferring from the value when the
 * reference is missing from the schema.
 * @param {ValueDesc} desc @param {any} value @param {string} where
 * @returns {number} */
function descTtype(desc, value, where) {
	switch (desc.kind) {
		case "primitive": return desc.type;
		case "ref":
			if (enumValues(desc.ref)) return T.I32;
			if (schemaFields(desc.ref)) return T.STRUCT;
			return value === undefined ? T.STRING : inferNested(value, where)[0];
		case "list": return T.LIST;
		case "set": return T.SET;
		case "map": return T.MAP;
		default: return value === undefined ? T.STRING : inferNested(value, where)[0];
	}
}

/**
 * Infer a NestedArray [type, value] pair for a value with no schema
 * (unknown fid, missing reference): boolean/bigint/string/Buffer/
 * number by JS type, array as list, numeric-keyed object as struct,
 * other object as map. A numeric-keyed map is indistinguishable from
 * a struct here and is inferred as a struct (same rule as
 * handlers.mjs plainToTreeFields).
 * @param {any} value @param {string} where
 * @returns {[number, any]}
 */
function inferNested(value, where) {
	if (typeof value === "boolean") return [T.BOOL, value];
	if (typeof value === "bigint") return [T.I64, value];
	if (typeof value === "string" || Buffer.isBuffer(value)) return [T.STRING, value];
	if (value instanceof Uint8Array) {
		return [T.STRING, Buffer.from(value.buffer, value.byteOffset, value.byteLength)];
	}
	if (typeof value === "number") {
		return [Number.isInteger(value) ? T.I32 : T.DOUBLE, value];
	}
	if (Array.isArray(value)) {
		const items = value.map((item, i) => {
			if (item === undefined || item === null) {
				fail(`${where}[${i}]`, "a list element", item);
			}
			return inferNested(item, `${where}[${i}]`);
		});
		return [T.LIST, [items[0]?.[0] ?? T.STRING, items.map(([, v]) => v)]];
	}
	if (isPlainObject(value)) {
		const entries = Object.entries(value)
			.filter(([, v]) => v !== undefined && v !== null);
		if (entries.every(([k]) => /^-?\d+$/.test(k))) {
			const fields = entries
				.map(([k, v]) => {
					const [type, nested] = inferNested(v, `${where}.${k}`);
					return [type, Number(k), nested];
				})
				.sort((a, b) => a[1] - b[1]);
			return [T.STRUCT, fields];
		}
		const converted = entries.map(([k, v]) => [k, inferNested(v, `${where}[${JSON.stringify(k)}]`)]);
		const obj = {};
		for (const [k, [, v]] of converted) obj[k] = v;
		return [T.MAP, [T.STRING, converted[0]?.[1][0] ?? T.STRING, obj]];
	}
	return fail(where, "a thrift value", value);
}

/**
 * NestedArray value -> fid-keyed plain value (the ctx.rawArgs shape),
 * for unknown fids and missing references.
 * @param {number} type @param {any} value @param {string} where
 * @returns {any}
 */
function nestedValueToPlain(type, value, where) {
	switch (type) {
		case T.STRUCT: {
			if (!Array.isArray(value)) fail(where, "a struct NestedArray", value);
			const out = {};
			for (const tuple of value) {
				if (!Array.isArray(tuple) || tuple.length < 3) {
					fail(where, "NestedArray [type, fid, value] entries", tuple);
				}
				out[tuple[1]] = nestedValueToPlain(tuple[0], tuple[2], `${where}.${tuple[1]}`);
			}
			return out;
		}
		case T.LIST:
		case T.SET: {
			const [elemType, items] = Array.isArray(value) ? value : [];
			if (!Array.isArray(items)) fail(where, "a list [elemType, items] tuple", value);
			return items.map((item, i) =>
				nestedValueToPlain(elemType, item, `${where}[${i}]`));
		}
		case T.MAP: {
			const [keyType, valueType, obj] = Array.isArray(value) ? value : [];
			if (!isPlainObject(obj)) fail(where, "a map [keyType, valueType, object] tuple", value);
			const out = {};
			for (const [k, v] of Object.entries(obj)) {
				out[k] = nestedValueToPlain(valueType, v, `${where}[${JSON.stringify(k)}]`);
			}
			return out;
		}
		default:
			return value;
	}
}

// ---------- recursive conversion ----------

/** @typedef {"fidToNamed" | "namedToFid" | "namedToNested" | "nestedToNamed"} ConvertMode */

/**
 * Convert one value by descriptor. Modes:
 * fidToNamed: fid plain -> name-keyed; namedToFid: name-keyed -> fid
 * plain; namedToNested: name-keyed -> NestedArray value;
 * nestedToNamed: NestedArray value -> name-keyed.
 * @param {ValueDesc} desc @param {any} value @param {string} where
 * @param {ConvertMode} mode @param {number} [tupleType] wire type from
 *   the NestedArray tuple (nestedToNamed, missing references)
 * @param {number} [depth]
 * @returns {any}
 */
function convertValue(desc, value, where, mode, tupleType, depth = 0) {
	if (depth > MAX_DEPTH) {
		throw new TypeError(`typed thrift: ${where} is nested too deep (cyclic value?)`);
	}
	const toNamed = mode === "fidToNamed" || mode === "nestedToNamed";
	switch (desc.kind) {
		case "primitive":
			return convertPrimitive(desc.type, value, where, desc.binary ?? false, toNamed);
		case "ref": {
			if (enumValues(desc.ref)) {
				return toNamed
					? enumToName(desc.ref, value, where)
					: enumToValue(desc.ref, value, where);
			}
			if (schemaFields(desc.ref)) {
				switch (mode) {
					case "fidToNamed": return fidToNamed(desc.ref, value, where, depth + 1);
					case "namedToFid": return namedToFid(desc.ref, value, where, depth + 1);
					case "namedToNested": return namedToNested(desc.ref, value, where, depth + 1);
					case "nestedToNamed": return nestedToNamed(desc.ref, value, where, depth + 1);
				}
			}
			// Missing reference: pass through (inferring the wire
			// type only when a NestedArray is being built).
			if (mode === "namedToNested") return inferNested(value, where)[1];
			if (mode === "nestedToNamed") {
				return nestedValueToPlain(tupleType ?? T.STRING, value, where);
			}
			return value;
		}
		case "list":
		case "set": {
			let items = value;
			let elemTupleType;
			if (mode === "nestedToNamed") {
				elemTupleType = Array.isArray(value) ? value[0] : undefined;
				items = Array.isArray(value) ? value[1] : undefined;
				if (!Array.isArray(items)) {
					fail(where, "a list [elemType, items] tuple", value);
				}
			} else if (!Array.isArray(value)) {
				fail(where, "an array", value);
			}
			const converted = items.map((item, i) => {
				if (item === undefined || item === null) {
					fail(`${where}[${i}]`, "a list element", item);
				}
				return convertValue(desc.elem, item, `${where}[${i}]`, mode, elemTupleType, depth + 1);
			});
			if (mode === "namedToNested") {
				const elemType = items.length
					? descTtype(desc.elem, items[0], where)
					: descTtype(desc.elem, undefined, where);
				return [elemType, converted];
			}
			return converted;
		}
		case "map": {
			let obj = value;
			let valueTupleType;
			if (mode === "nestedToNamed") {
				valueTupleType = Array.isArray(value) ? value[1] : undefined;
				obj = Array.isArray(value) ? value[2] : undefined;
				if (!isPlainObject(obj)) {
					fail(where, "a map [keyType, valueType, object] tuple", value);
				}
			} else if (!isPlainObject(value)) {
				fail(where, "a map object", value);
			}
			const out = {};
			for (const [k, v] of Object.entries(obj)) {
				if (v === undefined) continue;
				checkMapKey(desc.keyType, k, where);
				out[k] = convertValue(
					desc.value, v, `${where}[${JSON.stringify(k)}]`, mode, valueTupleType, depth + 1,
				);
			}
			if (mode === "namedToNested") {
				const first = Object.values(obj).find((v) => v !== undefined);
				const valueType = descTtype(desc.value, first, where);
				return [desc.keyType, valueType, out];
			}
			return out;
		}
		default: // unknown field kind: same passthrough as a missing ref
			if (mode === "namedToNested") return inferNested(value, where)[1];
			if (mode === "nestedToNamed") {
				return nestedValueToPlain(tupleType ?? T.STRING, value, where);
			}
			return value;
	}
}

/**
 * fid-keyed plain struct -> name-keyed struct. Unknown fids keep
 * their numeric key and value; undefined entries are dropped.
 * @param {string} structName @param {ThriftStruct} fidStruct
 * @param {string} [where] @param {number} [depth]
 * @returns {Record<string, any>}
 */
export function fidToNamed(structName, fidStruct, where = structName, depth = 0) {
	const fields = requireFields(structName);
	if (!isPlainObject(fidStruct)) fail(where, `a ${structName} struct object`, fidStruct);
	const byFid = new Map();
	for (const field of fields) {
		if (!byFid.has(field.fid)) byFid.set(field.fid, field);
	}
	const out = {};
	for (const [key, value] of Object.entries(fidStruct)) {
		if (value === undefined) continue;
		if (!/^-?\d+$/.test(key)) {
			throw new TypeError(
				`typed thrift: ${where} key ${JSON.stringify(key)} is not a field id`,
			);
		}
		const field = byFid.get(Number(key));
		if (!field) {
			out[key] = value; // unknown fid: numeric key, value as-is
			continue;
		}
		out[field.name] = convertValue(
			fieldDesc(field), value, `${where}.${field.name}`, "fidToNamed", undefined, depth,
		);
	}
	return out;
}

/** Shared name-keyed struct walk for namedToFid / namedToNested.
 * @param {string} structName @param {Record<string, any>} named
 * @param {string} where @param {"namedToFid" | "namedToNested"} mode
 * @param {number} depth
 * @returns {any} fid plain object or NestedArray */
function namedStruct(structName, named, where, mode, depth) {
	const fields = requireFields(structName);
	if (!isPlainObject(named)) fail(where, `a ${structName} struct object`, named);
	const byName = new Map(fields.map((field) => [field.name, field]));
	const seenFids = new Set();
	const out = mode === "namedToNested" ? [] : {};
	for (const [key, value] of Object.entries(named)) {
		if (value === undefined || value === null) continue;
		let fid;
		let converted;
		let type;
		if (/^-?\d+$/.test(key)) {
			// Unknown-fid numeric key from fidToNamed: pass through.
			fid = Number(key);
			if (mode === "namedToNested") {
				[type, converted] = inferNested(value, `${where}.${key}`);
			} else {
				converted = value;
			}
		} else {
			const field = byName.get(key);
			if (!field) {
				const known = fields.map((f) => f.name);
				throw new TypeError(
					`typed thrift: ${where} has no field ${JSON.stringify(key)} `
					+ `(${structName} fields: ${known.slice(0, 12).join(", ") || "none"}`
					+ `${known.length > 12 ? `, ... (${known.length} total)` : ""})`,
				);
			}
			fid = field.fid;
			const desc = fieldDesc(field);
			converted = convertValue(desc, value, `${where}.${key}`, mode, undefined, depth);
			if (mode === "namedToNested") type = descTtype(desc, value, `${where}.${key}`);
		}
		if (seenFids.has(fid)) {
			throw new TypeError(
				`typed thrift: ${where} sets field id ${fid} twice (name and numeric key?)`,
			);
		}
		seenFids.add(fid);
		if (mode === "namedToNested") out.push([type, fid, converted]);
		else out[fid] = converted;
	}
	if (mode === "namedToNested") out.sort((a, b) => a[1] - b[1]);
	return out;
}

/**
 * Name-keyed struct -> fid-keyed plain struct. Unknown name keys and
 * type mismatches throw; numeric keys pass through; undefined/null
 * fields are omitted.
 * @param {string} structName @param {Record<string, any>} named
 * @param {string} [where] @param {number} [depth]
 * @returns {ThriftStruct}
 */
export function namedToFid(structName, named, where = structName, depth = 0) {
	return namedStruct(structName, named, where, "namedToFid", depth);
}

/**
 * Name-keyed struct -> NestedArray (RpcResult.fields form).
 * @param {string} structName @param {Record<string, any>} named
 * @param {string} [where] @param {number} [depth]
 * @returns {NestedArray}
 */
export function namedToNested(structName, named, where = structName, depth = 0) {
	return namedStruct(structName, named, where, "namedToNested", depth);
}

/**
 * NestedArray -> name-keyed struct. Unknown fids keep their numeric
 * key with the value in fid-plain form; the tuple wire type is not
 * checked against the schema beyond the value's JS shape (the builtin
 * mock and upstream may tag e.g. an i64 field i32).
 * @param {string} structName @param {NestedArray} nested
 * @param {string} [where] @param {number} [depth]
 * @returns {Record<string, any>}
 */
export function nestedToNamed(structName, nested, where = structName, depth = 0) {
	const fields = requireFields(structName);
	if (!Array.isArray(nested)) fail(where, "a NestedArray", nested);
	const byFid = new Map();
	for (const field of fields) {
		if (!byFid.has(field.fid)) byFid.set(field.fid, field);
	}
	const out = {};
	for (const tuple of nested) {
		if (!Array.isArray(tuple) || tuple.length < 3
			|| !Number.isInteger(tuple[0]) || !Number.isInteger(tuple[1])) {
			fail(where, "NestedArray [type, fid, value] entries", tuple);
		}
		const [type, fid, value] = tuple;
		if (value === undefined || value === null) continue;
		// The builtin mock emits list/map fields with undefined
		// items/object, which the wire writer skips; skip them here
		// too instead of failing the naming conversion.
		if ((type === T.LIST || type === T.SET) && Array.isArray(value)
			&& value[1] === undefined) continue;
		if (type === T.MAP && Array.isArray(value) && value[2] === undefined) continue;
		const field = byFid.get(fid);
		if (!field) {
			out[fid] = nestedValueToPlain(type, value, `${where}.${fid}`);
			continue;
		}
		out[field.name] = convertValue(
			fieldDesc(field), value, `${where}.${field.name}`, "nestedToNamed", type, depth,
		);
	}
	return out;
}

// ---------- RpcResult <-> name-keyed result ----------

/** Whether a result-struct field is a declared exception: named "e",
 * named like an exception, or referencing an *Exception struct.
 * (fid 1 alone is not enough: some results carry a plain fid-1 field
 * and no success.)
 * @param {ThriftFieldSchema} field @returns {boolean} */
function isExceptionField(field) {
	return field.name === "e"
		|| /exception/i.test(field.name)
		|| (field.struct !== undefined && /Exception$/.test(field.struct));
}

/** The result struct's first declared-exception field, if any.
 * @param {string} resultStruct @returns {ThriftFieldSchema | undefined} */
function exceptionFieldOf(resultStruct) {
	return (schemaFields(resultStruct) ?? [])
		.filter(isExceptionField)
		.sort((a, b) => a.fid - b.fid)[0];
}

/** Code/reason field names inside an exception struct: fid 1 is the
 * code, the reason is the fid-2/3 string field (Square puts it at 3).
 * @param {ThriftFieldSchema[]} fields
 * @returns {{ code?: ThriftFieldSchema, reason?: ThriftFieldSchema }} */
function exceptionCodeReasonFields(fields) {
	return {
		code: fields.find((f) => f.fid === 1),
		reason: fields.find((f) => f.name === "reason" || f.name === "message")
			?? fields.find((f) => (f.fid === 2 || f.fid === 3) && f.type === T.STRING),
	};
}

/**
 * RpcResult (builtin mock / upstream / downstream handler) ->
 * name-keyed result struct. A declared exception becomes
 * `{ e: { ... } }` under the schema's exception field name ("e" for
 * most RPCs); appException passes through as `{ appException }`.
 * @param {string} resultStruct @param {RpcResult} result
 * @returns {Record<string, any>}
 */
export function rpcResultToNamed(resultStruct, result) {
	if (!isPlainObject(result)) fail(resultStruct, "an RpcResult", result);
	if (result.aborted === true) return { aborted: true };
	if (result.appException) return { appException: [...result.appException] };
	if (result.exception || result.exceptionFields) {
		const field = exceptionFieldOf(resultStruct);
		const key = field?.name ?? "e";
		let exceptionNamed;
		if (result.exceptionFields) {
			exceptionNamed = field?.struct && schemaFields(field.struct)
				? nestedToNamed(field.struct, result.exceptionFields, `${resultStruct}.${key}`)
				: nestedValueToPlain(T.STRUCT, result.exceptionFields, `${resultStruct}.${key}`);
		} else {
			const [code, reason] = result.exception;
			const structFields = field?.struct ? schemaFields(field.struct) : undefined;
			if (structFields) {
				const { code: codeField, reason: reasonField } =
					exceptionCodeReasonFields(structFields);
				exceptionNamed = {};
				if (codeField) {
					exceptionNamed[codeField.name] = codeField.struct && enumValues(codeField.struct)
						? enumToName(codeField.struct, code, `${resultStruct}.${key}.${codeField.name}`)
						: code;
				}
				if (reasonField) exceptionNamed[reasonField.name] = reason;
			} else {
				exceptionNamed = { code, reason };
			}
		}
		return { [key]: exceptionNamed };
	}
	if (result.fields) return nestedToNamed(resultStruct, result.fields);
	return {};
}

/**
 * Name-keyed result struct -> RpcResult. An RpcResult passes through
 * unchanged. A lone exception field (`{ e: { code, reason } }`)
 * becomes the exception form (exception tuple + exceptionFields), so
 * the request log and service wire shape keep working; anything else
 * becomes success fields. `{ e: { code, reason } }` also works when
 * the result schema declares no exception field.
 * @param {string} resultStruct @param {any} named
 * @returns {RpcResult}
 */
export function namedResultToRpcResult(resultStruct, named) {
	if (isRpcResultShape(named)) return named;
	if (!isPlainObject(named)) {
		throw new TypeError(
			`typed thrift: handler result for ${resultStruct} must be a `
			+ `name-keyed result object or an RpcResult, got ${describe(named)}`,
		);
	}
	const entries = Object.entries(named)
		.filter(([, v]) => v !== undefined && v !== null);
	if (entries.length === 1) {
		const [key, exceptionValue] = entries[0];
		const field = (schemaFields(resultStruct) ?? []).find((f) => f.name === key);
		if ((field && isExceptionField(field)) || (key === "e" && !field)) {
			if (!isPlainObject(exceptionValue)) {
				fail(`${resultStruct}.${key}`, "an exception struct object", exceptionValue);
			}
			if (field?.struct && schemaFields(field.struct)) {
				const exceptionFields = namedToNested(
					field.struct, exceptionValue, `${resultStruct}.${key}`,
				);
				const { code: codeField, reason: reasonField } =
					exceptionCodeReasonFields(schemaFields(field.struct));
				const rawCode = (codeField && exceptionValue[codeField.name])
					?? exceptionValue[1] ?? exceptionValue.code ?? exceptionValue.errorCode ?? 0;
				const code = typeof rawCode === "string"
					&& codeField?.struct && enumValues(codeField.struct)
					? enumToValue(codeField.struct, rawCode, `${resultStruct}.${key}`)
					: checkInt(rawCode, `${resultStruct}.${key}`, -2147483648, 2147483647, "exception code");
				const reason = String(
					(reasonField && exceptionValue[reasonField.name])
					?? exceptionValue[2] ?? exceptionValue[3]
					?? exceptionValue.reason ?? exceptionValue.message ?? "",
				);
				return { exception: [code, reason], exceptionFields };
			}
			// No exception struct in the schema: the generic
			// { e: { code, reason } } form.
			const code = checkInt(
				exceptionValue.code ?? exceptionValue.errorCode ?? exceptionValue[1] ?? 0,
				`${resultStruct}.e`, -2147483648, 2147483647, "exception code",
			);
			const reason = String(
				exceptionValue.reason ?? exceptionValue.message
				?? exceptionValue[2] ?? exceptionValue[3] ?? "",
			);
			return { exception: [code, reason] };
		}
	}
	return { fields: namedToNested(resultStruct, named) };
}
