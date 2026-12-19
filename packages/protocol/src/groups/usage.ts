import { Location } from "@opencode/schema/location"
import { AccountUsage } from "@opencode/schema/account-usage"
import { UsageLimits } from "@opencode/schema/usage-limits"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { ServiceUnavailableError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

export const UsageGroup = HttpApiGroup.make("server.usage")
  .add(
    HttpApiEndpoint.get("usage.limits", "/api/experimental/usage/limits", {
      query: LocationQuery,
      success: Location.response(Schema.NullOr(UsageLimits.Info)),
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.usage.limits",
          summary: "Get usage limits",
          description:
            "Return the OpenCode Go allowance and Console budgets of the OpenCode Console workspace the location is signed in to, or null when it isn't signed in.",
        }),
      ),
  )
  // Fork (see FORK.md): each stored account's limits, for the sidebar's account meters.
  .add(
    HttpApiEndpoint.get("usage.accounts", "/api/experimental/usage/accounts", {
      query: LocationQuery,
      success: Location.response(Schema.Array(AccountUsage.Entry)),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.usage.accounts",
          summary: "Get account usage",
          description:
            "Return what each stored account has used of its provider's limits: ChatGPT accounts from their usage endpoint, other accounts from the rate-limit headers of their last call. Accounts nothing is known of are left out.",
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "usage",
      description: "Experimental usage limit routes.",
    }),
  )
