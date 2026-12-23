import os from "os"
import path from "path"

const home = os.homedir()
const data = process.env.XDG_DATA_HOME || (home ? path.join(home, ".local", "share") : undefined)
const cache = process.env.XDG_CACHE_HOME || (home ? path.join(home, ".cache") : undefined)
const config = process.env.XDG_CONFIG_HOME || (home ? path.join(home, ".config") : undefined)
const state = process.env.XDG_STATE_HOME || (home ? path.join(home, ".local", "state") : undefined)

// Fork (see FORK.md): an installed CloseCode keeps its server's files in a folder of its own
// (%LOCALAPPDATA%\CloseCode\server), apart from an OpenCode on the same machine and from this repository's dev runs. The
// desktop app sets it; an XDG variable instead would reach git and the agent's commands, which read those too.
const own = process.env.CLOSECODE_HOME

/** The XDG base directories that root opencode's global paths. */
export function roots(app: string) {
  if (own)
    return {
      data: path.join(own, "data"),
      cache: path.join(own, "cache"),
      config: path.join(own, "config"),
      state: path.join(own, "state"),
      tmp: path.join(os.tmpdir(), "closecode"),
    }
  return {
    data: path.join(data!, app),
    cache: path.join(cache!, app),
    config: path.join(config!, app),
    state: path.join(state!, app),
    tmp: path.join(os.tmpdir(), app),
  }
}
