import { Effect } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { PushWeb } from "@opencode/core/push/web"
import { InvalidRequestError } from "@opencode/protocol/errors"
import { Api } from "../api"

// Fork (see FORK.md): the web app's push subscriptions.
export const WebPushHandler = HttpApiBuilder.group(Api, "server.webpush", (handlers) =>
  Effect.gen(function* () {
    const web = yield* PushWeb.Service
    return handlers
      .handle("webpush.key", () => web.publicKey().pipe(Effect.map((publicKey) => ({ data: { publicKey } }))))
      .handle("webpush.subscribe", (ctx) =>
        web.subscribe(ctx.payload).pipe(
          Effect.mapError((error) => new InvalidRequestError({ message: error.reason })),
          Effect.as(HttpApiSchema.NoContent.make()),
        ),
      )
      .handle("webpush.unsubscribe", (ctx) =>
        web.unsubscribe(ctx.query.endpoint).pipe(Effect.as(HttpApiSchema.NoContent.make())),
      )
  }),
)
