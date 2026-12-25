// Type-level tests for the typed (name-keyed) handler API.
// Checked by `npm run typecheck` (strict tsc over this file and
// types/index.d.ts); nothing here runs. @ts-expect-error lines are
// the assertions that inference actually narrowed the types — if a
// ctx degenerates to any, the unused directive fails the check.

import {
	createLegyMock,
	defineConfig,
	type MockCtx,
	type RpcContext,
	type RpcHandlerFor,
	type RpcResult,
	type TypedRpcKey,
} from "legy-mock-proxy";
import type {
	getProfile_args,
	getProfile_result,
} from "@evex-dev/linejs-types";

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false;
type Expect<T extends true> = T;

// The generated map carries the linejs-types structs for the key.
type _Args = Expect<
	Equal<
		Parameters<RpcHandlerFor<"talk.getProfile">>[0],
		MockCtx<getProfile_args, getProfile_result>
	>
>;
type _Key = Expect<Equal<"talk.getProfile" extends TypedRpcKey ? true : false, true>>;

const mock = createLegyMock(); // typed defaults to true
createLegyMock({ typed: false });
defineConfig({
	typed: true,
	setup(m) {
		m.on("talk.getProfile", (ctx) => ctx.next());
	},
});

// Typed key: ctx is inferred as MockCtx<getProfile_args,
// getProfile_result> with no annotation.
mock.on("talk.getProfile", async (ctx) => {
	const syncReason = ctx.args.syncReason; // enum name | numeric
	// @ts-expect-error syncReason is an enum, not a plain number
	const asNumber: number = syncReason;
	// @ts-expect-error unknown field name on the args struct
	ctx.args.noSuchField;
	const arg1 = ctx.arg1; // fid-1 value | undefined
	const raw: Record<number, any> = ctx.rawArgs;
	const typed: boolean = ctx.typed;

	const res = await ctx.mock(); // getProfile_result, name-keyed
	const displayName: string = res.success.displayName;
	res.success.displayName = "改名";
	const viaLegy = await ctx.legy({ args: { syncReason: "INTERNAL" } });
	const viaNext = await ctx.next();
	const rawResult: RpcResult = await ctx.mockRaw();
	const rawLegy: RpcResult = await ctx.legyRaw({ rawArgs: { 1: 7 } });
	const rawNext: RpcResult = await ctx.nextRaw();
	void [asNumber, arg1, raw, typed, displayName, viaLegy, viaNext];
	void [rawResult, rawLegy, rawNext];

	// @ts-expect-error replaced args are name-keyed, checked by field
	await ctx.mock({ args: { syncReason: 12345 } });
	return res;
});

// @ts-expect-error result field types are checked
mock.on("talk.getProfile", () => ({ success: { displayName: 123 } }));

// Partial name-keyed results and the exception shape type-check.
mock.on("talk.getProfile", () => ({ e: { code: 1, reason: "blocked" } }));
mock.on("talk.getProfile", (ctx) => ctx.result({ success: { displayName: "x" } }));
mock.on("talk.getProfile", (ctx) => ctx.exception(404, "nope"));
mock.on("talk.getProfile", () => undefined);
// The raw RpcResult form is still accepted from a typed handler.
mock.on("talk.getProfile", () => ({ fields: [[11, 0, "x"]] }));

// Square key resolves through the SquareService_-prefixed structs.
mock.on("square.fetchMyEvents", async (ctx) => {
	const request = ctx.args.request;
	const res = await ctx.mock();
	void [request, res.success];
	return res;
});

// Wildcard and unknown keys keep the field-id RpcContext type.
mock.on("square.*", async (ctx) => {
	const ctxCheck: RpcContext = ctx;
	const fidArgs: Record<number, any> = ctx.args;
	// @ts-expect-error wildcard ctx is not narrowed to a MockCtx
	const typedCtx: MockCtx<getProfile_args, getProfile_result> = ctx;
	void typedCtx;
	void [ctxCheck, fidArgs];
	return ctx.mock();
});
mock.on("talk.noSuchMethod", (ctx) => ctx.next());

// off() returns boolean and accepts the typed handler shape.
const handler: RpcHandlerFor<"talk.getProfile"> = (ctx) => ctx.next();
const unregister: () => void = mock.on("talk.getProfile", handler);
const removed: boolean = mock.off("talk.getProfile", handler);
void [unregister, removed];
