import { AccountRotation } from "@opencode/schema/account-rotation"
import { Location } from "@opencode/schema/location"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

// Fork (see FORK.md): the order in which stored accounts take over a Session whose account reached a limit.
export const RotationGroup = HttpApiGroup.make("server.rotation")
  .add(
    HttpApiEndpoint.get("rotation.get", "/api/experimental/rotation", {
      query: LocationQuery,
      success: Location.response(AccountRotation.Info),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.rotation.get",
          summary: "Get account rotation",
          description:
            "Experimental: may change without compatibility guarantees. Every stored account of a provider that serves models, in the order they take over a Session whose account reached a limit, with whether each may take over, the model it serves with, and its current limit.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.put("rotation.update", "/api/experimental/rotation", {
      query: LocationQuery,
      payload: AccountRotation.Update,
      success: Location.response(AccountRotation.Info),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.rotation.update",
          summary: "Update account rotation",
          description:
            "Experimental: may change without compatibility guarantees. Change the rotation order, whether each account may take over, the model it serves with, and the accounts of the agents named. Whatever is left out stays as it is.",
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "rotation",
      description: "Experimental routes for automatic account rotation.",
    }),
  )
