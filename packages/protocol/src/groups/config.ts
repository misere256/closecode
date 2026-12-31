import { Config } from "@opencode/schema/config"
import { Customize } from "@opencode/schema/customize"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { ConfigShell } from "@opencode/schema/config/shell"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { InvalidRequestError, ServiceUnavailableError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

export const ConfigGroup = HttpApiGroup.make("server.config")
  .add(
    HttpApiEndpoint.get("config.get", "/api/config", {
      query: LocationQuery,
      success: Schema.Array(Config.Entry),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "config.get",
          summary: "Get configuration",
          description:
            "Return configuration documents and discovery sources for the requested location, from lowest to highest priority.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("config.shells", "/api/config/shell", {
      success: Schema.Array(ConfigShell.Option),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "config.shells",
        summary: "List available shells",
        description: "Return shells available to terminal and agent execution.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.patch("config.update", "/api/experimental/config", {
      payload: Config.Patch,
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.config.update",
        summary: "Update global configuration",
        description: "Patch supported fields in the highest-precedence global configuration document.",
      }),
    ),
  )
  // CloseCode (see FORK.md): the applications Settings > Permissions can set a computer use level for.
  .add(
    HttpApiEndpoint.get("computer.apps", "/api/experimental/computer/app", {
      success: Schema.Array(
        Schema.Struct({ id: Schema.String, name: Schema.String, level: ConfigExperimental.ComputerLevel }).annotate({
          identifier: "ComputerApp",
        }),
      ),
      error: ServiceUnavailableError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.computer.apps",
        summary: "List applications for computer use",
        description:
          "Experimental: may change without compatibility guarantees. List the open and installed applications the agent may be approved for, with the level each has by default. Empty where computer use doesn't run.",
      }),
    ),
  )
  // CloseCode (see FORK.md): the screens Settings › Permissions can keep computer use on.
  .add(
    HttpApiEndpoint.get("computer.displays", "/api/experimental/computer/display", {
      success: Schema.Array(
        Schema.Struct({
          number: Schema.Int,
          primary: Schema.Boolean,
          width: Schema.Int,
          height: Schema.Int,
        }).annotate({ identifier: "ComputerDisplay" }),
      ),
      error: ServiceUnavailableError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.computer.displays",
        summary: "List screens for computer use",
        description:
          "Experimental: may change without compatibility guarantees. List the screens of the server's computer: the main one, then the others from left to right. Empty where computer use doesn't run.",
      }),
    ),
  )
  // CloseCode (see FORK.md): what Settings › Personalization reads and edits.
  .add(
    HttpApiEndpoint.get("customize.get", "/api/experimental/customize", {
      query: LocationQuery,
      success: Customize.Snapshot,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.get",
          summary: "Get personalization",
          description:
            "Return the global and open project's instructions, skills, agents, notes, MCP servers and plugins as their files hold them.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.put("customize.instructions", "/api/experimental/customize/instructions", {
      query: LocationQuery,
      payload: Customize.InstructionsInput,
      success: HttpApiSchema.NoContent,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.instructions",
          summary: "Save instructions",
          description: "Write the global or project AGENTS.md; empty text removes it.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.put("customize.skill.save", "/api/experimental/customize/skill", {
      query: LocationQuery,
      payload: Customize.SkillInput,
      success: HttpApiSchema.NoContent,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.skill.save",
          summary: "Save skill",
          description: "Create or replace a global or project skill (skills/<name>/SKILL.md).",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("customize.skill.remove", "/api/experimental/customize/skill/remove", {
      query: LocationQuery,
      payload: Customize.SkillRef,
      success: HttpApiSchema.NoContent,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.skill.remove",
          summary: "Remove skill",
          description: "Delete a global or project skill's folder.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.put("customize.mcp.save", "/api/experimental/customize/mcp", {
      query: LocationQuery,
      payload: Customize.ServerInput,
      success: HttpApiSchema.NoContent,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.mcp.save",
          summary: "Save MCP server",
          description: "Add or replace an MCP server in the global or project config file, keeping its comments.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("customize.mcp.remove", "/api/experimental/customize/mcp/remove", {
      query: LocationQuery,
      payload: Customize.ServerRef,
      success: HttpApiSchema.NoContent,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.mcp.remove",
          summary: "Remove MCP server",
          description: "Remove an MCP server from the global or project config file.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.put("customize.plugin.add", "/api/experimental/customize/plugin", {
      query: LocationQuery,
      payload: Customize.PluginRef,
      success: HttpApiSchema.NoContent,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.plugin.add",
          summary: "Add plugin",
          description: "Add a plugin package to the global or project config file.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("customize.plugin.remove", "/api/experimental/customize/plugin/remove", {
      query: LocationQuery,
      payload: Customize.PluginRef,
      success: HttpApiSchema.NoContent,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.plugin.remove",
          summary: "Remove plugin",
          description: "Remove a plugin package from the global or project config file.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.put("customize.agent.save", "/api/experimental/customize/agent", {
      query: LocationQuery,
      payload: Customize.AgentInput,
      success: HttpApiSchema.NoContent,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.agent.save",
          summary: "Save agent",
          description:
            "Experimental: may change without compatibility guarantees. Create or change a global or project agent (agents/<id>.md), keeping the settings it doesn't send.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("customize.agent.remove", "/api/experimental/customize/agent/remove", {
      query: LocationQuery,
      payload: Customize.AgentRef,
      success: HttpApiSchema.NoContent,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.agent.remove",
          summary: "Remove agent",
          description:
            "Experimental: may change without compatibility guarantees. Delete a global or project agent's file.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.put("customize.memory.save", "/api/experimental/customize/memory", {
      query: LocationQuery,
      payload: Customize.NoteInput,
      success: HttpApiSchema.NoContent,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.memory.save",
          summary: "Save note",
          description:
            "Experimental: may change without compatibility guarantees. Create or change a note in the general or project memory, and list it in that memory's index.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("customize.memory.remove", "/api/experimental/customize/memory/remove", {
      query: LocationQuery,
      payload: Customize.NoteRef,
      success: HttpApiSchema.NoContent,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.memory.remove",
          summary: "Remove note",
          description:
            "Experimental: may change without compatibility guarantees. Delete a note from the general or project memory, and from that memory's index.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("customize.provider.list", "/api/experimental/customize/provider", {
      query: LocationQuery,
      success: Schema.Array(Customize.Provider),
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.provider.list",
          summary: "List API providers",
          description:
            "Experimental: may change without compatibility guarantees. Return the API providers the global and open project's config files define with an address of their own, without their keys.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.put("customize.provider.save", "/api/experimental/customize/provider", {
      query: LocationQuery,
      payload: Customize.ProviderInput,
      success: HttpApiSchema.NoContent,
      error: [ServiceUnavailableError, InvalidRequestError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.provider.save",
          summary: "Save API provider",
          description:
            "Experimental: may change without compatibility guarantees. Add or change an API provider in the global or project config file, keeping its comments and other fields. Its key goes to the credential store.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("customize.provider.remove", "/api/experimental/customize/provider/remove", {
      query: LocationQuery,
      payload: Customize.ProviderRef,
      success: HttpApiSchema.NoContent,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.provider.remove",
          summary: "Remove API provider",
          description:
            "Experimental: may change without compatibility guarantees. Remove an API provider from the global or project config file; a global one's stored keys go with it.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("customize.provider.check", "/api/experimental/customize/provider/check", {
      query: LocationQuery,
      payload: Customize.ProviderCheckInput,
      success: Customize.ProviderCheck,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.provider.check",
          summary: "Check API provider",
          description:
            "Experimental: may change without compatibility guarantees. Ask an API provider for its models, to tell whether its address and key work.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("customize.transfer", "/api/experimental/customize/transfer", {
      query: Schema.Struct({ ...LocationQuery.fields, scope: Customize.Scope }),
      success: Customize.TransferList,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.transfer",
          summary: "List what can be exported",
          description:
            "List each instruction file, agent, skill, command, note, MCP server, plugin, provider and setting of the global or project config. Experimental: may change without compatibility guarantees.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("customize.export", "/api/experimental/customize/export", {
      query: LocationQuery,
      payload: Customize.ExportInput,
      success: Customize.Exported,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.export",
          summary: "Export the config",
          description:
            "Return items of the global or project config with their files. Accounts are never part of them, and keys only when asked. Experimental: may change without compatibility guarantees.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("customize.import", "/api/experimental/customize/import", {
      query: LocationQuery,
      payload: Customize.ImportInput,
      success: Customize.TransferList,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.import",
          summary: "Import a config",
          description:
            "Say what exported items would change in the global or project config, or write them after saving a copy of what they replace. Experimental: may change without compatibility guarantees.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("customize.trust.get", "/api/experimental/customize/trust", {
      query: LocationQuery,
      success: Customize.Trust,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.trust.get",
          summary: "Get project programs",
          description:
            "Experimental: may change without compatibility guarantees. List the plugins, MCP servers and commands the open project would run by itself, and whether the user lets it.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.put("customize.trust.set", "/api/experimental/customize/trust", {
      query: LocationQuery,
      payload: Customize.TrustInput,
      success: HttpApiSchema.NoContent,
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.customize.trust.set",
          summary: "Allow or refuse project programs",
          description:
            "Experimental: may change without compatibility guarantees. Let the open project run its plugins, MCP servers and commands, or keep them off.",
        }),
      ),
  )
  .annotateMerge(OpenApi.annotations({ title: "config", description: "Location-scoped configuration routes." }))
