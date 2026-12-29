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
  <a href="#installation"><img alt="Windows x64" src="https://img.shields.io/badge/windows-x64-blue?style=flat-square" /></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-green?style=flat-square" /></a>
  <a href="https://github.com/anomalyco/opencode"><img alt="Fork of OpenCode" src="https://img.shields.io/badge/fork%20of-opencode-lightgrey?style=flat-square" /></a>
</p>

![A conversation in CloseCode](.github/assets/closecode/conversation.png)

---

CloseCode is a desktop fork of [OpenCode](https://github.com/anomalyco/opencode). This page covers only what CloseCode adds;
for everything else, see the [OpenCode docs](https://opencode.ai/docs).

### Accounts

- **One account per conversation.** Pick it next to the prompt and change it at any time: the history stays with the
  conversation.
- **Automatic rotation.** When an account reaches its limit, the next one on your list continues the work, with the model
  and reasoning level you chose for it. With rotation off, CloseCode asks you which account takes over.
- **Resume at reset.** If no account is free, choose the subscription to wait for. The work starts again by itself when its
  limit resets, as long as CloseCode is running and the PC is awake.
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
  permission, asked once per project.
- **Windows sandbox.** The agent's commands write only where you allow it. It does not block deletions.
- **Computer use.** The agent sees the screen and uses the Windows applications you allow, one by one. Esc stops it.
- **Partial rewind.** Go back on the conversation alone, the code alone, or both.

### Commands

- **`/security-review`** looks for vulnerabilities in your changes.
- **`/merge-worktree`** merges the work of a session that ran in its own copy of the project.

### Import and devices

- **Import from Claude Code and Codex.** Continue those conversations with any account.
- **Paired devices.** See every phone or browser connected to CloseCode and disconnect each one separately.
- **Notifications in the web app.** Add it to your iPhone's home screen to know when a session finishes or needs you.

### Installation

There is no download yet: you build the installer from this repository. It needs 64-bit Windows and installs without
administrator rights. It is not signed, so Windows may show a SmartScreen warning the first time.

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

Then open **Accounts** in the sidebar to add your first account. A Claude subscription needs
[Claude Code](https://code.claude.com/docs) on the PC.

#### Data Directories

| Content                                   | Folder                                               |
| ----------------------------------------- | ---------------------------------------------------- |
| Application                               | `%LOCALAPPDATA%\Programs\CloseCode`                  |
| Interface settings                        | `%APPDATA%\CloseCode` and `%LOCALAPPDATA%\CloseCode` |
| Conversations, accounts and configuration | `%LOCALAPPDATA%\opencode-server`                     |

Uninstalling keeps your data unless you tick the option to delete it.

### Documentation

[FORK.md](FORK.md) (in French) describes each addition in detail, with its limits and files. The code rules are in
[AGENTS.md](AGENTS.md).

### License

CloseCode is released under the [MIT license](LICENSE), like OpenCode. It is not built by the OpenCode team and is not
affiliated with it, OpenAI, Anthropic or DeepSeek. Their terms govern the use of their accounts and forbid working around
their limits: using several accounts remains your responsibility.
