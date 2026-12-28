export * as ConfigAgent from "./agent.js"

import { Effect, Schema } from "effect"
import { Permission } from "../permission.js"
import { optional, PositiveInt } from "../schema.js"
import { ConfigModel } from "./model.js"
import { ConfigProvider } from "./provider.js"

export const Color = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/u))
export const Mode = Schema.Literals(["subagent", "primary", "all"])

export class Info extends Schema.Class<Info>("Config.Agent")({
  model: ConfigModel.Selection.pipe(optional),
  request: ConfigProvider.Request.pipe(optional),
  // The name people see; the agent's key stays what sessions and permission rules refer to.
  title: Schema.String.pipe(optional),
  // Replaces the default prompt.
  system: Schema.String.pipe(optional),
  // Added to the default prompt, which keeps its guidance on tools and on how to work.
  instructions: Schema.String.pipe(optional),
  description: Schema.String.pipe(optional),
  mode: Mode.pipe(optional),
  hidden: Schema.Boolean.pipe(optional),
  // An unsupported color, such as a V1 theme name, should not drop the whole agent.
  color: Color.pipe(
    Schema.catchDecoding(() => Effect.succeedNone),
    optional,
  ),
  steps: PositiveInt.pipe(optional),
  // CloseCode: the agents it leads as a team, by ID.
  team: Schema.Array(Schema.String).pipe(optional),
  disabled: Schema.Boolean.pipe(optional),
  permissions: Permission.Ruleset.pipe(optional),
}) {}
