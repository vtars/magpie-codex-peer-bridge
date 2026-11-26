// Keep agy-cli inside its 20,000-token tool budget without letting connector
// apps push out the tools a coding turn needs.
//
// agy lists every tool it was given and, past the budget, drops whole tools
// with the largest schemas first. exec_command is one of those, so a Codex
// Apps dump (Longbridge alone is dozens of tools) removes the shell.
//
// Tools are packed in priority order. Core coding tools are always sent.
// Everything else fills whatever room is left, and Longbridge-class apps are
// the first to be left out. Plaud stays ahead of those apps because it is a
// small namespace the user actually calls.

const DEFAULT_BUDGET = 15000;
const CORE_NAME = /(?:^|[./])(?:exec_command|apply_patch|shell_command|local_shell|shell|bash)(?:$|[./])/i;
const PLAUD_NAME = /(?:^|[./])plaud(?:$|[./])/i;
const GITHUB_NAME = /(?:^|[./])github(?:$|[./])/i;
const BULK_NAME = /(?:^|[./])(?:longbridge|figma|gmail|google_calendar|google_contacts|google_drive|notion|higgsfield)(?:$|[./])/i;

function toolName(tool) {
  if (!tool || typeof tool !== "object") return "";
  if (typeof tool.function?.name === "string" && tool.function.name) return tool.function.name;
  if (typeof tool.name === "string") return tool.name;
  return "";
}

function flatName(name) {
  return String(name || "").replaceAll("__", ".").toLowerCase();
}

function rankOf(names) {
  const joined = names.map(flatName).join(".");
  if (names.some((name) => CORE_NAME.test(flatName(name)))) return 0;
  const connector = joined.includes("codex.apps");
  if (!connector) return 1;
  if (PLAUD_NAME.test(joined)) return 2;
  if (GITHUB_NAME.test(joined)) return 3;
  if (BULK_NAME.test(joined)) return 6;
  return 4;
}

function tokensOf(value) {
  // Magpie evaluates middleware outside Node, where Buffer does not exist.
  // A throw here makes Magpie skip the filter and forward every tool.
  const json = JSON.stringify(value);
  let bytes = 0;
  for (let i = 0; i < json.length; i++) {
    const code = json.charCodeAt(i);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
  }
  return Math.ceil(bytes / 3);
}

function flatten(tools, ancestors = []) {
  const leaves = [];
  let order = 0;
  const visit = (tool, names) => {
    const name = toolName(tool);
    const nextNames = name ? [...names, name] : names;
    if (Array.isArray(tool?.tools) && tool.tools.length) {
      for (const child of tool.tools) visit(child, nextNames);
      return;
    }
    leaves.push({
      tool,
      names: nextNames,
      rank: rankOf(nextNames),
      order: order++,
    });
  };
  for (const tool of tools) visit(tool, ancestors);
  return leaves;
}

function rebuild(tools, chosen, ancestors = []) {
  let changed = false;
  const next = [];
  for (const tool of tools) {
    const name = toolName(tool);
    const names = name ? [...ancestors, name] : ancestors;
    if (Array.isArray(tool?.tools) && tool.tools.length) {
      const children = rebuild(tool.tools, chosen, names);
      if (children.length === 0) {
        changed = true;
        continue;
      }
      if (children !== tool.tools) {
        changed = true;
        next.push({ ...tool, tools: children });
      } else {
        next.push(tool);
      }
      continue;
    }
    if (chosen.has(tool)) next.push(tool);
    else changed = true;
  }
  return changed ? next : tools;
}

export function packTools(tools, budget = DEFAULT_BUDGET) {
  if (!Array.isArray(tools) || tools.length === 0) return tools;
  const leaves = flatten(tools);
  if (leaves.length === 0) return tools;
  const chosen = new Set(leaves.filter((leaf) => leaf.rank === 0).map((leaf) => leaf.tool));
  const rest = leaves
    .filter((leaf) => leaf.rank !== 0)
    .sort((a, b) => a.rank - b.rank || a.order - b.order);
  const size = () => tokensOf(rebuild(tools, chosen));
  if (size() > budget) return rebuild(tools, chosen);
  for (const leaf of rest) {
    chosen.add(leaf.tool);
    if (size() > budget) chosen.delete(leaf.tool);
  }
  const packed = rebuild(tools, chosen);
  return packed.length === tools.length && packed.every((tool, index) => tool === tools[index])
    ? tools
    : packed;
}

function budgetOf(ctx) {
  const raw = Number(ctx?.options?.budget);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_BUDGET;
}

export function onProvider(body, ctx) {
  if (ctx?.provider?.id !== "agy-cli") return;
  if (!body || typeof body !== "object") return;

  const budget = budgetOf(ctx);
  let changed = false;
  const out = { ...body };

  if (Array.isArray(body.tools)) {
    const packed = packTools(body.tools, budget);
    if (packed !== body.tools) {
      out.tools = packed;
      changed = true;
    }
  }

  if (Array.isArray(body.input)) {
    let inputChanged = false;
    const mapped = body.input.map((item) => {
      if (!item || typeof item !== "object" || !Array.isArray(item.tools)) return item;
      const packed = packTools(item.tools, budget);
      if (packed === item.tools) return item;
      inputChanged = true;
      return { ...item, tools: packed };
    });
    if (inputChanged) {
      out.input = mapped;
      changed = true;
    }
  }

  return changed ? out : undefined;
}
