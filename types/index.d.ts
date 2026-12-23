// Public type definitions for legy-mock-proxy (package "." entry,
// src/server.mjs). Hand-written to match CONFIG-DESIGN.md; the known
// handler-key list lives in ./rpc-keys.d.ts (generated, do not edit
// by hand — run `npm run gen:rpc-keys`).

import type { Server } from "node:http";
import type { KnownRpcKey, RpcKey, RpcService } from "./rpc-keys.js";

export type { KnownRpcKey, RpcKey, RpcService };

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

/** Context passed to an RPC handler registered with mock.on(). */
export interface RpcContext {
	/** Service name decided by the request path, e.g. "talk". */
	service: RpcService | (string & {});
	/** Thrift method name, e.g. "getProfile". */
	method: string;
	/** Request path (inner path when it arrived via /enc), e.g. "/S4". */
	path: string;
	/** Whether the RPC arrived via /enc. */
	enc: boolean;
	/** Decoded argument struct, keyed by field id. */
	args: ThriftStruct;
	/** args[1] ?? {} — the first argument of most RPCs. */
	arg1: any;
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
	/** Next handler, or the standard handling at the chain end.
	 * Runs once; repeated calls return the same promise. */
	next: () => Promise<RpcResult>;
	/** Built-in mock implementation, optionally with replaced args. */
	mock: (options?: { args?: ThriftStruct }) => Promise<RpcResult>;
	/** Forward to the real legy and return its decoded response,
	 * optionally with replaced args (body is re-encoded). Throws on
	 * connection failure / timeout / non-thrift response, and for
	 * /enc RPCs (cannot re-encrypt for the real legy). */
	legy: (options?: { args?: ThriftStruct }) => Promise<RpcResult>;
	/** Build a success result from NestedArray fields. */
	result: (fields: NestedArray) => RpcResult;
	/** Build a thrift exception result. */
	exception: (code: number, reason: string) => RpcResult;
}

/**
 * RPC handler. Return an RpcResult to answer, or undefined to pass
 * to the next handler / standard handling. Throwing answers 500.
 */
export type RpcHandler = (
	ctx: RpcContext,
) => Promise<RpcResult | undefined> | RpcResult | undefined;

/** config.js shape (see CONFIG-DESIGN.md). All sections optional. */
export interface MockConfig {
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
		hook?: {
			onRequest?: (ctx: Record<string, any>) => void | Promise<void>;
			onResponse?: (ctx: Record<string, any>) => void | Promise<void>;
		};
		allow?: string[];
		/** Capture file path (NDJSON flow log). */
		capture?: string;
		captureBodies?: boolean;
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
		Pick<LegyMockOptions, "default" | "defaults" | "upstream">;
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
	 */
	on(key: RpcKey, handler: RpcHandler): () => void;
	off(key: RpcKey, handler: RpcHandler): void;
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
