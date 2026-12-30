export * as ConfigExperimental from "./experimental.js"

import { Record, Schema } from "effect"
import { Machine } from "../machine.js"
import { NonNegativeInt, PositiveInt, optional } from "../schema.js"
import { ConfigFlag } from "./flag.js"
import { ConfigModel } from "./model.js"
import { ConfigPolicy } from "./policy.js"

// Fork (see FORK.md): CloseCode's Windows sandbox for the agent's shell commands, set as Codex's.
export const Sandbox = Schema.Struct({
  mode: Schema.Literals(["off", "read-only", "workspace-write"]).pipe(optional).annotate({
    description:
      'On Windows, where the agent\'s shell commands may write: "workspace-write" (the project and writable_roots), "read-only" (nowhere but their own temporary folder) or "off" (anywhere the user can, the default). Reads are not restricted.',
  }),
  network: Schema.Boolean.pipe(optional).annotate({
    description:
      "Whether sandboxed commands keep network access (default false). Without it, proxies and package managers are pointed offline, which most tools follow but a program can ignore.",
  }),
  writable_roots: Schema.Array(Schema.String).pipe(optional).annotate({
    description: "Folders sandboxed commands may also write in, with workspace-write.",
  }),
}).annotate({
  identifier: "ConfigExperimental.Sandbox",
  description:
    "The Windows sandbox for the agent's shell commands. A project's config can turn it on, but never turn off or loosen the one the user's own config sets.",
})

// Fork (see FORK.md): what the agent may do in an application the user approves for computer use.
export const ComputerLevel = Schema.Literals(["none", "view", "full"]).annotate({
  identifier: "ConfigExperimental.ComputerLevel",
  description:
    'What the agent may do in an application: "none" (it cannot even ask), "view" (once approved, look only) or "full" (once approved, look and use the mouse and keyboard).',
})
export type ComputerLevel = typeof ComputerLevel.Type

export const ComputerLevels = Schema.Struct({
  browsers: ComputerLevel.pipe(optional).annotate({ description: 'Web browsers. Defaults to "view".' }),
  code: ComputerLevel.pipe(optional).annotate({ description: 'Terminals and code editors. Defaults to "view".' }),
  apps: Schema.Record(Schema.String, Schema.Struct({ name: Schema.String, level: ComputerLevel }))
    .pipe(optional)
    .annotate({
      description:
        "Single applications, before their category: the full path of the program, or the package family of a Store application, in lower case.",
    }),
}).annotate({
  identifier: "ConfigExperimental.ComputerLevels",
  description:
    "How far computer use goes in the applications you approve. Only read from the global config. Password managers, Windows' security screens and agents' own applications stay refused whatever it says.",
})
export type ComputerLevels = typeof ComputerLevels.Type

// Fork (see FORK.md): the screen computer use stays on.
export const ComputerDisplay = PositiveInt.annotate({
  identifier: "ConfigExperimental.ComputerDisplay",
  description:
    "The screen the agent works on: 1 for the main one, then the others from left to right. Defaults to the one the CloseCode window is on. Only read from the global config.",
})
export type ComputerDisplay = typeof ComputerDisplay.Type

export class Info extends Schema.Class<Info>("ConfigExperimental.Info")({
  portable_shell_scanner: Schema.Boolean.pipe(optional).annotate({
    description: "Deprecated: the built-in shell permission scanner is now always enabled.",
  }),
  codemode_vm: Schema.Boolean.pipe(optional).annotate({
    description: "Deprecated: ignored because Code Mode always runs on the VM.",
  }),
  session_tools: Schema.Boolean.pipe(optional).annotate({
    description:
      "Deprecated: opencode.session.create and opencode.session.prompt are now always available in local sessions.",
  }),
  all_flags: Schema.Boolean.pipe(optional).annotate({
    description:
      "Enable all flags except opt-in-only flags on any build channel, like OPENCODE_FLAGS=all. Per-flag config settings take precedence over all_flags; false leaves the build defaults in effect.",
  }),
  ...Record.map(ConfigFlag.registry, (description, key) =>
    Schema.Boolean.pipe(optional).annotate({
      description:
        ConfigFlag.optInOnly.has(key) || ConfigFlag.localOnly.has(key)
          ? description
          : `${description} Defaults to on in local and dev builds and off in releases.`,
    }),
  ),
  video_generate: Schema.Union([
    Schema.Boolean,
    Schema.Struct({
      model: ConfigModel.Selection.pipe(optional).annotate({
        description:
          "Default model for the generate_video tool when the agent doesn't choose one, as providerID/modelID. Falls back to automatic selection when it isn't available.",
      }),
      duration: Schema.Int.check(Schema.isGreaterThan(0)).pipe(optional).annotate({
        description:
          "Default video length in seconds when the generate_video tool uses the configured model and the agent doesn't set one. Other models keep their own default.",
      }),
    }),
  ])
    .pipe(optional)
    .annotate({
      description:
        "Settings for the generate_video tool, which is offered while a connected provider has a video model.",
    }),
  part_rows: Schema.Boolean.pipe(optional).annotate({
    description:
      "Write each assistant part as its own session_part row instead of rewriting the whole message on every event. Defaults to true; set false to fall back to whole-message writes.",
  }),
  image_generate: Schema.Union([
    Schema.Boolean,
    Schema.Struct({
      model: ConfigModel.Selection.pipe(optional).annotate({
        description:
          "Default model for the generate_image tool when the agent doesn't choose one, as providerID/modelID. Falls back to automatic selection when it isn't available.",
      }),
    }),
  ])
    .pipe(optional)
    .annotate({
      description:
        "Settings for the generate_image tool, which is offered while a connected provider has an image model.",
    }),
  subagent_depth: NonNegativeInt.pipe(optional).annotate({
    description: "Maximum subagent nesting depth. Defaults to 2.",
  }),
  location_idle_timeout: Schema.Union([Schema.DurationFromString, Schema.Literal(false)])
    .pipe(optional)
    .annotate({
      description:
        'How long a location can go without session activity before its services are unloaded. Running sessions and background jobs keep a location loaded. Set to false to never unload (default: "60 minutes")',
    }),
  machine_relays: Schema.Union([Schema.Array(Machine.RelayUrl), Schema.Literal(false)])
    .pipe(optional)
    .annotate({
      description:
        "Iroh relay server URLs (`http://` or `https://`) for machine connections. Omit to use n0's public relays, set to `false` or `[]` to disable relays (direct UDP only), or provide one or more custom relay URLs. Changes take effect on server restart.",
    }),
  sandbox: Sandbox.pipe(optional),
  // Fork (see FORK.md): computer use.
  computer: Schema.Boolean.pipe(optional).annotate({
    description:
      "Let the agent see the screen and use the mouse and keyboard on Windows, in the applications you approve one by one. Off by default, and only read from the global config: a project cannot turn it on.",
  }),
  computer_levels: ComputerLevels.pipe(optional),
  computer_display: ComputerDisplay.pipe(optional),
  // Fork (see FORK.md): automatic approvals.
  approvals: Schema.Literals(["rules", "auto"]).pipe(optional).annotate({
    description:
      'How the agent\'s actions are approved: "rules" (the permission rules alone, the default) or "auto" (a model also checks each action only a blanket rule allows, and you are asked about the risky ones). A project can turn the check on, not off.',
  }),
  // Fork (see FORK.md): Settings › Privacy.
  model_catalog: Schema.Boolean.pipe(optional).annotate({
    description:
      "Download the model catalog from models.opencode.ai once a day. Set to false to keep the last copy, or the one built into the app. Read from the global config only. Defaults to true.",
  }),
  policies: ConfigPolicy.Info.pipe(Schema.Array, optional).annotate({
    description: "Deprecated: use top-level policies. Ordered policies controlling access to configured resources",
  }),
}) {}
