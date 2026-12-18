/// <reference types="vite/client" />

/**
 * Convex semantics suite.
 *
 * The upstream `@better-auth/test-utils` adapter suite assumes SQL semantics
 * on tiny datasets: its null tests write explicit nulls, no scan exceeds the
 * 200-row page the component reads per query, and no plugin schema with
 * table-level indexes is exercised. This suite pins down the places where
 * Convex differs, asserting the behaviour Better Auth expects of every adapter
 * (its memory adapter and the 1.7 adapter factory are the reference):
 *
 * - An optional field that was never written (Convex omits it) is the same
 *   thing as an explicit null for every operator, on indexed and unindexed
 *   fields alike. Better Auth 1.7's factory skips undefined values on write,
 *   so rows routinely lack optional fields.
 * - Filtered scans that cross the 200-row page must visit every matching row
 *   exactly once, including when the page is split because rejected rows
 *   pushed the row budget past the page size.
 * - `sortBy` orders by the requested field whether or not every row has a
 *   value (nulls first ascending, last descending, as in the memory adapter)
 *   whenever an index serves the sort. When none does, the adapter refuses
 *   the query rather than return rows in another order.
 * - Uniqueness declared through table-level `indexes: [{ fields, unique }]`
 *   (Better Auth 1.7 plugins) is enforced and emitted by the schema generator,
 *   and null values never collide.
 * - `incrementOne` / `consumeOne` honour their guards, including `eq null`
 *   guards on fields that were never written.
 *
 * Every test starts from an empty database, seeds it in one transaction and
 * drives the real client adapter. By default the database is convex-test, so
 * the suite runs on any Node version the rest of the convex-test suite runs
 * on. With `CONVEX_SEMANTICS_URL` set, the same tests run against a real
 * Convex deployment serving the scratch app in `e2e/live-semantics` (see
 * `e2e/live-semantics/run.sh`); tests that need convex-test internals are
 * skipped there, and a few probes of backend behaviour run only there.
 */

import { describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";
import { getAuthTables } from "better-auth/db";
import type { Where } from "better-auth/types";
import { api, internal } from "../component/_generated/api.js";
import type { ComponentApi } from "../component/_generated/component.js";
import schema from "../component/testProfiles/schema.profile-convex-semantics.js";
import { convexSemanticsProfileOptions } from "../component/testProfiles/auth-options.profile-convex-semantics.js";
import { convexAdapter } from "./adapter.js";
import { createSchema } from "./create-schema.js";

const modules = import.meta.glob("../component/**/*.*s");

type AdapterModule = ComponentApi["adapter"];
const profileApi = {
  adapter: (
    api as unknown as {
      testProfiles: { adapterConvexSemantics: AdapterModule };
    }
  ).testProfiles.adapterConvexSemantics,
};

// The page size `handlePagination` reads per component call, and the row
// budget `paginate` gives each page. A filtered scan that rejects rows inside
// the first page exhausts the budget before the page fills and is split.
const PAGE_SIZE = 200;

type Doc = Record<string, any> & { _id: string; _creationTime: number };
type Row = { id: string } & Record<string, any>;
type Adapter = ReturnType<ReturnType<typeof convexAdapter>>;

// What a test needs from the database besides the adapter: raw inserts to
// seed rows exactly as written (omitted vs explicit null), and raw reads to
// check the outcome without going back through the adapter.
type Harness = {
  adapter: Adapter;
  insertMany: (
    table: string,
    docs: Record<string, unknown>[]
  ) => Promise<string[]>;
  collect: (table: string) => Promise<Doc[]>;
};

const LIVE_URL = process.env.CONVEX_SEMANTICS_URL;
if (LIVE_URL) {
  // Every adapter call is an HTTP round trip to the deployment, and the OR
  // and paging tests make hundreds of them.
  vi.setConfig({ testTimeout: 120_000 });
}
const liveOnly = it.skipIf(!LIVE_URL);
const convexTestOnly = it.skipIf(!!LIVE_URL);

const convexTestHarness = (): Harness & {
  t: ReturnType<typeof convexTest>;
} => {
  const t = convexTest(schema, modules);
  const ctx = {
    runQuery: t.query.bind(t),
    runMutation: t.mutation.bind(t),
  } as any;
  return {
    t,
    adapter: convexAdapter(ctx, profileApi)(convexSemanticsProfileOptions),
    insertMany: (table, docs) =>
      t.run(async (ctx) => {
        const ids: string[] = [];
        for (const doc of docs) {
          ids.push(String(await ctx.db.insert(table as any, doc)));
        }
        return ids;
      }),
    collect: (table) =>
      t.run(
        async (ctx) => (await ctx.db.query(table as any).collect()) as Doc[]
      ),
  };
};

const liveClient = () => new ConvexHttpClient(LIVE_URL!);

const liveHarness = async (): Promise<Harness> => {
  const client = liveClient();
  let more = true;
  while (more) {
    ({ more } = await client.mutation(anyApi.harness.clearAll, {}));
  }
  const ctx = {
    runQuery: (ref: any, args: any) => client.query(ref, args),
    runMutation: (ref: any, args: any) => client.mutation(ref, args),
  } as any;
  return {
    adapter: convexAdapter(ctx, { adapter: anyApi.adapter } as any)(
      convexSemanticsProfileOptions
    ),
    insertMany: (table, docs) =>
      client.mutation(anyApi.harness.insertMany, { table, docs }),
    collect: (table) => client.query(anyApi.harness.collect, { table }),
  };
};

const setup = (): Promise<Harness> =>
  LIVE_URL ? liveHarness() : Promise.resolve(convexTestHarness());

const sortedIds = (rows: { id: string }[]) => rows.map((row) => row.id).sort();
const uniqueIds = (rows: { id: string }[]) => new Set(rows.map((r) => r.id));
const docIds = (docs: Doc[]) => docs.map((doc) => String(doc._id)).sort();

// ---------------------------------------------------------------------------
// 1. Omitted vs explicit null, per operator, per field kind, per operation
// ---------------------------------------------------------------------------

type NullField = "plain" | "indexed" | "uniq";
const NULL_FIELDS: { field: NullField; kind: string }[] = [
  { field: "plain", kind: "unindexed" },
  { field: "indexed", kind: "indexed" },
  { field: "uniq", kind: "unique" },
];

const seedNullRows = async (h: Harness) => {
  const [omitted, explicitNull, valued] = await h.insertMany("nullable", [
    // Never written: Convex stores no key at all for these fields.
    {},
    // Written as null: Convex stores the key with a null value.
    { plain: null, indexed: null, uniq: null },
    { plain: "a", indexed: "a", uniq: "a" },
  ]);
  return { omitted: omitted!, explicitNull: explicitNull!, valued: valued! };
};
type NullRowKey = keyof Awaited<ReturnType<typeof seedNullRows>>;

// Expected matches follow the memory adapter, with one deliberate reading:
// an omitted field and an explicit null are the same value, so `ne null`
// matches neither (the memory adapter's `undefined !== null` is an accident of
// JavaScript, not a semantic Better Auth relies on; every SQL adapter and the
// Mongo adapter treat a missing column as null).
const NULL_CASES: {
  label: string;
  where: (field: NullField) => Where;
  expected: NullRowKey[];
}[] = [
  {
    label: "eq null",
    where: (field) => ({ field, operator: "eq", value: null }),
    expected: ["omitted", "explicitNull"],
  },
  {
    label: "eq value",
    where: (field) => ({ field, operator: "eq", value: "a" }),
    expected: ["valued"],
  },
  {
    label: "ne null",
    where: (field) => ({ field, operator: "ne", value: null }),
    expected: ["valued"],
  },
  {
    label: "ne value",
    where: (field) => ({ field, operator: "ne", value: "a" }),
    expected: ["omitted", "explicitNull"],
  },
  {
    label: "in [value]",
    where: (field) => ({ field, operator: "in", value: ["a", "zzz"] }),
    expected: ["valued"],
  },
  {
    label: "not_in [value]",
    where: (field) => ({ field, operator: "not_in", value: ["a", "zzz"] }),
    expected: ["omitted", "explicitNull"],
  },
];

describe.each(NULL_FIELDS)(
  "omitted vs explicit null on $kind field `$field`",
  ({ field }) => {
    describe.each(NULL_CASES)("$label", ({ where, expected }) => {
      const prepare = async () => {
        const h = await setup();
        const rows = await seedNullRows(h);
        const expectedIds = expected.map((key) => rows[key]).sort();
        const readCounters = async () =>
          Object.fromEntries(
            (await h.collect("nullable")).map((doc) => [
              String(doc._id),
              doc.counter ?? null,
            ])
          );
        const remainingIds = async () => docIds(await h.collect("nullable"));
        return {
          adapter: h.adapter,
          rows,
          expectedIds,
          allIds: Object.values(rows).sort(),
          clause: where(field),
          readCounters,
          remainingIds,
        };
      };

      it("findMany, count and findOne agree", async () => {
        const { adapter, expectedIds, clause } = await prepare();
        const found = await adapter.findMany<Row>({
          model: "nullable",
          where: [clause],
        });
        expect(sortedIds(found)).toEqual(expectedIds);
        expect(
          await adapter.count({ model: "nullable", where: [clause] })
        ).toBe(expectedIds.length);
        const one = await adapter.findOne<Row>({
          model: "nullable",
          where: [clause],
        });
        if (expectedIds.length === 0) {
          expect(one).toBeNull();
        } else {
          expect(expectedIds).toContain(one?.id);
        }
      });

      it("updateMany touches exactly the matching rows", async () => {
        const { adapter, expectedIds, allIds, clause, readCounters } =
          await prepare();
        const count = await adapter.updateMany({
          model: "nullable",
          where: [clause],
          update: { counter: 7 },
        });
        expect(count).toBe(expectedIds.length);
        const counters = await readCounters();
        for (const id of allIds) {
          expect(counters[id]).toBe(expectedIds.includes(id) ? 7 : null);
        }
      });

      it("deleteMany removes exactly the matching rows", async () => {
        const { adapter, expectedIds, allIds, clause, remainingIds } =
          await prepare();
        const count = await adapter.deleteMany({
          model: "nullable",
          where: [clause],
        });
        expect(count).toBe(expectedIds.length);
        expect(await remainingIds()).toEqual(
          allIds.filter((id) => !expectedIds.includes(id))
        );
      });

      it("incrementOne applies to one matching row, or none", async () => {
        const { adapter, expectedIds, allIds, clause, readCounters } =
          await prepare();
        const result = await adapter.incrementOne<Row>({
          model: "nullable",
          where: [clause],
          increment: { counter: 1 },
        });
        const counters = await readCounters();
        if (expectedIds.length === 0) {
          expect(result).toBeNull();
          for (const id of allIds) {
            expect(counters[id]).toBeNull();
          }
          return;
        }
        expect(expectedIds).toContain(result?.id);
        expect(result?.counter).toBe(1);
        for (const id of allIds) {
          expect(counters[id]).toBe(id === result?.id ? 1 : null);
        }
      });

      it("consumeOne consumes one matching row, or none", async () => {
        const { adapter, expectedIds, allIds, clause, remainingIds } =
          await prepare();
        const result = await adapter.consumeOne<Row>({
          model: "nullable",
          where: [clause],
        });
        if (expectedIds.length === 0) {
          expect(result).toBeNull();
          expect(await remainingIds()).toEqual(allIds);
          return;
        }
        expect(expectedIds).toContain(result?.id);
        expect(await remainingIds()).toEqual(
          allIds.filter((id) => id !== result?.id)
        );
      });
    });
  }
);

describe("ids Better Auth supplies on create", () => {
  it("drops the id and lets Convex assign one", async () => {
    const h = await setup();
    const row = await h.adapter.create<Row>({
      model: "nullable",
      data: { id: "chosen-by-better-auth", uniq: "a" },
      forceAllowId: true,
    });
    expect(row.id).not.toBe("chosen-by-better-auth");
    const docs = await h.collect("nullable");
    expect(docIds(docs)).toEqual([row.id]);
  });
});

describe("null handling on unique fields", () => {
  it("eq null tolerates several rows with a null unique value", async () => {
    const h = await setup();
    const ids = await h.insertMany("nullable", [
      { uniq: null },
      { uniq: null },
      {},
    ]);
    const where: Where[] = [{ field: "uniq", operator: "eq", value: null }];
    const found = await h.adapter.findMany<Row>({ model: "nullable", where });
    expect(sortedIds(found)).toEqual(ids.sort());
    expect(await h.adapter.count({ model: "nullable", where })).toBe(3);
    const one = await h.adapter.findOne<Row>({ model: "nullable", where });
    expect(ids).toContain(one?.id);
  });

  it("null values never collide on a unique field", async () => {
    const { adapter } = await setup();
    const first = await adapter.create<Row>({
      model: "nullable",
      data: { uniq: null },
    });
    const second = await adapter.create<Row>({
      model: "nullable",
      data: { uniq: null },
    });
    const third = await adapter.create<Row>({
      model: "nullable",
      data: { uniq: "taken" },
    });
    await expect(
      adapter.update({
        model: "nullable",
        where: [{ field: "id", value: third.id }],
        update: { uniq: null },
      })
    ).resolves.toMatchObject({ id: third.id, uniq: null });
    const found = await adapter.findMany<Row>({
      model: "nullable",
      where: [{ field: "uniq", operator: "eq", value: null }],
    });
    expect(sortedIds(found)).toEqual([first.id, second.id, third.id].sort());
  });
});

// ---------------------------------------------------------------------------
// 2 & 3. Filtered scans past a page, with rejected rows interleaved
// ---------------------------------------------------------------------------

// 209 rows, 4 of which are rejected by the filter. The rejected rows sit inside
// the first page, so the row budget runs out at 200 rows read with only 196
// accepted, and the page is split; the split lands in the middle of a run of
// matching rows (rows 61..149).
const SCAN_TOTAL = PAGE_SIZE + 9;
const REJECTED_INSIDE_FIRST_PAGE = [10, 60, 150, 190];
const REJECTED_AFTER_FIRST_PAGE = [201, 202, 203, 204];
const MATCHING = SCAN_TOTAL - REJECTED_INSIDE_FIRST_PAGE.length;

const seedUsers = async (
  h: Harness,
  rejectedPositions: number[] = REJECTED_INSIDE_FIRST_PAGE
) => {
  const now = Date.now();
  const flags = Array.from(
    { length: SCAN_TOTAL },
    (_, i) => !rejectedPositions.includes(i)
  );
  const ids = await h.insertMany(
    "user",
    flags.map((isMatch, i) => ({
      name: `user-${i}`,
      email: isMatch ? `fixture-${i}@example.test` : `other-${i}@example.test`,
      emailVerified: false,
      createdAt: now,
      updatedAt: now,
    }))
  );
  return {
    matching: ids.filter((_, i) => flags[i]).sort(),
    other: ids.filter((_, i) => !flags[i]).sort(),
  };
};
const fixtureWhere: Where[] = [
  { field: "email", operator: "starts_with", value: "fixture-" },
];

const readUsers = async (h: Harness) =>
  (await h.collect("user")).map(
    (doc): Row => ({ ...doc, id: String(doc._id) })
  );

describe("filtered scans past a page (unindexed path)", () => {
  it("count visits every matching row once when the page is split", async () => {
    const h = await setup();
    await seedUsers(h);
    expect(await h.adapter.count({ model: "user", where: fixtureWhere })).toBe(
      MATCHING
    );
  });

  it("findMany returns every matching row exactly once", async () => {
    const h = await setup();
    const { matching } = await seedUsers(h);
    const found = await h.adapter.findMany<Row>({
      model: "user",
      where: fixtureWhere,
      limit: 1000,
    });
    expect(found).toHaveLength(MATCHING);
    expect(sortedIds(found)).toEqual(matching);
  });

  it("findMany with a limit past the split returns that many distinct rows", async () => {
    const h = await setup();
    const { matching } = await seedUsers(h);
    // Exactly one page: the split happens inside it.
    const page = await h.adapter.findMany<Row>({
      model: "user",
      where: fixtureWhere,
      limit: PAGE_SIZE,
    });
    expect(page).toHaveLength(PAGE_SIZE);
    expect(uniqueIds(page).size).toBe(PAGE_SIZE);
    // More than one page, limit above the number of matches.
    const all = await h.adapter.findMany<Row>({
      model: "user",
      where: fixtureWhere,
      limit: PAGE_SIZE + 50,
    });
    expect(sortedIds(all)).toEqual(matching);
    // Less than a page: no split, acts as the control.
    const some = await h.adapter.findMany<Row>({
      model: "user",
      where: fixtureWhere,
      limit: 150,
    });
    expect(some).toHaveLength(150);
    expect(uniqueIds(some).size).toBe(150);
  });

  it("updateMany counts and updates every matching row once", async () => {
    const h = await setup();
    const { matching, other } = await seedUsers(h);
    const count = await h.adapter.updateMany({
      model: "user",
      where: fixtureWhere,
      update: { name: "updated" },
    });
    expect(count).toBe(MATCHING);
    const users = await readUsers(h);
    expect(sortedIds(users.filter((user) => user.name === "updated"))).toEqual(
      matching
    );
    expect(sortedIds(users.filter((user) => user.name !== "updated"))).toEqual(
      other
    );
  });

  convexTestOnly(
    "updateMany fires onUpdate exactly once per matching row",
    async () => {
      // The adapter runs inside a single mutation here so the component can
      // resolve the trigger handle; the paginated reads and writes are the
      // same as from an action. The marker trigger appends one "x" per firing.
      const h = convexTestHarness();
      const { matching, other } = await seedUsers(h);
      const count = await h.t.run(async (ctx) => {
        const adapter = convexAdapter(ctx as any, profileApi, {
          authFunctions: {
            onUpdate: internal.testTriggerHandlers.userOnUpdateMarker,
          },
          triggers: { user: { onUpdate: async () => {} } },
        })(convexSemanticsProfileOptions);
        return adapter.updateMany({
          model: "user",
          where: fixtureWhere,
          update: { name: "updated" },
        });
      });
      expect(count).toBe(MATCHING);
      const users = await readUsers(h);
      expect(sortedIds(users.filter((user) => user.image === "x"))).toEqual(
        matching
      );
      expect(
        sortedIds(users.filter((user) => user.image === undefined))
      ).toEqual(other);
    }
  );

  it("deleteMany deletes every matching row and nothing else", async () => {
    const h = await setup();
    const { other } = await seedUsers(h);
    const count = await h.adapter.deleteMany({
      model: "user",
      where: fixtureWhere,
    });
    expect(count).toBe(MATCHING);
    expect(sortedIds(await readUsers(h))).toEqual(other);
  });

  it("control: rejected rows after the first page need no split", async () => {
    const h = await setup();
    const { matching } = await seedUsers(h, REJECTED_AFTER_FIRST_PAGE);
    expect(await h.adapter.count({ model: "user", where: fixtureWhere })).toBe(
      MATCHING
    );
    const found = await h.adapter.findMany<Row>({
      model: "user",
      where: fixtureWhere,
      limit: 1000,
    });
    expect(sortedIds(found)).toEqual(matching);
  });

  it("offset is rejected loudly rather than silently ignored", async () => {
    const h = await setup();
    await seedUsers(h);
    await expect(
      h.adapter.findMany({ model: "user", where: fixtureWhere, offset: 5 })
    ).rejects.toThrow(/offset/);
  });
});

describe("filtered scans past a page (indexed path with a static filter)", () => {
  // `userId eq` is served by the `userId` index; `userAgent ne` is applied as
  // a static filter on top of the index range, rejecting rows inside the page.
  const seedSessions = async (h: Harness) => {
    const now = Date.now();
    const flags = Array.from(
      { length: SCAN_TOTAL },
      (_, i) => !REJECTED_INSIDE_FIRST_PAGE.includes(i)
    );
    const ids = await h.insertMany(
      "session",
      flags.map((isMatch, i) => ({
        token: `token-${i}`,
        userId: "scan-user",
        userAgent: isMatch ? "browser" : "bot",
        expiresAt: now + 60_000,
        createdAt: now,
        updatedAt: now,
      }))
    );
    // Rows for another user share the index but are outside the range.
    await h.insertMany(
      "session",
      Array.from({ length: 5 }, (_, i) => ({
        token: `other-token-${i}`,
        userId: "another-user",
        expiresAt: now + 60_000,
        createdAt: now,
        updatedAt: now,
      }))
    );
    return {
      matching: ids.filter((_, i) => flags[i]).sort(),
      other: ids.filter((_, i) => !flags[i]).sort(),
    };
  };
  const where: Where[] = [
    { field: "userId", operator: "eq", value: "scan-user" },
    { field: "userAgent", operator: "ne", value: "bot" },
  ];

  it("count visits every matching row once", async () => {
    const h = await setup();
    await seedSessions(h);
    expect(await h.adapter.count({ model: "session", where })).toBe(MATCHING);
  });

  it("findMany returns every matching row exactly once", async () => {
    const h = await setup();
    const { matching } = await seedSessions(h);
    const found = await h.adapter.findMany<Row>({
      model: "session",
      where,
      limit: 1000,
    });
    expect(sortedIds(found)).toEqual(matching);
  });

  it("updateMany and deleteMany count every matching row once", async () => {
    const h = await setup();
    const { other } = await seedSessions(h);
    expect(
      await h.adapter.updateMany({
        model: "session",
        where,
        update: { ipAddress: "10.0.0.1" },
      })
    ).toBe(MATCHING);
    expect(await h.adapter.deleteMany({ model: "session", where })).toBe(
      MATCHING
    );
    const remaining = (await h.collect("session")).filter(
      (doc) => doc.userId === "scan-user"
    );
    expect(docIds(remaining)).toEqual(other);
  });
});

// ---------------------------------------------------------------------------
// 4. sortBy on a field some rows lack
// ---------------------------------------------------------------------------

describe("sortBy on a field some rows lack", () => {
  // Insertion order deliberately disagrees with every sort order, and the
  // nulls are split between an omitted field and an explicit null.
  const SORT_VALUES: (string | null | undefined)[] = [
    "b",
    undefined,
    "a",
    null,
    "c",
  ];
  const seedSortRows = (h: Harness) =>
    h.insertMany(
      "nullable",
      SORT_VALUES.map((value) =>
        value === undefined ? {} : { plain: value, indexed: value }
      )
    );
  const values = (rows: Row[], field: string) =>
    rows.map((row) => row[field] ?? null);
  const ASC = [null, null, "a", "b", "c"];
  const DESC = ["c", "b", "a", null, null];

  describe.each([
    { field: "indexed", kind: "indexed" },
    { field: "plain", kind: "unindexed" },
  ])("$kind field `$field`", ({ field, kind }) => {
    const indexedOnly = it.runIf(kind === "indexed");

    indexedOnly(
      "sorts ascending with nulls first and descending with nulls last",
      async () => {
        const h = await setup();
        await seedSortRows(h);
        const asc = await h.adapter.findMany<Row>({
          model: "nullable",
          sortBy: { field, direction: "asc" },
        });
        expect(values(asc, field)).toEqual(ASC);
        const desc = await h.adapter.findMany<Row>({
          model: "nullable",
          sortBy: { field, direction: "desc" },
        });
        expect(values(desc, field)).toEqual(DESC);
      }
    );

    indexedOnly("applies the limit after sorting", async () => {
      const h = await setup();
      await seedSortRows(h);
      const asc = await h.adapter.findMany<Row>({
        model: "nullable",
        sortBy: { field, direction: "asc" },
        limit: 2,
      });
      expect(values(asc, field)).toEqual([null, null]);
      const desc = await h.adapter.findMany<Row>({
        model: "nullable",
        sortBy: { field, direction: "desc" },
        limit: 2,
      });
      expect(values(desc, field)).toEqual(["c", "b"]);
    });

    it("sorts an `id in` lookup", async () => {
      const h = await setup();
      const ids = await seedSortRows(h);
      const where: Where[] = [{ field: "id", operator: "in", value: ids }];
      const asc = await h.adapter.findMany<Row>({
        model: "nullable",
        where,
        sortBy: { field, direction: "asc" },
      });
      expect(values(asc, field)).toEqual(ASC);
      const desc = await h.adapter.findMany<Row>({
        model: "nullable",
        where,
        sortBy: { field, direction: "desc" },
      });
      expect(values(desc, field)).toEqual(DESC);
    });

    indexedOnly("sorts an OR union", async () => {
      const h = await setup();
      await seedSortRows(h);
      // Both branches together cover every row; the union must still sort.
      const where: Where[] = [
        { field: "indexed", operator: "eq", value: "a", connector: "OR" },
        { field: "plain", operator: "ne", value: "a", connector: "OR" },
      ];
      const asc = await h.adapter.findMany<Row>({
        model: "nullable",
        where,
        sortBy: { field, direction: "asc" },
      });
      expect(values(asc, field)).toEqual(ASC);
      const desc = await h.adapter.findMany<Row>({
        model: "nullable",
        where,
        sortBy: { field, direction: "desc" },
      });
      expect(values(desc, field)).toEqual(DESC);
    });

    // Better Auth always passes findMany a limit (100 by default), and the
    // first rows a scan reads are not the first rows in sort order.
    it.runIf(kind === "unindexed")(
      "refuses the sort rather than return rows in another order",
      async () => {
        const h = await setup();
        await seedSortRows(h);
        await expect(
          h.adapter.findMany({
            model: "nullable",
            sortBy: { field, direction: "asc" },
          })
        ).rejects.toThrow(/no index returns its rows in that order.*\[plain\]/);
        await expect(
          h.adapter.findMany({
            model: "nullable",
            sortBy: { field, direction: "desc" },
            limit: 2,
          })
        ).rejects.toThrow(/Cannot sort "nullable" by "plain"/);
        await expect(
          h.adapter.findMany({
            model: "nullable",
            where: [
              { field: "indexed", operator: "eq", value: "a", connector: "OR" },
              { field: "plain", operator: "ne", value: "a", connector: "OR" },
            ],
            sortBy: { field, direction: "asc" },
          })
        ).rejects.toThrow(/Cannot sort "nullable" by "plain"/);
      }
    );
  });
});

describe("sorts served or refused by the index the query uses", () => {
  it("refuses an equality plus a sort with no index on both", async () => {
    const h = await setup();
    await expect(
      h.adapter.findMany({
        model: "nullable",
        where: [{ field: "indexed", operator: "eq", value: "a" }],
        sortBy: { field: "plain", direction: "asc" },
      })
    ).rejects.toThrow(/Add an index on \[indexed, plain\]/);
  });

  it("serves a sort on a field an equality pins to one value", async () => {
    const h = await setup();
    await h.insertMany("nullable", [{ plain: "a" }, { plain: "b" }]);
    const rows = await h.adapter.findMany<Row>({
      model: "nullable",
      where: [{ field: "plain", operator: "eq", value: "a" }],
      sortBy: { field: "plain", direction: "asc" },
    });
    expect(rows.map((row) => row.plain)).toEqual(["a"]);
  });

  it("serves createdAt from creation order when no index matches the equality", async () => {
    const h = await setup();
    const ids = await h.insertMany("nullable", [
      { plain: "a" },
      { plain: "b" },
      { plain: "a" },
    ]);
    const rows = await h.adapter.findMany<Row>({
      model: "nullable",
      where: [{ field: "plain", operator: "eq", value: "a" }],
      sortBy: { field: "createdAt", direction: "desc" },
      limit: 1,
    });
    expect(rows.map((row) => row.id)).toEqual([ids[2]]);
  });

  // `session` has an index on [expiresAt, userId], so the query uses it, but
  // rows come back ordered by expiresAt, not userId.
  it("refuses a sort on one field with a range on another, even when an index covers both", async () => {
    const h = await setup();
    const now = Date.now();
    await h.insertMany(
      "session",
      ["b", "a"].map((userId, i) => ({
        token: `token-${i}`,
        userId,
        expiresAt: now + i,
        createdAt: now,
        updatedAt: now,
      }))
    );
    await expect(
      h.adapter.findMany({
        model: "session",
        where: [{ field: "expiresAt", operator: "gt", value: now - 1 }],
        sortBy: { field: "userId", direction: "asc" },
      })
    ).rejects.toThrow(/range on "expiresAt"/);
  });

  it("serves a sort on the field a range bounds", async () => {
    const h = await setup();
    const now = Date.now();
    await h.insertMany(
      "session",
      [2, 0, 1].map((offset, i) => ({
        token: `token-${i}`,
        userId: "user",
        expiresAt: now + offset,
        createdAt: now,
        updatedAt: now,
      }))
    );
    const rows = await h.adapter.findMany<Row>({
      model: "session",
      where: [{ field: "expiresAt", operator: "gte", value: now }],
      sortBy: { field: "expiresAt", direction: "desc" },
    });
    expect(rows.map((row) => row.expiresAt - now)).toEqual([2, 1, 0]);
  });

  it("refuses a sort by id, which no index orders", async () => {
    const h = await setup();
    await expect(
      h.adapter.findMany({
        model: "nullable",
        sortBy: { field: "id", direction: "asc" },
      })
    ).rejects.toThrow(/Sorting by id isn't supported/);
  });

  it("refuses a sort on the field an `in` matches", async () => {
    const h = await setup();
    await expect(
      h.adapter.findMany({
        model: "clientResource",
        where: [{ field: "clientId", operator: "in", value: ["a", "b"] }],
        sortBy: { field: "clientId", direction: "asc" },
      })
    ).rejects.toThrow(/the field an "in" matches/);
  });

  it("refuses a sort after an `in` with no index on both", async () => {
    const h = await setup();
    await expect(
      h.adapter.findMany({
        model: "clientResource",
        where: [{ field: "clientId", operator: "in", value: ["a", "b"] }],
        sortBy: { field: "label", direction: "asc" },
      })
    ).rejects.toThrow(/Add an index on \[clientId, label\]/);
  });
});

// ---------------------------------------------------------------------------
// 5. Uniqueness from table-level `indexes`
// ---------------------------------------------------------------------------

describe("table-level unique indexes", () => {
  it("schema generator emits an index for every table-level plugin index", async () => {
    const { code } = await createSchema({
      tables: getAuthTables(convexSemanticsProfileOptions),
    });
    const indexOn = (fields: string[]) =>
      new RegExp(
        `\\.index\\("[^"]+", \\[${fields.map((f) => `"${f}"`).join(",\\s*")}\\]\\)`
      );
    // Real plugin: `deviceAuthorization()` declares both as unique indexes.
    expect(code).toMatch(indexOn(["deviceCode"]));
    expect(code).toMatch(indexOn(["userCode"]));
    // Compound table-level index.
    expect(code).toMatch(indexOn(["clientId", "resourceId"]));
    // Non-unique table-level index.
    expect(code).toMatch(indexOn(["indexed"]));
    // Field-level `unique` keeps working alongside.
    expect(code).toMatch(indexOn(["uniq"]));
  });

  describe("deviceAuthorization() plugin table", () => {
    const deviceCode = (deviceCode: string, userCode: string) => ({
      model: "deviceCode",
      data: {
        deviceCode,
        userCode,
        status: "pending",
        expiresAt: new Date(Date.now() + 600_000),
      },
    });

    it("rejects duplicate deviceCode and userCode values", async () => {
      const { adapter } = await setup();
      await adapter.create(deviceCode("device-1", "USER-1"));
      await expect(
        adapter.create(deviceCode("device-1", "USER-2"))
      ).rejects.toThrow();
      await expect(
        adapter.create(deviceCode("device-2", "USER-1"))
      ).rejects.toThrow();
      await expect(
        adapter.create(deviceCode("device-2", "USER-2"))
      ).resolves.toMatchObject({ deviceCode: "device-2", userCode: "USER-2" });
      await expect(
        adapter.update({
          model: "deviceCode",
          where: [{ field: "deviceCode", value: "device-2" }],
          update: { userCode: "USER-1" },
        })
      ).rejects.toThrow();
      expect(await adapter.count({ model: "deviceCode" })).toBe(2);
    });

    it("looks up and consumes rows by the table-level unique fields", async () => {
      const { adapter } = await setup();
      const created = await adapter.create<Row>(
        deviceCode("device-1", "USER-1")
      );
      await adapter.create(deviceCode("device-2", "USER-2"));
      await expect(
        adapter.findOne<Row>({
          model: "deviceCode",
          where: [{ field: "userCode", value: "USER-1" }],
        })
      ).resolves.toMatchObject({ id: created.id });
      // Approval claims a code that nobody has approved yet (`userId eq null`
      // on a never-written field) and fails the second time.
      await expect(
        adapter.incrementOne<Row>({
          model: "deviceCode",
          where: [
            { field: "userCode", value: "USER-1" },
            { field: "userId", operator: "eq", value: null },
          ],
          increment: {},
          set: { userId: "user-a", status: "approved" },
        })
      ).resolves.toMatchObject({ id: created.id, userId: "user-a" });
      await expect(
        adapter.incrementOne<Row>({
          model: "deviceCode",
          where: [
            { field: "userCode", value: "USER-1" },
            { field: "userId", operator: "eq", value: null },
          ],
          increment: {},
          set: { userId: "user-b", status: "approved" },
        })
      ).resolves.toBeNull();
      await expect(
        adapter.consumeOne<Row>({
          model: "deviceCode",
          where: [{ field: "deviceCode", value: "device-1" }],
        })
      ).resolves.toMatchObject({ id: created.id, userId: "user-a" });
      await expect(
        adapter.consumeOne<Row>({
          model: "deviceCode",
          where: [{ field: "deviceCode", value: "device-1" }],
        })
      ).resolves.toBeNull();
      expect(await adapter.count({ model: "deviceCode" })).toBe(1);
    });
  });
});

// ---------------------------------------------------------------------------
// 6. incrementOne and consumeOne
// ---------------------------------------------------------------------------

describe("incrementOne", () => {
  const readRow = async (h: Harness, id: string) =>
    (await h.collect("nullable")).find((doc) => String(doc._id) === id);

  it("increments a field that was never written, starting from 0", async () => {
    const h = await setup();
    const row = await h.adapter.create<Row>({ model: "nullable", data: {} });
    const first = await h.adapter.incrementOne<Row>({
      model: "nullable",
      where: [{ field: "id", value: row.id }],
      increment: { counter: 1 },
    });
    expect(first?.counter).toBe(1);
    expect((await readRow(h, row.id))?.counter).toBe(1);
    const second = await h.adapter.incrementOne<Row>({
      model: "nullable",
      where: [{ field: "id", value: row.id }],
      increment: { counter: 2 },
    });
    expect(second?.counter).toBe(3);
    expect((await readRow(h, row.id))?.counter).toBe(3);
  });

  it("applies `set` with an empty `increment`", async () => {
    const h = await setup();
    const row = await h.adapter.create<Row>({ model: "nullable", data: {} });
    const result = await h.adapter.incrementOne<Row>({
      model: "nullable",
      where: [{ field: "id", value: row.id }],
      increment: {},
      set: { plain: "set-only" },
    });
    expect(result).toMatchObject({ id: row.id, plain: "set-only" });
    expect(result?.counter ?? null).toBeNull();
    const stored = await readRow(h, row.id);
    expect(stored?.plain).toBe("set-only");
    expect(stored?.counter ?? null).toBeNull();
  });

  it("applies `increment` and `set` together", async () => {
    const { adapter } = await setup();
    const row = await adapter.create<Row>({
      model: "nullable",
      data: { counter: 5 },
    });
    const result = await adapter.incrementOne<Row>({
      model: "nullable",
      where: [{ field: "id", value: row.id }],
      increment: { counter: -2 },
      set: { plain: "both" },
    });
    expect(result).toMatchObject({ id: row.id, counter: 3, plain: "both" });
  });

  describe.each([
    { field: "plain", kind: "unindexed" },
    { field: "indexed", kind: "indexed" },
  ])("`eq null` guard on $kind field `$field`", ({ field }) => {
    it("claims a never-written row once", async () => {
      const h = await setup();
      const row = await h.adapter.create<Row>({ model: "nullable", data: {} });
      const claim = () =>
        h.adapter.incrementOne<Row>({
          model: "nullable",
          where: [
            { field: "id", value: row.id },
            { field, operator: "eq", value: null },
          ],
          increment: { counter: 1 },
          set: { [field]: "claimed" },
        });
      await expect(claim()).resolves.toMatchObject({
        id: row.id,
        counter: 1,
        [field]: "claimed",
      });
      await expect(claim()).resolves.toBeNull();
      expect((await readRow(h, row.id))?.counter).toBe(1);
    });

    it("claims a never-written row by the guard alone", async () => {
      const { adapter } = await setup();
      const row = await adapter.create<Row>({ model: "nullable", data: {} });
      await expect(
        adapter.incrementOne<Row>({
          model: "nullable",
          where: [{ field, operator: "eq", value: null }],
          increment: { counter: 1 },
          set: { [field]: "claimed" },
        })
      ).resolves.toMatchObject({ id: row.id, counter: 1 });
      await expect(
        adapter.incrementOne<Row>({
          model: "nullable",
          where: [{ field, operator: "eq", value: null }],
          increment: { counter: 1 },
        })
      ).resolves.toBeNull();
    });

    it("does not claim a row whose field is set", async () => {
      const { adapter } = await setup();
      const row = await adapter.create<Row>({
        model: "nullable",
        data: { [field]: "taken" },
      });
      await expect(
        adapter.incrementOne<Row>({
          model: "nullable",
          where: [
            { field: "id", value: row.id },
            { field, operator: "eq", value: null },
          ],
          increment: { counter: 1 },
        })
      ).resolves.toBeNull();
    });
  });

  it("supports the rate limiter's guarded window update", async () => {
    const { adapter } = await setup();
    const start = Date.now() - 1_000;
    await adapter.create({
      model: "rateLimit",
      data: { key: "ip:1", count: 1, lastRequest: start },
    });
    const inWindow = () =>
      adapter.incrementOne<Row>({
        model: "rateLimit",
        where: [
          { field: "key", value: "ip:1" },
          { field: "lastRequest", operator: "gt", value: start - 60_000 },
          { field: "count", operator: "lt", value: 3 },
        ],
        increment: { count: 1 },
      });
    await expect(inWindow()).resolves.toMatchObject({ count: 2 });
    await expect(inWindow()).resolves.toMatchObject({ count: 3 });
    // Limit reached: the `count lt 3` guard fails.
    await expect(inWindow()).resolves.toBeNull();
    // New window: reset through `set` with an empty `increment`.
    const now = Date.now();
    await expect(
      adapter.incrementOne<Row>({
        model: "rateLimit",
        where: [
          { field: "key", value: "ip:1" },
          { field: "lastRequest", operator: "lte", value: start },
        ],
        increment: {},
        set: { count: 1, lastRequest: now },
      })
    ).resolves.toMatchObject({ count: 1, lastRequest: now });
  });
});

describe("consumeOne", () => {
  const remaining = async (h: Harness) => docIds(await h.collect("nullable"));

  it("returns null and deletes nothing with 0 matches", async () => {
    const h = await setup();
    const ids = await h.insertMany("nullable", [{ indexed: "solo" }]);
    await expect(
      h.adapter.consumeOne({
        model: "nullable",
        where: [{ field: "indexed", value: "none" }],
      })
    ).resolves.toBeNull();
    expect(await remaining(h)).toEqual(ids);
  });

  it("returns and deletes the row with 1 match", async () => {
    const h = await setup();
    const [solo, keep] = await h.insertMany("nullable", [
      { indexed: "solo" },
      { indexed: "keep" },
    ]);
    await expect(
      h.adapter.consumeOne<Row>({
        model: "nullable",
        where: [{ field: "indexed", value: "solo" }],
      })
    ).resolves.toMatchObject({ id: solo, indexed: "solo" });
    expect(await remaining(h)).toEqual([keep]);
    await expect(
      h.adapter.consumeOne({
        model: "nullable",
        where: [{ field: "indexed", value: "solo" }],
      })
    ).resolves.toBeNull();
  });

  it("consumes exactly one row with 2 matches", async () => {
    const h = await setup();
    const dups = await h.insertMany("nullable", [
      { indexed: "dup" },
      { indexed: "dup" },
    ]);
    const first = await h.adapter.consumeOne<Row>({
      model: "nullable",
      where: [{ field: "indexed", value: "dup" }],
    });
    expect(dups).toContain(first?.id);
    expect(await remaining(h)).toEqual(dups.filter((id) => id !== first?.id));
    const second = await h.adapter.consumeOne<Row>({
      model: "nullable",
      where: [{ field: "indexed", value: "dup" }],
    });
    expect(second?.id).toBe(dups.find((id) => id !== first?.id));
    expect(await remaining(h)).toEqual([]);
  });

  it("honours an `eq null` guard on a never-written field", async () => {
    const h = await setup();
    const [fresh, used] = await h.insertMany("nullable", [
      { indexed: "code" },
      { indexed: "code", plain: "used" },
    ]);
    await expect(
      h.adapter.consumeOne<Row>({
        model: "nullable",
        where: [
          { field: "indexed", value: "code" },
          { field: "plain", operator: "eq", value: null },
        ],
      })
    ).resolves.toMatchObject({ id: fresh });
    await expect(
      h.adapter.consumeOne<Row>({
        model: "nullable",
        where: [
          { field: "indexed", value: "code" },
          { field: "plain", operator: "eq", value: null },
        ],
      })
    ).resolves.toBeNull();
    expect(await remaining(h)).toEqual([used]);
  });
});

// ---------------------------------------------------------------------------
// 7. OR connectors mixing indexed and unindexed fields
// ---------------------------------------------------------------------------

describe("OR connectors mixing indexed and unindexed fields", () => {
  const seedOrRows = async (h: Harness) => {
    const [both, indexedOnly, plainOnly, uniqOnly, neither, empty] =
      await h.insertMany("nullable", [
        { indexed: "i", plain: "p" },
        { indexed: "i" },
        { plain: "p" },
        { uniq: "u" },
        { indexed: "other", plain: "q" },
        {},
      ]);
    return {
      both: both!,
      indexedOnly: indexedOnly!,
      plainOnly: plainOnly!,
      uniqOnly: uniqOnly!,
      neither: neither!,
      empty: empty!,
    };
  };
  type OrRowKey = keyof Awaited<ReturnType<typeof seedOrRows>>;
  const indexedOrPlain: Where[] = [
    { field: "indexed", operator: "eq", value: "i", connector: "OR" },
    { field: "plain", operator: "eq", value: "p", connector: "OR" },
  ];
  const uniqOrPlain: Where[] = [
    { field: "uniq", operator: "eq", value: "u", connector: "OR" },
    { field: "plain", operator: "eq", value: "p", connector: "OR" },
  ];
  const nullOrPlain: Where[] = [
    { field: "indexed", operator: "eq", value: null, connector: "OR" },
    { field: "plain", operator: "eq", value: "q", connector: "OR" },
  ];
  const expectRows = async (
    adapter: Adapter,
    rows: Record<OrRowKey, string>,
    where: Where[],
    expected: OrRowKey[]
  ) => {
    const expectedIds = expected.map((key) => rows[key]).sort();
    const found = await adapter.findMany<Row>({ model: "nullable", where });
    expect(sortedIds(found)).toEqual(expectedIds);
    expect(await adapter.count({ model: "nullable", where })).toBe(
      expectedIds.length
    );
    const one = await adapter.findOne<Row>({ model: "nullable", where });
    expect(expectedIds).toContain(one?.id);
  };

  it("unions an indexed branch with an unindexed branch without duplicates", async () => {
    const h = await setup();
    const rows = await seedOrRows(h);
    await expectRows(h.adapter, rows, indexedOrPlain, [
      "both",
      "indexedOnly",
      "plainOnly",
    ]);
  });

  it("unions a unique branch with an unindexed branch", async () => {
    const h = await setup();
    const rows = await seedOrRows(h);
    await expectRows(h.adapter, rows, uniqOrPlain, [
      "both",
      "plainOnly",
      "uniqOnly",
    ]);
  });

  it("unions an `eq null` branch on a never-written indexed field", async () => {
    const h = await setup();
    const rows = await seedOrRows(h);
    await expectRows(h.adapter, rows, nullOrPlain, [
      "plainOnly",
      "uniqOnly",
      "neither",
      "empty",
    ]);
  });

  it("updateMany and deleteMany apply once per row of the union", async () => {
    const h = await setup();
    const rows = await seedOrRows(h);
    expect(
      await h.adapter.updateMany({
        model: "nullable",
        where: indexedOrPlain,
        update: { counter: 7 },
      })
    ).toBe(3);
    const counters = Object.fromEntries(
      (await h.collect("nullable")).map((doc) => [
        String(doc._id),
        doc.counter ?? null,
      ])
    );
    for (const [key, id] of Object.entries(rows)) {
      expect(counters[id]).toBe(
        ["both", "indexedOnly", "plainOnly"].includes(key) ? 7 : null
      );
    }
    expect(
      await h.adapter.deleteMany({ model: "nullable", where: indexedOrPlain })
    ).toBe(3);
    expect(docIds(await h.collect("nullable"))).toEqual(
      [rows.uniqOnly, rows.neither, rows.empty].sort()
    );
  });

  it("unions past a page with rejected rows in the scan", async () => {
    const h = await setup();
    const { matching, other } = await seedUsers(h);
    // `user-10` is one of the rejected rows; the union adds it back.
    const where: Where[] = [
      {
        field: "email",
        operator: "starts_with",
        value: "fixture-",
        connector: "OR",
      },
      { field: "name", operator: "eq", value: "user-10", connector: "OR" },
    ];
    const users = await readUsers(h);
    const user10 = users.find((user) => user.name === "user-10")!.id;
    const expected = [...matching, user10].sort();
    expect(await h.adapter.count({ model: "user", where })).toBe(MATCHING + 1);
    const found = await h.adapter.findMany<Row>({
      model: "user",
      where,
      limit: 1000,
    });
    expect(sortedIds(found)).toEqual(expected);
    // Update a field neither branch filters on so the union stays the same.
    expect(
      await h.adapter.updateMany({
        model: "user",
        where,
        update: { emailVerified: true },
      })
    ).toBe(MATCHING + 1);
    expect(await h.adapter.deleteMany({ model: "user", where })).toBe(
      MATCHING + 1
    );
    expect(sortedIds(await readUsers(h))).toEqual(
      other.filter((id) => id !== user10)
    );
  });
});

// ---------------------------------------------------------------------------
// 8. `in` on a field that is not the last field of its index
// ---------------------------------------------------------------------------

describe("`in` on the first field of a compound index", () => {
  // `clientResource` is indexed only by `[clientId, resourceId]`. An `in` on
  // `clientId` runs one indexed stream per value and merges them, so the
  // merge has to order by every index field after the equality prefix
  // (`resourceId`, then `_creationTime`), not by `_creationTime` alone.
  const seedResources = async (h: Harness) => {
    const rows = [
      ["client-1", "resource-c"],
      ["client-2", "resource-a"],
      ["client-1", "resource-a"],
      ["client-3", "resource-b"],
      ["client-1", "resource-b"],
      ["client-2", "resource-b"],
    ] as const;
    const ids = await h.insertMany(
      "clientResource",
      rows.map(([clientId, resourceId]) => ({ clientId, resourceId }))
    );
    const byClient = (clientId: string) =>
      ids.filter((_, i) => rows[i]![0] === clientId);
    return {
      matching: [...byClient("client-1"), ...byClient("client-3")].sort(),
      other: byClient("client-2").sort(),
    };
  };
  // A repeated value must not produce repeated rows.
  const where: Where[] = [
    {
      field: "clientId",
      operator: "in",
      value: ["client-1", "client-3", "client-1"],
    },
  ];

  it("findMany and count return every matching row exactly once", async () => {
    const h = await setup();
    const { matching } = await seedResources(h);
    const found = await h.adapter.findMany<Row>({
      model: "clientResource",
      where,
    });
    expect(sortedIds(found)).toEqual(matching);
    expect(await h.adapter.count({ model: "clientResource", where })).toBe(
      matching.length
    );
  });

  it("orders the merged rows by a sortBy on the next index field", async () => {
    const h = await setup();
    await seedResources(h);
    const asc = await h.adapter.findMany<Row>({
      model: "clientResource",
      where,
      sortBy: { field: "resourceId", direction: "asc" },
    });
    expect(asc.map((row) => row.resourceId)).toEqual([
      "resource-a",
      "resource-b",
      "resource-b",
      "resource-c",
    ]);
    const desc = await h.adapter.findMany<Row>({
      model: "clientResource",
      where,
      sortBy: { field: "resourceId", direction: "desc" },
      limit: 2,
    });
    expect(desc.map((row) => row.resourceId)).toEqual([
      "resource-c",
      "resource-b",
    ]);
  });

  it("updateMany and deleteMany touch every matching row once", async () => {
    const h = await setup();
    const { matching, other } = await seedResources(h);
    expect(
      await h.adapter.updateMany({
        model: "clientResource",
        where,
        update: { label: "touched" },
      })
    ).toBe(matching.length);
    const touched = (await h.collect("clientResource")).filter(
      (doc) => doc.label === "touched"
    );
    expect(docIds(touched)).toEqual(matching);
    expect(await h.adapter.deleteMany({ model: "clientResource", where })).toBe(
      matching.length
    );
    expect(docIds(await h.collect("clientResource"))).toEqual(other);
  });

  it("findOne narrows the branches with a further eq", async () => {
    const h = await setup();
    const { matching } = await seedResources(h);
    // client-1 and client-3 both have resource-b; client-2's must not match.
    const found = await h.adapter.findOne<Row>({
      model: "clientResource",
      where: [
        ...where,
        { field: "resourceId", operator: "eq", value: "resource-b" },
      ],
    });
    expect(found).not.toBeNull();
    expect(matching).toContain(found!.id);
    expect(found!.resourceId).toBe("resource-b");
    expect(["client-1", "client-3"]).toContain(found!.clientId);
  });
});

// ---------------------------------------------------------------------------
// 9. One-row lookups whose match sits past the row budget
// ---------------------------------------------------------------------------

describe("one-row lookups past a page of rejected rows", () => {
  // `paginate` gives each page a budget of PAGE_SIZE rows. When the static
  // filter rejects every row in that budget the page comes back empty but not
  // done, and a one-row lookup has to keep reading rather than report no
  // match.
  const REJECTED = PAGE_SIZE + 1;

  const seedUnindexed = async (h: Harness) => {
    await h.insertMany(
      "nullable",
      Array.from({ length: REJECTED }, (_, i) => ({
        plain: `set-${i}`,
        counter: 0,
      }))
    );
    const [target] = await h.insertMany("nullable", [{ counter: 0 }]);
    return target!;
  };
  const unindexedWhere: Where[] = [
    { field: "plain", operator: "eq", value: null },
  ];

  it("findOne finds the row (unindexed scan with `eq null`)", async () => {
    const h = await setup();
    const target = await seedUnindexed(h);
    await expect(
      h.adapter.findOne<Row>({ model: "nullable", where: unindexedWhere })
    ).resolves.toMatchObject({ id: target });
  });

  it("updateOne updates the row", async () => {
    const h = await setup();
    const target = await seedUnindexed(h);
    await expect(
      h.adapter.update<Row>({
        model: "nullable",
        where: unindexedWhere,
        update: { indexed: "updated" },
      })
    ).resolves.toMatchObject({ id: target, indexed: "updated" });
    const updated = (await h.collect("nullable")).filter(
      (doc) => doc.indexed === "updated"
    );
    expect(docIds(updated)).toEqual([target]);
  });

  it("incrementOne increments the row", async () => {
    const h = await setup();
    const target = await seedUnindexed(h);
    await expect(
      h.adapter.incrementOne<Row>({
        model: "nullable",
        where: unindexedWhere,
        increment: { counter: 1 },
      })
    ).resolves.toMatchObject({ id: target, counter: 1 });
    const incremented = (await h.collect("nullable")).filter(
      (doc) => doc.counter === 1
    );
    expect(docIds(incremented)).toEqual([target]);
  });

  it("consumeOne consumes the row", async () => {
    const h = await setup();
    const target = await seedUnindexed(h);
    await expect(
      h.adapter.consumeOne<Row>({ model: "nullable", where: unindexedWhere })
    ).resolves.toMatchObject({ id: target });
    expect(docIds(await h.collect("nullable"))).not.toContain(target);
    expect(await h.adapter.count({ model: "nullable" })).toBe(REJECTED);
  });

  it("deleteOne deletes the row", async () => {
    const h = await setup();
    const target = await seedUnindexed(h);
    await h.adapter.delete({ model: "nullable", where: unindexedWhere });
    expect(docIds(await h.collect("nullable"))).not.toContain(target);
    expect(await h.adapter.count({ model: "nullable" })).toBe(REJECTED);
  });

  it("findOne finds the row (indexed range with a static `eq null`)", async () => {
    const h = await setup();
    const now = Date.now();
    await h.insertMany(
      "session",
      Array.from({ length: REJECTED }, (_, i) => ({
        token: `token-${i}`,
        userId: "busy-user",
        ipAddress: "10.0.0.1",
        expiresAt: now + 60_000,
        createdAt: now,
        updatedAt: now,
      }))
    );
    const [target] = await h.insertMany("session", [
      {
        token: "token-fresh",
        userId: "busy-user",
        expiresAt: now + 60_000,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await expect(
      h.adapter.findOne<Row>({
        model: "session",
        where: [
          { field: "userId", operator: "eq", value: "busy-user" },
          { field: "ipAddress", operator: "eq", value: null },
        ],
      })
    ).resolves.toMatchObject({ id: target, token: "token-fresh" });
  });
});

// ---------------------------------------------------------------------------
// 10. updateMany when the update moves rows within the scanned index
// ---------------------------------------------------------------------------

describe("updateMany moving rows forward in the index it scans", () => {
  // Patching a row so its indexed value lands after the cursor used to make
  // the next page read it again; the where still matched, so the row was
  // patched and counted twice.
  const TOTAL = PAGE_SIZE + 50;

  it("updates and counts each row once", async () => {
    const h = await setup();
    const now = Date.now();
    await h.insertMany(
      "session",
      Array.from({ length: TOTAL }, (_, i) => ({
        token: `token-${i}`,
        userId: "user",
        expiresAt: now + i,
        createdAt: now,
        updatedAt: now,
      }))
    );
    const count = await h.adapter.updateMany({
      model: "session",
      where: [{ field: "expiresAt", operator: "gt", value: now - 1 }],
      update: { expiresAt: now + 1_000_000 },
    });
    expect(count).toBe(TOTAL);
    const docs = await h.collect("session");
    expect(docs).toHaveLength(TOTAL);
    expect(docs.every((doc) => doc.expiresAt === now + 1_000_000)).toBe(true);
  });

  convexTestOnly("fires onUpdate once per row", async () => {
    const h = convexTestHarness();
    const now = Date.now();
    await h.insertMany(
      "user",
      Array.from({ length: TOTAL }, (_, i) => ({
        name: `user-${String(i).padStart(4, "0")}`,
        email: `user-${i}@example.test`,
        emailVerified: false,
        createdAt: now,
        updatedAt: now,
      }))
    );
    const count = await h.t.run(async (ctx) => {
      const adapter = convexAdapter(ctx as any, profileApi, {
        authFunctions: {
          onUpdate: internal.testTriggerHandlers.userOnUpdateMarker,
        },
        triggers: { user: { onUpdate: async () => {} } },
      })(convexSemanticsProfileOptions);
      // `name` is indexed; every row moves to the end of that index.
      return adapter.updateMany({
        model: "user",
        where: [{ field: "name", operator: "gt", value: "user-" }],
        update: { name: "zzz" },
      });
    });
    expect(count).toBe(TOTAL);
    const users = await readUsers(h);
    expect(users.filter((user) => user.image === "x")).toHaveLength(TOTAL);
  });
});

// ---------------------------------------------------------------------------
// 11. Ids that don't name a row of the model, and OR clauses that all miss
// ---------------------------------------------------------------------------

describe("lookups by id", () => {
  // Better Auth passes ids straight from requests (admin and organization
  // routes take them from the body). An id of another table or a string that
  // isn't an id means "no such row", never another table's row or an error.
  const seed = async (h: Harness) => {
    const now = Date.now();
    const [user] = await h.insertMany("user", [
      {
        name: "owner",
        email: "owner@example.test",
        emailVerified: false,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    const [session] = await h.insertMany("session", [
      {
        token: "token",
        userId: user!,
        expiresAt: now + 60_000,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    return { user: user!, session: session! };
  };

  it("returns null for an id of another table", async () => {
    const h = await setup();
    const { session } = await seed(h);
    const where: Where[] = [{ field: "id", value: session }];
    expect(await h.adapter.findOne({ model: "user", where })).toBeNull();
    expect(
      await h.adapter.findMany({
        model: "user",
        where: [{ field: "id", operator: "in", value: [session] }],
      })
    ).toEqual([]);
    expect(
      await h.adapter.update({ model: "user", where, update: { name: "x" } })
    ).toBeNull();
    expect(await h.adapter.count({ model: "user", where })).toBe(0);
  });

  it("returns null for a string that isn't an id", async () => {
    const h = await setup();
    await seed(h);
    const where: Where[] = [{ field: "id", value: "not-an-id" }];
    expect(await h.adapter.findOne({ model: "user", where })).toBeNull();
    expect(
      await h.adapter.findMany({
        model: "user",
        where: [{ field: "id", operator: "in", value: ["not-an-id"] }],
      })
    ).toEqual([]);
    expect(
      await h.adapter.update({ model: "user", where, update: { name: "x" } })
    ).toBeNull();
  });

  it("still finds the row by its own id", async () => {
    const h = await setup();
    const { user } = await seed(h);
    await expect(
      h.adapter.findOne<Row>({
        model: "user",
        where: [{ field: "id", value: user }],
      })
    ).resolves.toMatchObject({ id: user, name: "owner" });
  });
});

describe("an id ne and a createdAt bound on an indexed query", () => {
  // Better Auth 1.7.22+ consumes a verification by deleting the identifier's
  // older rows with `identifier eq`, `id ne latest`, `createdAt lte latest`.
  // Rows are inserted out of createdAt order, so the bound must follow the
  // stored createdAt rather than _creationTime.
  const seed = async (h: Harness) => {
    const at = 1_700_000_000_000;
    const row = (identifier: string, createdAt: number) => ({
      identifier,
      value: "v",
      expiresAt: at + 60_000,
      createdAt,
      updatedAt: createdAt,
    });
    const [latest, older, newer, olderStill, other, tied] = await h.insertMany(
      "verification",
      [
        row("otp:a", at + 2),
        row("otp:a", at + 1),
        row("otp:a", at + 3),
        row("otp:a", at),
        row("otp:b", at),
        // At the bound itself: lte must include it.
        row("otp:a", at + 2),
      ]
    );
    const where: Where[] = [
      { field: "identifier", value: "otp:a" },
      { field: "id", operator: "ne", value: latest! },
      { field: "createdAt", operator: "lte", value: at + 2 },
    ];
    return { latest, older, newer, olderStill, other, tied, where };
  };

  it("findMany returns the older rows only", async () => {
    const h = await setup();
    const { older, olderStill, tied, where } = await seed(h);
    const found = await h.adapter.findMany<Row>({
      model: "verification",
      where,
    });
    expect(sortedIds(found)).toEqual([older!, olderStill!, tied!].sort());
  });

  it("deleteMany removes the older rows and keeps the rest", async () => {
    const h = await setup();
    const { latest, newer, other, where } = await seed(h);
    expect(await h.adapter.deleteMany({ model: "verification", where })).toBe(
      3
    );
    expect(docIds(await h.collect("verification"))).toEqual(
      [latest!, newer!, other!].sort()
    );
  });
});

describe("stored createdAt ranges", () => {
  const at = 1_700_000_000_000;
  const createdAtBound = {
    field: "createdAt",
    operator: "lte",
    value: at,
  } satisfies Where;

  const seed = (h: Harness) => {
    const row = (createdAt: number, expiresAt: number) => ({
      identifier: "otp",
      value: "v",
      createdAt,
      updatedAt: createdAt,
      expiresAt,
    });
    return h.insertMany("verification", [
      row(at + 1, at + 10),
      row(at, at + 10),
      row(at - 1, at + 2),
      row(at - 2, at + 7),
    ]);
  };

  it("filters a standalone range by the stored timestamp", async () => {
    const h = await setup();
    const [, active, expired, earlierExpiry] = await seed(h);
    const rows = await h.adapter.findMany<Row>({
      model: "verification",
      where: [createdAtBound],
    });

    expect(sortedIds(rows)).toEqual([active!, expired!, earlierExpiry!].sort());
  });

  it("combines a stored creation bound with an indexed expiry bound", async () => {
    const h = await setup();
    const [, active, , earlierExpiry] = await seed(h);
    const rows = await h.adapter.findMany<Row>({
      model: "verification",
      where: [
        createdAtBound,
        { field: "expiresAt", operator: "gt", value: at + 5 },
      ],
      sortBy: { field: "expiresAt", direction: "asc" },
    });

    expect(rows.map((row) => row.id)).toEqual([earlierExpiry!, active!]);
    expect(rows.map((row) => row.expiresAt)).toEqual([at + 7, at + 10]);
  });
});

describe("multiple in predicates with a stored createdAt bound", () => {
  const at = 1_700_000_000_000;
  const provider = {
    field: "providerId",
    operator: "in",
    value: ["google", "github"],
  } satisfies Where;
  const user = {
    field: "userId",
    operator: "in",
    value: ["u1", "u3"],
  } satisfies Where;

  const seed = async (h: Harness) => {
    const row = (providerId: string, userId: string, createdAt = at) => ({
      accountId: `${providerId}-${userId}-${createdAt}`,
      providerId,
      userId,
      accessToken: "original",
      createdAt,
      updatedAt: createdAt,
    });
    const ids = await h.insertMany("account", [
      row("google", "u1"),
      row("github", "u3"),
      row("google", "u3"),
      row("google", "u2"),
      row("github", "u2"),
      row("microsoft", "u1"),
      row("microsoft", "u3"),
      row("google", "u1", at + 1),
    ]);
    return { matching: ids.slice(0, 3).sort(), other: ids.slice(3).sort() };
  };

  for (const first of ["provider", "user"]) {
    describe(`expanding the ${first} predicate first`, () => {
      const where: Where[] = [
        ...(first === "provider" ? [provider, user] : [user, provider]),
        { field: "createdAt", operator: "lte", value: at },
      ];

      it("findMany and count preserve the remaining in predicate", async () => {
        const h = await setup();
        const { matching } = await seed(h);
        const rows = await h.adapter.findMany<Row>({ model: "account", where });
        expect(sortedIds(rows)).toEqual(matching);
        expect(await h.adapter.count({ model: "account", where })).toBe(3);
      });

      it("an empty remaining in predicate matches no rows", async () => {
        const h = await setup();
        await seed(h);
        const rows = await h.adapter.findMany<Row>({
          model: "account",
          where: where.map((clause, index) =>
            index === 1 ? { ...clause, value: [] } : clause
          ),
        });
        expect(rows).toEqual([]);
      });

      it("updateMany changes only the matching accounts", async () => {
        const h = await setup();
        const { matching } = await seed(h);
        expect(
          await h.adapter.updateMany({
            model: "account",
            where,
            update: { accessToken: "updated" },
          })
        ).toBe(3);
        for (const doc of await h.collect("account")) {
          expect(doc.accessToken).toBe(
            matching.includes(String(doc._id)) ? "updated" : "original"
          );
        }
      });

      it("deleteMany leaves all nonmatching accounts intact", async () => {
        const h = await setup();
        const { other } = await seed(h);
        expect(await h.adapter.deleteMany({ model: "account", where })).toBe(3);
        expect(docIds(await h.collect("account"))).toEqual(other);
      });
    });
  }
});

describe("findOne with OR clauses", () => {
  const seed = (h: Harness) =>
    h.insertMany("nullable", [{ plain: "a" }, { plain: "b" }]);

  it("returns null when every branch misses", async () => {
    const h = await setup();
    await seed(h);
    expect(
      await h.adapter.findOne({
        model: "nullable",
        where: [
          { field: "plain", value: "x", connector: "OR" },
          { field: "plain", value: "y", connector: "OR" },
        ],
      })
    ).toBeNull();
  });

  it("returns the row of the first branch that hits", async () => {
    const h = await setup();
    const [, b] = await seed(h);
    await expect(
      h.adapter.findOne<Row>({
        model: "nullable",
        where: [
          { field: "plain", value: "x", connector: "OR" },
          { field: "plain", value: "b", connector: "OR" },
        ],
      })
    ).resolves.toMatchObject({ id: b });
  });
});

// ---------------------------------------------------------------------------
// 12. Backend behaviour the suite relies on (live deployment only)
// ---------------------------------------------------------------------------

describe("backend behaviour (live deployment)", () => {
  liveOnly(
    "assigns distinct, increasing creation times within one mutation",
    async () => {
      const h = await setup();
      await h.insertMany(
        "nullable",
        Array.from({ length: SCAN_TOTAL }, (_, i) => ({ counter: i }))
      );
      const times: number[] = await liveClient().query(
        anyApi.harness.creationTimes,
        { table: "nullable" }
      );
      expect(times).toHaveLength(SCAN_TOTAL);
      for (let i = 1; i < times.length; i++) {
        expect(times[i]!).toBeGreaterThan(times[i - 1]!);
      }
    }
  );

  liveOnly(
    "orders an index with omitted values first, then null, then values",
    async () => {
      const h = await setup();
      await h.insertMany("nullable", [
        { indexed: "b" },
        {},
        { indexed: "a" },
        { indexed: null },
        { indexed: "c" },
      ]);
      await expect(
        liveClient().query(anyApi.harness.indexedOrder, { direction: "asc" })
      ).resolves.toEqual(["<omitted>", null, "a", "b", "c"]);
      await expect(
        liveClient().query(anyApi.harness.indexedOrder, { direction: "desc" })
      ).resolves.toEqual(["c", "b", "a", null, "<omitted>"]);
    }
  );

  liveOnly(
    "a single function that reads past the document limit fails loudly",
    async () => {
      const h = await setup();
      // A function may read at most 32,000 documents (backend knob
      // TRANSACTION_MAX_READ_SIZE_ROWS); go just past it.
      const total = 32_000 + 100;
      const batch = 4_000;
      for (let start = 0; start < total; start += batch) {
        const args = { start, count: Math.min(batch, total - start) };
        // The local backend caps bytes written per second; wait it out.
        for (let attempt = 0; ; attempt++) {
          try {
            await liveClient().mutation(anyApi.harness.insertBulk, args);
            break;
          } catch (error) {
            if (attempt >= 5 || !/TooManyWrites/.test(String(error))) {
              throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, 1_000));
          }
        }
      }
      // Whichever per-function limit trips first (documents read, or the
      // system-operations budget the reads consume), the failure is loud.
      await expect(
        liveClient().query(anyApi.harness.countAll, { table: "nullable" })
      ).rejects.toThrow(/Too many documents read|too many system operations/);
      // The adapter's paged reads stay under the limit and still see every row.
      expect(await h.adapter.count({ model: "nullable" })).toBe(total);
    },
    180_000
  );
});
