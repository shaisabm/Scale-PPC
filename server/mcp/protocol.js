// The Model Context Protocol over JSON-RPC 2.0, for the transports in stdio.js and http.js. Only
// what a tools server needs: initialize, ping, tools/list and tools/call. Each message is handled on
// its own, so the HTTP transport can stay stateless.

export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST = PROTOCOL_VERSIONS[0];

/** A problem the caller can fix (bad input, unknown profile). Shown to them as the tool's result. */
export class ToolError extends Error {
  constructor(message, details) {
    super(message);
    this.name = "ToolError";
    this.details = details;
  }
}

const rpcError = (id, code, message, data) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } });

const typeOf = value => Array.isArray(value) ? "array" : value === null ? "null" : Number.isInteger(value) ? "integer" : typeof value;

function typeMatches(want, value) {
  const got = typeOf(value);
  const list = Array.isArray(want) ? want : [want];
  return list.some(t => t === got || (t === "number" && got === "integer"));
}

/**
 * Checks arguments against the subset of JSON Schema the tools use (type, enum, required, items,
 * properties, minimum, maximum, minItems, maxItems). Returns a list of problems, empty when fine.
 */
export function validate(schema, value, path = "arguments") {
  if (!schema || value === undefined) return [];
  const errors = [];
  if (schema.type && !typeMatches(schema.type, value)) return [`${path} must be ${[].concat(schema.type).join(" or ")}`];
  if (value === null) return [];
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path} must be one of ${schema.enum.join(", ")}`);
  if (typeof value === "number") {
    if (schema.minimum != null && value < schema.minimum) errors.push(`${path} must be at least ${schema.minimum}`);
    if (schema.maximum != null && value > schema.maximum) errors.push(`${path} must be at most ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems != null && value.length < schema.minItems) errors.push(`${path} needs at least ${schema.minItems} item(s)`);
    if (schema.maxItems != null && value.length > schema.maxItems) errors.push(`${path} takes at most ${schema.maxItems} items`);
    if (schema.items) value.forEach((item, i) => errors.push(...validate(schema.items, item, `${path}[${i}]`)));
  } else if (typeof value === "object") {
    for (const name of schema.required || []) if (value[name] === undefined || value[name] === null) errors.push(`${path}.${name} is required`);
    for (const [name, sub] of Object.entries(schema.properties || {})) errors.push(...validate(sub, value[name], `${path}.${name}`));
  }
  return errors;
}

/** The text a tool result shows: JSON for data, as the other Amazon Ads servers return it. */
const asContent = result => [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }];

/**
 * A server for `tools`, each { name, description, inputSchema, annotations, handler(args, ctx) }.
 * `onCall` hears about every call (for usage counts), and `log` about unexpected failures.
 */
export function createMcpServer({ name, version, instructions, tools, onCall = () => {}, log = () => {} }) {
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  const listed = tools.map(({ name, title, description, inputSchema, annotations }) => ({
    name, ...(title ? { title } : {}), description, inputSchema, ...(annotations ? { annotations } : {}),
  }));

  async function callTool(params, ctx) {
    if (typeof params?.name !== "string") return { error: [-32602, "params.name must be the tool's name, a string."] };
    const tool = byName.get(params.name);
    if (!tool) return { error: [-32602, `Unknown tool: ${params.name}`] };
    const args = params.arguments ?? {};
    const problems = typeOf(args) === "object" ? validate(tool.inputSchema, args) : ["arguments must be an object"];
    if (problems.length) return { result: { isError: true, content: asContent(`Invalid arguments: ${problems.join("; ")}`) } };
    const started = Date.now();
    try {
      const result = await tool.handler(args, ctx);
      await Promise.resolve(onCall({ tool: tool.name, ok: true, ms: Date.now() - started })).catch(() => {});
      return { result: { content: asContent(result), ...(result && typeof result === "object" && !Array.isArray(result) ? { structuredContent: result } : {}) } };
    } catch (err) {
      await Promise.resolve(onCall({ tool: tool.name, ok: false, ms: Date.now() - started })).catch(() => {});
      if (err instanceof ToolError) return { result: { isError: true, content: asContent(err.details ? { error: err.message, ...err.details } : err.message) } };
      log(`${tool.name} failed: ${err.stack || err.message}`);
      return { result: { isError: true, content: asContent(`${tool.name} failed: ${err.message}`) } };
    }
  }

  /** Handles one JSON-RPC message. Returns the response, or null for a notification or response. */
  async function handle(message, ctx = {}) {
    if (!message || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0") {
      return rpcError(message?.id, -32600, "Invalid Request");
    }
    const { id, method, params } = message;
    // A response to something this server asked, or a notification: nothing to answer.
    if (method === undefined || id === undefined) return null;
    if (typeof method !== "string") return rpcError(id, -32600, "Invalid Request");
    switch (method) {
      case "initialize": {
        const asked = params?.protocolVersion;
        return { jsonrpc: "2.0", id, result: {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name, version },
          ...(instructions ? { instructions } : {}),
        } };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: listed } };
      case "tools/call": {
        const { result, error } = await callTool(params, ctx);
        return error ? rpcError(id, ...error) : { jsonrpc: "2.0", id, result };
      }
      case "resources/list":
        return { jsonrpc: "2.0", id, result: { resources: [] } };
      case "resources/templates/list":
        return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
      case "prompts/list":
        return { jsonrpc: "2.0", id, result: { prompts: [] } };
      default:
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  }

  /** Handles a parsed body that may be one message or a batch. Returns what to send back, or null. */
  async function handleBody(body, ctx) {
    if (Array.isArray(body)) {
      if (!body.length) return rpcError(null, -32600, "Invalid Request");
      const answers = (await Promise.all(body.map(m => handle(m, ctx)))).filter(Boolean);
      return answers.length ? answers : null;
    }
    return handle(body, ctx);
  }

  return { handle, handleBody, tools: listed };
}

export const parseError = () => rpcError(null, -32700, "Parse error");
