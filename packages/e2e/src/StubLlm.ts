/**
 * Local OpenAI-compatible stub model server for real-world dashboard tests.
 * Keeps chat streaming fast, free and deterministic while running through the
 * real `opencode2 serve` and `upkeep serve` SSE pipeline.
 */
import { Effect, Option, Predicate, Schema } from "effect";

const TextPart = Schema.Struct({
  type: Schema.String,
  text: Schema.optionalKey(Schema.String),
});

const Message = Schema.Struct({
  role: Schema.String,
  content: Schema.optionalKey(
    Schema.Union([Schema.String, Schema.Array(TextPart), Schema.Null]),
  ),
});

const ChatRequest = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  stream: Schema.optionalKey(Schema.Boolean),
  messages: Schema.optionalKey(Schema.Array(Message)),
});

const decodeChatRequest = Schema.decodeUnknownOption(ChatRequest);

interface SseDelta {
  readonly role?: string;
  readonly content?: string;
}

const extractLastUserText = (
  messages: ReadonlyArray<typeof Message.Type>,
): string => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index];

    if (entry === undefined || entry.role !== "user") continue;

    if (Predicate.isString(entry.content)) return entry.content.trim();

    if (Array.isArray(entry.content)) {
      const joined = entry.content
        .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
        .join("")
        .trim();

      if (joined !== "") return joined;
    }
  }

  return "ok";
};

const sseChunk = (
  id: string,
  model: string,
  delta: SseDelta,
  finishReason: string | null = null,
): string =>
  `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;

export interface StubLlm {
  readonly baseUrl: string;
  readonly port: number;
}

/** Start a local OpenAI-compatible stub server on an OS-assigned loopback port. */
export const startStubLlm = Effect.acquireRelease(
  Effect.sync(() => {
    let counter = 0;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);

        if (request.method === "GET" && url.pathname === "/v1/models") {
          return Response.json({
            object: "list",
            data: [{ id: "test-model", object: "model", owned_by: "stub" }],
          });
        }

        if (
          request.method === "POST" &&
          url.pathname === "/v1/chat/completions"
        ) {
          const raw: unknown = await request.json().catch(() => ({}));
          const parsed = decodeChatRequest(raw);

          const model = Option.isSome(parsed)
            ? (parsed.value.model ?? "test-model")
            : "test-model";

          const stream = Option.isSome(parsed)
            ? (parsed.value.stream ?? false)
            : false;

          const userText =
            Option.isSome(parsed) && parsed.value.messages !== undefined
              ? extractLastUserText(parsed.value.messages)
              : "ok";

          counter += 1;
          const id = `chatcmpl-stub-${counter}`;
          const replyFirst = "Stub reply: ";
          const replySecond = userText.slice(0, 120);

          if (!stream) {
            return Response.json({
              id,
              object: "chat.completion",
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: `${replyFirst}${replySecond}`,
                  },
                  finish_reason: "stop",
                },
              ],
              usage: {
                prompt_tokens: 10,
                completion_tokens: 8,
                total_tokens: 18,
              },
            });
          }

          const encoder = new TextEncoder();
          const longStream = userText.includes("STREAM_LONG");
          const highContext = userText.includes("HIGH_CONTEXT");
          const promptTokens = highContext ? 76_000 : 42_000;
          const completionTokens = 2_000;

          const body = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(
                encoder.encode(sseChunk(id, model, { role: "assistant" })),
              );

              if (longStream) {
                controller.enqueue(
                  encoder.encode(
                    sseChunk(id, model, {
                      content: "### Streaming responsiveness report\n\n",
                    }),
                  ),
                );

                for (let step = 0; step < 120; step += 1) {
                  const piece =
                    step % 15 === 0
                      ? `\n- Verified batch ${step} across \`packages/dashboard/src/upkeep-chat.ts\`.\n`
                      : `chunk_${step} `;

                  controller.enqueue(
                    encoder.encode(sseChunk(id, model, { content: piece })),
                  );

                  await new Promise((resolve) => {
                    setTimeout(resolve, 6);
                  });
                }

                controller.enqueue(
                  encoder.encode(
                    sseChunk(id, model, { content: "\n\nSTREAM_LONG_DONE" }),
                  ),
                );
              } else {
                controller.enqueue(
                  encoder.encode(sseChunk(id, model, { content: replyFirst })),
                );
                controller.enqueue(
                  encoder.encode(sseChunk(id, model, { content: replySecond })),
                );
              }

              controller.enqueue(
                encoder.encode(sseChunk(id, model, {}, "stop")),
              );
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    id,
                    object: "chat.completion.chunk",
                    created: Math.floor(Date.now() / 1000),
                    model,
                    choices: [],
                    usage: {
                      prompt_tokens: promptTokens,
                      completion_tokens: completionTokens,
                      total_tokens: promptTokens + completionTokens,
                    },
                  })}\n\n`,
                ),
              );
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          });

          return new Response(body, {
            headers: {
              "content-type": "text/event-stream",
              "cache-control": "no-cache",
            },
          });
        }

        return new Response("Not Found", { status: 404 });
      },
    });

    const port = server.port ?? 0;

    return {
      server,
      handle: {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        port,
      } satisfies StubLlm,
    };
  }),
  ({ server }) => Effect.promise(() => server.stop(true)),
).pipe(Effect.map(({ handle }) => handle));
