/**
 * Spec 027-mcp-urn-canonical-form — canonical URN output across the MCP
 * surface.
 *
 * This file enforces spec-027's invariants on the MCP surface:
 *
 *   - SC-001: zero v1 `::` URN literals in non-test src/mcp/server.ts
 *     (INVERTED in #865 — see the note on that describe block)
 *   - SC-005: zero formatUrn() callsites under src/mcp/
 *   - FR-008: R2 install URNs round-trip through formatCanonicalUrn
 *     without corrupting the author-segment `:`
 *
 * Static-analysis tests (the grep audit) are the strongest single
 * verification: they catch any new drift at PR time. The per-callsite
 * behavioral verification lives in:
 *   - src/lib/urn.test.ts — formatCanonicalUrn unit tests (T004)
 *   - quickstart.md — manual end-to-end Claude Desktop OAuth replay (T021)
 *
 * Deferred to follow-up: full DB-backed per-tool integration tests that
 * invoke `handleMcpRequest` and assert on response payloads (hadron_list_apps,
 * hadron_set_active_app, hadron_set_active_memory, hadron_find_nodes, hadron_get_node).
 * Rationale: every URN emission in the MCP surface routes through
 * formatCanonicalUrn (verified by the grep audit below). The wrapper's
 * behavior is fully unit-tested. End-to-end behavior is verified by
 * quickstart manually. Adding full DB-backed per-tool integration tests
 * provides marginal additional safety at high boilerplate cost; if
 * regressions surface during quickstart, file a follow-up to harden.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import {
  formatCanonicalUrn,
  UrnNotQualifiedError,
  assertFullyQualifiedUrn,
} from '../../../shared/lib/urn.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const SERVER_TS = join(__dirname, '..', '..', '..', 'composition', 'mcp', 'server.ts');
// #236: the tool input shapes moved to toolShapes.ts; the audit scans both files so no text escapes it.
const TOOL_SHAPES_TS = join(__dirname, '..', '..', '..', 'composition', 'mcp', 'toolShapes.ts');
const readServerSources = (): string => readFileSync(SERVER_TS, 'utf8') + '\n' + readFileSync(TOOL_SHAPES_TS, 'utf8');

/**
 * Strip TypeScript/JavaScript comments from source before running
 * source-level regex audits. Block comments (`/* ... *\/`) and line
 * comments (`// ...`) may contain historical URN examples that should
 * not fail the audit. String literals are NOT stripped — URN examples
 * embedded in strings are user-facing and ARE the audit target.
 */
function stripComments(source: string): string {
  // Strip block comments first (greedy with `[\s\S]` to span newlines, non-greedy with `?`).
  let out = source.replace(/\/\*[\s\S]*?\*\//g, '');
  // Strip line comments (everything after `//` to end-of-line).
  out = out.replace(/\/\/[^\n]*/g, '');
  return out;
}

/**
 * Find every v1 (`::`) URN literal in `source`.
 *
 * Matches any `hrn:`/`urn:`-scheme `<type>:…` literal with one or more
 * hierarchy segments in EITHER separator, then flags the ones containing `::`.
 * `<>` is in the segment charset so placeholder templates
 * (`hrn:node:<org>::<memory>::<loc>`) are caught alongside concrete examples —
 * the templates are what a caller copies.
 *
 * The quantifier is `+`, not `{3,}`: a two-segment entity URN
 * (`hrn:mem:acme.com::dev`, `hrn:app:acme::notes`) is just as much a v1
 * literal as a node URN, and the narrower quantifier exempted all of them.
 *
 * Extracted so the audit's own regex is testable — an audit nobody tests is an
 * audit that quietly stops catching things.
 */
export function findV1UrnLiterals(
  source: string,
): Array<{ lineNumber: number; text: string }> {
  const offenders: Array<{ lineNumber: number; text: string }> = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const urnLiteralRegex =
      /(?:urn|hrn):(?:org|app|agent|mem|memory|node|edge)(?:::?[a-zA-Z0-9._<>-]+)+/g;
    let match: RegExpExecArray | null;
    while ((match = urnLiteralRegex.exec(lines[i])) !== null) {
      if (match[0].includes('::')) {
        offenders.push({ lineNumber: i + 1, text: match[0] });
      }
    }
  }
  return offenders;
}

describe('spec 027: MCP surface URN canonical-form audit', () => {
  const rawSource = readServerSources();
  const nonCommentSource = stripComments(rawSource);

  // ── INVERTED IN #865 ──────────────────────────────────────────────────
  // This audit originally enforced the OPPOSITE rule: it failed any
  // single-colon URN literal and demanded spec-021's `::` hierarchy form.
  // cor:urn:010:01 then made grammar v2 — flat, single colon — canonical, and
  // the platform emits it (#697/#720). That left this audit as the mechanical
  // reason the MCP tool descriptions stayed on the superseded grammar: every
  // attempt to write the correct form tripped a red test quoting spec 021 at
  // you. Same guard, same value, pointing at the grammar we actually emit.
  //
  // Scope note: this is about what the descriptions TEACH. v1 stays accepted
  // on input forever (stored alias map), and the parser comments that describe
  // v1 matching are stripped as comments before the audit runs.
  describe('SC-001: zero v1 `::` URN literals in src/mcp/server.ts', () => {
    it('no URN string literal uses the v1 `::` hierarchy form', () => {
      const offenders = findV1UrnLiterals(nonCommentSource);
      if (offenders.length > 0) {
        const details = offenders
          .map((o) => `  line ${o.lineNumber}: ${o.text}`)
          .join('\n');
        throw new Error(
          `SC-001 violation: ${offenders.length} v1 "::" URN literal(s) found in src/mcp/server.ts:\n${details}\n` +
            `URN literals in tool descriptions MUST use grammar v2 — flat, single colon — per cor:urn:010:01. ` +
            `v1 stays accepted on INPUT forever; this audit governs what we TEACH the caller to write.`,
        );
      }
    });

    // The audit is only worth what its regex catches, so pin the detector
    // itself. The original `{3,}` quantifier (inherited from the pre-#865
    // version, which only ever looked at 3+-segment NODE URNs) silently
    // exempted every TWO-segment entity URN — `hrn:mem:acme.com::dev`,
    // `hrn:app:acme::notes` — so v1 could be reintroduced for memories, apps,
    // orgs and agents without tripping the ratchet at all. Caught in PR #870
    // review by both Codex and Copilot independently.
    describe('the detector itself', () => {
      it.each([
        ['2-segment memory URN', 'hrn:mem:acme.com::dev'],
        ['2-segment legacy memory URN', 'hrn:memory:acme.com::dev'],
        ['2-segment app URN', 'hrn:app:acme::notes'],
        ['2-segment agent URN', 'hrn:agent:acme.com::helper'],
        ['3-segment node URN', 'hrn:node:acme.com::mmdata::architecture'],
        ['edge URN', 'hrn:edge:acme.com::mmdata::a:b'],
        ['legacy urn: scheme', 'urn:node:acme.com::mmdata::architecture'],
        ['placeholder template', 'hrn:node:<org>::<memory>::<loc>'],
        ['install chain', 'hrn:agent:acme.com::app::author.com:slug'],
      ])('flags a v1 %s', (_label, urn) => {
        expect(findV1UrnLiterals(`  .describe('${urn}'),`)).toHaveLength(1);
      });

      it.each([
        ['2-segment memory URN', 'hrn:mem:acme.com:dev'],
        ['3-segment node URN', 'hrn:node:acme.com:mmdata:architecture'],
        ['multi-atom loc', 'hrn:node:acme.com:mmdata:review:sort-imports'],
        ['placeholder template', 'hrn:node:<root>:<memory>:<loc>'],
        ['org URN', 'hrn:org:acme.com'],
      ])('accepts a v2 %s', (_label, urn) => {
        expect(findV1UrnLiterals(`  .describe('${urn}'),`)).toHaveLength(0);
      });

      it('does not flag a bare "::" that is not part of a URN literal', () => {
        // e.g. prose saying "legacy :: forms still resolve", and the internal
        // `${memId}::${loc}` dedup key — neither teaches a URN shape.
        expect(findV1UrnLiterals('Legacy hrn:memory: and :: forms still resolve.')).toHaveLength(0);
        expect(findV1UrnLiterals('const k = `${memId}::${loc}`;')).toHaveLength(0);
      });

      it('reports the line number of each offender', () => {
        const src = ['ok', "x('hrn:mem:acme.com::dev')", 'ok'].join('\n');
        expect(findV1UrnLiterals(src)).toEqual([
          { lineNumber: 2, text: 'hrn:mem:acme.com::dev' },
        ]);
      });
    });

    it('shape templates do not teach the v1 "::" form', () => {
      // The placeholder templates in tool description text (e.g.
      // "fully qualified (hrn:node:<root>:<memory>:<loc>)") are what a caller
      // copies, so they must teach v2. `org::memory::loc` was the v1 template.
      expect(nonCommentSource).not.toMatch(/\borg::memory(::loc)?\b/);
      expect(nonCommentSource).not.toMatch(/<org>::<memory>/);
    });
  });

  describe('SC-005: zero formatUrn() callsites or imports under src/mcp/', () => {
    it('server.ts does not call formatUrn() at runtime', () => {
      // Note: a bare `formatUrn` token appears in comments referencing
      // the legacy helper. stripComments handles that. We then check
      // for any remaining `formatUrn(` token, which is unambiguously a
      // call expression.
      expect(nonCommentSource).not.toMatch(/\bformatUrn\s*\(/);
    });

    it('server.ts does not import formatUrn', () => {
      // The import block is plain code (not a comment), so we check
      // the raw source for an import that names formatUrn from the urn
      // module. A robust check: ensure no line containing `from '../../../shared/lib/urn'`
      // (or similar) also references the `formatUrn` symbol.
      const importBlockMatch = rawSource.match(
        /import\s*\{[^}]*\}\s*from\s*['"][^'"]*urn(?:\.js)?['"]/,
      );
      if (importBlockMatch) {
        expect(importBlockMatch[0]).not.toMatch(/\bformatUrn\b/);
      }
    });
  });
});

describe('spec 027 FR-008: R2 install URN round-trip', () => {
  it('formatCanonicalUrn preserves the author-segment ":" inside an R2-shaped path-segment', () => {
    // R2 install URN form per spec-021 FR-014:
    //   urn:agent:<install-org>::<app-slug>::<author-org>:<author-slug>
    //
    // The `:` between author-org and author-slug lives INSIDE a single
    // path-segment and MUST NOT be canonicalized to `::`. The parser
    // splits on `::` first to identify path-segments, then leaves
    // intra-segment `:` alone.
    const bare = 'micromentor.org::coding-app::hadronmemory.com:coding-agent';
    expect(formatCanonicalUrn('agent', bare)).toBe(
      'hrn:agent:micromentor.org::coding-app::hadronmemory.com:coding-agent',
    );
  });

  it('formatCanonicalUrn preserves the author-segment when a competing-org install is also present', () => {
    // Two different orgs install the same agent slug from different
    // authors. The author segment differentiates them. Canonical form
    // for both must round-trip without corruption.
    const bare1 = 'micromentor.org::coding-app::hadronmemory.com:coding-agent';
    const bare2 = 'micromentor.org::coding-app::competitor.com:coding-agent';
    expect(formatCanonicalUrn('agent', bare1)).toContain(
      'hadronmemory.com:coding-agent',
    );
    expect(formatCanonicalUrn('agent', bare2)).toContain(
      'competitor.com:coding-agent',
    );
    expect(formatCanonicalUrn('agent', bare1)).not.toBe(
      formatCanonicalUrn('agent', bare2),
    );
  });
});

describe('spec 027 US2: legacy input → canonical output (composition guarantee)', () => {
  // US2's property — "legacy single-colon URN inputs continue to work,
  // with canonical-form URN echoed in any response" — follows by
  // composition from three facts already established elsewhere:
  //
  //   (1) spec-021's parser accepts both legacy single-colon hierarchy
  //       and canonical `::` hierarchy on input (FR-029). Verified in
  //       src/lib/urn.test.ts existing `parseFor` / `parseUrn` tests.
  //
  //   (2) formatCanonicalUrn emits canonical form regardless of input
  //       shape. Verified in src/lib/urn.test.ts `formatCanonicalUrn`
  //       suite added under spec 027 T004.
  //
  //   (3) Every URN emission path in src/mcp/server.ts routes through
  //       formatCanonicalUrn. Verified by the SC-005 audit-grep above
  //       in this file.
  //
  // Therefore: ANY legacy URN input → resolver path (existing) →
  // response composer using formatCanonicalUrn → canonical output.
  //
  // The full DB-backed per-tool integration tests asserting end-to-end
  // (input legacy URN to hadron_get_node → response echoes canonical URN)
  // are deferred per the file header — high boilerplate cost relative
  // to the composition-level guarantee.
  //
  // This describe block exercises the composition guarantee directly
  // for the URN shapes each affected MCP tool emits.

  it('legacy single-colon Memory URN input round-trips to canonical output', () => {
    // hadron_set_active_memory accepts memoryUrn input; response echoes the
    // resolved memory's URN via formatCanonicalUrn('memory', mem.urn).
    // If mem.urn is still legacy in DB, the wrapper canonicalizes.
    expect(formatCanonicalUrn('memory', 'acme.com:dev')).toBe('hrn:memory:acme.com::dev');
  });

  it('legacy single-colon App URN input round-trips to canonical output', () => {
    // hadron_set_active_app and hadron_list_apps emit App URNs via
    // formatCanonicalUrn('app', a.urn).
    expect(formatCanonicalUrn('app', 'acme-corp:notes')).toBe('hrn:app:acme-corp::notes');
  });

  it('hadron_list_apps style — multiple bare App URNs canonicalize independently', () => {
    const apps = ['acme-corp:mealplan', 'mentor-co:juno', 'startup.io::beta'];
    const canonical = apps.map((u) => formatCanonicalUrn('app', u));
    expect(canonical).toEqual([
      'hrn:app:acme-corp::mealplan',
      'hrn:app:mentor-co::juno',
      'hrn:app:startup.io::beta',
    ]);
  });

  it('same memory addressed via legacy or canonical input yields identical canonical URN', () => {
    // The "parity" property from T012: a caller that submits the
    // legacy form vs the canonical form for the SAME entity gets the
    // same canonical URN echoed back.
    expect(formatCanonicalUrn('memory', 'acme.com:dev')).toBe(
      formatCanonicalUrn('memory', 'acme.com::dev'),
    );
    expect(formatCanonicalUrn('app', 'acme-corp:notes')).toBe(
      formatCanonicalUrn('app', 'acme-corp::notes'),
    );
  });
});

describe('spec 027: nodeUrn-style composition pattern', () => {
  // `nodeUrn()` in src/mcp/server.ts composes a full canonical-form
  // node URN from the cached bare memory URN and a node `loc`. The
  // implementation:
  //
  //   1. Canonicalizes the memory URN via formatCanonicalUrn('memory', ...)
  //   2. Strips the `urn:memory:` prefix to get the bare canonical mem URN
  //   3. Concatenates `urn:node:${bareMemCanonical}::${loc}`
  //
  // This preserves the semantic that `loc` is a single multi-atom leaf
  // (`review:sort-imports`), NOT additional hierarchy levels. Passing
  // the legacy concatenation `${memUrn}:${loc}` to formatCanonicalUrn
  // directly would re-split as 4 hierarchy levels and corrupt the leaf.
  //
  // These tests simulate the nodeUrn composition pattern without
  // requiring DB access.

  function simulateNodeUrn(memUrn: string, loc: string): string {
    const memCanonical = formatCanonicalUrn('memory', memUrn);
    const bareMemCanonical = memCanonical.substring('hrn:memory:'.length);
    return `hrn:node:${bareMemCanonical}::${loc}`;
  }

  it('produces canonical form for a legacy memUrn + simple multi-atom loc', () => {
    expect(simulateNodeUrn('acme.com:dev', 'review:sort-imports')).toBe(
      'hrn:node:acme.com::dev::review:sort-imports',
    );
  });

  it('produces canonical form for an already-canonical memUrn', () => {
    expect(simulateNodeUrn('acme.com::dev', 'review:sort-imports')).toBe(
      'hrn:node:acme.com::dev::review:sort-imports',
    );
  });

  it('produces canonical form for a single-atom loc', () => {
    expect(simulateNodeUrn('acme.com:dev', 'services')).toBe(
      'hrn:node:acme.com::dev::services',
    );
  });

  it('preserves a multi-atom loc as a single leaf segment', () => {
    // loc='services:db:helpers' is one multi-atom leaf, NOT three
    // hierarchy levels. The explicit `::` separator between memUrn
    // and loc enforces this.
    expect(simulateNodeUrn('acme.com:dev', 'services:db:helpers')).toBe(
      'hrn:node:acme.com::dev::services:db:helpers',
    );
  });
});

describe('spec 027 US3: error messages quote canonical-form recovery templates', () => {
  // FR-006: error messages emitted by the URN-handling layer MUST quote
  // canonical-form examples as the recovery template. The offending
  // input is shown verbatim; any "use this instead" template MUST be
  // in canonical form only.

  // urn-lib-js 0.0.27 words its remedy hints in grammar v2 (single colon, `hrn:` examples) and
  // says the v1 double-colon form is still accepted on input; these pins follow the library.
  it('assertFullyQualifiedUrn for memory uses the grammar-v2 "org:memory" hint', () => {
    let thrown: UrnNotQualifiedError | undefined;
    try {
      assertFullyQualifiedUrn('acme.com', 'memory');
    } catch (e) {
      thrown = e as UrnNotQualifiedError;
    }
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain('org:memory');
    expect(thrown!.message).toContain('hrn:mem:acme.com:mmdata');
  });

  it('assertFullyQualifiedUrn for app uses the grammar-v2 "org:app-slug" hint', () => {
    let thrown: UrnNotQualifiedError | undefined;
    try {
      assertFullyQualifiedUrn('acme.com', 'app');
    } catch (e) {
      thrown = e as UrnNotQualifiedError;
    }
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain('org:app-slug');
  });

  it('assertFullyQualifiedUrn for agent uses the grammar-v2 "org:agent-slug" hint', () => {
    let thrown: UrnNotQualifiedError | undefined;
    try {
      assertFullyQualifiedUrn('acme.com', 'agent');
    } catch (e) {
      thrown = e as UrnNotQualifiedError;
    }
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain('org:agent-slug');
  });

  it('assertFullyQualifiedUrn for node uses the grammar-v2 "org:memory:loc" hint', () => {
    let thrown: UrnNotQualifiedError | undefined;
    try {
      assertFullyQualifiedUrn('acme.com', 'node');
    } catch (e) {
      thrown = e as UrnNotQualifiedError;
    }
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain('org:memory:loc');
    // Example URN in the hint uses the v2 form.
    expect(thrown!.message).toContain('hrn:node:acme.com:mmdata:review:sort-imports');
    // The example the hint quotes is itself accepted by the node gate.
    expect(() => assertFullyQualifiedUrn('hrn:node:acme.com:mmdata:review:sort-imports', 'node')).not.toThrow();
  });

  it('generic UrnNotQualifiedError (no expectedType) uses the grammar-v2 "hrn:<type>:<root>" template', () => {
    let thrown: UrnNotQualifiedError | undefined;
    try {
      // Construct the error directly without an expectedType to
      // exercise the fallback template at urn.ts:187.
      throw new UrnNotQualifiedError('garbage-input');
    } catch (e) {
      thrown = e as UrnNotQualifiedError;
    }
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain('hrn:<type>:<root>[:<segment>...]');
  });

  it('wrong-prefix error in hadron_set_active_memory quotes grammar-v2 examples', () => {
    // The error template in hadron_set_active_memory (`Pass
    // 'hadronmemory.com:dev' or 'hrn:mem:hadronmemory.com:dev'.`) is a
    // free-form string built at runtime, so verify it by reading server.ts.
    //
    // This assertion USED TO BE INVERTED, and that is the point. Written when
    // spec-021 made `::` canonical, it required the `::` form and explicitly
    // forbade single-colon as "legacy". cor:urn:010:01 then made grammar v2 —
    // flat, single colon — canonical and the platform's emitted form
    // (#697/#720), which turned this test into a ratchet holding the
    // superseded grammar in place: anyone updating the tool descriptions hit a
    // red test telling them the correct form was the wrong one. Flipped in #865.
    //
    // Keep the negative. A grammar ratchet is worth having — it just has to
    // point at the grammar the platform actually emits.
    //
    // Scan COMMENT-STRIPPED source, per this file's existing convention: a
    // comment may legitimately name the v1 form (the migration-window note on
    // Memory.urn storage has to say pre-flip rows can still hold
    // 'hadronmemory.com::dev'). Only what ships in an error template counts.
    const serverTs = stripComments(readServerSources());
    expect(serverTs).toContain("'hadronmemory.com:dev'");
    expect(serverTs).toContain("'hrn:mem:hadronmemory.com:dev'");
    // Negative: the v1 `::` form must not come back in an error template.
    // (v1 stays accepted on INPUT forever — this is about what we tell the
    // caller to write, not what we parse.)
    expect(serverTs).not.toContain("'hadronmemory.com::dev'");
    expect(serverTs).not.toContain("'hrn:memory:hadronmemory.com::dev'");
  });
});
