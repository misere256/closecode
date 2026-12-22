import { AccountRotation } from "@opencode/core/account-rotation"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

// Fork (see FORK.md): the order in which stored accounts take over a Session whose account reached a limit.
export const RotationHandler = HttpApiBuilder.group(Api, "server.rotation", (handlers) =>
  Effect.gen(function* () {
    return handlers
      .handle(
        "rotation.get",
        Effect.fn("server.rotation.get")(function* () {
          const rotation = yield* AccountRotation.Service
          return yield* response(rotation.info())
        }),
      )
      .handle(
        "rotation.update",
        Effect.fn("server.rotation.update")(function* (ctx) {
          const rotation = yield* AccountRotation.Service
          return yield* response(rotation.update(ctx.payload))
        }),
      )
  }),
)
