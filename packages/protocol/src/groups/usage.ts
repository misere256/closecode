import { Credential } from "@opencode/schema/credential"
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
      query: Schema.Struct({
        ...LocationQuery.fields,
        read: Schema.optional(Credential.ID).annotate({
          description:
            "Ask this account's provider for its usage first. Without it, only the providers of accounts nothing is known of are asked, once.",
        }),
      }),
      success: Location.response(Schema.Array(AccountUsage.Entry)),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.usage.accounts",
          summary: "Get account usage",
          description:
            "Return what each stored account has used of its provider's limits: as its last answers reported it, or as read from the provider for the account named in `read`. Accounts nothing is known of are left out.",
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "usage",
      description: "Experimental usage limit routes.",
    }),
  )
