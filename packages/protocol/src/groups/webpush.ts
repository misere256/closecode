import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { InvalidRequestError } from "../errors.js"

// Fork (see FORK.md): notifications for the web app installed on a phone's home screen, through Web Push.

export const WebPushKey = Schema.Struct({ publicKey: Schema.String }).annotate({ identifier: "WebPushKey" })

export const WebPushSubscription = Schema.Struct({
  endpoint: Schema.String,
  keys: Schema.Struct({ p256dh: Schema.String, auth: Schema.String }),
  name: Schema.optional(Schema.String),
}).annotate({ identifier: "WebPushSubscription" })

export const WebPushGroup = HttpApiGroup.make("server.webpush")
  .add(
    HttpApiEndpoint.get("webpush.key", "/api/experimental/webpush", {
      success: Schema.Struct({ data: WebPushKey }),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.webpush.key",
        summary: "Get the Web Push key",
        description:
          "Experimental: may change without compatibility guarantees. The server's VAPID public key, which a browser subscribes with.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.put("webpush.subscribe", "/api/experimental/webpush", {
      payload: WebPushSubscription,
      success: HttpApiSchema.NoContent,
      error: InvalidRequestError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.webpush.subscribe",
        summary: "Subscribe a browser to notifications",
        description:
          "Experimental: may change without compatibility guarantees. Save a browser's push subscription; the server then sends it the same notifications as the phone app. Saving the same endpoint again replaces it.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("webpush.unsubscribe", "/api/experimental/webpush", {
      query: { endpoint: Schema.String },
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.webpush.unsubscribe",
        summary: "Unsubscribe a browser from notifications",
        description:
          "Experimental: may change without compatibility guarantees. Forget a browser's push subscription. Forgetting an unknown endpoint does nothing.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "webpush",
      description: "Experimental routes for notifications to the web app through Web Push.",
    }),
  )
