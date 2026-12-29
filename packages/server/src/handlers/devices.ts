import { Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { PushWeb } from "@opencode/core/push/web"
import { ServerAuth } from "../auth"
import { requestDevice } from "../middleware/authorization"

// Fork (see FORK.md): the devices paired with this server, listed and revoked one by one.
export const DevicesHandler = HttpApiBuilder.group(Api, "server.devices", (handlers) =>
  Effect.gen(function* () {
    const auth = yield* ServerAuth.Config
    const web = yield* PushWeb.Service
    return handlers
      .handle(
        "devices.list",
        Effect.fn("server.devices.list")(function* () {
          const current = yield* requestDevice(yield* HttpServerRequest.HttpServerRequest, auth)
          return {
            data: (auth.devices?.list() ?? []).map((device) => ({ ...device, current: device.id === current })),
          }
        }),
      )
      .handle("devices.revoke", (ctx) =>
        Effect.sync(() => auth.devices?.revoke(ctx.params.deviceID)).pipe(
          Effect.andThen(Effect.suspend(() => web.keep(ServerAuth.accesses(auth)))),
        ),
      )
  }),
)
