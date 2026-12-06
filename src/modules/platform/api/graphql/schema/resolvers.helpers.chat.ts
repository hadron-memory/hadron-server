/**
 * Resolver helpers for chats: a chat's title, the extraction spec of a chat script, and the respond tool's schema.
 *
 * Moved verbatim out of `core/api/graphql/schema/resolvers.helpers.ts` (#6153): no file of `auth`, `core` or `shared` uses
 * them, and chats are `platform`'s.
 */
import type { ChatScript } from '../../../lib/chatScript.js';
import { conversationStageOrder } from '../../../lib/chatRouting/nextStage.js';

/**
 * Derive a human-readable title for a saved chat. Priority:
 * 1. User-set title (`data.title`)
 * 2. LLM-extracted title (`data.llmTitle`)
 * 3. First user message, truncated to 60 chars
 * 4. Fallback: "Untitled chat"
 */
export function deriveChatTitle(
  _node: { loc: string },
  data: Record<string, unknown>,
  firstMessage: string | null,
): string {
  const explicit = typeof data.title === 'string' ? data.title.trim() : '';
  if (explicit) return explicit;
  const llm = typeof data.llmTitle === 'string' ? data.llmTitle.trim() : '';
  if (llm) return llm;
  if (firstMessage) {
    const trimmed = firstMessage.trim().replace(/\s+/g, ' ');
    return trimmed.length > 60 ? trimmed.slice(0, 57) + '…' : trimmed;
  }
  return 'Untitled chat';
}

export type ExtractionSpecEntry = { field: string; description?: string; shape?: string };

/**
 * Merge extractionSpec from three levels: agent (config node) →
 * conversation → stage. Stage-level fields win on conflict.
 *
 * Exported (#910) because the WRITE path needs the same list the tool schema
 * was built from: a spec's `field` carries the destination prefix that says
 * where each extracted value is filed, and the model answers with the bare
 * last segment. Deriving the two from one function is what keeps the routing
 * key and the schema property name in agreement.
 */
export async function resolveExtractionSpec(
  script: ChatScript,
  convName: string | null,
  stageData: Record<string, unknown>,
): Promise<ExtractionSpecEntry[]> {
  const allSpecs: ExtractionSpecEntry[] = [];

  // 1. Agent-level: config node with agentExtractionSpec
  // #4034: through the chat script reader, so a pinned chat reads the config and conversation of its revision.
  const configNode = await script.node('config');
  const agentSpec = (configNode?.data as Record<string, unknown>)?.agentExtractionSpec as ExtractionSpecEntry[] | undefined;
  if (agentSpec?.length) allSpecs.push(...agentSpec);

  // 2. Conversation-level
  if (convName) {
    const convNode = await script.node(`conversations:${convName}`);
    const convSpec = (convNode?.data as Record<string, unknown>)?.extractionSpec as ExtractionSpecEntry[] | undefined;
    if (convSpec?.length) allSpecs.push(...convSpec);
  }

  // 3. Stage-level
  const stageSpec = stageData.extractionSpec as ExtractionSpecEntry[] | undefined;
  if (stageSpec?.length) allSpecs.push(...stageSpec);

  // De-duplicate by field name (stage wins — added last, scanned last)
  const seen = new Set<string>();
  const deduped: ExtractionSpecEntry[] = [];
  for (let i = allSpecs.length - 1; i >= 0; i--) {
    const fieldName = allSpecs[i].field.split('.').pop() ?? allSpecs[i].field;
    if (!seen.has(fieldName)) {
      seen.add(fieldName);
      deduped.unshift(allSpecs[i]);
    }
  }
  return deduped;
}

/**
 * Build the respond() tool schema from the merged spec. Always includes
 * onTrack + offTrackReason fields for continuous routing.
 *
 * The property name is the field's LAST dotted segment — the leading
 * segment is the destination (#910) and is not something the model should
 * see or answer with.
 */
export async function buildRespondToolSchema(
  script: ChatScript,
  convName: string | null,
  stageData: Record<string, unknown>,
): Promise<Array<{ name: string; description: string; parameters: unknown }> | null> {
  const deduped = await resolveExtractionSpec(script, convName, stageData);

  const dataProps: Record<string, unknown> = {};
  for (const spec of deduped) {
    const fieldName = spec.field.split('.').pop() ?? spec.field;
    dataProps[fieldName] = { type: spec.shape ?? 'string', description: spec.description ?? fieldName };
  }

  return respondToolDefinition(dataProps, await conversationStageOrder(script, convName));
}

/**
 * The respond() tool around an extraction data schema. Split out of
 * buildRespondToolSchema (#4005) so the saved-config chat probe offers the
 * SAME tool shape a chat turn does, with no extraction fields.
 */
export function respondToolDefinition(
  dataProps: Record<string, unknown>,
  stageNames?: readonly string[] | null,
): Array<{ name: string; description: string; parameters: unknown }> {
  return [{
    name: 'respond',
    description: 'Respond to the user and extract data',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Your response to the user' },
        data: { type: 'object', properties: dataProps },
        // #4077: an empty or unreadable list offers no enum; an empty one would tell the model the conversation has no stages.
        next_stage: stageNames && stageNames.length > 0
          ? {
              // #4035: exactly this conversation's stages, plus null to stay. A name outside the list moves nothing.
              type: ['string', 'null'],
              enum: [...stageNames, null],
              description: `Stage to transition to, one of: ${stageNames.join(', ')} (null to stay in current stage)`,
            }
          : { type: ['string', 'null'], description: 'Stage to transition to (null to stay in current stage)' },
        goal_reached: { type: 'boolean', description: 'Set true only when the current conversation goal has been reached; follow the stage prompt to decide. Omitted or false means it is not complete. This flag wins over next_stage.' },
        onTrack: { type: 'boolean', description: 'Is the current conversation/stage still the right fit for what the user is asking?' },
        offTrackReason: { type: 'string', description: 'If onTrack is false, explain why the conversation seems off-track' },
      },
      required: ['message', 'onTrack'],
    },
  }];
}
