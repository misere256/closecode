<p align="center">
  <img src=".github/assets/closecode/logo.svg" width="96" alt="CloseCode logo">
</p>

<h1 align="center">CloseCode</h1>

<p align="center">
  The desktop coding agent for Windows that brings all your ChatGPT, Claude and DeepSeek accounts together.
</p>

![A conversation in CloseCode](.github/assets/closecode/conversation.png)

CloseCode is a fork of [OpenCode](https://github.com/anomalyco/opencode). It keeps OpenCode's engine, tools and sessions,
and adds what you need to work with several subscriptions: you pick the account for each conversation, and when one reaches
its limit, another takes over without losing the history.

## CloseCode and OpenCode at a glance

|                                     | OpenCode                                            | CloseCode                                                            |
| ----------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------- |
| Accounts                            | Several accounts, one active at a time per provider | One account per conversation, as many as you want                    |
| Limit reached                       | You switch accounts by hand                         | Another account continues, or the work resumes when the limit resets |
| Agents                              | Subagents to delegate to                            | Teams that coordinate, with their own accounts and models            |
| Agent, skill and MCP settings       | Mostly in files                                     | In the app, and still in the same files                              |
| A project's own programs            | Run as soon as it opens                             | Run only once you allow them                                         |
| Agent commands                      | No sandbox                                          | Optional Windows sandbox                                             |
| Rewind                              | Conversation and code together                      | Either one, or both                                                  |
| Claude Code and Codex conversations | –                                                   | Imported and continued with any account                              |

Everything else in OpenCode is there: its tools, sessions, terminal, built-in browser and plugins.

## What CloseCode adds to OpenCode

### Your accounts work together

![The Accounts page](.github/assets/closecode/accounts.png)

- **As many accounts as you want**: ChatGPT subscriptions, Claude subscriptions (through Claude Code's official sign-in),
  and OpenAI, Anthropic and DeepSeek API keys.
- **One account per conversation**, which you can change at any time. The history belongs to the conversation, not to the
  account.
- **Automatic rotation**: when an account reaches its limit, the next one on your list continues the work, with the model
  and reasoning level you chose for it. With rotation off, CloseCode asks you which account takes over.
- **Resume at reset**: if no account is free, choose the subscription to wait for. The work starts again by itself when its
  limit resets, as long as CloseCode is running and the PC stays awake.
- **Usage and balances** for each account in the sidebar, with a warning when one needs you to sign in again.
- **Your other providers**: add any service compatible with the OpenAI or Anthropic API from the Accounts page, with its
  address and key, for all your projects. CloseCode checks the key, and finds the models when the service lists them.
- **Protected providers**: a project can declare its own, but never change yours.

### Specialized agents, alone or as a team

![The Agents page](.github/assets/closecode/agents.png)

- **Agent teams**: a lead splits the request, and the agents work in the same project and hand each other their results.
  Two agents never edit the same file at the same time. Mention two agents with `@` to form a team on the spot.
- **Create agents in the app**: their role, permissions, skills and team, without writing a file.
- **Accounts and models per agent**, with the work spread automatically over your accounts.

### Personalize everything in one place

- **Instructions, agents, skills, commands, memory, MCP servers and plugins**, for all your projects or just one.
- **Conversation instructions**, which apply only to that conversation.
- **Automatic memory**, general and per project: the agent remembers what is useful from one conversation to the next,
  whichever account you use. You can read, edit or delete its notes.
- **Recommended MCP servers**, filled in with one click.

### Control over what the agent does

- **Automatic approvals**: an AI reviews actions and asks you only about the ones it finds risky, with the reason. It can be
  wrong.
- **Project programs on approval**: the plugins, MCP servers and commands a repository starts by itself wait for your
  permission, asked once per project.
- **Windows sandbox**: the agent's commands write only where you allow it. It does not block deletions.
- **Computer use**: the agent sees the screen and uses the Windows applications you allow, one by one. Esc stops it.
- **Rewind your way**: the conversation, the code, or both.
- **`/security-review`** looks for vulnerabilities in your changes, and **`/merge-worktree`** merges the work of a session
  that ran in its own copy of the project.

### Every day

- **Import conversations** from Claude Code and Codex, and continue them with any account.
- **On your iPhone**: pair it to follow and control your sessions from the web app, with notifications. You see every
  connected device and can disconnect each one separately.
- **Screen kept on during tasks**, so that standby doesn't interrupt the work.
- **A redesigned interface**: sidebar, settings grouped by topic, CloseCode theme, and pickers centered on ChatGPT, Claude
  and DeepSeek. OpenCode's other providers are still available.
- **English and French** for everything CloseCode adds.
- **No telemetry**: the remaining background reports from OpenCode and Claude Code are turned off.

[FORK.md](FORK.md) (in French) describes each feature in detail, with its limits and files.

## Install

CloseCode targets 64-bit Windows (used and tested on Windows 11). You build the installer from this repository (see below),
and it installs without administrator rights. It is not signed, so Windows may show a SmartScreen warning the first time.

On first launch, open **Accounts** in the sidebar and add an account. A Claude subscription needs
[Claude Code](https://code.claude.com/docs) on the PC; CloseCode guides you if it is missing.

### Where your data is

| Content                                   | Folder                                               |
| ----------------------------------------- | ---------------------------------------------------- |
| Application                               | `%LOCALAPPDATA%\Programs\CloseCode`                  |
| Interface settings                        | `%APPDATA%\CloseCode` and `%LOCALAPPDATA%\CloseCode` |
| Conversations, accounts and configuration | `%LOCALAPPDATA%\opencode-server`                     |

Uninstalling keeps your data unless you tick the option to delete it. The `projects` folder in `opencode-server` is always
kept.

## Develop

You need Git, [Bun](https://bun.sh), [Rust](https://rustup.rs), PowerShell 7 and Visual Studio Build Tools with the C++
workload. Clone into a short path: some files otherwise exceed Windows' 260-character limit.

```powershell
git clone https://github.com/misere256/closecode C:\src\closecode
cd C:\src\closecode
bun install
powershell -ExecutionPolicy Bypass -File script/fork/engines.ps1        # once: built-in browser and Office previews
powershell -ExecutionPolicy Bypass -File script/fork/dev.ps1            # development app
```

To build the installer into `dist/fork`:

```powershell
pwsh -ExecutionPolicy Bypass -File script/fork/build-windows.ps1 -Version 0.1.4 -Fast
```

`-Fast` lightens the final optimization; without it, the build takes several hours. The architecture, design choices and
syncing with OpenCode are described in [FORK.md](FORK.md), and the code rules in [AGENTS.md](AGENTS.md).

## License and trademarks

CloseCode is released under the [MIT license](LICENSE), like OpenCode, whose code it builds on.

CloseCode is not developed by the OpenCode team and is not affiliated with it, OpenAI, Anthropic or DeepSeek. Their names and
trademarks belong to them. These providers' terms govern the use of their accounts and forbid working around their limits:
using several accounts remains your responsibility.
