// Public type definitions for legy-mock-proxy (package "." entry,
// src/server.mjs). Hand-written to match CONFIG-DESIGN.md and
// TYPED-THRIFT-DESIGN.md; the known handler-key list lives in
// ./rpc-keys.d.ts and the key -> [args, result] type map in
// ./rpc-typed.d.ts (both generated, do not edit by hand). The
// args/result struct types themselves come from
// @evex-dev/linejs-types via `import type` only — nothing from that
// package is loaded at runtime.

import type { Server } from "node:http";
import type { KnownRpcKey, RpcKey, RpcService } from "./rpc-keys.js";
import type { RpcTypeMap, TypedRpcKey } from "./rpc-typed.js";

export type { KnownRpcKey, RpcKey, RpcService, RpcTypeMap, TypedRpcKey };

/** Thrift field tuple: [thriftType, fieldId, value]. */
export type ThriftField = [number, number, any];

/** NestedArray field list, the mock's internal result shape. */
export type NestedArray = ThriftField[];

/** Decoded thrift struct: plain object keyed by field id. */
export type ThriftStruct = Record<number, any>;

/**
 * RPC handler result: success fields, or an exception.
 * exceptionFields overrides the default TalkException shape
 * (Square/Channel services have their own exception structs);
 * appException is a TApplicationException [message, type].
 */
export interface RpcResult {
	fields?: NestedArray;
	exception?: [number, string];
	exceptionFields?: NestedArray;
	appException?: [string, number];
}

/** Where an RPC with no (further) handler goes. */
export type RpcDefault = "mock" | "legy";

/**
 * Recursively optional struct. The linejs-types interfaces mark
 * every field required, but thrift fields are all optional on the
 * wire, so values a handler constructs (a result struct, replaced
 * args) may omit fields at any depth; omitted fields are not sent.
 * Binary (Uint8Array/Buffer) and primitive/enum leaves stay as-is.
 */
export type DeepPartial<T> = T extends Uint8Array
	? T
	: T extends readonly (infer U)[]
		? DeepPartial<U>[]
		: T extends object
			? { [K in keyof T]?: DeepPartial<T[K]> }
			: T;

/** Real-legy upstream for ctx.legy() / default: "legy" forwarding. */
export interface UpstreamOptions {
	protocol?: "https" | "http";
	host?: string;
	port?: number;
	/** Skip TLS certificate verification for the upstream. */
	insecure?: boolean;
	timeoutMs?: number;
}

/** Options for createLegyMock() / new LegyMock(). */
export interface LegyMockOptions {
	qrPinCode?: string;
	email?: string;
	password?: string;
	emailPinCode?: string;
	acceptQrCertificate?: boolean;
	forceRefreshOnce?: boolean;
	log?: boolean;
	/** Standard handling for RPCs without a handler (default "mock"). */
	default?: RpcDefault;
	/** Per-service / per-"service.method" overrides of `default`. */
	defaults?: Record<string, RpcDefault>;
	upstream?: UpstreamOptions;
	/**
	 * Name-keyed (typed) thrift conversion for handler ctx/args and
	 * results. Default true: ctx.args is the args struct keyed by
	 * field name, and ctx.mock()/legy()/next() resolve to the
	 * name-keyed result struct (see MockCtx). Set false for the
	 * field-id-keyed form throughout (see RpcContext). Methods with
	 * no schema fall back to the field-id form either way; check
	 * ctx.typed inside the handler.
	 */
	typed?: boolean;
}

/**
 * Mock internal state (seed data + runtime maps/logs). Handlers may
 * read and mutate it directly via ctx.state / mock.state; the shape
 * is deliberately loose beyond the major properties.
 */
export interface MockState {
	profile: Record<string, any>;
	friends: Record<string, any>[];
	chats: Record<string, any>[];
	messages: Record<string, any>[];
	squares: Record<string, any>[];
	squareChats: Record<string, any>[];
	squareMembers: Record<string, any>[];
	squareBots: Record<string, any>[];
	squareMessages: Record<string, any>[];
	notes: Record<string, any>[];
	albums: Record<string, any>[];
	tokens: Map<string, { kind: string; mid: string }>;
	refreshTokens: Map<string, { mid: string }>;
	sessions: Map<string, { pinCode: string; nonce: string; verified?: boolean }>;
	certificates: Set<string>;
	operations: Record<string, any>[];
	revision: number;
	messageSeq: bigint;
	obsObjects: Map<string, Record<string, any>>;
	obsSeq: number;
	selfE2EEKeys: Record<string, any>[];
	friendE2EEKeys: Map<string, Record<string, any>>;
	requestLog: Record<string, any>[];
	squareEvents: Record<string, any>[];
	squareEventSeq: number;
	channelTokens: Set<string>;
	liffShares: any[];
	announcements: Map<string, Record<string, any>[]>;
	qrLogin: Record<string, any>;
	[key: string]: any;
}

/** Fields common to RpcContext and MockCtx. */
interface RpcContextBase {
	/** Service name decided by the request path, e.g. "talk". */
	service: RpcService | (string & {});
	/** Thrift method name, e.g. "getProfile". */
	method: string;
	/** Request path (inner path when it arrived via /enc), e.g. "/S4". */
	path: string;
	/** Whether the RPC arrived via /enc. */
	enc: boolean;
	/** x-line-access value. Handler-local; never logged. */
	authToken?: string;
	/** Mock internal state, directly mutable. */
	state: MockState;
	/** The LegyMock instance (inject* methods etc.). */
	instance: LegyMock;
	/** Aborted when the client disconnects. */
	signal?: AbortSignal;
	/** Original request headers (used for legy forwarding; not logged). */
	headers: Record<string, string | string[] | undefined>;
	/** Build a thrift exception result (service-specific wire shape). */
	exception: (code: number, reason: string) => RpcResult;
}

/**
 * Context passed to an RPC handler in the field-id form: when the
 * mock was created with `typed: false`, when the method has no
 * schema to convert with, and for wildcard / unknown handler keys
 * (where the args/result types cannot be narrowed from the key —
 * note the runtime still converts when a schema exists, so check
 * ctx.typed; ctx.args then holds name keys despite this type).
 */
export interface RpcContext extends RpcContextBase {
	/** Decoded argument struct, keyed by field id. */
	args: ThriftStruct;
	/** args[1] ?? {} — the first argument of most RPCs. */
	arg1: any;
	/** The argument struct before any name-key conversion, keyed by
	 * field id. Same object as args when ctx.typed is false. */
	rawArgs: ThriftStruct;
	/** Whether args/results are in the name-keyed (typed) form. */
	typed: boolean;
	/** Next handler, or the standard handling at the chain end.
	 * Runs once; repeated calls return the same promise. */
	next: () => Promise<RpcResult>;
	/** Built-in mock implementation, optionally with replaced args
	 * (field-id-keyed; `rawArgs` is accepted as an alias). */
	mock: (options?: {
		args?: ThriftStruct;
		rawArgs?: ThriftStruct;
	}) => Promise<RpcResult>;
	/** Forward to the real legy and return its decoded response,
	 * optionally with replaced args (body is re-encoded). Throws on
	 * connection failure / timeout / non-thrift response, and for
	 * /enc RPCs (cannot re-encrypt for the real legy). */
	legy: (options?: {
		args?: ThriftStruct;
		rawArgs?: ThriftStruct;
	}) => Promise<RpcResult>;
	/** next() in the raw NestedArray form. Same as next() here. */
	nextRaw: () => Promise<RpcResult>;
	/** mock() in the raw NestedArray form. Same as mock() here. */
	mockRaw: (options?: {
		args?: ThriftStruct;
		rawArgs?: ThriftStruct;
	}) => Promise<RpcResult>;
	/** legy() in the raw NestedArray form. Same as legy() here. */
	legyRaw: (options?: {
		args?: ThriftStruct;
		rawArgs?: ThriftStruct;
	}) => Promise<RpcResult>;
	/** Build a success result from NestedArray fields. */
	result: (fields: NestedArray) => RpcResult;
}

/**
 * Context passed to an RPC handler in the name-keyed (typed) form,
 * the default. mock.on() infers Args/Results from the handler key
 * via RpcTypeMap, e.g. "talk.getProfile" gives
 * MockCtx<getProfile_args, getProfile_result>; the struct types
 * come from @evex-dev/linejs-types (import type only).
 *
 * Conversion notes: nested structs and list/set/map elements are
 * converted recursively; enums are name strings (unknown values
 * stay numeric); binary stays Buffer, i64 stays number | bigint.
 * Fields whose field id is not in the schema are kept alongside
 * under their numeric key (not represented in Args/Results) and
 * round-trip to the wire if left in a returned result. Struct
 * fields are all optional on the wire even where the linejs-types
 * interface marks them required, so a field may be undefined at
 * runtime. A TApplicationException response is returned as
 * `{ appException: [message, type] }`, outside the Results type.
 */
export interface MockCtx<Args = ThriftStruct, Results = RpcResult>
	extends RpcContextBase {
	/** Argument struct keyed by field name. */
	args: Args;
	/** Value of the field-id-1 field, or undefined when absent. */
	arg1: Args[keyof Args] | undefined;
	/** The argument struct before conversion, keyed by field id. */
	rawArgs: ThriftStruct;
	/** Whether args/results are in the name-keyed (typed) form.
	 * False when the method has no schema or conversion fell back;
	 * args is then field-id-keyed despite the Args type. */
	typed: boolean;
	/** Next handler, or the standard handling at the chain end,
	 * as a name-keyed result struct. Runs once; repeated calls
	 * return the same promise. Exception responses resolve as
	 * `{ e: { ... } }`, they do not throw. */
	next: () => Promise<Results>;
	/** Built-in mock implementation as a name-keyed result struct,
	 * optionally with replaced args: name-keyed via `args`, or
	 * field-id-keyed via `rawArgs`. */
	mock: (options?: {
		args?: DeepPartial<Args>;
		rawArgs?: ThriftStruct;
	}) => Promise<Results>;
	/** Forward to the real legy and return its response as a
	 * name-keyed result struct, optionally with replaced args
	 * (name-keyed via `args`, field-id-keyed via `rawArgs`; the
	 * body is re-encoded). Throws on connection failure / timeout /
	 * non-thrift response, and for /enc RPCs (cannot re-encrypt
	 * for the real legy). */
	legy: (options?: {
		args?: DeepPartial<Args>;
		rawArgs?: ThriftStruct;
	}) => Promise<Results>;
	/** next() in the raw NestedArray (RpcResult) form. */
	nextRaw: () => Promise<RpcResult>;
	/** mock() in the raw NestedArray (RpcResult) form; replaced
	 * args are field-id-keyed (`args`, or its alias `rawArgs`). */
	mockRaw: (options?: {
		args?: ThriftStruct;
		rawArgs?: ThriftStruct;
	}) => Promise<RpcResult>;
	/** legy() in the raw NestedArray (RpcResult) form; replaced
	 * args are field-id-keyed (`args`, or its alias `rawArgs`). */
	legyRaw: (options?: {
		args?: ThriftStruct;
		rawArgs?: ThriftStruct;
	}) => Promise<RpcResult>;
	/** Wrap a name-keyed result struct (equivalent to returning it
	 * directly), or build a success result from NestedArray fields. */
	result: {
		(result: DeepPartial<Results>): Results;
		(fields: NestedArray): RpcResult;
	};
}

/**
 * RPC handler in the field-id form. Return an RpcResult to answer,
 * or undefined to pass to the next handler / standard handling.
 * Throwing answers 500.
 */
export type RpcHandler = (
	ctx: RpcContext,
) => Promise<RpcResult | undefined> | RpcResult | undefined;

/**
 * RPC handler in the name-keyed (typed) form. Return a name-keyed
 * result struct (e.g. `{ success: { ... } }` or `{ e: { ... } }`;
 * fields may be omitted at any depth), an RpcResult, or undefined
 * to pass to the next handler / standard handling. Throwing
 * answers 500.
 */
export type TypedRpcHandler<Args, Results> = (
	ctx: MockCtx<Args, Results>,
) =>
	| Promise<DeepPartial<Results> | RpcResult | undefined>
	| DeepPartial<Results>
	| RpcResult
	| undefined;

/** Typed handler for a known key, with Args/Results from RpcTypeMap. */
export type RpcHandlerFor<K extends TypedRpcKey> = TypedRpcHandler<
	RpcTypeMap[K][0],
	RpcTypeMap[K][1]
>;

/**
 * One /PUSH/ frame, for proxy hook onPushFrame. Called for every
 * frame in both directions. Returning a Buffer replaces the payload
 * and returning null drops the frame, but only for type 4 (push /
 * push ack, e.g. the Square wakeup) and unknown types; for the
 * control / sign-on types 0-3 the return value is ignored.
 */
export interface PushFrameContext {
	host: string;
	path: string;
	direction: "request" | "response";
	/** 0 status, 1 ping/ack, 2 sign-on request, 3 sign-on response,
	 * 4 push/ack, anything else unknown. */
	type: number;
	/** Frame payload (a copy; return a Buffer to replace it). */
	payload: Buffer;
}

/**
 * One completed /PUSH/ sign-on response, for proxy hook onSync.
 * result is the whole name-keyed result struct (sync_result:
 * `{ success: { operationResponse: { operations: [...] } } }`,
 * SquareService_fetchMyEvents_result:
 * `{ success: { events: [...], syncToken } }`); request is the
 * whole name-keyed args struct (`{ request: { lastRevision, ... } }`)
 * or null when the sign-on request was not observed / did not
 * decode; raw is the fid-keyed result. For an unknown serviceType
 * (no schema) result/request stay fid-keyed.
 *
 * Mutate ctx.result in place (dropping/injecting operations is
 * removing/adding array elements; revision consistency is the
 * hook's responsibility), return a replacement result object,
 * return null to drop the response, or return undefined with no
 * mutation to pass the original frames through byte-for-byte.
 * Throwing passes the original response through (fail-open).
 * Rewritten responses are re-sent as TCompact even when the
 * original was TMoreCompact.
 */
export interface PushSyncContext {
	host: string;
	path: string;
	/** "talk" (serviceType 5/8), "square" (3), else the numeric
	 * serviceType, or null when the request was not observed. */
	service: "talk" | "square" | number | null;
	serviceType: number | null;
	requestId: number;
	request: Record<string, any> | null;
	result: Record<string, any>;
	raw: Record<string, any>;
}

/** Proxy hook object (config.js `proxy.hook` / `--hook` file exports). */
export interface ProxyHook {
	onRequest?: (ctx: Record<string, any>) => void | Promise<void>;
	onResponse?: (ctx: Record<string, any>) => void | Promise<void>;
	/** Rewrite upstream-bound /PUSH/ sync responses. */
	onSync?: (
		ctx: PushSyncContext,
	) => void | Record<string, any> | null | Promise<void | Record<string, any> | null>;
	/** Observe / rewrite individual /PUSH/ frames. */
	onPushFrame?: (
		ctx: PushFrameContext,
	) => void | Buffer | null | Promise<void | Buffer | null>;
}

/** config.js shape (see CONFIG-DESIGN.md). All sections optional. */
export interface MockConfig {
	/**
	 * Name-keyed (typed) thrift conversion for handler ctx/args and
	 * results. Default true; set false for the field-id-keyed form
	 * throughout. See LegyMockOptions.typed / MockCtx.
	 */
	typed?: boolean;
	/** Standard handling for RPCs without a handler (default "mock"). */
	default?: RpcDefault;
	/** Per-service / per-"service.method" overrides of `default`. */
	defaults?: Record<string, RpcDefault>;
	upstream?: UpstreamOptions;
	mock?: {
		port?: number;
		host?: string;
		qrPinCode?: string;
		email?: string;
		password?: string;
		emailPinCode?: string;
		log?: boolean;
		acceptQrCertificate?: boolean;
		forceRefreshOnce?: boolean;
	};
	/** MITM proxy section; omit to not start the proxy. */
	proxy?: {
		preset?: "all-mock" | "observe" | "hybrid";
		/** Same rule objects as the legacy rules.json `rules` array. */
		rules?: unknown[];
		defaultAction?: string;
		host?: string;
		connectPort?: number;
		tlsPort?: number;
		hook?: ProxyHook;
		allow?: string[];
		/** Capture file path (NDJSON flow log). */
		capture?: string;
		captureBodies?: boolean;
		/**
		 * Directory for per-RPC decoded thrift JSON capture files
		 * ("YYYYMMDDTHHMMSS.mmm_<service>.<method>.json", created when
		 * missing). Independent of `capture`/`captureBodies`.
		 */
		captureThriftDir?: string;
		unmaskTokens?: boolean;
		adminToken?: string;
		upstreamMap?: Record<string, string>;
		upstreamInsecure?: boolean;
		dataDir?: string;
	};
	/** Called before listen; register handlers here. May be async. */
	setup?: (mock: LegyMock) => void | Promise<void>;
}

export class LegyMock {
	constructor(options?: LegyMockOptions);
	/** Effective options (defaults filled in for the login fields). */
	options: Required<
		Pick<
			LegyMockOptions,
			| "qrPinCode"
			| "email"
			| "password"
			| "emailPinCode"
			| "acceptQrCertificate"
			| "forceRefreshOnce"
			| "log"
		>
	> &
		Pick<LegyMockOptions, "default" | "defaults" | "upstream" | "typed">;
	state: MockState;
	http: Server;
	legyKeys: { publicKeyPem: string; privateKeyPem: string };
	rsaKeys: Record<string, any>;
	/** Bound port after listen(). */
	port: number;
	host: string;
	baseUrl: string;

	/**
	 * Register an RPC handler. Key is "service.method", "service.*",
	 * or "*"; multiple handlers per key chain in registration order
	 * via ctx.next(). Returns an unregister function. Handlers
	 * survive reset().
	 *
	 * For a key in RpcTypeMap the handler ctx is inferred as
	 * MockCtx<Args, Results> for that method (name-keyed args and
	 * results; conversion is on unless the mock was created with
	 * `typed: false`). Wildcard and unknown keys get the
	 * field-id-form RpcContext type.
	 */
	on<K extends TypedRpcKey>(key: K, handler: RpcHandlerFor<K>): () => void;
	on(key: RpcKey, handler: RpcHandler): () => void;
	/** Unregister a handler. Returns whether one was removed. */
	off<K extends TypedRpcKey>(key: K, handler: RpcHandlerFor<K>): boolean;
	off(key: RpcKey, handler: RpcHandler): boolean;
	listen(port?: number, host?: string): Promise<LegyMock>;
	close(): Promise<void>;
	/** Reset mock state to the seed (handlers are kept). */
	reset(): void;

	// QR login control / event injection (also exposed via the
	// /__mock__/ admin API). Parameter shapes are loose on purpose.
	approveQrLogin(target?: string): any;
	setQrLoginControl(input: Record<string, any>): any;
	injectReaction(options?: Record<string, any>): any;
	injectMessage(options: Record<string, any>): any;
	injectUnsend(options?: Record<string, any>): any;
	injectSquareMessage(options: Record<string, any>): any;
	injectSquareRead(options: Record<string, any>): any;
	injectSquareReaction(options?: Record<string, any>): any;
	injectOperation(options: Record<string, any>): any;
	injectChatDetail(options: Record<string, any>): any;
	injectContactDetail(options: Record<string, any>): any;
	injectSquareChatDetail(options: Record<string, any>): any;
}

export function createLegyMock(options?: LegyMockOptions): LegyMock;

/** Identity function that types a config.js default export. */
export function defineConfig<T extends MockConfig>(config: T): T;

/** Service name for an RPC request path ("/S4" -> "talk", ...). */
export function serviceForPath(path: string): RpcService | (string & {});

/** Service name -> RPC path(s) correspondence table. */
export const SERVICE_PATHS: Readonly<
	Record<RpcService, string | readonly string[]>
>;

export const NOTE_CHANNEL_ID: string;
export const SQUARE_NOTE_CHANNEL_ID: string;
export const ALBUM_CHANNEL_ID: string;
export const DEFAULT_ENCRYPTED_ACCESS_TOKEN_TTL_SECONDS: number;
export const QR_LOGIN_MODES: readonly ["immediate", "manual", "expired"];
export const DEFAULT_QR_LONG_POLLING_MAX_COUNT: number;
export const DEFAULT_QR_LONG_POLLING_INTERVAL_SEC: number;
