// Typed (field-name-keyed) handler form: converter unit tests over
// the generated schema (src/thrift-schema.mjs) plus dispatch
// integration (ctx.args/arg1/rawArgs/typed, name-keyed returns,
// ctx.mock/legy/next加工, *Raw delegates, {args}/{rawArgs}
// replacement, fid fallback). typed is default-on; the fid form is
// pinned by test/handlers.test.mjs (typed: false there).
//
// The exhaustive round-trip test runs over whatever schema is
// present: the full generated schema after integration (every
// struct), a representative excerpt before it. It does not skip.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLegyMock } from "../src/server.mjs";
import { loadConfigFile, resolveSettings } from "../src/config-loader.mjs";
import { readMessage, writeMessage } from "../src/thrift.mjs";
import { FRIENDS, SQUARE_CHAT_MID } from "../src/seed.mjs";
import {
	fidToNamed,
	isRpcResultShape,
	namedResultToRpcResult,
	namedToFid,
	namedToNested,
	nestedToNamed,
	rpcResultToNamed,
	rpcSchemaFor,
} from "../src/typed.mjs";
import { RPC_SCHEMA_MAP, THRIFT_ENUMS, THRIFT_SCHEMA } from "../src/thrift-schema.mjs";

async function start(t, options) {
	const mock = await createLegyMock(options).listen(0);
	t.after(() => mock.close());
	return mock;
}

const upstreamOf = (mock, extra = {}) => ({
	protocol: "http",
	host: "127.0.0.1",
	port: mock.port,
	...extra,
});

/** Raw thrift RPC; returns { status, data } (data undefined non-200). */
async function rpc(mock, path, name, args = [], { token, headers = {} } = {}) {
	const res = await fetch(mock.baseUrl + path, {
		method: "POST",
		headers: {
			"content-type": "application/x-thrift",
			...(token ? { "x-line-access": token } : {}),
			...headers,
		},
		body: writeMessage(args, name, 4),
	});
	const body = Buffer.from(await res.arrayBuffer());
	return {
		status: res.status,
		data: res.status === 200 && body.length ? readMessage(body).data : undefined,
	};
}

/** Legacy token via the builtin QR login (no handler involved). */
async function loginToken(mock) {
	const { status, data } = await rpc(
		mock, "/acct/lgn/sq/v1", "qrCodeLoginV2", [[12, 1, []]],
	);
	assert.equal(status, 200);
	return data[0][2];
}

// ---------- converter: representative RPCs ----------

test("converter: getProfile enum arg, unknown enum value, unknown fid", () => {
	assert.deepEqual(fidToNamed("getProfile_args", { 1: 7 }), { syncReason: "INTERNAL" });
	assert.deepEqual(namedToFid("getProfile_args", { syncReason: "INTERNAL" }), { 1: 7 });
	// Unknown enum values stay numeric both ways.
	assert.deepEqual(fidToNamed("getProfile_args", { 1: 999 }), { syncReason: 999 });
	assert.deepEqual(namedToFid("getProfile_args", { syncReason: 999 }), { 1: 999 });
	// Unknown fids keep their numeric key and value, and pass back.
	const named = fidToNamed("getProfile_args", { 1: 7, 99: { 1: "x" } });
	assert.deepEqual(named, { syncReason: "INTERNAL", 99: { 1: "x" } });
	assert.deepEqual(namedToFid("getProfile_args", named), { 1: 7, 99: { 1: "x" } });
	assert.deepEqual(
		namedToNested("getProfile_args", named),
		[[8, 1, 7], [12, 99, [[11, 1, "x"]]]],
	);
	assert.deepEqual(nestedToNamed("getProfile_args", [[8, 1, 7], [12, 99, [[11, 1, "x"]]]]), named);
});

test("converter: sendMessage nested struct, list, map, binary, i64", () => {
	const fid = {
		1: 3,
		2: {
			1: FRIENDS[0].mid,
			2: FRIENDS[1].mid,
			3: 0, // toType USER
			5: 9007199254740993n, // createdTime i64 beyond safe integer
			10: "hello",
			14: true,
			15: 0, // contentType NONE
			18: { key: "value" },
			20: [Buffer.from([0, 255, 1]), Buffer.from("abc", "utf8")],
			27: [{ 1: FRIENDS[0].mid, 2: 123, 3: { 1: 3 } }],
		},
	};
	const named = fidToNamed("sendMessage_args", fid);
	assert.equal(named.seq, 3);
	assert.equal(named.message.toType, "USER");
	assert.equal(named.message.contentType, "NONE");
	assert.equal(named.message.createdTime, 9007199254740993n);
	assert.deepEqual(named.message.contentMetadata, { key: "value" });
	assert.deepEqual(named.message.chunks, [Buffer.from([0, 255, 1]), Buffer.from("abc")]);
	assert.equal(named.message.reactions[0].reactionType.predefinedReactionType, "LOVE");
	// Full round trips: name -> fid plain and name -> NestedArray -> name.
	assert.deepEqual(namedToFid("sendMessage_args", named), fid);
	assert.deepEqual(
		nestedToNamed("sendMessage_args", namedToNested("sendMessage_args", named)),
		named,
	);
	// A binary chunk that decoded as a UTF-8 string becomes its bytes.
	const fromString = fidToNamed("sendMessage_args", { 2: { 20: ["abc"] } });
	assert.deepEqual(fromString.message.chunks, [Buffer.from("abc")]);
});

test("converter: fetchMyEvents Square-prefixed schema, result list of structs", () => {
	assert.deepEqual(
		fidToNamed("SquareService_fetchMyEvents_args", { 1: { 1: 42, 2: "tok", 3: 5 } }),
		{ request: { subscriptionId: 42, syncToken: "tok", limit: 5 } },
	);
	const nested = [[12, 0, [
		[12, 1, [[10, 1, 42], [10, 2, 60000]]],
		[15, 2, [12, [
			[[10, 2, 1000], [8, 3, 15], [11, 5, "tok-1"]],
			[[10, 2, 2000], [8, 3, 999], [11, 5, "tok-2"]],
		]]],
		[11, 3, "tok-2"],
	]]];
	const named = nestedToNamed("SquareService_fetchMyEvents_result", nested);
	assert.equal(named.success.subscription.subscriptionId, 42);
	assert.equal(named.success.events[0].type, "NOTIFIED_CREATE_SQUARE_MEMBER");
	assert.equal(named.success.events[1].type, 999); // unknown enum value
	assert.equal(named.success.syncToken, "tok-2");
	assert.deepEqual(
		nestedToNamed(
			"SquareService_fetchMyEvents_result",
			namedToNested("SquareService_fetchMyEvents_result", named),
		),
		named,
	);
});

test("converter: list-of-enum elements are named (Square.emblems)", () => {
	assert.deepEqual(fidToNamed("Square", { 13: [1, 99] }), { emblems: ["SUPER", 99] });
	assert.deepEqual(namedToFid("Square", { emblems: ["OFFICIAL", 99] }), { 13: [2, 99] });
});

test("converter: unknown name, unknown enum name, type mismatches throw", () => {
	assert.throws(() => namedToFid("getProfile_args", { syncReson: "INTERNAL" }), /has no field "syncReson"/);
	assert.throws(() => namedToFid("getProfile_args", { syncReason: "NOPE" }), /not a Pb1_V7 value/);
	assert.throws(
		() => namedToNested("getProfile_result", { success: { displayName: 123 } }),
		/displayName must be a string/,
	);
	assert.throws(
		() => fidToNamed("getProfile_args", { 1: "INTERNAL" }),
		/syncReason must be a enum integer/,
	);
	assert.throws(
		() => namedToFid("sendMessage_args", { message: { chunks: ["abc"] } }),
		/chunks\[0\] must be a Buffer/,
	);
	assert.throws(
		() => namedToFid("sendMessage_args", { message: { createdTime: 1.5 } }),
		/createdTime must be an i64/,
	);
	assert.throws(
		() => namedToFid("getProfile_result", { success: { allowSearchByUserid: "yes" } }),
		/allowSearchByUserid must be a boolean/,
	);
	assert.throws(
		() => namedToFid("getProfile_result", {
			success: { statusMessageContentMetadata: { k: 7 } },
		}),
		/statusMessageContentMetadata\["k"\] must be a string/,
	);
	// Name and numeric key for the same fid is a bug, not last-wins.
	assert.throws(
		() => namedToFid("getProfile_args", { syncReason: "INTERNAL", 1: 7 }),
		/sets field id 1 twice/,
	);
	// undefined/null fields are omitted, not errors.
	assert.deepEqual(namedToFid("getProfile_args", { syncReason: undefined }), {});
	assert.deepEqual(namedToFid("getProfile_args", { syncReason: null }), {});
});

test("converter: exception {e}, appException, RpcResult discrimination", () => {
	// Builtin exception tuple -> { e } with the code named when known.
	assert.deepEqual(
		rpcResultToNamed("getProfile_result", { exception: [1, "auth failed"] }),
		{ e: { code: "AUTHENTICATION_FAILED", reason: "auth failed" } },
	);
	assert.deepEqual(
		rpcResultToNamed("getProfile_result", { exception: [404, "gone"] }),
		{ e: { code: 404, reason: "gone" } },
	);
	// Square exceptionFields (reason at fid 3) -> named e.
	assert.deepEqual(
		rpcResultToNamed("SquareService_sendMessage_result", {
			exception: [403, "no"],
			exceptionFields: [[8, 1, 403], [11, 3, "no"]],
		}),
		{ e: { errorCode: "FORBIDDEN", reason: "no" } },
	);
	// appException passes through untouched.
	assert.deepEqual(
		rpcResultToNamed("getProfile_result", { appException: ["boom", 7] }),
		{ appException: ["boom", 7] },
	);
	assert.deepEqual(
		namedResultToRpcResult("getProfile_result", { appException: ["boom", 7] }),
		{ appException: ["boom", 7] },
	);
	// Lone { e } -> exception form with tuple + exceptionFields.
	assert.deepEqual(
		namedResultToRpcResult("getProfile_result", {
			e: { code: "NOT_FOUND", reason: "gone" },
		}),
		{ exception: [5, "gone"], exceptionFields: [[8, 1, 5], [11, 2, "gone"]] },
	);
	assert.deepEqual(
		namedResultToRpcResult("SquareService_sendMessage_result", {
			e: { errorCode: "FORBIDDEN", reason: "no" },
		}),
		{ exception: [403, "no"], exceptionFields: [[8, 1, 403], [11, 3, "no"]] },
	);
	// success + e together encodes both as fields.
	const both = namedResultToRpcResult("getProfile_result", {
		success: { displayName: "x" },
		e: { code: 5, reason: "gone" },
	});
	assert.deepEqual(both.fields, [
		[12, 0, [[11, 20, "x"]]],
		[12, 1, [[8, 1, 5], [11, 2, "gone"]]],
	]);
	// RpcResult shapes pass through; name-keyed results do not.
	assert.equal(isRpcResultShape({ fields: [] }), true);
	assert.equal(isRpcResultShape({ exception: [1, "x"] }), true);
	assert.equal(isRpcResultShape({ success: {} }), false);
	assert.equal(isRpcResultShape({ e: { code: 1, reason: "x" } }), false);
	const rpcResult = { fields: [[12, 0, []]] };
	assert.equal(namedResultToRpcResult("getProfile_result", rpcResult), rpcResult);
	// Empty name-keyed result is an empty success.
	assert.deepEqual(namedResultToRpcResult("getProfile_result", {}), { fields: [] });
	assert.throws(() => namedResultToRpcResult("getProfile_result", null), /must be a/);
	assert.throws(() => namedResultToRpcResult("getProfile_result", { sucess: {} }), /has no field/);
});

// ---------- converter: exhaustive schema round trip ----------

/** Sample name-keyed value for one schema field/element. Depth-capped
 * and cycle-guarded: every struct is also sampled as a root, so its
 * immediate fields are always exercised in full. */
function sampleValue(desc, stack, depth) {
	if (desc.type !== undefined) {
		switch (desc.type) {
			case 2: return true;
			case 3: return 7;
			case 4: return 1.5;
			case 6: return -7;
			case 8: return 123456;
			case 10: return 9007199254740993n;
			case 11: return desc.binary ? Buffer.from([0, 1, 255]) : "sample";
			default: return 42;
		}
	}
	const ref = desc.struct ?? desc.list ?? desc.set ?? desc.map;
	if (desc.list !== undefined || desc.set !== undefined) {
		return [sampleValue(
			typeof ref === "number" ? { type: ref, binary: desc.binary } : { struct: ref },
			stack, depth,
		)];
	}
	if (desc.map !== undefined) {
		const key = { 11: "key", 8: "7", 10: "9007199254740993", 2: "true" }[desc.key ?? 11] ?? "key";
		return {
			[key]: sampleValue(
				typeof ref === "number" ? { type: ref } : { struct: ref },
				stack, depth,
			),
		};
	}
	if (ref !== undefined) {
		if (THRIFT_ENUMS[ref]) return Object.values(THRIFT_ENUMS[ref])[0];
		if (THRIFT_SCHEMA[ref]) return sampleStruct(ref, stack, depth + 1);
		return { 1: "missing-ref", 2: 7 }; // missing reference: passthrough
	}
	return 42; // field with no type information upstream
}

function sampleStruct(structName, stack = [], depth = 0) {
	if (depth > 3 || stack.includes(structName)) return {};
	const out = {};
	const seenFids = new Set();
	for (const field of THRIFT_SCHEMA[structName]) {
		// A duplicated fid upstream (one known case) cannot round-trip
		// both names; the first field wins, as in the converter.
		if (seenFids.has(field.fid) || field.name in out) continue;
		seenFids.add(field.fid);
		out[field.name] = sampleValue(field, [...stack, structName], depth);
	}
	return out;
}

test("converter: every schema struct round-trips name<->fid and name<->NestedArray",
	{ timeout: 120000 }, () => {
		const structNames = Object.keys(THRIFT_SCHEMA);
		assert.ok(structNames.length > 0, "schema is present");
		for (const structName of structNames) {
			const named = sampleStruct(structName);
			const fid = namedToFid(structName, named);
			assert.deepEqual(fidToNamed(structName, fid), named, `${structName} fid->name`);
			assert.deepEqual(namedToFid(structName, fidToNamed(structName, fid)), fid,
				`${structName} name->fid`);
			const nested = namedToNested(structName, named);
			assert.deepEqual(nestedToNamed(structName, nested), named,
				`${structName} nested->name`);
		}
		// Representative RPCs are mapped, and every mapped entry
		// resolves to real structs.
		for (const key of ["talk.getProfile", "talk.sendMessage", "square.fetchMyEvents"]) {
			assert.ok(RPC_SCHEMA_MAP[key], `${key} is in RPC_SCHEMA_MAP`);
		}
		for (const [key, entry] of Object.entries(RPC_SCHEMA_MAP)) {
			assert.ok(THRIFT_SCHEMA[entry.args], `${key} args ${entry.args}`);
			assert.ok(THRIFT_SCHEMA[entry.result], `${key} result ${entry.result}`);
			const [service, method] = key.split(".");
			assert.deepEqual(rpcSchemaFor(service, method), entry, key);
		}
	});

// ---------- dispatch integration ----------

test("typed default: ctx shape, named args/arg1/rawArgs, named return", async (t) => {
	const mock = await start(t);
	let seen;
	mock.on("talk.getProfile", (ctx) => {
		seen = ctx;
		return { success: { mid: "u-typed", displayName: `reason=${ctx.args.syncReason}` } };
	});
	const token = await loginToken(mock);
	const { status, data } = await rpc(mock, "/S4", "getProfile", [[8, 1, 7]], { token });
	assert.equal(status, 200);
	assert.equal(data[0][1], "u-typed");
	assert.equal(data[0][20], "reason=INTERNAL");
	assert.equal(seen.typed, true);
	assert.deepEqual(seen.args, { syncReason: "INTERNAL" });
	assert.equal(seen.arg1, "INTERNAL"); // fid-1 field value
	assert.deepEqual(seen.rawArgs, { 1: 7 });
	assert.equal(typeof seen.mockRaw, "function");
	assert.equal(typeof seen.legyRaw, "function");
	assert.equal(typeof seen.nextRaw, "function");

	// Absent fid-1 field: arg1 is undefined in typed form (not {}).
	const mock2 = await start(t);
	let arg1 = "unset";
	mock2.on("talk.getProfile", (ctx) => {
		arg1 = ctx.arg1;
		return ctx.result({ success: { displayName: "via ctx.result" } });
	});
	const res2 = await rpc(mock2, "/S4", "getProfile", [], { token: await loginToken(mock2) });
	assert.equal(arg1, undefined);
	assert.equal(res2.data[0][20], "via ctx.result");
});

test("typed: ctx.mock()加工 named, mockRaw is RpcResult", async (t) => {
	const mock = await start(t);
	let raw;
	mock.on("talk.getProfile", async (ctx) => {
		raw = await ctx.mockRaw();
		const res = await ctx.mock();
		assert.equal(res.fields, undefined);
		res.success.displayName += "（handler加工）";
		return res;
	});
	const token = await loginToken(mock);
	const { data } = await rpc(mock, "/S4", "getProfile", [], { token });
	assert.equal(data[0][20], "モック 自分（handler加工）");
	assert.ok(Array.isArray(raw.fields));
});

test("typed: ctx.mock({args}) named replacement and {rawArgs} escape", async (t) => {
	const mock = await start(t);
	const token = await loginToken(mock);
	let seenArgs;
	mock.on("talk.sendMessage", async (ctx) => {
		seenArgs = ctx.args;
		if (ctx.args.message.text === "named") {
			return ctx.mock({
				args: {
					seq: 9,
					message: { to: FRIENDS[0].mid, toType: "USER", text: "replaced-named" },
				},
			});
		}
		return ctx.mock({
			rawArgs: { 1: 9, 2: { 2: FRIENDS[0].mid, 3: 0, 10: "replaced-raw" } },
		});
	});
	const send = (text) => rpc(mock, "/S4", "sendMessage", [
		[8, 1, 1],
		[12, 2, [[11, 2, FRIENDS[0].mid], [8, 3, 0], [11, 10, text]]],
	], { token });
	assert.equal((await send("named")).data[0][10], "replaced-named");
	assert.equal(seenArgs.message.toType, "USER");
	assert.equal(seenArgs.arg1, undefined); // arg1 is on ctx, not args
	assert.equal((await send("raw")).data[0][10], "replaced-raw");
});

test("typed: ctx.legy()加工 named, upstream sees named args", async (t) => {
	const upstream = await start(t);
	let upstreamArgs;
	upstream.on("talk.getProfile", (ctx) => {
		upstreamArgs = ctx.args;
		return { success: { displayName: "upstream profile" } };
	});
	const mock = await start(t, { upstream: upstreamOf(upstream) });
	mock.on("talk.getProfile", async (ctx) => {
		const res = await ctx.legy();
		res.success.displayName += " + front";
		return res;
	});
	const { data } = await rpc(mock, "/S4", "getProfile", [[8, 1, 7]]);
	assert.equal(data[0][20], "upstream profile + front");
	assert.deepEqual(upstreamArgs, { syncReason: "INTERNAL" });
});

test("typed: ctx.legy({args}) named and {rawArgs} replacement re-encode", async (t) => {
	const upstream = await start(t);
	upstream.on("talk.getProfile", (ctx) => ({
		success: { displayName: `reason=${ctx.args.syncReason}` },
	}));
	const mock = await start(t, { upstream: upstreamOf(upstream) });
	mock.on("talk.getProfile", (ctx) => ctx.args.syncReason === "INTERNAL"
		? ctx.legy({ args: { syncReason: "MANUAL_REPAIR" } })
		: ctx.legy({ rawArgs: { 1: 8 } }));
	assert.equal(
		(await rpc(mock, "/S4", "getProfile", [[8, 1, 7]])).data[0][20],
		"reason=MANUAL_REPAIR",
	);
	assert.equal(
		(await rpc(mock, "/S4", "getProfile", [[8, 1, 2]])).data[0][20],
		"reason=USER_INITIATED",
	);
});

test("typed: next() chain named, nextRaw RpcResult, undefined素通し", async (t) => {
	const mock = await start(t);
	const token = await loginToken(mock);
	let rawNext;
	mock.on("talk.getProfile", async (ctx) => {
		rawNext = await ctx.nextRaw();
		const res = await ctx.next();
		res.success.displayName += " + outer";
		return res;
	});
	mock.on("talk.getProfile", () => ({ success: { displayName: "inner" } }));
	const { data } = await rpc(mock, "/S4", "getProfile", [], { token });
	assert.equal(data[0][20], "inner + outer");
	assert.ok(Array.isArray(rawNext.fields));

	// Undefined return reaches the builtin, still typed for the handler.
	const mock2 = await start(t);
	let typedSeen;
	mock2.on("talk.getProfile", (ctx) => { typedSeen = ctx.typed; });
	const res2 = await rpc(mock2, "/S4", "getProfile", [],
		{ token: await loginToken(mock2) });
	assert.equal(typedSeen, true);
	assert.equal(res2.data[0][20], "モック 自分");
});

test("typed: exception returns {e}, ctx.mock() exception named, appException", async (t) => {
	const mock = await start(t);
	mock.on("talk.getProfile", () => ({ e: { code: "NOT_FOUND", reason: "gone" } }));
	const gone = await rpc(mock, "/S4", "getProfile", []);
	assert.equal(gone.data[1][1], 5);
	assert.equal(gone.data[1][2], "gone");
	// The request log still records the exception reason.
	const entry = mock.state.requestLog.find((r) => r.rpc === "getProfile");
	assert.equal(entry.exception, "gone");

	// Builtin auth exception through ctx.mock() arrives as { e }.
	const mock2 = await start(t);
	let seenException;
	mock2.on("talk.getProfile", async (ctx) => {
		seenException = await ctx.mock();
		return seenException;
	});
	const denied = await rpc(mock2, "/S4", "getProfile", []); // no token
	assert.equal(seenException.e.code, "AUTHENTICATION_FAILED");
	assert.match(seenException.e.reason, /unknown token|AUTHENTICATION/);
	assert.equal(denied.data[1][1], 1);

	// Square { e } keeps the fid-3 reason wire shape.
	const mock3 = await start(t);
	mock3.on("square.sendMessage", () => ({ e: { errorCode: "FORBIDDEN", reason: "no" } }));
	const square = await rpc(mock3, "/SQ1", "sendMessage", [[12, 1, []]]);
	assert.equal(square.data[1][1], 403);
	assert.equal(square.data[1][3], "no");

	// appException from upstream passes through ctx.legy() as-is.
	const upstream = await start(t);
	upstream.on("talk.getProfile", () => ({ appException: ["upstream boom", 7] }));
	const front = await start(t, { upstream: upstreamOf(upstream) });
	let seenApp;
	front.on("talk.getProfile", async (ctx) => {
		seenApp = await ctx.legy();
		return seenApp;
	});
	const boom = await rpc(front, "/S4", "getProfile", []);
	assert.deepEqual(seenApp, { appException: ["upstream boom", 7] });
	assert.equal(boom.data[1], "upstream boom");
	assert.equal(boom.data[2], 7);
});

test("typed: fetchMyEvents handler sees request struct, mock events named", async (t) => {
	const mock = await start(t);
	const token = await loginToken(mock);
	let seen;
	mock.on("square.fetchMyEvents", async (ctx) => {
		seen = ctx;
		const res = await ctx.mock();
		res.success.syncToken = "handler-token";
		return res;
	});
	const { status, data } = await rpc(mock, "/SQ1", "fetchMyEvents",
		[[12, 1, [[8, 3, 5]]]], { token });
	assert.equal(status, 200);
	assert.equal(seen.typed, true);
	assert.deepEqual(seen.args, { request: { limit: 5 } });
	assert.deepEqual(seen.arg1, { limit: 5 });
	assert.equal(data[0][3], "handler-token");
});

test("typed: square.sendMessage request struct and mock result named", async (t) => {
	const mock = await start(t);
	const token = await loginToken(mock);
	let seen;
	mock.on("square.sendMessage", async (ctx) => {
		seen = ctx;
		const res = await ctx.mock();
		res.success.createdSquareMessage.message.text += "（加工）";
		return res;
	});
	const { status, data } = await rpc(mock, "/SQ1", "sendMessage", [[12, 1, [
		[8, 1, 1],
		[11, 2, SQUARE_CHAT_MID],
		[12, 3, [[12, 1, [
			[11, 2, SQUARE_CHAT_MID],
			[8, 3, 4], // toType SQUARE_CHAT
			[11, 10, "スクエア送信"],
		]]]],
	]]], { token });
	assert.equal(status, 200);
	assert.equal(seen.args.request.squareChatMid, SQUARE_CHAT_MID);
	assert.equal(seen.arg1.squareMessage.message.text, "スクエア送信");
	assert.equal(seen.arg1.squareMessage.message.toType, "SQUARE_CHAT");
	assert.equal(data[0][1][1][10], "スクエア送信（加工）");
});

test("typed: createSession named request/response", async (t) => {
	const mock = await start(t);
	let seen;
	mock.on("auth.createSession", async (ctx) => {
		seen = ctx;
		const res = await ctx.mock();
		res.success.sessionId += "-typed";
		return res;
	});
	const { data } = await rpc(mock, "/acct/lgn/sq/v1", "createSession", [[12, 1, []]]);
	assert.equal(seen.typed, true);
	// The empty request struct is present on the wire, so args
	// carries it as {} (fid form gives arg1 {} the same way).
	assert.deepEqual(seen.args, { request: {} });
	assert.deepEqual(seen.arg1, {});
	assert.match(data[0][1], /^mock-auth-session-.+-typed$/);
});

test("typed: wildcard handler still gets typed ctx; RpcResult return accepted", async (t) => {
	const mock = await start(t);
	let seen;
	mock.on("talk.*", (ctx) => {
		seen = ctx;
		return ctx.result([[12, 0, [[11, 20, "legacy fields"]]]]);
	});
	const { data } = await rpc(mock, "/S4", "getProfile", [[8, 1, 7]]);
	assert.equal(seen.typed, true);
	assert.deepEqual(seen.args, { syncReason: "INTERNAL" });
	assert.equal(data[0][20], "legacy fields");
});

test("typed: return conversion failure answers 500 (fail-closed)", async (t) => {
	const mock = await start(t);
	mock.on("talk.getProfile", (ctx) => ctx.args.syncReason === "INTERNAL"
		? { sucess: { displayName: "typo" } }
		: { success: { displayName: 123 } });
	assert.equal((await rpc(mock, "/S4", "getProfile", [[8, 1, 7]])).status, 500);
	assert.equal((await rpc(mock, "/S4", "getProfile", [[8, 1, 2]])).status, 500);
	const entry = mock.state.requestLog.find((r) => r.rpc === "getProfile");
	assert.match(entry.error, /has no field "sucess"/);
});

test("typed: args conversion failure falls back to fid form with warning", async (t) => {
	const mock = await start(t);
	let seen;
	mock.on("talk.getProfile", (ctx) => {
		seen = ctx;
		return ctx.result([[12, 0, [[11, 20, "fid fallback"]]]]);
	});
	const warnings = [];
	const originalWarn = console.warn;
	console.warn = (...args) => warnings.push(args.join(" "));
	try {
		// syncReason as a string on the wire disagrees with the schema.
		const { status, data } = await rpc(mock, "/S4", "getProfile", [[11, 1, "INTERNAL"]]);
		assert.equal(status, 200);
		assert.equal(data[0][20], "fid fallback");
	} finally {
		console.warn = originalWarn;
	}
	assert.equal(seen.typed, false);
	assert.deepEqual(seen.args, { 1: "INTERNAL" });
	assert.equal(seen.arg1, "INTERNAL");
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /typed args conversion failed for talk\.getProfile/);
});

test("typed: schema-less method falls back to fid form", async (t) => {
	const mock = await start(t);
	let seen;
	mock.on("talk.someMethod", (ctx) => {
		seen = ctx;
		return ctx.result([[11, 0, "ok"]]);
	});
	const { data } = await rpc(mock, "/S4", "someMethod", [[12, 1, [[11, 1, "x"]]]]);
	assert.equal(data[0], "ok");
	assert.equal(seen.typed, false);
	assert.deepEqual(seen.args, { 1: { 1: "x" } });
	assert.deepEqual(seen.arg1, { 1: "x" });
	assert.equal(seen.rawArgs, seen.args);
});

test("typed: false keeps fid form throughout (mock加工, arg1)", async (t) => {
	const mock = await start(t, { typed: false });
	let seen;
	mock.on("talk.getProfile", async (ctx) => {
		seen = ctx;
		const result = await ctx.mock();
		result.fields[0][2].find((f) => f[1] === 20)[2] += "（fid加工）";
		return result;
	});
	const token = await loginToken(mock);
	const { data } = await rpc(mock, "/S4", "getProfile", [[8, 1, 7]], { token });
	assert.equal(data[0][20], "モック 自分（fid加工）");
	assert.equal(seen.typed, false);
	assert.deepEqual(seen.args, { 1: 7 });
	assert.equal(seen.arg1, 7);
	// *Raw delegates behave as the plain delegates in fid form.
	const mock2 = await start(t, { typed: false });
	mock2.on("talk.getProfile", (ctx) => ctx.mockRaw());
	const res2 = await rpc(mock2, "/S4", "getProfile", [],
		{ token: await loginToken(mock2) });
	assert.equal(res2.data[0][20], "モック 自分");
});

test("typed option validation and config-loader plumbing", async (t) => {
	assert.throws(() => createLegyMock({ typed: "yes" }), /typed must be a boolean/);

	const flags = {
		start: false, proxy: false, noProxy: false, log: false,
		acceptQrCertificate: false, forceRefreshOnce: false,
		upstreamInsecure: false, captureBodies: false, unmaskTokens: false,
	};
	const withTyped = resolveSettings({
		loaded: { kind: "js", path: "config.mjs", config: { typed: false } },
		flags,
		defaultDataDir: tmpdir(),
	});
	assert.equal(withTyped.typed, false);
	assert.equal(withTyped.mockOptions.typed, false);
	// Absent typed: createLegyMock's default (true) applies.
	const withoutTyped = resolveSettings({
		loaded: { kind: "js", path: "config.mjs", config: {} },
		flags,
		defaultDataDir: tmpdir(),
	});
	assert.equal(withoutTyped.typed, true);
	assert.equal("typed" in withoutTyped.mockOptions, false);
	// mock.typed is accepted as a fallback; the top-level key wins.
	const mockSectionTyped = resolveSettings({
		loaded: { kind: "js", path: "config.mjs", config: { mock: { typed: false } } },
		flags,
		defaultDataDir: tmpdir(),
	});
	assert.equal(mockSectionTyped.mockOptions.typed, false);
	const topLevelWins = resolveSettings({
		loaded: {
			kind: "js", path: "config.mjs",
			config: { typed: true, mock: { typed: false } },
		},
		flags,
		defaultDataDir: tmpdir(),
	});
	assert.equal(topLevelWins.mockOptions.typed, true);

	const dir = mkdtempSync(join(tmpdir(), "legy-typed-config-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "bad.mjs"), 'export default { typed: "yes" };\n');
	await assert.rejects(loadConfigFile("bad.mjs", dir), /typed must be a boolean/);
	writeFileSync(join(dir, "good.mjs"), "export default { typed: false };\n");
	const loaded = await loadConfigFile("good.mjs", dir);
	assert.equal(loaded.config.typed, false);
});
