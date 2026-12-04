/**
 * #395 (cor:int:020:02, Holger R8/R9): `nodeExport(format: PDF)` prints the node's content always, and the
 * sections the caller names are ADDED after it, in the fixed order Abstract, Data, Properties, Edges, Metadata
 * (Comments is scoped out until Holger answers the spec's Q1), Data and Properties as two-column tables, Edges
 * as a list, an empty section left out. `full` is ignored for a PDF. The PDF service is mocked: what the
 * resolver hands it is the Markdown this slice owns.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../platform/lib/pdfClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../platform/lib/pdfClient.js')>()),
  renderMarkdownToPdf: vi.fn(async () => ({ base64: 'UERG', bytes: 3 })),
}));
const { renderMarkdownToPdf } = await import('../../../../platform/lib/pdfClient.js');

const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

let memoryId: string;
let readerId: string;
let strangerId: string;
let nodeId: string;
let emptyId: string;
const ctx = (userId = readerId): Context => ({ db, userId, roles: [] });

/** The Markdown the resolver handed the PDF service on its last call. */
const printed = () => {
  const calls = vi.mocked(renderMarkdownToPdf).mock.calls;
  return calls[calls.length - 1]![0] as string;
};
// #4139: nodeExport takes `ref` (the ruled hard rename, PR #4763); this test arrived
// from main (#5095) still spelling the old `id` argument, so the call site carries the rename.
const exportPdf = (args: Record<string, unknown> = {}, id = nodeId, c = ctx()) =>
  Q.nodeExport({}, { ref: id, format: 'PDF', ...args }, c);
/** Index of a section heading in the printed Markdown, so an order can be asserted. */
const at = (heading: string) => printed().indexOf(`## ${heading}`);

beforeEach(async () => {
  await cleanDb(db);
  vi.mocked(renderMarkdownToPdf).mockClear();
  const org = await db.organization.create({ data: { id: generateId(), name: 'Pdf395', urn: 'pdf395' } });
  const reader = await db.user.create({ data: { id: generateId(), handle: 'pdf395-reader' } });
  const stranger = await db.user.create({ data: { id: generateId(), handle: 'pdf395-stranger' } });
  readerId = reader.id;
  strangerId = stranger.id;
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: reader.id, role: 'READER' } });
  const memory = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: 'pdf395:kb', name: 'kb', class: 'knowledge', visibility: 'ORGANIZATION' },
  });
  memoryId = memory.id;
  const part = await db.node.create({ data: { id: generateId(), memoryId, loc: 'guide:part', name: 'Part', content: 'INCLUDED-PART-TEXT' } });
  const target = await db.node.create({ data: { id: generateId(), memoryId, loc: 'guide:more', name: 'More', tags: [] } });
  const node = await db.node.create({
    data: {
      id: generateId(), memoryId, loc: 'guide:intro', name: 'Intro', description: 'One-liner', alias: 'intro-alias',
      abstract: 'A longer summary.', content: `Body text.\n\n{{> ${part.loc}}}`, tags: ['guide', 'intro'],
      data: { region: 'EU', score: 7 }, properties: { owner: 'ops', tier: 'gold' },
    },
  });
  nodeId = node.id;
  await db.edge.create({
    data: { id: generateId(), memoryId, sourceId: node.id, targetId: target.id, loc: 'guide:intro:next:guide:more', name: 'next', description: 'what follows' },
  });
  const empty = await db.node.create({ data: { id: generateId(), memoryId, loc: 'guide:empty', name: 'Empty one', content: '', tags: [] } });
  emptyId = empty.id;
});

describe('#395 a PDF prints the content, and added sections follow it', () => {
  it('names no sections: the content only, the include resolved (as today)', async () => {
    const out = await exportPdf();
    expect(out).toMatchObject({ format: 'PDF', mimeType: 'application/pdf', encoding: 'BASE64', data: 'UERG' });
    expect(printed()).toContain('Body text.');
    expect(printed()).toContain('INCLUDED-PART-TEXT');
    expect(printed()).not.toContain('{{>');
    expect(printed()).not.toMatch(/^## /m);
  });

  it('ABSTRACT adds the abstract after the content', async () => {
    await exportPdf({ sections: ['ABSTRACT'] });
    expect(printed()).toContain('## Abstract');
    expect(printed()).toContain('A longer summary.');
    expect(printed().indexOf('INCLUDED-PART-TEXT')).toBeLessThan(at('Abstract'));
  });

  it('DATA adds a two-column table', async () => {
    await exportPdf({ sections: ['DATA'] });
    expect(printed()).toContain('## Data');
    expect(printed()).toMatch(/\| Key \| Value \|\n\| --- \| --- \|\n\| region \| EU \|\n\| score \| 7 \|/);
  });

  it('PROPERTIES adds a two-column table', async () => {
    await exportPdf({ sections: ['PROPERTIES'] });
    expect(printed()).toContain('## Properties');
    expect(printed()).toMatch(/\| Key \| Value \|\n\| --- \| --- \|\n\| owner \| ops \|\n\| tier \| gold \|/);
  });

  it('EDGES adds a list', async () => {
    await exportPdf({ sections: ['EDGES'] });
    expect(printed()).toContain('## Edges');
    expect(printed()).toMatch(/^- next → guide:more — what follows$/m);
  });

  it('METADATA adds a block (a list under a heading, never YAML frontmatter)', async () => {
    await exportPdf({ sections: ['METADATA'] });
    expect(printed()).toContain('## Metadata');
    expect(printed()).toMatch(/^- Loc: guide:intro$/m);
    expect(printed()).toMatch(/^- Alias: intro-alias$/m);
    expect(printed()).toMatch(/^- Tags: guide, intro$/m);
    expect(printed()).not.toMatch(/^---$/m);
  });

  it('CONTENT is a no-op: the same Markdown as naming nothing', async () => {
    await exportPdf();
    const bare = printed();
    await exportPdf({ sections: ['CONTENT'] });
    expect(printed()).toBe(bare);
  });
});

describe('#395 the fixed order, whatever the caller named', () => {
  it('prints Abstract, Data, Properties, Edges, Metadata for any request order', async () => {
    await exportPdf({ sections: ['METADATA', 'EDGES', 'PROPERTIES', 'DATA', 'ABSTRACT'] });
    const order = ['Abstract', 'Data', 'Properties', 'Edges', 'Metadata'].map(at);
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    await exportPdf({ sections: ['ABSTRACT', 'DATA', 'PROPERTIES', 'EDGES', 'METADATA'] });
    expect(['Abstract', 'Data', 'Properties', 'Edges', 'Metadata'].map(at)).toEqual(order);
  });

  it('a request naming Edges then Abstract prints the abstract first (the spec example)', async () => {
    await exportPdf({ sections: ['EDGES', 'ABSTRACT'] });
    expect(at('Abstract')).toBeGreaterThan(0);
    expect(at('Abstract')).toBeLessThan(at('Edges'));
  });

  it('an added section is ADDED, not an exact set: the content stays when CONTENT is not named', async () => {
    await exportPdf({ sections: ['DATA'] });
    expect(printed()).toContain('Body text.');
    expect(printed()).not.toContain('## Abstract');
    expect(printed()).not.toContain('## Edges');
  });

  it('the same section named twice prints once', async () => {
    await exportPdf({ sections: ['DATA', 'DATA'] });
    expect(printed().match(/^## Data$/gm)).toHaveLength(1);
  });
});

describe('#395 an empty section is left out; the title fallback is intact', () => {
  it('a section with nothing in it prints no heading', async () => {
    const bare = await db.node.create({ data: { id: generateId(), memoryId, loc: 'guide:bare', name: 'Bare', content: 'Only content.', tags: [] } });
    await exportPdf({ sections: ['ABSTRACT', 'DATA', 'PROPERTIES', 'EDGES'] }, bare.id);
    expect(printed()).toBe('Only content.');
  });

  it('empty content and no sections: the # <name> fallback', async () => {
    await exportPdf({}, emptyId);
    expect(printed()).toBe('# Empty one');
  });

  it('empty content with an added section: the fallback title, then the section', async () => {
    await db.node.update({ where: { id: emptyId }, data: { abstract: 'Only an abstract.' } });
    await exportPdf({ sections: ['ABSTRACT'] }, emptyId);
    expect(printed()).toBe('# Empty one\n\n## Abstract\n\nOnly an abstract.');
  });

  it('a Data value that is not an object prints as a fenced JSON block; an empty array is left out', async () => {
    await db.node.update({ where: { id: nodeId }, data: { data: [1, 2], properties: [] } });
    await exportPdf({ sections: ['DATA', 'PROPERTIES'] });
    expect(printed()).toContain('## Data\n\n```json\n[\n  1,\n  2\n]\n```');
    expect(printed()).not.toContain('## Properties');
  });

  it('a cell with a pipe or a newline cannot break the table', async () => {
    await db.node.update({ where: { id: nodeId }, data: { data: { note: 'a|b\nc' } } });
    await exportPdf({ sections: ['DATA'] });
    expect(printed()).toContain('| note | a\\|b c |');
  });
});

describe('#395 escaping and scalar values (blind F1, F2, F6)', () => {
  it('a backslash before a pipe is escaped too, so the pipe cannot end the cell', async () => {
    await db.node.update({ where: { id: nodeId }, data: { data: { path: 'a\\|b' } } });
    await exportPdf({ sections: ['DATA'] });
    // stored `a\|b` (backslash, pipe) prints as `a\\\|b`: the backslash doubled, the pipe escaped
    expect(printed()).toContain('| path | ' + 'a' + '\\\\' + '\\|' + 'b |');
  });

  it('an edge name and a metadata value with a pipe or newline stay on one line', async () => {
    await db.edge.updateMany({ where: { sourceId: nodeId }, data: { name: 'ne|xt', description: 'two\nlines' } });
    await db.node.update({ where: { id: nodeId }, data: { description: 'one|two\nthree' } });
    await exportPdf({ sections: ['EDGES', 'METADATA'] });
    expect(printed()).toContain('- ne\\|xt → guide:more — two lines');
    expect(printed()).toContain('- Description: one\\|two three');
  });

  it('a scalar Data value prints as a fenced block and an empty string prints nothing', async () => {
    await db.node.update({ where: { id: nodeId }, data: { data: 'plain text' } });
    await exportPdf({ sections: ['DATA'] });
    expect(printed()).toContain('## Data\n\n```json\n"plain text"\n```');
    await db.node.update({ where: { id: nodeId }, data: { data: '' } });
    await exportPdf({ sections: ['DATA'] });
    expect(printed()).not.toContain('## Data');
  });

  it('the node name reaches the PDF service as its title option', async () => {
    await exportPdf();
    expect(vi.mocked(renderMarkdownToPdf).mock.calls.at(-1)![1]).toMatchObject({ title: 'Intro' });
  });
});

describe('#395 the Edges section prints only live targets in memories the caller can read (§10, #781)', () => {
  const edgeTo = async (targetId: string, name: string) =>
    db.edge.create({ data: { id: generateId(), memoryId, sourceId: nodeId, targetId, loc: `guide:intro:${name}:${targetId}`, name } });
  /** A memory the reader can read (their own org) or cannot ('PRIVATE' here means: an org they are not in). */
  const otherMemory = async (readable: 'PRIVATE' | 'ORGANIZATION') => {
    const n = generateId().toLowerCase();
    const org = readable === 'ORGANIZATION'
      ? await db.organization.findFirstOrThrow({ where: { urn: 'pdf395' } })
      : await db.organization.create({ data: { id: generateId(), name: `Foreign ${n}`, urn: `foreign395-${n}` } });
    return db.memory.create({
      data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:kb-${n}`, name: 'other', class: 'knowledge', visibility: 'ORGANIZATION' },
    });
  };

  it('a target in a memory the caller cannot read is not printed', async () => {
    const hidden = await otherMemory('PRIVATE');
    const target = await db.node.create({ data: { id: generateId(), memoryId: hidden.id, loc: 'secret:target', name: 'Hidden target', tags: [] } });
    await edgeTo(target.id, 'peek');
    await exportPdf({ sections: ['EDGES'] });
    expect(printed()).toContain('guide:more');
    expect(printed()).not.toContain('secret:target');
    expect(printed()).not.toContain(target.id);
  });

  it('a soft-deleted target is not printed', async () => {
    const gone = await db.node.create({ data: { id: generateId(), memoryId, loc: 'guide:gone', name: 'Gone', tags: [], deletedAt: new Date() } });
    await edgeTo(gone.id, 'dead');
    await exportPdf({ sections: ['EDGES'] });
    expect(printed()).toContain('guide:more');
    expect(printed()).not.toContain('guide:gone');
  });

  it('a target in another memory the caller CAN read is still printed', async () => {
    const readable = await otherMemory('ORGANIZATION');
    const target = await db.node.create({ data: { id: generateId(), memoryId: readable.id, loc: 'open:target', name: 'Open target', tags: [] } });
    await edgeTo(target.id, 'open');
    await exportPdf({ sections: ['EDGES'] });
    expect(printed()).toContain('open:target');
  });

  it('when every edge is filtered the Edges section is left out', async () => {
    await db.edge.deleteMany({ where: { sourceId: nodeId } });
    const hidden = await otherMemory('PRIVATE');
    const target = await db.node.create({ data: { id: generateId(), memoryId: hidden.id, loc: 'secret:only', name: 'Only hidden', tags: [] } });
    await edgeTo(target.id, 'peek');
    await exportPdf({ sections: ['EDGES'] });
    expect(printed()).not.toContain('## Edges');
  });
});

describe('#395 `full` is ignored for a PDF; read access is unchanged', () => {
  it('full: true and full: false give the same Markdown', async () => {
    await exportPdf({ sections: ['ABSTRACT', 'DATA'], full: true });
    const asTrue = printed();
    await exportPdf({ sections: ['ABSTRACT', 'DATA'], full: false });
    expect(printed()).toBe(asTrue);
    await exportPdf({ full: true });
    const bareTrue = printed();
    await exportPdf({ full: false });
    expect(printed()).toBe(bareTrue);
  });

  it('a caller who may not read the node gets NOT_FOUND and no PDF is rendered', async () => {
    // #4139: the refusal is the typed NodeNotFoundError (code NODE_NOT_FOUND, top-level on the
    // instance; formatError maps it to extensions at the wire boundary) — carried from main's
    // old NOT_FOUND-in-extensions spelling by the ruled rename in PR #4763.
    await expect(exportPdf({ sections: ['ABSTRACT', 'DATA', 'EDGES', 'METADATA'] }, nodeId, ctx(strangerId)))
      .rejects.toMatchObject({ code: 'NODE_NOT_FOUND' });
    expect(renderMarkdownToPdf).not.toHaveBeenCalled();
  });

  it('the schema has no COMMENTS section (scoped out until Q1)', async () => {
    const { typeDefs } = await import('../../../../../composition/api/graphql/schema/typeDefs.js');
    const { buildSchema } = await import('graphql');
    const values = (buildSchema(typeDefs).getType('NodeExportSection') as import('graphql').GraphQLEnumType).getValues().map((v) => v.name);
    expect(values).toEqual(['METADATA', 'CONTENT', 'ABSTRACT', 'DATA', 'PROPERTIES', 'EDGES']);
  });
});
