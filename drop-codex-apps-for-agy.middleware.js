// Filter out noisy ChatGPT/Codex Apps connector tools when routing to agy-cli,
// so they do not exhaust agy's 20,000-token MCP tool budget and evict core
// coding tools like exec_command and apply_patch.

const DEFAULT_PREFIXES = ["mcp__codex_apps__"];
const DEFAULT_NAMESPACES = ["codex_apps"];

function getPrefixes(ctx) {
  const custom = ctx?.options?.prefixes;
  if (Array.isArray(custom) && custom.length > 0) {
    return custom.filter((p) => typeof p === "string" && p.length > 0);
  }
  return DEFAULT_PREFIXES;
}

function getNamespaces(ctx) {
  const custom = ctx?.options?.namespaces;
  if (Array.isArray(custom) && custom.length > 0) {
    return custom.filter((n) => typeof n === "string" && n.length > 0);
  }
  return DEFAULT_NAMESPACES;
}

function shouldDropTool(tool, prefixes, namespaces) {
  if (!tool || typeof tool !== "object") return false;
  if (tool.type === "namespace" && typeof tool.name === "string") {
    if (namespaces.includes(tool.name)) return true;
  }
  const name =
    (typeof tool.function?.name === "string" && tool.function.name) ||
    (typeof tool.name === "string" && tool.name) ||
    "";
  if (!name) return false;
  return prefixes.some((prefix) => name.startsWith(prefix));
}

export function onProvider(body, ctx) {
  if (ctx?.provider?.id !== "agy-cli") return;
  if (!body || typeof body !== "object") return;

  const prefixes = getPrefixes(ctx);
  const namespaces = getNamespaces(ctx);
  let changed = false;
  let nextTools = body.tools;

  if (Array.isArray(body.tools)) {
    const filtered = body.tools.filter((t) => !shouldDropTool(t, prefixes, namespaces));
    if (filtered.length !== body.tools.length) {
      nextTools = filtered;
      changed = true;
    }
  }

  let nextInput = body.input;
  if (Array.isArray(body.input)) {
    let inputChanged = false;
    const mapped = body.input.map((item) => {
      if (!item || typeof item !== "object" || !Array.isArray(item.tools)) return item;
      const filtered = item.tools.filter((t) => !shouldDropTool(t, prefixes, namespaces));
      if (filtered.length === item.tools.length) return item;
      inputChanged = true;
      return { ...item, tools: filtered };
    });
    if (inputChanged) {
      nextInput = mapped;
      changed = true;
    }
  }

  if (!changed) return;

  const out = { ...body };
  if (nextTools !== body.tools) out.tools = nextTools;
  if (nextInput !== body.input) out.input = nextInput;
  return out;
}
