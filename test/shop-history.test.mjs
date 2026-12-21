// Shop RPC (/TSHOP4) + Talk backward history paging tests.
// linejs client against the mock only; no real server/account.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";
import { FRIENDS, GROUP_MID } from "../src/seed.mjs";

const { loginWithQR } = await import("../../linejs/packages/linejs/client/mod.ts");
const { ShopService } = await import(
	"../../linejs/packages/linejs/base/service/mod.ts"
);

let mock;
before(async () => {
	mock = await createLegyMock().listen(0);
});
after(async () => {
	await mock.close();
});

async function login() {
	await fetch(mock.baseUrl + "/__mock__/reset", { method: "POST" });
	return loginWithQR(
		{ onReceiveQRUrl: () => {}, onPincodeRequest: () => {} },
		{
			device: "IOSIPAD",
			endpoint: "legy-mock-proxy.local",
			fetch: createMockFetch(mock.baseUrl),
			legy: { encrypted: false },
		},
	);
}

test("shop: owned packages + product detail (real ProductDetail shape)", async () => {
	const client = await login();
	const shop = new ShopService(client.base);
	const summaries = await shop.getOwnedProductSummaries({
		shopId: "stickershop",
		offset: 0,
		limit: 100,
		locale: { language: "ja", country: "JP" },
	});
	// Result struct is absent from linejs-types' thrift def, so fields
	// arrive numeric-keyed (productList=1; summary id=1, name=11).
	// Shops are separated like the real server: stickershop lists
	// sticker packages only, sticonshop lists LINE-emoji only.
	const list = summaries.productList ?? summaries[1];
	assert.equal(list.length, 2);
	const ids = list.map((s) => String(s.id ?? s[1]));
	assert.deepEqual(ids, ["1", "2"]);
	const emojiSummaries = await shop.getOwnedProductSummaries({
		shopId: "sticonshop",
		offset: 0,
		limit: 100,
		locale: { language: "ja", country: "JP" },
	});
	const emojiList = emojiSummaries.productList ?? emojiSummaries[1];
	assert.deepEqual(
		emojiList.map((s) => String(s.id ?? s[1])),
		["mock-emoji-1"],
	);

	const product = await shop.getProductByVersion({
		shopId: "sticker",
		productId: "1",
		productVersion: 1,
		locale: { language: "ja", country: "JP" },
	});
	// Real ProductDetail wire shape; linejs thrift defs name the
	// result struct obfuscated (YN0_Ob1_E0), so renaming does not
	// apply and everything stays numeric-keyed: 95 productProperty
	// union {1 stickerProperty {9 stickerIds, 16 available, 17
	// combination {1 useType}}}.
	assert.deepEqual(product[95][1][9], ["1", "2", "3", "4", "5", "6", "7", "8"]);
	assert.equal(product[95][1][16], true);
	assert.equal(product[95][1][17][1], 1);
	const emojiProduct = await shop.getProductByVersion({
		shopId: "sticonshop",
		productId: "mock-emoji-1",
		productVersion: 1,
		locale: { language: "ja", country: "JP" },
	});
	assert.deepEqual(emojiProduct[95][3][2],
		["1", "2", "3", "4", "5", "6", "7", "8"]);
});

test("talk history: page backwards to the beginning, mention/flex seeds present", async () => {
	const client = await login();
	const hana = FRIENDS[0].mid;
	const seen = new Set();
	let endMessageId;
	let pages = 0;
	for (;;) {
		const page = await client.base.talk.getPreviousMessagesV2WithRequest({
			request: {
				messageBoxId: hana,
				messagesCount: 50,
				withReadCount: true,
				...(endMessageId
					? { endMessageId: { deliveredTime: 0, messageId: BigInt(endMessageId) } }
					: {}),
			},
			syncReason: "INTERNAL",
		});
		if (page.length === 0) break;
		for (const m of page) {
			assert.ok(!seen.has(String(m.id)), `duplicate ${m.id}`);
			seen.add(String(m.id));
		}
		endMessageId = String(page[0].id);
		pages++;
		assert.ok(pages < 10);
		if (page.length < 50) break;
	}
	// 120 history + seed messages in the hana chat.
	assert.ok(seen.size >= 125, `expected >=125, got ${seen.size}`);

	const group = await client.base.talk.getPreviousMessagesV2WithRequest({
		request: { messageBoxId: GROUP_MID, messagesCount: 50, withReadCount: true },
		syncReason: "INTERNAL",
	});
	const mention = group.find((m) => m.contentMetadata?.MENTION);
	assert.ok(mention, "mention seed present");
	const flex = group.filter((m) => String(m.contentType) === "22" || m.contentType === "FLEX");
	assert.ok(flex.length >= 2, "flex seeds present");
	assert.ok(flex.every((m) => m.contentMetadata?.FLEX_JSON && m.contentMetadata?.ALT_TEXT));
});
