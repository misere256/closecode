// CloseCode (see FORK.md): MCP servers people often add, as Codex's settings offer. Choosing one only fills the
// "Add a server" form; nothing is saved until the user reads it and presses Save. Servers that need an account
// either sign in from CloseCode (remote OAuth: no field to fill) or name the variable or header to set.

const CATALOG = Object.freeze([
    { id: "context7", name: "context7", type: "remote", target: "https://mcp.context7.com/mcp", pairs: "", desc: "catContext7" },
    { id: "github", name: "github", type: "remote", target: "https://api.githubcopilot.com/mcp/", pairs: "Authorization=Bearer <GITHUB_TOKEN>", desc: "catGithub" },
    { id: "playwright", name: "playwright", type: "local", target: "npx -y @playwright/mcp@latest", pairs: "", desc: "catPlaywright" },
    { id: "filesystem", name: "filesystem", type: "local", target: "npx -y @modelcontextprotocol/server-filesystem <DOSSIER>", pairs: "", desc: "catFilesystem" },
    { id: "memory", name: "memory", type: "local", target: "npx -y @modelcontextprotocol/server-memory", pairs: "", desc: "catMemory" },
    { id: "sequential-thinking", name: "sequential-thinking", type: "local", target: "npx -y @modelcontextprotocol/server-sequential-thinking", pairs: "", desc: "catThinking" },
    { id: "notion", name: "notion", type: "remote", target: "https://mcp.notion.com/mcp", pairs: "", desc: "catNotion" },
    { id: "linear", name: "linear", type: "remote", target: "https://mcp.linear.app/mcp", pairs: "", desc: "catLinear" },
    { id: "sentry", name: "sentry", type: "remote", target: "https://mcp.sentry.dev/mcp", pairs: "", desc: "catSentry" },
]);

module.exports = { CATALOG };
