<p align="center">
  <a href="https://github.com/misere256/closecode">
    <picture>
      <source srcset=".github/assets/closecode/wordmark-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset=".github/assets/closecode/wordmark-light.svg" media="(prefers-color-scheme: light)">
      <img src=".github/assets/closecode/wordmark-light.svg" alt="CloseCode">
    </picture>
  </a>
</p>
<p align="center">All your ChatGPT, Claude and DeepSeek accounts in one coding agent.</p>
<p align="center">
  <a href="#installation"><img alt="Windows, macOS and Linux" src="https://img.shields.io/badge/windows%20%7C%20macos%20%7C%20linux-blue?style=flat-square" /></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-green?style=flat-square" /></a>
  <a href="https://github.com/anomalyco/opencode"><img alt="Fork of OpenCode" src="https://img.shields.io/badge/fork%20of-opencode-lightgrey?style=flat-square" /></a>
</p>

---

CloseCode is a desktop fork of [OpenCode](https://github.com/anomalyco/opencode). This page covers only what CloseCode adds;
for everything else, see the [OpenCode docs](https://opencode.ai/docs).

### Accounts

- **One account per conversation.** Pick it next to the prompt and change it at any time: the history stays with the
  conversation.
- **Automatic rotation, in your order.** When an account reaches its limit, the next free one on your list continues the
  work: another subscription of the same provider, an API key, or another provider. The conversation keeps its history, and
  its model too within the same provider; for another provider, you choose the model and reasoning level. With rotation
  off, CloseCode asks you which account takes over.
- **Fewer tokens spent on a switch.** A new account has nothing cached, so it normally reads the whole conversation again
  once. If CloseCode already has a summary ready, the new account starts from it and the latest messages instead. The
  conversation then stays there while it is cached, rather than going back and forth.
- **Summarize before changing accounts.** Optional, off by default: when an account has used 90% of its limit, a long
  conversation is summarized ahead of the switch. It saves the most tokens, but older details can be lost.
- **Resume at reset.** If no account is free, choose the subscription to wait for. The work starts again by itself when its
  limit resets, as long as CloseCode is running and the computer is awake. By default, the screen stays on during tasks.
- **Usage at a glance.** The sidebar shows how much of each account's limits is used, or its remaining balance.
- **API providers without a config file.** Add any OpenAI- or Anthropic-compatible service from the Accounts page.
  A project can declare its own providers, but never change yours.

![The Accounts page](.github/assets/closecode/accounts.png)

### Agents

- **Agent teams.** A lead splits the request, and the agents work in the same project and hand each other their results.
  Mention two agents with `@` to form a team on the spot.
- **An agent editor.** Set an agent's role, permissions, skills and team in the app.
- **Accounts and models per agent.** Give each agent its own list, or let CloseCode spread the work over your accounts.

![The Agents page](.github/assets/closecode/agents.png)

### Personalization

- **One page for everything.** Edit instructions, agents, skills, memory, MCP servers and plugins, for all projects or just
  one.
- **Conversation instructions.** They apply only to the conversation you write them in.
- **Project memory.** Each project keeps its own notes, apart from the general ones, and you can read, edit or delete them.

### Control

- **Automatic approvals.** An AI reviews the agent's actions and asks you only about the ones it finds risky, with the
  reason. It can be wrong.
- **Project programs on approval.** The plugins, MCP servers and commands a repository starts by itself wait for your
  permission, asked when the project opens. You can allow them one by one.
- **Windows sandbox.** The agent's commands write only where you allow it. It does not block deletions.
- **An access level per application.** For computer use, choose between no access, read only and full access, by kind of
  application or one by one. Browsers, terminals and code editors start read only; password managers and Windows security
  screens are always refused.
- **Partial rewind.** Go back on the conversation alone, the code alone, or both.

### Computer use, on Windows

The agent uses the applications you allow, one by one. It is off until you turn it on in Settings › Permissions.

- **In the background.** The agent works in a window behind yours, without your mouse or keyboard, so you can keep working.
  It waits for a pause in your typing before acting. An application it starts, or a dialog that opens, may show for a moment.
- **With your mouse, if needed.** Some applications only respond to the real mouse. The agent then asks for it, and Esc
  takes it back at once. Meanwhile a blue frame surrounds the screen, a ring follows the pointer, and CloseCode shrinks into
  a corner, with a banner that reminds you of Esc.
- **On one screen.** With several screens, the agent stays on the one CloseCode is on, or on the one you choose. It moves the
  applications it uses there.

The agent can misread a screen: keep an eye on what it does.

### Privacy

OpenCode embeds no analytics service, but some background requests remained. CloseCode turns them off:

- **Claude Code reports.** The usage metrics, error reports and surveys of the Claude Code it runs.
- **Logs and traces.** They are exported only if you set `OPENCODE_OTEL=1`, and the desktop app's own traces only with
  `OPENCODE_RUNE_OTEL=1`.
- **Update checks and release notes.** Nothing is asked of OpenCode's update service or its website for them.
- **Website icons.** Links in a conversation no longer ask Google or the website for an icon.
- **Reports to OpenCode.** The skill that published a diagnosis of your machine on GitHub is gone.

The list of models still comes from OpenCode, once a day instead of every five minutes. Set
`experimental.model_catalog` to `false` in the global configuration to stop that too.

### Projects, import and devices

- **Sessions grouped by project.** The sidebar lists each project with its sessions, including the ones you have not sent
  yet.
- **Move a session to another project.** Its history goes with it.
- **Remove a project from the list.** Its folder and files stay where they are, and adding it again brings its sessions back.
- **Export and import everything.** Whole projects with their sessions and files, single sessions, agents, skills, MCP servers,
  memory and settings go in one file: all of them or only those you pick. Connected accounts are never included, and keys only if
  you ask. Importing shows what would change first, and never overwrites a session or a file you have.
- **Import from Claude Code and Codex.** Continue those conversations with any account, in the project you choose.
- **Paired devices.** See every phone or browser connected to CloseCode and disconnect each one separately.
- **Notifications in the web app.** Add it to your iPhone's home screen to know when a session finishes or needs you.

### Installation

There is no download yet: you build CloseCode from this repository, on the system it is for. The sandbox and computer use
work on Windows only.

#### Windows

The installer needs 64-bit Windows and no administrator rights. It is not signed, so Windows may show a SmartScreen
warning the first time.

You need Git, [Bun](https://bun.sh), [Rust](https://rustup.rs), PowerShell 7 and Visual Studio Build Tools with the C++
workload. Clone into a short path: some files otherwise exceed Windows' 260-character limit.

```powershell
git clone https://github.com/misere256/closecode C:\src\closecode
cd C:\src\closecode
bun install
powershell -ExecutionPolicy Bypass -File script/fork/engines.ps1   # once: built-in browser and Office previews

# Development app
powershell -ExecutionPolicy Bypass -File script/fork/dev.ps1

# Installer, in dist/fork (without -Fast, the build takes several hours)
pwsh -ExecutionPolicy Bypass -File script/fork/build-windows.ps1 -Version 0.1.4 -Fast
```

#### macOS and Linux

The code compiles for macOS and Linux, but no package has been built or tested yet. The scripts make a `.dmg` for macOS 13 or later, and
an `.AppImage`, a `.deb` and an `.rpm` for Linux, on Intel/AMD or ARM.

You need Git, [Bun](https://bun.sh), [Rust](https://rustup.rs), PowerShell 7, `wasm-bindgen`, `jq`, CMake and Ninja, with
the Xcode command line tools on macOS or the packages listed in
[fork-build.yml](.github/workflows/fork-build.yml) on Linux.

```bash
git clone https://github.com/misere256/closecode
cd closecode
bun install
bash script/fork/build-unix.sh --version 0.1.4   # in dist/fork
```

The macOS app is not notarized by Apple. The first time, open it, then choose **Open Anyway** in System Settings ›
Privacy & Security.

#### First account

Open **Accounts** in the sidebar to add your first account. A Claude subscription needs
[Claude Code](https://code.claude.com/docs) on the computer.

#### Data Directories

| System  | Conversations, accounts and configuration       | Interface settings                                   |
| ------- | ----------------------------------------------- | ---------------------------------------------------- |
| Windows | `%LOCALAPPDATA%\opencode-server`                | `%APPDATA%\CloseCode` and `%LOCALAPPDATA%\CloseCode` |
| macOS   | `~/Library/Application Support/opencode-server` | `~/Library/Application Support/CloseCode`            |
| Linux   | `~/.local/state/opencode-server`                | `CloseCode` in `~/.local/share` and `~/.config`      |

On Windows, uninstalling keeps your data unless you tick the option to delete it.

### Documentation

[FORK.md](FORK.md) (in French) describes each addition in detail, with its limits and files. The code rules are in
[AGENTS.md](AGENTS.md).

### License

CloseCode is released under the [MIT license](LICENSE), like OpenCode. It is not built by the OpenCode team and is not
affiliated with it, OpenAI, Anthropic or DeepSeek. Their terms govern the use of their accounts and forbid working around
their limits: using several accounts remains your responsibility.
