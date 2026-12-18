/**
 * Runtime helpers for the Luminila MCP server.
 *
 * Pure catalog/descriptor/validation helpers plus the backend adapter that
 * lazily connects to PocketBase per `tools/call`. No PocketBase I/O happens
 * at import time or at server startup.
 */

import { z } from 'zod';
import { getHarnessProfile } from '../src/lib/ai/harness';
import { toolsForProfile } from '../src/lib/ai/tools/registry';
import type { AiTool } from '../src/lib/ai/tools/registry';
import type { McpConfig } from './config';
import type { McpBackend, McpToolDescriptor, RpcErrorObject, ToolCallOutcome } from './protocol';

export function selectVisibleTools(profileId: 'analyst' | 'operator', writesEnabled: boolean): AiTool[] {
    const profile = getHarnessProfile(profileId);
    const allowWrites = profile.allowWrites === true && writesEnabled === true;
    return toolsForProfile(profile).filter((tool) => tool.kind === 'read' || allowWrites);
}

function buildInputSchema(tool: AiTool): Record<string, unknown> {
    const base = z.toJSONSchema(tool.input) as Record<string, unknown>;
    if (tool.kind !== 'write') return base;
    const properties = {
        ...((base.properties as Record<string, unknown> | undefined) ?? {}),
        confirm: {
            type: 'boolean',
            const: true,
            description: 'Must be true to confirm this write.',
        },
    };
    const required = Array.isArray(base.required) ? [...(base.required as unknown[])] : [];
    if (!required.includes('confirm')) required.push('confirm');
    return { ...base, properties, required };
}

function buildAnnotations(tool: AiTool): McpToolDescriptor['annotations'] {
    if (tool.kind === 'read') {
        return {
            title: tool.title,
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        };
    }
    if (tool.name === 'add_order_note') {
        return {
            title: tool.title,
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
        };
    }
    return {
        title: tool.title,
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
    };
}

export function listToolDescriptors(profileId: 'analyst' | 'operator', writesEnabled: boolean): McpToolDescriptor[] {
    return selectVisibleTools(profileId, writesEnabled).map((tool) => ({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: buildInputSchema(tool),
        annotations: buildAnnotations(tool),
    }));
}

export function createLuminilaBackend(config: McpConfig): McpBackend {
    return {
        listTools: () => listToolDescriptors(config.profile, config.writesEnabled),
        callTool: async (): Promise<ToolCallOutcome> => {
            const error: RpcErrorObject = {
                code: -32602,
                message: 'Invalid params.',
                data: { code: 'INVALID_PARAMS' },
            };
            return { kind: 'rpc-error', error };
        },
    };
}
