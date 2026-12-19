/**
 * The ops table: one row per tag of `ServerRpcs`, built from the contract so
 * an operation is added in one place. The CLI generates its `<service> <op>`
 * commands from it and the agent tools manifest names its rows, so neither
 * keeps a list of its own.
 */
import type { TokenScope } from "@upkeep/api/infra/Schema";
import { ServerRpcs } from "@upkeep/api/server";
import { Schema, SchemaAST } from "effect";
import { RpcSchema } from "effect/rpc";
import { scopesOf } from "./scopes.ts";

export interface Operation {
  /** `<service>.<op>`, the contract's tag. */
  readonly tag: string;
  readonly service: string;
  readonly op: string;
  readonly payload: Schema.Top;
  readonly success: Schema.Top;
  readonly error: Schema.Top;
  /** The success is a stream of items rather than one value. */
  readonly stream: boolean;
  /** Whether the payload takes an optional `key`, which makes a retry return the first result. */
  readonly keyed: boolean;
  /** The operation takes no input at all. */
  readonly empty: boolean;
  /** The scopes that may call it, as a hint; the server is the guard. */
  readonly scopes: ReadonlyArray<TokenScope>;
  readonly description: string;
}

const fieldsOf = (schema: Schema.Top) => {
  const ast = SchemaAST.toEncoded(schema.ast);

  return SchemaAST.isObjects(ast) ? ast.propertySignatures : [];
};

const takesOptionalKey = (payload: Schema.Top) =>
  fieldsOf(payload).some(
    (field) => field.name === "key" && field.type.context?.isOptional === true,
  );

/** The contract gives the operation no payload: its input is `null`, not `{}`. */
const takesNothing = (payload: Schema.Top) =>
  SchemaAST.isVoid(SchemaAST.toEncoded(payload.ast));

const sentence = (service: string, op: string) => `${service} ${op}`;

/** A stream operation's rows are its items, and its failures are the call's or the stream's. */
const outputsOf = (rpc: ServerRpcRow) =>
  RpcSchema.isStreamSchema(rpc.successSchema)
    ? {
        success: rpc.successSchema.success,
        error: Schema.Union([rpc.errorSchema, rpc.successSchema.error]),
      }
    : { success: rpc.successSchema, error: rpc.errorSchema };

const make = (tag: string, rpc: ServerRpcRow): Operation => {
  const dot = tag.indexOf(".");
  const service = tag.slice(0, dot);
  const op = tag.slice(dot + 1);
  const outputs = outputsOf(rpc);

  return {
    tag,
    service,
    op,
    payload: rpc.payloadSchema,
    success: outputs.success,
    error: outputs.error,
    stream: RpcSchema.isStreamSchema(rpc.successSchema),
    keyed: takesOptionalKey(rpc.payloadSchema),
    empty: takesNothing(rpc.payloadSchema),
    scopes: scopesOf(tag),
    description:
      SchemaAST.resolveDescription(rpc.payloadSchema.ast) ??
      sentence(service, op),
  };
};

type ServerRpcRow = {
  readonly payloadSchema: Schema.Top;
  readonly successSchema: Schema.Top;
  readonly errorSchema: Schema.Top;
};

/** Every operation the server answers, in the contract's order. */
export const operations: ReadonlyArray<Operation> = [
  ...ServerRpcs.requests,
].map(([tag, rpc]) => make(tag, rpc));

const byTag = new Map(
  operations.map((operation) => [operation.tag, operation]),
);

export const find = (tag: string): Operation | undefined => byTag.get(tag);

/** The services, in order, each with its operations. */
export const services: ReadonlyArray<
  readonly [string, ReadonlyArray<Operation>]
> = [...Map.groupBy(operations, (operation) => operation.service)];
