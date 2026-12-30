import { Project } from "@opencode/core/project"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { ConflictError, ProjectNotFoundError } from "@opencode/protocol/errors"

export const ProjectHandler = HttpApiBuilder.group(Api, "server.project", (handlers) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    return handlers
      .handle("project.list", (ctx) => Project.Service.use((project) => project.list(ctx.query)))
      .handle("project.update", (ctx) =>
        Project.Service.use((project) =>
          project.update({ ...ctx.payload, projectID: ctx.params.projectID }).pipe(
            Effect.mapError(
              () =>
                new ProjectNotFoundError({
                  projectID: ctx.params.projectID,
                  message: `Project not found: ${ctx.params.projectID}`,
                }),
            ),
          ),
        ),
      )
      .handle(
        "project.remove",
        Effect.fn("server.project.remove")(function* (ctx) {
          const project = yield* Project.Service
          const removed = yield* project.remove(ctx.params.projectID).pipe(
            Effect.catchTag(
              "Project.NotFoundError",
              () =>
                new ProjectNotFoundError({
                  projectID: ctx.params.projectID,
                  message: `Project not found: ${ctx.params.projectID}`,
                }),
            ),
            Effect.catchTag(
              "Project.InUseError",
              (error) =>
                new ConflictError({
                  message: `This project still has ${error.sessions} session(s), archived ones included`,
                  resource: error.projectID,
                }),
            ),
          )
          // A Location booted in its folders still holds the removed Project: the next request resolves it again.
          const roots = [removed.canonical, ...removed.sandboxes].map(folderKey)
          const refs = yield* locations.keys
          yield* Effect.forEach(
            refs.filter((ref) => roots.some((root) => inside(folderKey(ref.directory), root))),
            (ref) => locations.invalidate(ref),
            { discard: true },
          )
          return removed
        }),
      )
  }),
)

function folderKey(directory: string) {
  const slashed = directory.replaceAll("\\", "/").replace(/\/+$/, "")
  return process.platform === "win32" ? slashed.toLowerCase() : slashed
}

function inside(directory: string, root: string) {
  return directory === root || directory.startsWith(`${root}/`)
}
