// createCombinationSticker (/TSHOP4) strictness tests.
// Real form (thrift 26.18.2): args { 2: request }, request
// { 1: metadata, 2: stickers }, metadata { 1: version i64,
// 2: canvasWidth double, 3: canvasHeight double, 4: stickerLayouts },
// stickerData { 1: packageId string, 2: stickerId string,
// 3: version i64 }. The old linejs bug sent empty args and the real
// server answered UNKNOWN while the mock succeeded; the mock must
// reject empty/missing/mistyped requests with an exception instead.
// Raw thrift calls only (writeMessage/readMessage), mock login only;
// no real server/account.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock } from "../src/server.mjs";
import { readMessage, writeMessage } from "../src/thrift.mjs";

let mock;
let token;
before(async () => {
	mock = await createLegyMock().listen(0);
	await fetch(mock.baseUrl + "/__mock__/reset", { method: "POST" });
	const session = await rpc("/acct/lgn/sq/v1", "createSession", [[12, 1, []]]);
	const login = await rpc("/acct/lgn/sq/v1", "qrCodeLogin", [
		[11, 1, session.data[0][1]],
		[11, 2, "mock-system"],
		[11, 3, ""],
	]);
	token = login.data[0][2];
	assert.match(token, /^mock-legacy-token-/);
});
after(async () => {
	await mock.close();
});

async function rpc(path, name, args, authToken) {
	const res = await fetch(mock.baseUrl + path, {
		method: "POST",
		headers: {
			"content-type": "application/x-thrift; protocol=TCOMPACT",
			...(authToken ? { "x-line-access": authToken } : {}),
		},
		body: writeMessage(args, name, 4),
	});
	assert.equal(res.status, 200);
	return readMessage(Buffer.from(await res.arrayBuffer()));
}

const create = (args) => rpc("/TSHOP4", "createCombinationSticker", args, token);

// One StickerLayout: { 1: layoutInfo { 1: width, 2: height,
// 3: rotation, 4: x, 5: y }, 2: stickerInfo { 1: stickerId i64,
// 2: productId i64, 3: stickerHash, 5: stickerVersion i64 } }.
const layout = (stickerId, productId) => [
	[12, 1, [[4, 1, 100], [4, 2, 100], [4, 3, 0], [4, 4, 10], [4, 5, 20]]],
	[12, 2, [[10, 1, stickerId], [10, 2, productId], [11, 3, "mock-hash"], [10, 5, 1]]],
];

// Valid args in the real form. Index map for the mutation cases:
// args[0] = [12, 2, request], request[0] = [12, 1, metadata],
// request[1] = [15, 2, [12, stickerStructs]],
// metadata = [version, canvasWidth, canvasHeight,
//   [15, 4, [12, layoutStructs]]].
function validArgs() {
	return [[12, 2, [
		[12, 1, [
			[10, 1, 1],
			[4, 2, 300],
			[4, 3, 300],
			[15, 4, [12, [layout(1, 1), layout(2, 1)]]],
		]],
		[15, 2, [12, [
			[[11, 1, "1"], [11, 2, "1"], [10, 3, 1]],
			[[11, 1, "1"], [11, 2, "2"], [10, 3, 1]],
		]]],
	]]];
}

function assertException(parsed, reasonPattern) {
	assert.equal(parsed.data[0], undefined, "no success result");
	assert.ok(parsed.data[1], "exception struct present");
	assert.equal(parsed.data[1][1], 1);
	assert.match(parsed.data[1][2], reasonPattern);
}

test("createCombinationSticker: empty args (old form) is an exception", async () => {
	assertException(await create([]), /missing request \(args field 2\)/);
	// The same request under args field 1 (the old positional
	// assumption) is not the real form either.
	const wrongFid = validArgs();
	wrongFid[0][1] = 1;
	assertException(await create(wrongFid), /missing request \(args field 2\)/);
});

test("createCombinationSticker: real form returns an id", async () => {
	const parsed = await create(validArgs());
	assert.equal(parsed.data[1], undefined, "no exception");
	assert.match(parsed.data[0][1], /^combination-1-2-\d+$/);
});

test("createCombinationSticker: missing/mistyped fields are exceptions", async () => {
	const cases = [
		["metadata missing", (a) => a[0][2].splice(0, 1), /missing metadata/],
		["metadata.version missing", (a) => a[0][2][0][2].splice(0, 1), /metadata\.version/],
		["canvasWidth as string", (a) => { a[0][2][0][2][1] = [11, 2, "300"]; }, /canvasWidth/],
		["canvasHeight missing", (a) => a[0][2][0][2].splice(2, 1), /canvasHeight/],
		["stickerLayouts missing", (a) => a[0][2][0][2].splice(3, 1), /stickerLayouts/],
		["layout stickerInfo missing", (a) => a[0][2][0][2][3][2][1][0].splice(1, 1), /stickerInfo/],
		["layouts/stickers count mismatch", (a) => a[0][2][0][2][3][2][1].pop(), /count \(1\) != stickers count \(2\)/],
		["stickers empty", (a) => { a[0][2][1] = [15, 2, [12, []]]; }, /stickers \(request\.2\)/],
		["packageId as i64", (a) => { a[0][2][1][2][1][0][0] = [10, 1, 1]; }, /packageId/],
		["stickerId missing", (a) => a[0][2][1][2][1][0].splice(1, 1), /stickerId/],
		["sticker version as string", (a) => { a[0][2][1][2][1][0][2] = [11, 3, "1"]; }, /version \(sticker\.3\)/],
	];
	for (const [label, mutate, pattern] of cases) {
		const args = validArgs();
		mutate(args);
		assertException(await create(args), pattern);
		assert.ok(label);
	}
});
