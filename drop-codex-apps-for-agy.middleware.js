// Filter noisy ChatGPT/Codex Apps connector tools when routing to agy-cli,
// so they do not exhaust agy's 20,000-token MCP tool budget and evict core
// coding tools like exec_command and apply_patch.
//
// Plaud is installed in Codex as the deferred namespace mcp__codex_apps__plaud
// (plaud.list_files / get_file / get_transcript / get_note). Keep that
// namespace and its tools. Dropping the whole codex_apps group leaves the
// model with plugin metadata and no way to fetch a recording.

const DEFAULT_PREFIXES = ["mcp__codex_apps__"];
const DEFAULT_NAMESPACES = ["codex_apps"];
const KEEP_NAME = /(?:^|[_.\/])plaud(?:$|[_.\/])/i;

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

function toolName(tool) {
  if (!tool || typeof tool !== "object") return "";
  if (typeof tool.function?.name === "string" && tool.function.name) return tool.function.name;
  if (typeof tool.name === "string") return tool.name;
  return "";
}

function isKept(name) {
  return KEEP_NAME.test(name.replaceAll("__", "."));
}

function containsKept(tool) {
  if (isKept(toolName(tool))) return true;
  return Array.isArray(tool?.tools) && tool.tools.some(containsKept);
}

function filterTool(tool, prefixes, namespaces) {
  if (!tool || typeof tool !== "object") return tool;
  const name = toolName(tool);
  // Plaud's own namespace (mcp__codex_apps__plaud) and its tools stay whole.
  if (isKept(name)) return tool;

  const dropSelf = (tool.type === "namespace" && namespaces.includes(name))
    || prefixes.some((prefix) => name.startsWith(prefix));

  if (!Array.isArray(tool.tools)) return dropSelf ? null : tool;

  const filtered = filterToolList(tool.tools, prefixes, namespaces);
  if (dropSelf) {
    // A connector namespace such as mcp__codex_apps__github keeps short child
    // names (list_repos). Those children are still that connector. Keep a
    // dropped namespace only when a descendant is Plaud.
    const kept = filtered.filter(containsKept);
    if (kept.length === 0) return null;
    return { ...tool, tools: kept };
  }
  if (filtered !== tool.tools) return { ...tool, tools: filtered };
  return tool;
}

function filterToolList(tools, prefixes, namespaces) {
  let changed = false;
  const next = [];
  for (const tool of tools) {
    const filtered = filterTool(tool, prefixes, namespaces);
    if (filtered !== tool) changed = true;
    if (filtered) next.push(filtered);
  }
  return changed ? next : tools;
}

export function onProvider(body, ctx) {
  if (ctx?.provider?.id !== "agy-cli") return;
  if (!body || typeof body !== "object") return;

  const prefixes = getPrefixes(ctx);
  const namespaces = getNamespaces(ctx);
  let changed = false;
  const out = { ...body };

  if (Array.isArray(body.tools)) {
    const filtered = filterToolList(body.tools, prefixes, namespaces);
    if (filtered !== body.tools) {
      out.tools = filtered;
      changed = true;
    }
  }

  if (Array.isArray(body.input)) {
    let inputChanged = false;
    const mapped = body.input.map((item) => {
      if (!item || typeof item !== "object" || !Array.isArray(item.tools)) return item;
      const filtered = filterToolList(item.tools, prefixes, namespaces);
      if (filtered === item.tools) return item;
      inputChanged = true;
      return { ...item, tools: filtered };
    });
    if (inputChanged) {
      out.input = mapped;
      changed = true;
    }
  }

  return changed ? out : undefined;
}
