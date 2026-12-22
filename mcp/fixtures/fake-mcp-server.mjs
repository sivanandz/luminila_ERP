#!/usr/bin/env node
// Fake MCP server fixture for the Luminila bridge tests. Node builtins only.
//
// Reads newline-delimited JSON-RPC requests on stdin and answers with the
// frozen golden response bodies from brainstorm/contract.md section 10, always
// echoing the received request `id`.
//
// FAKE_MCP_MODE:
//   normal (default) | tool-error | rpc-error | hang | bad-json | exit-immediately
//
// Test seams (optional, not part of the wire contract):
//   FAKE_MCP_LOG=<file>     append one JSON line {request, response} per message
//   FAKE_MCP_STDERR=<text>  write one startup diagnostic line to stderr
//
// Tool visibility: when LUMINILA_MCP_PROFILE=operator and
// LUMINILA_MCP_ENABLE_WRITES is truthy (1/true), `create_customer` is included
// in tools/list (with a `confirm` schema property); otherwise the catalog is
// the single read tool `get_store_overview`.

import fs from 'node:fs';

const MODE = (process.env.FAKE_MCP_MODE || 'normal').trim().toLowerCase();

if (MODE === 'exit-immediately') {
  process.exit(1);
}

const STARTUP_STDERR = process.env.FAKE_MCP_STDERR;
if (STARTUP_STDERR) {
  process.stderr.write(`${STARTUP_STDERR}\n`);
}

const LOG_PATH = process.env.FAKE_MCP_LOG || '';

const SERVER_INFO = { name: 'luminila-mcp', version: '1.0.0' };
const CAPABILITIES = { tools: { listChanged: false } };
const SUPPORTED_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2024-11-05'];

const READ_TOOL = {
  name: 'get_store_overview',
  title: 'Store overview',
  description: 'Fixture read tool.',
  inputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: { days: { type: 'integer', minimum: 1, maximum: 365 } },
    additionalProperties: false,
  },
  annotations: {
    title: 'Store overview',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const WRITE_TOOL = {
  name: 'create_customer',
  title: 'Create customer',
  description:
    'Create a customer record after operator approval. Returns the existing record without writing when the phone number already exists.',
  inputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 2, maxLength: 120, description: 'Customer full name.' },
      phone: {
        type: 'string',
        minLength: 6,
        maxLength: 20,
        description: 'Customer phone number with country/area code when known.',
      },
      email: {
        description: 'Optional email address.',
        type: 'string',
        maxLength: 160,
        format: 'email',
      },
      city: { description: 'Optional city.', type: 'string', maxLength: 80 },
      customerType: {
        description: 'Customer segment. Default retail.',
        type: 'string',
        enum: ['retail', 'wholesale', 'vip'],
      },
      confirm: {
        type: 'boolean',
        const: true,
        description: 'Must be true to confirm this write.',
      },
    },
    required: ['name', 'phone', 'confirm'],
    additionalProperties: false,
  },
  annotations: {
    title: 'Create customer',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

function writesEnabled() {
  const profile = (process.env.LUMINILA_MCP_PROFILE || 'analyst').trim().toLowerCase();
  const flag = (process.env.LUMINILA_MCP_ENABLE_WRITES || '').trim().toLowerCase();
  return profile === 'operator' && (flag === '1' || flag === 'true');
}

function catalog() {
  return writesEnabled() ? [READ_TOOL, WRITE_TOOL] : [READ_TOOL];
}

function logEntry(entry) {
  if (!LOG_PATH) return;
  try {
    fs.appendFileSync(LOG_PATH, `${JSON.stringify(entry)}\n`);
  } catch {
    // Logging is a test seam only; never fail the protocol because of it.
  }
}

let badJsonSent = false;

function handleLine(rawLine) {
  const line = rawLine.replace(/\r$/, '');
  if (line.trim() === '') return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) return;

  const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
  const id = message.id;
  const method = typeof message.method === 'string' ? message.method : '';
  const params =
    message.params && typeof message.params === 'object' && !Array.isArray(message.params)
      ? message.params
      : {};
  const meta =
    params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta)
      ? params._meta
      : {};
  const version = meta['io.modelcontextprotocol/protocolVersion'] || meta.protocolVersion;
  const is2026 = version === '2026-07-28';

  if (!hasId) {
    logEntry({ request: message, response: null });
    return;
  }

  if (MODE === 'hang') {
    logEntry({ request: message, response: null });
    return;
  }

  if (MODE === 'bad-json') {
    logEntry({ request: message, response: null });
    if (!badJsonSent) {
      badJsonSent = true;
      process.stdout.write('not json\n');
    }
    return;
  }

  const send = (response) => {
    logEntry({ request: message, response });
    process.stdout.write(`${JSON.stringify(response)}\n`);
  };
  const rpcError = (code, text, data) => {
    send({ jsonrpc: '2.0', id, error: { code, message: text, data } });
  };

  if (MODE === 'rpc-error') {
    rpcError(-32602, 'Tool is not available.', { code: 'TOOL_NOT_AVAILABLE' });
    return;
  }

  if (method === 'server/discover') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2026-07-28',
        supportedVersions: SUPPORTED_VERSIONS,
        capabilities: CAPABILITIES,
        serverInfo: SERVER_INFO,
        resultType: 'complete',
      },
    });
    return;
  }

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-11-25',
        capabilities: CAPABILITIES,
        serverInfo: SERVER_INFO,
      },
    });
    return;
  }

  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    const result = { tools: catalog() };
    if (is2026) result.resultType = 'complete';
    send({ jsonrpc: '2.0', id, result });
    return;
  }

  if (method === 'tools/call') {
    const toolName = params.name;
    if (MODE === 'tool-error') {
      const result = {
        content: [{ type: 'text', text: 'Tool execution failed.' }],
        isError: true,
      };
      if (is2026) result.resultType = 'complete';
      send({ jsonrpc: '2.0', id, result });
      return;
    }
    if (toolName === 'get_store_overview') {
      const result = {
        content: [{ type: 'text', text: 'Fixture overview.' }],
        structuredContent: {
          summary: 'Fixture overview.',
          data: { windowDays: 7, revenue: 1500 },
        },
        isError: false,
      };
      if (is2026) result.resultType = 'complete';
      send({ jsonrpc: '2.0', id, result });
      return;
    }
    if (toolName === 'create_customer') {
      if (!writesEnabled()) {
        rpcError(-32602, 'Tool is not available.', { code: 'TOOL_NOT_AVAILABLE' });
        return;
      }
      const args =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? params.arguments
          : {};
      if (args.confirm !== true) {
        rpcError(-32602, 'Write tools require confirm: true.', { code: 'CONFIRM_REQUIRED' });
        return;
      }
      const result = {
        content: [{ type: 'text', text: 'Fixture customer created.' }],
        structuredContent: {
          summary: 'Fixture customer created.',
          data: { created: true },
        },
        isError: false,
      };
      if (is2026) result.resultType = 'complete';
      send({ jsonrpc: '2.0', id, result });
      return;
    }
    rpcError(-32602, 'Tool is not available.', { code: 'TOOL_NOT_AVAILABLE' });
    return;
  }

  rpcError(-32601, 'Method not found.', { code: 'METHOD_NOT_FOUND' });
}

let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  pending += chunk;
  let newline = pending.indexOf('\n');
  while (newline !== -1) {
    const line = pending.slice(0, newline);
    pending = pending.slice(newline + 1);
    handleLine(line);
    newline = pending.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  if (pending.trim() !== '') handleLine(pending);
  process.exit(0);
});
process.stdin.on('error', () => {
  process.exit(0);
});
