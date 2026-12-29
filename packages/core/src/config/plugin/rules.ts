export * as ConfigRulesPlugin from "./rules.js"

// CloseCode (see FORK.md): loads the rules folders. `rules` in the config directory and `~/.claude/rules` hold those
// of every project; `.opencode/rules` and `.claude/rules` those of a project, from its root down to the open folder.

import { define } from "@opencode/plugin/effect/plugin"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { containsDirectory } from "@opencode/util/path"
import path from "path"
import { Effect } from "effect"
import { Environment } from "../../environment/index.js"
import { InstructionDiscovery } from "../../instruction-discovery.js"
import { Location } from "../../location.js"
import { Rules } from "../../rules.js"
import { SessionInstructions } from "../../session/instructions.js"
import { ConfigSkillPlugin } from "./skill.js"

export const Plugin = define({
  id: "opencode.config.rules",
  effect: Effect.fn(function* () {
    const discovery = yield* InstructionDiscovery.Service
    const environment = yield* Environment.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    // The files of a location served elsewhere are not on this machine.
    if (!environment.local) return
    const sources = yield* ConfigSkillPlugin.sourceWatches()
    const start = yield* fs.resolve(location.directory)
    const root = yield* fs.resolve(location.project.directory)
    const folders = [
      ...(discovery.global
        ? [
            {
              base: root,
              directories: [
                path.join(global.config, "rules"),
                ...(discovery.claude ? [path.join(global.home, Rules.CLAUDE)] : []),
              ],
            },
          ]
        : []),
      ...(discovery.project && containsDirectory(root, start)
        ? SessionInstructions.ancestors(start, root, path)
            .toReversed()
            // The home folder's `.claude` holds what is true everywhere: it is read above.
            .filter((directory) => path.resolve(directory) !== path.resolve(global.home))
            .map((directory) => ({
              base: directory,
              directories: [Rules.OWN, ...(discovery.claude ? [Rules.CLAUDE] : [])].map((name) =>
                path.join(directory, name),
              ),
            }))
        : []),
    ]
    const loaded: { rules: InstructionDiscovery.Rule[] } = { rules: [] }

    const missing = (target: string): Effect.Effect<string> =>
      fs
        .isDir(path.dirname(target))
        .pipe(
          Effect.flatMap((exists) =>
            exists || path.dirname(target) === target ? Effect.succeed(target) : missing(path.dirname(target)),
          ),
        )

    const read = Effect.fn("ConfigRulesPlugin.read")(function* (directory: string) {
      if (!(yield* fs.isDir(directory))) {
        // Its creation, or that of the folder it will be in, asks for another look.
        yield* sources.watch(yield* missing(directory), "file")
        return []
      }
      // Watched before it is read, so a file saved in between is not missed.
      yield* sources.watch(directory, "directory")
      const files = yield* fs
        .scan("**/*.md", { cwd: directory, absolute: true, include: "file", dot: true })
        .pipe(Effect.orElseSucceed(() => [] as string[]))
      return yield* Effect.forEach(files.toSorted(), (file) =>
        fs.readFileStringSafe(file).pipe(
          Effect.orElseSucceed(() => undefined),
          Effect.map((content) => ({ file, name: path.relative(directory, file).toLowerCase(), content })),
        ),
      )
    })

    const refresh = Effect.fn("ConfigRulesPlugin.refresh")(
      function* () {
        yield* sources.sync(
          Effect.gen(function* () {
            loaded.rules = (yield* Effect.forEach(folders, (folder) =>
              Effect.forEach(folder.directories, read).pipe(
                Effect.map((found) => {
                  const seen = new Set<string>()
                  return found.flat().flatMap((item) => {
                    if (seen.has(item.name) || !item.content) return []
                    seen.add(item.name)
                    if (Buffer.byteLength(item.content) > SessionInstructions.MAX_BYTES) return []
                    const rule = Rules.parse(item.content)
                    if (rule.body === "") return []
                    return [{ path: item.file, content: rule.body, base: folder.base, paths: rule.paths }]
                  })
                }),
              ),
            )).flat()
          }),
        )
      },
      (effect) => sources.serialized(effect),
    )

    yield* sources.rescan(() => refresh().pipe(Effect.andThen(discovery.reload())))
    yield* refresh()
    yield* discovery.transform((editor) => {
      // A file the config's `instructions` already names is loaded whole.
      const present = new Set(editor.list().map((file) => file.path))
      for (const rule of loaded.rules) {
        if (present.has(rule.path)) continue
        if (rule.paths.length > 0) {
          editor.rule(rule)
          continue
        }
        editor.add(new InstructionDiscovery.File({ path: rule.path, content: rule.content }))
      }
    })
  }),
})
