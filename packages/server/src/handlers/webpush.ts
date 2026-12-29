import { Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { PushWeb } from "@opencode/core/push/web"
import { InvalidRequestError } from "@opencode/protocol/errors"
import { Api } from "../api"
import { ServerAuth } from "../auth"
import { requestDevice } from "../middleware/authorization"

// Fork (see FORK.md): the web app's push subscriptions.
export const WebPushHandler = HttpApiBuilder.group(Api, "server.webpush", (handlers) =>
  Effect.gen(function* () {
    const web = yield* PushWeb.Service
    const auth = yield* ServerAuth.Config
    // The password may have changed since the server last ran.
    yield* web.keep(ServerAuth.accesses(auth))
    return handlers
      .handle("webpush.key", () => web.publicKey().pipe(Effect.map((publicKey) => ({ data: { publicKey } }))))
      .handle(
        "webpush.subscribe",
        Effect.fn("server.webpush.subscribe")(function* (ctx) {
          const device = yield* requestDevice(yield* HttpServerRequest.HttpServerRequest, auth)
          yield* web
            .subscribe(ctx.payload, ServerAuth.access(auth, device))
            .pipe(Effect.mapError((error) => new InvalidRequestError({ message: error.reason })))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle("webpush.unsubscribe", (ctx) =>
        web.unsubscribe(ctx.query.endpoint).pipe(Effect.as(HttpApiSchema.NoContent.make())),
      )
  }),
)
