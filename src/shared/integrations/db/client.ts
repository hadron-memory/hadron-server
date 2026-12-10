import { poolDatasourceUrl } from './poolUrl.js';
import { dbClientNeeds } from './needs.js';
import { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { generateId } from '../../lib/id.js';
import { currentActor } from '../../lib/requestActor.js';

/**
 * #455: the models the id hooks below must leave alone, because they have no
 * field named `id` (composite keys such as AppMember, and single-column keys
 * such as OAuthClient.clientId or UserMerge). Assigning `id` on one of these
 * makes Prisma refuse the write.
 *
 * Derived from the generated client's schema, keyed on "no field named
 * `id`" rather than on `@@id` (UserMerge and CommentMeta have neither), so a
 * new model can never be missed. The hand-kept list it replaces had already
 * missed WorkerDeliveryTaskEvent and StopConsumerDeclaration.
 */
export const MODELS_WITHOUT_ID: ReadonlySet<string> = new Set(
  Prisma.dmmf.datamodel.models
    .filter((model) => !model.fields.some((field) => field.name === 'id'))
    .map((model) => model.name),
);

const datasourceUrl = poolDatasourceUrl(process.env.DATABASE_URL, process.env);
/**
 * #3997 (R12): a secret version's ciphertext is left out of every default select, at the client layer, so a reader that
 * forgets a `select` still carries none. Only the store path and (S3) the read path ask for it by name
 * (`omit: { valueEncrypted: false }`).
 */
const basePrisma = new PrismaClient({
  ...(datasourceUrl === undefined ? {} : { datasourceUrl }),
  omit: {
    secretVersion: { valueEncrypted: true },
    secretChangeRequest: { stagedValueEncrypted: true },
    // #855: the stored GENERATED duration_ms is read-only (Postgres refuses a write to it) and a BigInt (JSON.stringify of a
    // whole row throws), so no default read carries it; the appRuns sort orders by it without selecting it.
    appRun: { durationMs: true },
    // #5018: a BigInt as well (JSON.stringify of a whole node row throws), kept by triggers; the field resolver and the backfill ask for it.
    node: { revisionBytes: true },
  },
});

type NodeData = Record<string, unknown>;

/**
 * #1610 — stamp the Worker / Agent behind a node write (requestActor.ts), in
 * ONE place for every write path rather than at each of the ~40 node write
 * sites, so a new site cannot silently miss it. A value the caller set
 * explicitly is kept.
 *
 *   - A create records its creator. A request with no actor leaves the
 *     columns at their null default.
 *   - An update that touches an authored field (`core` says which, through
 *     the slot `authoredNodeFields` of `needs.ts`)
 *     records its editor, and CLEARS a previous one when no actor is behind
 *     it, so `updatedBy*` always describes the LAST AUTHORED edit. (Not the
 *     `updatedAt` clock, which operational writes also advance.)
 *     Operational writes (embedding markers, approval/mint columns, the
 *     reconcile) touch no authored field and stamp nothing.
 */
function stampNodeCreate(data: NodeData): void {
  const actor = currentActor();
  if (!('createdByWorkerId' in data)) data.createdByWorkerId = actor.workerId;
  if (!('createdByAgentId' in data)) data.createdByAgentId = actor.agentId;
}

function stampNodeUpdate(data: NodeData): void {
  // #887: deleted nodes never carry a passage truncation declaration.
  if (data.deletedAt != null && !(typeof data.deletedAt === 'object' && 'set' in data.deletedAt && data.deletedAt.set == null)) {
    data.embeddingTruncatedChunks = null;
  }
  const authored = dbClientNeeds.use('authoredNodeFields')();
  if (!Object.keys(data).some((key) => authored.has(key))) return;
  const actor = currentActor();
  if (!('updatedByWorkerId' in data)) data.updatedByWorkerId = actor.workerId;
  if (!('updatedByAgentId' in data)) data.updatedByAgentId = actor.agentId;
  // #2176: the User behind the edit, stamped with the Worker / Agent so a clear is a clear for all three.
  if (!('updatedByUserId' in data)) data.updatedByUserId = actor.userId ?? null;
}

/**
 * #1610: Node writes nested inside another model's write (e.g.
 * `memory.create({ data: { nodes: { create: … } } })`) never reach the Node
 * hooks above, so they would carry no attribution. None exist (inventoried
 * for #1658); this keeps it that way by refusing loudly, rather than
 * attributing silently wrong. The relation fields typed `Node` in
 * schema.prisma, by model.
 */
const NODE_RELATIONS: Record<string, readonly string[]> = {
  Memory: ['nodes'],
  Edge: ['source', 'target'],
  PendingEdge: ['source'],
  NodeEmbedding: ['node'],
  NodeRevision: ['node'],
  NodeEdgeRemoval: ['source'],
  NodeContentValidationReport: ['node'],
  Channel: ['chatRoot'],
  UsageEvent: ['node'],
  NodeRoleRule: ['authorTask', 'validationTask', 'descriptionNode'],
  MemoryConfigTemplateRule: ['authorTask', 'validationTask', 'descriptionNode'],
};
const NESTED_WRITES = ['create', 'createMany', 'connectOrCreate', 'update', 'updateMany', 'upsert'];

export function assertNoNestedNodeWrite(model: string, data: unknown): void {
  const relations = NODE_RELATIONS[model];
  if (!relations || !data || typeof data !== 'object') return;
  for (const relation of relations) {
    const nested = (data as Record<string, unknown>)[relation];
    if (nested && typeof nested === 'object' && NESTED_WRITES.some((op) => op in nested)) {
      throw new Error(
        `Nested Node write through ${model}.${relation} is not allowed: it bypasses node attribution (#1610). Write the Node directly.`,
      );
    }
  }
}

/** A caller-supplied id is kept; only a missing (or empty) one is generated. */
const injectId = (data: NodeData): void => {
  if (!data.id) data.id = generateId();
};

const eachData = (data: unknown, stamp: (d: NodeData) => void): void => {
  if (Array.isArray(data)) for (const row of data) stamp(row as NodeData);
  else if (data && typeof data === 'object') stamp(data as NodeData);
};

/**
 * Extended Prisma client that auto-generates UUIDv7 IDs (no dashes) for every
 * create, createMany, createManyAndReturn and upsert where `id` is not
 * explicitly provided. #455: the batch writes used to fall through to the
 * schema's `@default(cuid())`, so a row's id domain depended on which insert
 * path wrote it.
 */
/**
 * Refuses a process that did not load the composition, at the statement it is about to run. Both slots of the client's
 * register are required, so reading one of them is the whole check; the value is not needed here.
 */
function assertDbClientComposed(): void {
  dbClientNeeds.use('authoredNodeFields');
}

export const db = basePrisma.$extends({
  query: {
    $allModels: {
      async create({ model, args, query }) {
        // Some models (e.g. AppAgent) have composite primary keys and no `id`
        // field. Assigning `id` on those would make Prisma throw, so skip them.
        if (!MODELS_WITHOUT_ID.has(model)) {
          const data = args.data as Record<string, unknown>;
          if (!data.id) {
            data.id = generateId();
          }
        }
        // #1610: stamped alongside the id default, so a Node create has one
        // hook rather than two whose order would matter.
        if (model === 'Node') stampNodeCreate(args.data as NodeData);
        assertNoNestedNodeWrite(model, args.data);
        return query(args);
      },
      async createMany({ model, args, query }) {
        if (!MODELS_WITHOUT_ID.has(model)) eachData(args.data, injectId);
        if (model === 'Node') eachData(args.data, stampNodeCreate);
        return query(args);
      },
      async createManyAndReturn({ model, args, query }) {
        if (!MODELS_WITHOUT_ID.has(model)) eachData(args.data, injectId);
        if (model === 'Node') eachData(args.data, stampNodeCreate);
        return query(args);
      },
      async update({ model, args, query }) {
        assertNoNestedNodeWrite(model, args.data);
        return query(args);
      },
      async upsert({ model, args, query }) {
        if (!MODELS_WITHOUT_ID.has(model)) {
          const create = args.create as Record<string, unknown>;
          if (!create.id) {
            create.id = generateId();
          }
        }
        if (model === 'Node') {
          stampNodeCreate(args.create as NodeData);
          stampNodeUpdate(args.update as NodeData);
        }
        assertNoNestedNodeWrite(model, args.create);
        assertNoNestedNodeWrite(model, args.update);
        return query(args);
      },
    },
    node: {
      async update({ args, query }) {
        stampNodeUpdate(args.data as NodeData);
        return query(args);
      },
      async updateMany({ args, query }) {
        stampNodeUpdate(args.data as NodeData);
        return query(args);
      },
      async updateManyAndReturn({ args, query }) {
        stampNodeUpdate(args.data as NodeData);
        return query(args);
      },
    },
  },
}).$extends({
  query: {
    // Model and raw-query writes share the same typed trigger-error boundary. Both slots are read BEFORE the
    // statement runs (`needs.ts`): a process that did not load the composition is refused here, at its first
    // statement, and never later, where the refusal would stand in for the database's own error.
    async $allOperations({ args, query }) {
      assertDbClientComposed();
      const refusalOf = dbClientNeeds.use('refusalOfDatabaseError');
      try { return await query(args); }
      catch (error) { throw refusalOf(error) ?? error; }
    },
  },
}) as unknown as PrismaClient;
