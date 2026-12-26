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
 * @property {[string, number]} [appException] TApplicationException [message, type]
 * @property {boolean} [aborted] client disconnected while held;
 *   no response is sent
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
 * @property {boolean} [unsent] unsent: kept in state/history,
 *   body cleared on the wire (Square state=UNSENT)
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
 *   "mid"|"userid"|"displayName"|"statusMessage"|"regionCode"|"email"|"phone"> & {
 *   picturePath?: string, phoneticName?: string,
 *   statusMessageMeta?: Record<string, string>,
 *   allowSearchByUserid?: boolean, allowSearchByEmail?: boolean,
 * }} MockProfile
 */

/**
 * @typedef {object} MockFriend
 * @property {string} mid
 * @property {string} displayName
 * @property {string} statusMessage
 * @property {string} userid
 * @property {string} [displayNameOverridden] own rename of the contact
 * @property {number} [favoriteTime] pin timestamp (0/absent = not pinned)
 * @property {boolean} [official] official account: Contact.type
 *   PROMOTION_BOT (8), getContactsV3 userType BOT (2); not a friend
 * @property {boolean} [nonFriend] unrelated user resolvable only via
 *   getContact(s)/V2/V3: Contact.status UNSPECIFIED (0); absent from
 *   getAllContactIds / getUserFriendIds and from chats
 */

/**
 * Internal Talk chat (peer or group).
 * @typedef {object} MockChat
 * @property {string} chatMid
 * @property {number} type 0 GROUP, 2 PEER (ChatType numeric)
 * @property {string} chatName
 * @property {string[]} memberMids
 * @property {string[]} [inviteeMids] invited, not yet joined
 * @property {string} [invitationTicket] GroupExtra.invitationTicket
 * @property {string} [creator] GroupExtra.creator
 * @property {number} createdTime
 * @property {boolean} [notificationDisabled] group/room mute
 * @property {number} [favoriteTimestamp] pin timestamp (0/absent = not pinned)
 * @property {string} [picturePath] chat icon path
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
 * @typedef {Omit<Partial<import("@evex-dev/linejs-types").Square>, "type" | "state" | "joinMethod" | "adultOnly"> & {
 *   mid: string, name: string, type?: number, state?: number,
 *   adultOnly?: number, invitationTicket?: string,
 *   joinMethodType?: number, joinApprovalMessage?: string,
 *   joinCode?: string,
 * }} MockSquare
 */

/**
 * @typedef {Omit<Partial<import("@evex-dev/linejs-types").SquareChat>, "type" | "state"> & {
 *   squareChatMid: string, squareMid: string, name: string,
 *   type?: number, state?: number,
 *   memberMids: string[], createdTime: number,
 *   markedAsReadMessageId?: string,
 *   memberCountOverride?: number,
 *   notificationForMessage?: boolean,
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
 * Square bot (v-prefix mid). Bots are not SquareMembers: they never
 * appear in getSquareChatMembers, and name/icon are only available
 * through getSquareBot (/BP1). squareChatMid is mock-only (the chat
 * the seed bot was added to; drives the NOTIFIED_ADD_BOT bootstrap
 * event) and is not on the wire.
 * @typedef {Omit<Partial<import("@evex-dev/linejs-types").SquareBot>, "active"> & {
 *   botMid: string, displayName: string, squareChatMid: string,
 *   active?: boolean,
 * }} MockSquareBot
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
 * @property {string} [botMid] for NOTIFIED_ADD_BOT
 * @property {string} [botDisplayName] for NOTIFIED_ADD_BOT
 * @property {number} [reqSeq]
 * @property {string} [syncToken] per-event override (BACKWARD history)
 * @property {number} [memberCount] for NOTIFIED_UPDATE_SQUARE_CHAT_STATUS (13)
 * @property {boolean} [notificationForMessage] for NOTIFIED_UPDATE_SQUARE_CHAT_MEMBER (14)
 * @property {string} [updatedChatName] for NOTIFIED_UPDATE_SQUARE_CHAT_PROFILE_NAME (30)
 * @property {string} [editorMid] squareMemberMid of the editor (30/31)
 * @property {string} [reactorName] for NOTIFICATION_MESSAGE_REACTION (47)
 * @property {number} [reactionType] MessageReactionType numeric, for (47)
 * @property {string} [messageText] for NOTIFICATION_MESSAGE_REACTION (47)
 * @property {string} [squareMemberMid] for NOTIFIED_UPDATE_SQUARE_MEMBER (11) / NOTIFIED_LEAVE_SQUARE_CHAT (4)
 * @property {MockSquareMember} [squareMember] snapshot for (11) / (4)
 * @property {boolean} [sayGoodbye] for NOTIFIED_LEAVE_SQUARE_CHAT (4)
 * @property {string} [requestMemberName] for NOTIFICATION_JOIN_REQUEST (21)
 * @property {number} [announcementSeq] for NOTIFIED_UPDATE_SQUARE_CHAT_ANNOUNCEMENT (37)
 */

/**
 * Internal announcement entry (Talk ChatRoomAnnouncement /
 * SquareChatAnnouncement share this shape; Talk ignores
 * messageId/senderMid, Square ignores displayFields/link).
 * @typedef {object} MockAnnouncement
 * @property {number} seq announcementSeq
 * @property {number} type announcement type (0 = MESSAGE / TEXT_MESSAGE)
 * @property {string} text
 * @property {string} creatorMid Talk creatorMid / Square creator
 * @property {number} createdTime epoch ms
 * @property {number} [displayFields] Talk contents.displayFields
 * @property {string} [link] Talk contents.link
 * @property {string} [thumbnail] Talk contents.thumbnail
 * @property {string} [messageId] Square text-message contents
 * @property {string} [senderMid] Square senderSquareMemberMid
 */

/**
 * Note media item (internal; same field names as the group note
 * wire shape). Values are dummies in the seed.
 * @typedef {object} MockNoteMedia
 * @property {number} width
 * @property {number} height
 * @property {string} type
 * @property {number} size
 * @property {string} objectId
 * @property {string} [postId] filled from the note when omitted
 * @property {string} serviceName
 * @property {string} obsNamespace
 */

/**
 * Note URL preview (post.additionalContents on the wire; measured
 * real JSON shape, anonymized). title/main/sub are the preview
 * title, description, and host name.
 * @typedef {object} MockNoteAdditionalContents
 * @property {string} title
 * @property {string} main
 * @property {string} sub
 * @property {{ type: string, targetUrl: string,
 *   marketUrl: string }} url
 */

/**
 * Note (internal). likedBy/comments are mock state; the REST layer
 * derives likeCount / liked / commentCount from them. text may be
 * "" for a media-only note.
 * @typedef {object} MockNote
 * @property {string} postId
 * @property {string} chatMid homeId: group mid or Square mid
 * @property {string} text note text only; notes have no title
 * @property {string} authorMid user mid (group) or squareMemberMid (square)
 * @property {string} authorName
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {string[]} likedBy user mids
 * @property {MockNoteComment[]} comments
 * @property {MockNoteMedia[]} [media] group note contents.media
 * @property {string} [mediaDisplayType] contents.contentsStyle
 *   .mediaStyle.displayType, echoed when sent on create/update
 * @property {MockNoteAdditionalContents} [additionalContents]
 *   URL preview, emitted as post.additionalContents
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
 * Flat note DTO for the admin state only (not a wire shape; the
 * Square flat DTO REST form is abolished). chatMid holds the homeId
 * (group mid or Square mid); title is always "".
 * @typedef {object} NoteDto
 * @property {string} postId
 * @property {string} chatMid
 * @property {string} title always "" (notes have no title)
 * @property {string} body the note text
 * @property {string} authorMid
 * @property {string} authorName
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number} likeCount
 * @property {boolean} likedByMe
 * @property {number} commentCount
 * @property {NoteCommentDto[]} comments embedded for admin QA
 */

/**
 * @typedef {MockNoteComment} NoteCommentDto
 */

/**
 * Note author wire shape (measured real JSON, anonymized; group +
 * Square).
 * @typedef {object} NoteUserInfoWireDto
 * @property {string} mid
 * @property {string} nickname
 * @property {string} pictureUrl always "" in the mock
 * @property {boolean} userValid always true in the mock
 * @property {string} writerMid
 */

/**
 * Note media wire shape (measured real JSON, anonymized).
 * @typedef {object} NoteMediaWireDto
 * @property {number} width
 * @property {number} height
 * @property {string} type
 * @property {number} size
 * @property {string} objectId
 * @property {string} postId
 * @property {string} serviceName
 * @property {string} obsNamespace
 */

/**
 * Group note REST wire shape (measured real JSON, anonymized;
 * values are dummies). contents.text is omitted for a media-only
 * note. comments / statisticInfo are embedded only by post/get
 * (result.feed.post), not by list/create/update/like.
 * @typedef {object} NotePostWireDto
 * @property {NoteUserInfoWireDto} userInfo
 * @property {{ homeId: string, postId: string, likeCount: number,
 *   commentCount: number, liked: boolean,
 *   readPermission: { homeID: string, type: string, gids: string[] },
 *   editableContents: string[], createdTime: number,
 *   updatedTime: number }} postInfo
 * @property {{ text?: string,
 *   contentsStyle: { mediaStyle: { displayType: string } },
 *   media: NoteMediaWireDto[] }} contents
 * @property {MockNoteAdditionalContents} [additionalContents]
 *   URL preview (post level, sibling of contents)
 * @property {NoteCommentWireDto[]} [comments]
 * @property {{ contentType: number }} [statisticInfo]
 */

/**
 * Note comment wire shape (measured real JSON, anonymized; group +
 * Square).
 * Comment likes are not modelled: liked is false, likeCount 0.
 * @typedef {object} NoteCommentWireDto
 * @property {string} commentText
 * @property {any[]} contentsList always [] in the mock
 * @property {NoteUserInfoWireDto} userInfo
 * @property {string} postId
 * @property {boolean} liked
 * @property {number} likeCount
 * @property {number} createdTime
 * @property {string} commentId
 */

/**
 * Album media item (internal). photoId is the delete key; oid is the
 * OBS object id (svc "album", sid "a" image / "v" video).
 * @typedef {object} MockAlbumPhoto
 * @property {string} photoId
 * @property {string} oid
 * @property {string} sid
 * @property {string} resourceType "IMAGE" | "VIDEO"
 * @property {number} width
 * @property {number} height
 * @property {number} [shotTime]
 * @property {string} createUserMid
 * @property {number} createTime epoch ms
 */

/**
 * Album (internal). Wire shape is the vyline-observed Moa REST form,
 * NOT verified against the real server.
 * @typedef {object} MockAlbum
 * @property {string} albumId numeric string, as on the wire
 * @property {string} chatId group mid (c...) or peer mid (u...)
 * @property {string} title
 * @property {number} createTime epoch ms
 * @property {number} updateTime epoch ms
 * @property {MockAlbumPhoto[]} photos
 */

/**
 * @typedef {object} SeedState
 * @property {MockProfile} profile
 * @property {MockFriend[]} friends
 * @property {MockFriend[]} contacts non-friend contacts (see nonFriend)
 * @property {Record<string, string>} userTickets issued user
 *   tickets: ticket id -> mid findContactBySearchIdOrTicketV3
 *   resolves it to (seed USER_TICKET + generateUserTicket issues)
 * @property {MockChat[]} chats
 * @property {MockMessage[]} messages
 * @property {MockSquare[]} squares
 * @property {MockSquareChat[]} squareChats
 * @property {MockSquareMember[]} squareMembers
 * @property {MockSquareBot[]} squareBots
 * @property {MockMessage[]} squareMessages
 * @property {MockNote[]} notes
 * @property {MockAlbum[]} albums
 */

/**
 * Where ctx.legy() / default "legy" forwards: the real legy (or, in
 * tests, another mock instance). Missing fields fall back to
 * https://legy-jp.line-apps.com:443; without an explicit upstream at
 * all, the proxy's original Host header wins over that default.
 * @typedef {object} UpstreamOptions
 * @property {"http" | "https"} [protocol]
 * @property {string} [host]
 * @property {number} [port]
 * @property {boolean} [insecure] skip TLS verification (https only)
 * @property {number} [timeoutMs] forward timeout (default 120000)
 */

/**
 * Options for ctx.mock({ args }) / ctx.legy({ args }): replacement
 * arguments in the same shape as ctx.args (field-name-keyed in typed
 * form, field-id-keyed in fid form; the *Raw delegates always take
 * field-id-keyed args). { rawArgs } is the fid-keyed escape hatch in
 * typed form. Without either, the original request arguments/body are
 * used as-is; mutating ctx.args in place does not change what
 * mock/legy/next receive, pass { args: ctx.args } after mutating.
 * @typedef {object} RpcDelegateOptions
 * @property {any} [args]
 * @property {ThriftStruct} [rawArgs]
 */

/**
 * Context handed to an RPC handler registered with mock.on(...).
 * In typed form (the default, when the RPC has a schema) args and
 * delegate results are field-name-keyed structs and a name-keyed
 * result struct may be returned directly; in fid form (typed: false,
 * or no schema for the RPC) everything is field-id-keyed / RpcResult.
 * The published types (types/index.d.ts) narrow Args/Results per
 * handler key; this JSDoc shape is the un-narrowed form.
 * @typedef {object} RpcContext
 * @property {string} service service name from the path ("talk",
 *   "square", "sync", "poll", "channel", "shop", "bot", "liff",
 *   "auth", "compact", or a mechanical first-segment name)
 * @property {string} method thrift method name ("getProfile")
 * @property {string} path RPC path ("/S4"; the inner path for /enc)
 * @property {boolean} enc arrived via the /enc encrypted transport
 *   (mock-key decrypted; ctx.legy() then throws, it cannot
 *   re-encrypt for the real legy)
 * @property {any} args decoded arguments: field-name-keyed in typed
 *   form (unknown fids keep numeric keys), field-id-keyed in fid form
 * @property {any} arg1 typed form: the fid-1 field's value, undefined
 *   when absent; fid form: args[1] ?? {} (most RPCs' request struct)
 * @property {ThriftStruct} rawArgs decoded arguments, field-id keyed
 *   (the conversion source in typed form; same object as args in
 *   fid form)
 * @property {boolean} typed whether this dispatch is in typed form
 * @property {string | undefined} authToken x-line-access (handler
 *   use only; never logged)
 * @property {Record<string, any>} state mock internal state (seed,
 *   messages, requestLog, ...); directly mutable
 * @property {any} instance the LegyMock itself (inject/admin
 *   methods, on/off, reset, ...)
 * @property {AbortSignal} [signal] aborts on client disconnect
 * @property {Record<string, string | string[] | undefined>} headers
 *   original request headers (outer headers for /enc)
 * @property {() => Promise<any>} next next handler in the chain, or
 *   the standard processing (default/defaults routing) at the end;
 *   runs at most once, repeat calls return the same promise. Result
 *   is name-keyed in typed form (exceptions as { e: {...} },
 *   appException as { appException }), RpcResult in fid form
 * @property {() => Promise<RpcResult>} nextRaw ctx.next() as RpcResult
 * @property {(options?: RpcDelegateOptions) => Promise<any>} mock
 *   builtin mock implementation; callable any number of times
 * @property {(options?: RpcDelegateOptions) => Promise<RpcResult>} mockRaw
 *   ctx.mock() as RpcResult (fid { args } replacement)
 * @property {(options?: RpcDelegateOptions) => Promise<any>} legy
 *   forward to the upstream legy and decode its response; callable
 *   any number of times (each call is a real request), throws on
 *   connection failure / timeout / non-thrift response
 * @property {(options?: RpcDelegateOptions) => Promise<RpcResult>} legyRaw
 *   ctx.legy() as RpcResult (fid { args } replacement)
 * @property {(namedOrFields: any) => any} result typed form: a
 *   name-keyed result struct (returned as-is for the dispatch to
 *   convert) or a legacy NestedArray ({ fields }); fid form:
 *   NestedArray success fields
 * @property {(code: number, reason: string) => RpcResult} exception
 *   service exception result (wire shape follows the service)
 */

/**
 * Typed handler context, narrowed by the handler key in the published
 * types. JSDoc mirror of MockCtx<Args, Results>.
 * @template [Args=any]
 * @template [Results=any]
 * @typedef {Omit<RpcContext, "args" | "arg1" | "next" | "mock" | "legy" | "result"> & {
 *   args: Args,
 *   arg1: any,
 *   next: () => Promise<Results>,
 *   mock: (options?: RpcDelegateOptions) => Promise<Results>,
 *   legy: (options?: RpcDelegateOptions) => Promise<Results>,
 *   result: (named: Results) => Results,
 * }} MockCtx
 */

/**
 * RPC handler: return a name-keyed result struct (typed form) or an
 * RpcResult to answer, undefined to pass to ctx.next(), or throw to
 * answer HTTP 500.
 * @typedef {(ctx: RpcContext) => Promise<RpcResult | Record<string, any> | undefined> | RpcResult | Record<string, any> | undefined} RpcHandler
 */

/**
 * config.js shape for defineConfig (runtime identity; this type is
 * for editor completion / checking). The mock/proxy sections are
 * consumed by the CLI, setup(mock) registers handlers before listen.
 * @typedef {object} MockConfig
 * @property {"mock" | "legy"} [default] standard processing for RPCs
 *   with no handler and for the end of a handler chain
 * @property {Record<string, "mock" | "legy">} [defaults] per-service
 *   ("square") or per-method ("talk.sendMessage") override of default
 * @property {boolean} [typed] field-name-keyed handler args/results
 *   (default true; false keeps the fid-keyed form)
 * @property {UpstreamOptions} [upstream]
 * @property {Record<string, any>} [mock] mock options (port, host,
 *   qrPinCode, email, password, log, ...)
 * @property {Record<string, any>} [proxy] proxy options (preset,
 *   host, connectPort, tlsPort, rules, defaultAction, hook, ...)
 * @property {(mock: any) => void | Promise<void>} [setup]
 */

export {};
