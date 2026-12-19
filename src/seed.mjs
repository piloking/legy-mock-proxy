// Seed data for the mock. MIDs are mock values (prefix letter + 32 hex chars,
// the same shape linejs expects for toType detection).

const mid = (prefix, n) => prefix + n.toString(16).padStart(32, "0");

export const SELF_MID = mid("u", 1);
export const FRIENDS = [
	{ mid: mid("u", 2), displayName: "佐藤 花", statusMessage: "モックの友だち1", userid: "mock_hana" },
	{ mid: mid("u", 3), displayName: "鈴木 健", statusMessage: "モックの友だち2", userid: "mock_ken" },
	{ mid: mid("u", 4), displayName: "高橋 葵", statusMessage: "", userid: "mock_aoi" },
	{ mid: mid("u", 5), displayName: "田中 翔", statusMessage: "未読あり", userid: "mock_sho" },
];
export const GROUP_MID = mid("c", 100);
export const GROUP_NAME = "モック開発グループ";

const T0 = 1766000000000; // fixed base time for seed messages

// contentType: 0 NONE(text) 1 IMAGE 7 STICKER 14 FILE
export function seedMessages() {
	let id = 1000000000000000000n;
	const nextId = () => String(id++);
	const msg = (from, to, toType, text, extra = {}) => ({
		id: nextId(),
		from,
		to,
		toType,
		createdTime: T0 + Number(id % 100000n) * 60000,
		text,
		contentType: 0,
		contentMetadata: {},
		readCount: 0,
		reactions: [],
		...extra,
	});
	const [hana, ken, aoi, sho] = FRIENDS.map((f) => f.mid);
	return [
		// 1:1 with 佐藤 花
		msg(hana, SELF_MID, 0, "おはよう！モックサーバーの表示確認だよ"),
		msg(SELF_MID, hana, 0, "おはよう。legy mock から配信されてる", { readCount: 1 }),
		msg(hana, SELF_MID, 0, "スタンプも送るね"),
		msg(hana, SELF_MID, 0, undefined, {
			contentType: 7,
			contentMetadata: { STKID: "1", STKPKGID: "1", STKVER: "100" },
		}),
		msg(SELF_MID, hana, 0, "リアクション付きメッセージ", {
			readCount: 1,
			reactions: [{ fromUserMid: hana, atMillis: T0 + 3600000, reactionType: 3 }],
		}),
		// 1:1 with 鈴木 健 (image placeholder + file)
		msg(ken, SELF_MID, 0, "写真を送ります"),
		msg(ken, SELF_MID, 0, undefined, {
			contentType: 1,
			contentMetadata: { OID: "mock-image-1", MEDIA_CONTENT_INFO: '{"serviceType":"OBS"}' },
			hasContent: true,
		}),
		msg(SELF_MID, ken, 0, undefined, {
			contentType: 14,
			contentMetadata: { OID: "mock-file-1", FILE_NAME: "mock-note.txt", FILE_SIZE: "128" },
			hasContent: true,
		}),
		// group
		msg(hana, GROUP_MID, 2, "グループトークのモックです"),
		msg(ken, GROUP_MID, 2, "了解。E2EEメッセージも後で届くはず"),
		msg(SELF_MID, GROUP_MID, 2, "表示確認よろしく", { readCount: 2 }),
		// unread from 田中 翔
		msg(sho, SELF_MID, 0, "未読メッセージ1"),
		msg(sho, SELF_MID, 0, "未読メッセージ2"),
		// 高橋 葵: chat exists, no messages yet is also fine; give one old message
		msg(aoi, SELF_MID, 0, "久しぶり！"),
	];
}

export function seedState() {
	const messages = seedMessages();
	// Everything is already read except 田中 翔's two messages.
	for (const m of messages) m.readBySelf = m.from !== FRIENDS[3].mid;
	const chats = [
		...FRIENDS.map((f) => ({
			chatMid: f.mid,
			type: 2, // PEER
			chatName: f.displayName,
			memberMids: [SELF_MID, f.mid],
			createdTime: T0,
		})),
		{
			chatMid: GROUP_MID,
			type: 0, // GROUP
			chatName: GROUP_NAME,
			memberMids: [SELF_MID, FRIENDS[0].mid, FRIENDS[1].mid, FRIENDS[2].mid],
			createdTime: T0,
		},
	];
	return {
		profile: {
			mid: SELF_MID,
			userid: "mock_self",
			displayName: "モック 自分",
			statusMessage: "legy-mock-proxy の自分",
			regionCode: "JP",
			email: "mock@example.invalid",
			phone: "+81-90-0000-0000",
		},
		friends: FRIENDS,
		chats,
		messages,
	};
}
