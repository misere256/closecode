import { AccountUsage } from "@opencode/core/account-usage"
import { UsageLimits } from "@opencode/core/usage-limits"
import { ServiceUnavailableError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

export const UsageHandler = HttpApiBuilder.group(Api, "server.usage", (handlers) =>
  Effect.gen(function* () {
    return handlers
      .handle(
        "usage.limits",
        Effect.fn("server.usage.limits")(function* () {
          const limits = yield* UsageLimits.Service
          return yield* response(
            limits.get().pipe(
              Effect.map((info) => info ?? null),
              Effect.mapError((error) => new ServiceUnavailableError({ message: error.message, service: "opencode" })),
            ),
          )
        }),
      )
      .handle(
        "usage.accounts",
        // Fork (see FORK.md): each stored account's limits, for the sidebar's account meters.
        Effect.fn("server.usage.accounts")(function* (ctx) {
          const usage = yield* AccountUsage.Service
          if (ctx.query.read) yield* usage.read(ctx.query.read)
          yield* usage.settle()
          return yield* response(usage.list())
        }),
      )
  }),
)
