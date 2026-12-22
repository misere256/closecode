import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"

// Fork (see FORK.md): the devices paired with this server, each holding its own revocable access.

export const PairedDevice = Schema.Struct({
  id: Schema.String,
  // As the device's browser sent it when it redeemed its pairing code.
  userAgent: Schema.optional(Schema.String),
  // Where the device connected from when it paired, when the server could tell.
  address: Schema.optional(Schema.String),
  created: Schema.Number,
  lastSeen: Schema.Number,
  // Whether the request listing the devices came from this one.
  current: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "PairedDevice" })
export type PairedDevice = typeof PairedDevice.Type

export const DevicesGroup = HttpApiGroup.make("server.devices")
  .add(
    HttpApiEndpoint.get("devices.list", "/api/experimental/devices", {
      success: Schema.Struct({ data: Schema.Array(PairedDevice) }),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.devices.list",
        summary: "List paired devices",
        description:
          "Experimental: may change without compatibility guarantees. List the devices paired with this server through a pairing code, most recently seen first.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("devices.revoke", "/api/experimental/devices/:deviceID", {
      params: { deviceID: Schema.String },
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.devices.revoke",
        summary: "Revoke a paired device",
        description:
          "Experimental: may change without compatibility guarantees. Revoke a paired device: its token stops working at its next request. Revoking an unknown device does nothing.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "devices",
      description: "Experimental routes managing the devices paired with this server.",
    }),
  )
