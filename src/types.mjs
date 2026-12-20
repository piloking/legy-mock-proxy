// Shared JSDoc types for the mock. Type-only: this module has no runtime
// exports and @evex-dev/linejs-types is a devDependency used solely for
// editor completion / `npm run typecheck` (tsc --noEmit with checkJs).
//
// Internal mock structs are deliberately narrower than the wire types:
// e.g. a MockMessage always carries numeric enum values and a reactions
// array, while linejs-types' Message makes most fields required and
// models reactions as structs. Where a field matches the wire type, the
// linejs-types type is reused directly.

/**
 * Thrift field tuple, same NestedArray shape as linejs:
 * [thriftType, fieldId, value]. The value slot is genuinely dynamic
 * (scalar / NestedArray / list tuple / map tuple), so it stays `any`
 * at this codec boundary; callers build tuples from typed structs.
 * @typedef {[number, number, any]} ThriftField
 * @typedef {ThriftField[]} NestedArray
 */

/**
 * A decoded thrift struct: plain object keyed by field id. Generic
 * decode cannot know the schema, so field access is `any` here; RPC
 * handlers narrow by field id against the linejs-types definitions.
 * @typedef {Record<number, any>} ThriftStruct
 */

/**
 * @typedef {object} ThriftMessage
 * @property {string} name
 * @property {number} protocol 4 = compact, 3 = binary
 * @property {ThriftStruct} data
 */

/**
 * RPC handler result: success fields, or an exception. exceptionFields
 * overrides the default TalkException shape (Square/Channel services
 * have their own exception structs).
 * @typedef {object} RpcResult
 * @property {NestedArray} [fields]
 * @property {[number, string]} [exception] [code, reason]
 * @property {NestedArray} [exceptionFields]
 */

/**
 * @typedef {object} MockReaction
 * @property {string} fromUserMid user mid (Talk) or squareMemberMid (Square)
 * @property {number} atMillis
 * @property {number} reactionType MessageReactionType numeric value
 * @property {{productId: string, emojiId: string, resourceType?: number, version?: number}} [paidReactionType] PaidReaction (LINE emoji), Talk only
 */

/**
 * Internal message (Talk and Square share this shape; Square uses
 * toType SQUARE_CHAT and a squareMemberMid in `from`).
 * @typedef {object} MockMessage
 * @property {string} id
 * @property {string} from
 * @property {string} to
 * @property {number} toType MIDType numeric value (internal: plain number,
 *   not the MIDType union, because it is computed from mids/paths)
 * @property {number} createdTime
 * @property {string} [text]
 * @property {number} contentType ContentType numeric value
 * @property {Record<string, string>} contentMetadata
 * @property {Buffer[]} [chunks] E2EE chunks
 * @property {string} [relatedMessageId]
 * @property {number} [messageRelationType]
 * @property {number} [relatedMessageServiceCode]
 * @property {boolean} [hasContent]
 * @property {number} readCount
 * @property {MockReaction[]} reactions
 * @property {boolean} [readBySelf] mock-only unread tracking
 * @property {string[]} [readByMids] mock-only recorded readers (Square
 *   injectSquareRead); seed readCount may exceed this (anonymous reads)
 */

/**
 * @typedef {Pick<import("@evex-dev/linejs-types").Profile,
 *   "mid"|"userid"|"displayName"|"statusMessage"|"regionCode"|"email"|"phone">} MockProfile
 */

/**
 * @typedef {object} MockFriend
 * @property {string} mid
 * @property {string} displayName
 * @property {string} statusMessage
 * @property {string} userid
 */

/**
 * Internal Talk chat (peer or group).
 * @typedef {object} MockChat
 * @property {string} chatMid
 * @property {number} type 0 GROUP, 2 PEER (ChatType numeric)
 * @property {string} chatName
 * @property {string[]} memberMids
 * @property {number} createdTime
 */

/**
 * Talk sync operation (internal).
 * @typedef {object} MockOperation
 * @property {number} revision
 * @property {number} createdTime
 * @property {number} type OperationType numeric
 * @property {number} [reqSeq]
 * @property {string} [param1]
 * @property {string} [param2]
 * @property {string} [param3]
 * @property {MockMessage} [message]
 */

/**
 * @typedef {Omit<Partial<import("@evex-dev/linejs-types").Square>, "type" | "state"> & {
 *   mid: string, name: string, type?: number, state?: number,
 * }} MockSquare
 */

/**
 * @typedef {Omit<Partial<import("@evex-dev/linejs-types").SquareChat>, "type" | "state"> & {
 *   squareChatMid: string, squareMid: string, name: string,
 *   type?: number, state?: number,
 *   memberMids: string[], createdTime: number,
 *   markedAsReadMessageId?: string,
 * }} MockSquareChat
 */

/**
 * userMid links a square member back to the Talk user (mock-only;
 * the wire SquareMember has no user mid).
 * @typedef {Omit<Partial<import("@evex-dev/linejs-types").SquareMember>,
 *     "role" | "membershipState"> & {
 *   squareMemberMid: string, squareMid: string, displayName: string,
 *   userMid: string, role?: number, membershipState?: number,
 * }} MockSquareMember
 */

/**
 * Internal Square event log entry. `type` is the SquareEventType
 * numeric value; payload shape is derived from it at encode time.
 * @typedef {object} MockSquareEvent
 * @property {number} seq mock event sequence (syncToken cursor)
 * @property {number} createdTime
 * @property {number} type
 * @property {string} [squareChatMid]
 * @property {string} [squareMid]
 * @property {string} [messageId]
 * @property {MockMessage} [message] snapshot at event time
 * @property {string} [senderDisplayName]
 * @property {string} [sMemberMid] for NOTIFIED_MARK_AS_READ
 * @property {number} [reqSeq]
 * @property {string} [syncToken] per-event override (BACKWARD history)
 */

/**
 * Note (internal). likedBy/comments are mock state; the REST layer
 * derives likeCount / likedByMe / commentCount for NoteDto.
 * @typedef {object} MockNote
 * @property {string} postId
 * @property {string} chatMid group mid or squareChatMid
 * @property {string} text note text only; notes have no title
 * @property {string} authorMid user mid (group) or squareMemberMid (square)
 * @property {string} authorName
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {string[]} likedBy user mids
 * @property {MockNoteComment[]} comments
 * @property {string} [contentsStyle] vyline contents.contentsStyle, echoed when sent
 */

/**
 * @typedef {object} MockNoteComment
 * @property {string} commentId
 * @property {string} postId
 * @property {string} authorMid
 * @property {string} authorName
 * @property {string} text
 * @property {number} createdAt
 */

/**
 * Square note REST wire shape (flat DTO contract with linejs-app,
 * not linejs-types, not verified against the real server).
 * @typedef {object} NoteDto
 * @property {string} postId
 * @property {string} chatMid
 * @property {string} title always "" (title abolished; Square wire compat)
 * @property {string} body the note text
 * @property {string} authorMid
 * @property {string} authorName
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number} likeCount
 * @property {boolean} likedByMe
 * @property {number} commentCount
 */

/**
 * @typedef {MockNoteComment} NoteCommentDto
 */

/**
 * Group note REST wire shape (vyline form measured on the real
 * server; author/count field names are plausible, unverified).
 * contents.text is title + "\n\n" + body (either side may be empty).
 * @typedef {object} GroupNotePostDto
 * @property {{ postId: string, homeId: string, createdTime: number,
 *   updatedTime: number, authorMid: string, authorName: string,
 *   likeCount: number, likedByMe: boolean, commentCount: number,
 *   readPermission: { homeID: string, type: string, gids: string[] },
 *   editableContents: string[] }} postInfo
 * @property {{ text: string, textMeta: any[], sticonMetas: any[],
 *   contentsStyle: string, stickers: any[], locations: any[],
 *   media: any[] }} contents
 */

/**
 * Group note comment wire shape (vyline form, field names unverified).
 * @typedef {object} GroupNoteCommentDto
 * @property {string} commentId
 * @property {string} contentId postId of the commented post
 * @property {string} commentText
 * @property {number} createdTime
 * @property {string} authorMid
 * @property {string} authorName
 */

/**
 * @typedef {object} SeedState
 * @property {MockProfile} profile
 * @property {MockFriend[]} friends
 * @property {MockChat[]} chats
 * @property {MockMessage[]} messages
 * @property {MockSquare[]} squares
 * @property {MockSquareChat[]} squareChats
 * @property {MockSquareMember[]} squareMembers
 * @property {MockMessage[]} squareMessages
 * @property {MockNote[]} notes
 */

export {};
