/**
 * `chatbot`'s answer to `core`'s slot `containerParents` (#6153; `core/needs.ts`, "Which parents a write adds above the
 * node it writes"): the empty container parents of a chatbot Agent's conversation, stage and prompt nodes, as
 * `chatbotAncestors.ts` computes and writes them (#5390).
 *
 * The record imports only types at load and loads `chatbotAncestors.ts` when a member is asked, so the composition and
 * the test setup can both provide this one record without loading `platform`'s Agent reads, and a test's `vi.mock` of
 * anything those import still applies. Each member is the function of the same purpose there, with nothing added.
 */
import type { ContainerParents } from '../../core/needs.js';

const body = () => import('./chatbotAncestors.js');

export const chatbotContainerParents: ContainerParents = {
  missing: async (tx, memoryId, locs) => (await body()).missingChatbotContainers(tx, memoryId, locs),
  create: async (tx, memoryId, locs, createdBy) => (await body()).createChatbotContainers(tx, memoryId, locs, createdBy),
  seed: async (tx, memoryId, createdBy) => (await body()).seedChatbotContainers(tx, memoryId, createdBy),
};
