// Keep a Codex turn on agy-cli inside its 20,000-token tool budget without
// letting connector apps push out Codex's own tools. DeepSeek Harness and
// every other client are left untouched: their tools are not Codex's, and
// rewriting them drops the parameter schemas agy needs.
//
// agy lists every tool it was given and, past the budget, drops whole tools
// with the largest schemas first. exec_command is one of those, so a Codex
// Apps dump (Longbridge alone is dozens of tools) removes the shell.
//
// Tools are packed in priority order. Every Codex native tool — the shell,
// apply_patch, threads, goals, collaboration, and anything else that is not
// a Codex Apps connector — is kept, ahead of every connector. Plaud and
// GitHub fill whatever room is left. Longbridge-class apps go last.
//
// Magpie stops onProvider after 250ms and then forwards the original body.
// The packer therefore never re-stringifies the whole tree, and it does not
// measure tools it already knows it will drop.

const DEFAULT_BUDGET = 15000;
// agy registers each client tool as mcp_ide-tools_<name> and rejects anything
// outside ^[A-Za-z0-9_-]{1,64}$. Longer Codex Apps names never become callable,
// but they still occupy the budget until they are rejected.
const IDE_PREFIX = "mcp_ide-tools_";
const MAX_AGY_NAME = 64;
const SHELL_NAME = /(?:^|[./])(?:exec_command|write_stdin|shell_command|local_shell|shell|bash)(?:$|[./])/i;
const PATCH_NAME = /(?:^|[./])apply_patch(?:$|[./])/i;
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
  // mcp__codex_apps__… keeps a single underscore inside codex_apps, so a
  // double-underscore fold does not produce the segment "codex.apps".
  // Anything that is not one of those connectors is a Codex native tool.
  const connector = joined.includes("codex.apps") || joined.includes("codex_apps");
  if (!connector) return 0;
  if (PLAUD_NAME.test(joined)) return 2;
  if (GITHUB_NAME.test(joined)) return 3;
  if (BULK_NAME.test(joined)) return 6;
  return 4;
}

function tokensOf(value) {
  // Schemas are ASCII, so a UTF-16 length is the byte length. A per-character
  // walk here is what blew the 250ms hook limit once hundreds of tools were
  // measured. Do not use Buffer: this file runs outside Node.
  const json = JSON.stringify(value);
  return Math.ceil(json.length / 3);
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

function agyCanCall(name) {
  const full = IDE_PREFIX + name;
  if (full.length > MAX_AGY_NAME) return false;
  for (let i = 0; i < full.length; i++) {
    const code = full.charCodeAt(i);
    const ok = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45;
    if (!ok) return false;
  }
  return true;
}

export function packTools(tools, budget = DEFAULT_BUDGET) {
  if (!Array.isArray(tools) || tools.length === 0) return tools;
  const leaves = flatten(tools);
  if (leaves.length === 0) return tools;
  const chosen = new Set();
  let used = 0;
  const rest = [];
  for (const leaf of leaves) {
    const name = toolName(leaf.tool);
    if (leaf.rank === 0) {
      chosen.add(leaf.tool);
      used += tokensOf(leaf.tool);
      continue;
    }
    // Longbridge-class apps, and any name agy will reject for length, are
    // dropped before their schemas are measured.
    if (leaf.rank >= 6 || !name || !agyCanCall(name)) continue;
    rest.push(leaf);
  }
  rest.sort((a, b) => a.rank - b.rank || a.order - b.order);
  // A few hundred connector schemas still do not fit in 250ms. Once the
  // callable remainder is that large, only Plaud and GitHub are priced.
  const priced = rest.length > 40 ? rest.filter((leaf) => leaf.rank <= 3) : rest;
  for (const leaf of priced) {
    const size = tokensOf(leaf.tool);
    if (used + size > budget) continue;
    chosen.add(leaf.tool);
    used += size;
  }
  const packed = rebuild(tools, chosen);
  return packed.length === tools.length && packed.every((tool, index) => tool === tools[index])
    ? tools
    : packed;
}

// Magpie only forwards function, custom, namespace, tool_search and web_search.
// Codex also sends freeform tools (apply_patch) under other types. Those are
// rewritten to custom tools, which Magpie offers as a function and turns back
// into the custom_tool_call Codex runs.
const PATCH_TOOL = {
  type: "custom",
  name: "apply_patch",
  description: "Edit files. Put the entire patch in the input string, unchanged, not wrapped in JSON. The patch starts with *** Begin Patch and ends with *** End Patch. Update a file with *** Update File: <path>, then an @@ hunk of -old and +new lines. Add a file with *** Add File: <path> and + lines. Delete a file with *** Delete File: <path>.",
  format: { type: "text" },
};

function magpieForwards(type) {
  return type === "function" || type === "custom" || type === "namespace" || type === "tool_search" || type.startsWith("web_search");
}

function adaptTool(tool) {
  if (!tool || typeof tool !== "object") return tool;
  let next = tool;
  if (Array.isArray(tool.tools) && tool.tools.length) {
    const nested = tool.tools.map(adaptTool);
    if (nested.some((child, index) => child !== tool.tools[index])) next = { ...tool, tools: nested };
  }
  const type = typeof next.type === "string" ? next.type : "";
  // An Anthropic tool (DSH) carries its schema in input_schema and often has
  // no type. Rewriting it into a custom tool leaves only toolSummary.
  if (next.function?.name || next.input_schema || next.parameters || next.inputSchema || next.function?.parameters || magpieForwards(type)) return next;
  const name = toolName(next) || type;
  if (!name) return next;
  return {
    type: "custom",
    name,
    description: typeof next.description === "string" && next.description
      ? next.description
      : "Codex native tool. Put its whole free-form input in the input string.",
    format: next.format && typeof next.format === "object" ? next.format : { type: "text" },
  };
}

function eachLeaf(tools, visit, ancestors = []) {
  if (!Array.isArray(tools)) return;
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    const named = toolName(tool);
    const type = typeof tool.type === "string" ? tool.type : "";
    const name = named || (type && !magpieForwards(type) ? type : "");
    const names = name ? [...ancestors, name] : ancestors;
    if (Array.isArray(tool.tools) && tool.tools.length) {
      eachLeaf(tool.tools, visit, names);
      continue;
    }
    visit(tool, names);
  }
}

function treeHas(tools, pattern) {
  let found = false;
  eachLeaf(tools, (_tool, names) => {
    if (!found && names.some((name) => pattern.test(flatName(name)))) found = true;
  });
  return found;
}

function isHarnessTool(tool) {
  // DeepSeek Harness sends Anthropic tools: a name plus input_schema, and
  // no Responses type. Codex's own tools are function, custom or namespace.
  return !!tool?.input_schema && !tool.type && !tool.function;
}

function withoutHarnessTools(tools) {
  if (!Array.isArray(tools)) return tools;
  let changed = false;
  const next = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") {
      next.push(tool);
      continue;
    }
    if (Array.isArray(tool.tools) && tool.tools.length) {
      const nested = withoutHarnessTools(tool.tools);
      if (nested !== tool.tools) {
        changed = true;
        if (nested.length) next.push({ ...tool, tools: nested });
      } else {
        next.push(tool);
      }
      continue;
    }
    if (isHarnessTool(tool)) {
      changed = true;
      continue;
    }
    next.push(tool);
  }
  return changed ? next : tools;
}

function prepareTools(tools, state) {
  if (!Array.isArray(tools)) return tools;
  const own = withoutHarnessTools(tools);
  const adapted = own.map(adaptTool);
  let next = adapted.length === own.length && adapted.every((tool, index) => tool === own[index]) ? own : adapted;
  if (state.wantPatch && !state.injected && treeHas(next, SHELL_NAME) && !treeHas(next, PATCH_NAME)) {
    next = next.concat([PATCH_TOOL]);
    state.injected = true;
  }
  return packTools(next, state.budget);
}

function looksLikeCodex(tools) {
  let found = false;
  eachLeaf(tools, (tool, names) => {
    if (found) return;
    const blob = names.join(" ");
    if (/exec_command|write_stdin|apply_patch|codex_apps/i.test(blob)) found = true;
    if (tool?.type === "custom" && toolName(tool) === "apply_patch") found = true;
  });
  return found;
}

function clientOf(ctx, body) {
  const agent = String(ctx?.agent || ctx?.caller?.agent || "").trim().toLowerCase();
  if (agent === "codex" || agent.startsWith("codex-") || agent.startsWith("codex/")) return "codex";
  if (agent === "dsh" || agent.startsWith("dsh-") || agent.includes("harness")) return "dsh";
  if (agent) return agent;
  const trees = [];
  if (Array.isArray(body?.tools)) trees.push(body.tools);
  if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      if (item && typeof item === "object" && Array.isArray(item.tools)) trees.push(item.tools);
    }
  }
  if (trees.some((tools) => looksLikeCodex(tools))) return "codex";
  return "other";
}

function budgetOf(ctx) {
  const raw = Number(ctx?.options?.budget);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_BUDGET;
}

export function onProvider(body, ctx) {
  if (ctx?.provider?.id !== "agy-cli") return;
  if (!body || typeof body !== "object") return;
  // Magpie sets ctx.agent from the caller's User-Agent: codex, or dsh for
  // DeepSeek Harness. Only Codex has the Apps dump that crowds out its shell.
  if (clientOf(ctx, body) !== "codex") return;

  const budget = budgetOf(ctx);
  const trees = [];
  if (Array.isArray(body.tools)) trees.push(body.tools);
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (item && typeof item === "object" && Array.isArray(item.tools)) trees.push(item.tools);
    }
  }
  const state = {
    budget,
    wantPatch: trees.some((tools) => treeHas(tools, SHELL_NAME)) && !trees.some((tools) => treeHas(tools, PATCH_NAME)),
    injected: false,
  };
  let changed = false;
  const out = { ...body };

  if (Array.isArray(body.tools)) {
    const packed = prepareTools(body.tools, state);
    if (packed !== body.tools) {
      out.tools = packed;
      changed = true;
    }
  }

  if (Array.isArray(body.input)) {
    let inputChanged = false;
    const mapped = body.input.map((item) => {
      if (!item || typeof item !== "object" || !Array.isArray(item.tools)) return item;
      const packed = prepareTools(item.tools, state);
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
