import { setTimeout as sleep } from "node:timers/promises";
import { insertConversation, tenantMigrationDirs } from "@kerby/conversations";
import { createTestTenant, type TestTenant } from "@kerby/conversations/testing";
import { createTenantDb, migrate } from "@kerby/db";
import { createMigratedDatabase } from "@kerby/db/testing";
import { describe, expect, it } from "vitest";
import {
  acceptLesson,
  acceptRevision,
  addEvidence,
  countLessons,
  EvidenceRequiredError,
  EXPERIENCE_BLOCK_FOOTER,
  EXPERIENCE_BLOCK_HEADER,
  experienceMigrationsDir,
  findNearestLiveLesson,
  findNearestLiveLessonTo,
  formatExperienceBlock,
  formatLessonLine,
  getLesson,
  LessonLimitError,
  LessonNotFoundError,
  LessonStateError,
  LessonValidationError,
  listEvidence,
  listLessonEvents,
  listLessons,
  listLessonsPage,
  MAX_LESSONS,
  matchLessons,
  readExperienceEffect,
  readExperienceSettings,
  readLessonRevisions,
  readTurnExperience,
  recordLessonUses,
  recordReflection,
  recordTurnExperience,
  refineLesson,
  rejectLesson,
  rejectRevision,
  retireLesson,
  setLessonEmbedding,
  type UpsertLessonInput,
  updateExperienceSettings,
  updateLesson,
  upsertLesson,
} from "./index.ts";

async function conversation(tenant: TestTenant, externalUserId?: string): Promise<string> {
  return (
    await insertConversation(tenant.db, {
      model: "m",
      system: "",
      externalUserId,
      integrationId: null,
    })
  ).id;
}

function sampleInput(
  conversationId: string,
  overrides: Partial<UpsertLessonInput> = {},
): UpsertLessonInput {
  return {
    kind: "procedure",
    component: "tools",
    cue: "When the billing tool returns a rate limit error",
    lesson: "Stop retrying the billing tool and explain the temporary rate limit.",
    scope: "global",
    evidence: { conversationId, seq: 1, kind: "adopted" },
    actor: "user:test",
    ...overrides,
  };
}

describe("upsertLesson and evidence", () => {
  it("upserts identical cues into one row, adds evidence, and counts an observation, not a use", async () => {
    await using tenant = await createTestTenant();
    const firstConv = await conversation(tenant);
    const secondConv = await conversation(tenant);

    const first = await upsertLesson(tenant.db, sampleInput(firstConv));
    expect(first.created).toBe(true);
    expect(first.lesson.status).toBe("proposed");
    expect(first.lesson.uses).toBe(0);
    expect(first.lesson.observations).toBe(1);

    // Same cue modulo casing and whitespace: updates the same row rather than inserting a second.
    const second = await upsertLesson(
      tenant.db,
      sampleInput(secondConv, {
        cue: "  WHEN  the billing tool returns a   rate limit error ",
        evidence: {
          conversationId: secondConv,
          seq: 3,
          kind: "contrast",
          edit: { action: "keep" },
        },
      }),
    );
    expect(second.created).toBe(false);
    expect(second.lesson.id).toBe(first.lesson.id);
    // A corroboration is a second observation; `uses` counts injections only (ADR 0028).
    expect(second.lesson.observations).toBe(2);
    expect(second.lesson.uses).toBe(0);
    expect((await listLessonEvents(tenant.db, first.lesson.id)).map((e) => e.type)).toEqual([
      "created",
      "corroborated",
    ]);

    const stored = await getLesson(tenant.db, first.lesson.id);
    expect(stored?.evidence).toHaveLength(2);
    expect(stored?.evidence.map((e) => [e.conversationId, e.seq, e.kind])).toEqual([
      [firstConv, 1, "adopted"],
      [secondConv, 3, "contrast"],
    ]);
    expect(stored?.evidence[1]?.edit).toEqual({ action: "keep" });

    const all = await listLessons(tenant.db);
    expect(all).toHaveLength(1);
  });

  it("refuses a lesson with missing, malformed, or nonexistent evidence", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);

    await expect(
      upsertLesson(tenant.db, {
        ...sampleInput(conv),
        evidence: undefined as unknown as UpsertLessonInput["evidence"],
      }),
    ).rejects.toThrow(EvidenceRequiredError);

    await expect(upsertLesson(tenant.db, sampleInput("not-a-uuid"))).rejects.toThrow(
      EvidenceRequiredError,
    );

    await expect(
      upsertLesson(
        tenant.db,
        sampleInput(conv, { evidence: { conversationId: conv, seq: 0, kind: "adopted" } }),
      ),
    ).rejects.toThrow(EvidenceRequiredError);

    // A conversation id that does not exist rolls back the whole transaction: no orphan lesson row.
    await expect(upsertLesson(tenant.db, sampleInput(crypto.randomUUID()))).rejects.toThrow();
    expect(await listLessons(tenant.db)).toEqual([]);
  });

  it("adds evidence to an existing lesson and cascades evidence when its conversation is deleted", async () => {
    await using tenant = await createTestTenant();
    const conv1 = await conversation(tenant);
    const conv2 = await conversation(tenant);

    const { lesson } = await upsertLesson(tenant.db, sampleInput(conv1));
    await addEvidence(tenant.db, lesson.id, {
      conversationId: conv2,
      seq: 2,
      kind: "application",
    });
    expect(await listEvidence(tenant.db, lesson.id)).toHaveLength(2);

    await expect(
      addEvidence(tenant.db, "not-a-uuid", { conversationId: conv1, seq: 1, kind: "adopted" }),
    ).rejects.toThrow(LessonNotFoundError);
    await expect(
      addEvidence(tenant.db, crypto.randomUUID(), {
        conversationId: conv1,
        seq: 1,
        kind: "adopted",
      }),
    ).rejects.toThrow(LessonNotFoundError);

    // Deleting a conversation cascades its evidence rows, while the lesson itself stays until retired (ADR 0026).
    await tenant.db.query("delete from conversations where id = $1", [conv1]);
    const remaining = await listEvidence(tenant.db, lesson.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.conversationId).toBe(conv2);
    expect(await getLesson(tenant.db, lesson.id)).toBeDefined();
  });

  it("enforces MAX_LESSONS on active lessons while ignoring retired rows", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    await tenant.db.query(
      `insert into lessons (kind, component, cue, lesson, scope, status, cue_key)
       select 'fact', 'system', 'cue ' || i, 'Use system prompt rule ' || i, 'global', 'proposed', 'key-' || i
         from generate_series(1, $1) as i`,
      [MAX_LESSONS],
    );

    await expect(upsertLesson(tenant.db, sampleInput(conv))).rejects.toThrow(LessonLimitError);

    // Retiring one frees a slot.
    const { rows } = await tenant.db.query<{ id: string }>("select id from lessons limit 1");
    const firstId = rows[0]?.id ?? expect.fail("no row");
    await rejectLesson(tenant.db, firstId, { actor: "user:test", reason: "not_worth_it" });
    const added = await upsertLesson(tenant.db, sampleInput(conv));
    expect(added.created).toBe(true);
  });
});

describe("refine and retire", () => {
  const refinedText = {
    kind: "procedure" as const,
    component: "tools" as const,
    cue: "When the billing tool returns a rate limit error",
    lesson: "Do not retry the billing tool on HTTP 429; tell the user it will work in a minute.",
    scope: "global" as const,
  };

  it("refines a live lesson at once under auto approval, as a new revision with its event", async () => {
    await using tenant = await createTestTenant();
    const conv1 = await conversation(tenant);
    const conv2 = await conversation(tenant);
    const first = await upsertLesson(
      tenant.db,
      sampleInput(conv1, { status: "live", embedding: { model: "fake/e", vector: [1, 0, 0] } }),
    );
    const refined = await refineLesson(tenant.db, first.lesson.id, refinedText, {
      approval: "auto",
      actor: "reflection:r1",
      evidence: { conversationId: conv2, seq: 2, kind: "contrast" },
    });
    expect(refined.pending).toBe(false);
    expect(refined.lesson).toMatchObject({
      id: first.lesson.id,
      revision: 2,
      lesson: refinedText.lesson,
      observations: 2,
      pendingRevision: null,
    });
    // One row: the slot keeps its lesson, now with the better text, and retrieval sees it.
    expect((await listLessons(tenant.db)).map((l) => l.id)).toEqual([first.lesson.id]);
    const matched = await matchLessons(tenant.db, {
      scopes: ["global"],
      embedding: { model: "fake/e", vector: [1, 0, 0] },
      limit: 10,
    });
    expect(matched.map((m) => m.lesson)).toEqual([refinedText.lesson]);
    const events = await listLessonEvents(tenant.db, first.lesson.id);
    expect(events.at(-1)).toMatchObject({
      type: "refined",
      actor: "reflection:r1",
      conversationId: conv2,
      seq: 2,
      revision: 2,
      before: { lesson: first.lesson.lesson },
      after: { lesson: refinedText.lesson },
    });
  });

  it("keeps a refinement pending under human approval: the live text and retrieval stay until a person accepts", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    const first = await upsertLesson(tenant.db, sampleInput(conv, { status: "live" }));
    const refine = () =>
      refineLesson(tenant.db, first.lesson.id, refinedText, {
        approval: "human",
        actor: "reflection:r1",
        evidence: { conversationId: conv, seq: 3, kind: "contrast" },
      });
    const pending = await refine();
    expect(pending.pending).toBe(true);
    expect(pending.lesson).toMatchObject({
      revision: 1,
      pendingRevision: 2,
      lesson: first.lesson.lesson,
    });
    const live = () =>
      matchLessons(tenant.db, { scopes: ["global"], query: "billing", limit: 10 }).then((m) =>
        m.map((l) => l.lesson),
      );
    expect(await live()).toEqual([first.lesson.lesson]);

    // Rejected: nothing changes but the timeline.
    const rejected = await rejectRevision(tenant.db, first.lesson.id, 2, "user:ada");
    expect(rejected).toMatchObject({
      revision: 1,
      pendingRevision: null,
      lesson: first.lesson.lesson,
    });
    expect(await live()).toEqual([first.lesson.lesson]);
    await expect(acceptRevision(tenant.db, first.lesson.id, 2, "user:ada")).rejects.toThrow(
      LessonStateError,
    );

    // Proposed again and accepted: now it is the text.
    await refine();
    const accepted = await acceptRevision(tenant.db, first.lesson.id, 2, "user:ada");
    expect(accepted).toMatchObject({
      revision: 2,
      pendingRevision: null,
      lesson: refinedText.lesson,
    });
    expect(await live()).toEqual([refinedText.lesson]);
    expect((await listLessonEvents(tenant.db, first.lesson.id)).map((e) => e.type)).toEqual([
      "created",
      "revision_proposed",
      "rejected",
      "revision_proposed",
      "accepted",
    ]);
  });

  it("retires a lesson so it is not retrievable, frees its cue slot, and refuses re-activation", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);

    const created = await upsertLesson(
      tenant.db,
      sampleInput(conv, { embedding: { model: "fake/e", vector: [1, 0] } }),
    );
    const live = await acceptLesson(tenant.db, created.lesson.id, { actor: "user:test" });
    expect(live.status).toBe("live");
    expect(
      await matchLessons(tenant.db, {
        scopes: ["global"],
        embedding: { model: "fake/e", vector: [1, 0] },
        limit: 5,
      }),
    ).toHaveLength(1);

    const retired = await retireLesson(tenant.db, live.id, {
      actor: "user:test",
      reason: "not_true",
    });
    expect(retired.status).toBe("retired");
    expect(retired.retiredReason).toBe("not_true");

    expect(
      await matchLessons(tenant.db, {
        scopes: ["global"],
        embedding: { model: "fake/e", vector: [1, 0] },
        limit: 5,
      }),
    ).toEqual([]);
    await expect(acceptLesson(tenant.db, retired.id, { actor: "user:test" })).rejects.toThrow(
      LessonStateError,
    );
    await expect(
      refineLesson(tenant.db, retired.id, refinedText, {
        approval: "auto",
        actor: "user:test",
        evidence: { conversationId: conv, seq: 1, kind: "contrast" },
      }),
    ).rejects.toThrow(LessonStateError);

    // Because the retired row left the partial unique index, a fresh lesson with the same cue succeeds.
    const fresh = await upsertLesson(tenant.db, sampleInput(conv));
    expect(fresh.created).toBe(true);
    expect(fresh.lesson.id).not.toBe(retired.id);
  });
});

describe("the lesson cap under concurrency", () => {
  it("makes a lesson racing for the last slot wait for the other creator, then refuses it", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    await tenant.db.query(
      `insert into lessons (kind, component, cue, lesson, scope, status, cue_key)
       select 'fact', 'system', 'cue ' || i, 'Use system prompt rule ' || i, 'global', 'proposed', 'key-' || i
         from generate_series(1, $1) as i`,
      [MAX_LESSONS - 1],
    );
    // Another creator holds the lock and is about to add the last lesson: this one must wait and then see it.
    let racing: Promise<unknown> | undefined;
    await tenant.db.transaction(async (tx) => {
      await tx.query("select pg_advisory_xact_lock(hashtext('kerby.lessons.create'))");
      racing = upsertLesson(
        tenant.db,
        sampleInput(conv, { cue: "When the invoice tool times out" }),
      );
      racing.catch(() => {});
      await sleep(200);
      await tx.query(
        `insert into lessons (kind, component, cue, lesson, scope, status, cue_key)
         values ('fact', 'system', 'the last cue', 'Use the last rule', 'global', 'proposed', 'key-last')`,
      );
    });
    await expect(racing).rejects.toThrow(LessonLimitError);
    expect((await countLessons(tenant.db)).pending).toBe(MAX_LESSONS);
  });
});

describe("state changes", () => {
  it("accepts and rejects only a proposal, retires only a live lesson, and accepts only the revision checked", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    const a = (await upsertLesson(tenant.db, sampleInput(conv))).lesson;
    const b = (
      await upsertLesson(tenant.db, sampleInput(conv, { cue: "When the invoice tool times out" }))
    ).lesson;

    await expect(retireLesson(tenant.db, a.id, { actor: "user:test" })).rejects.toThrow(
      "only a live lesson can be retired; this one is proposed",
    );
    // Edited after it was read: the old revision is not the one that goes live.
    await updateLesson(
      tenant.db,
      a.id,
      { lesson: "Explain the rate limit; do not retry." },
      "user:test",
    );
    await expect(
      acceptLesson(tenant.db, a.id, { actor: "user:test", revision: a.revision }),
    ).rejects.toThrow(/changed since it was read/);
    const live = await acceptLesson(tenant.db, a.id, {
      actor: "user:test",
      revision: a.revision + 1,
    });
    expect(live.status).toBe("live");
    await expect(acceptLesson(tenant.db, a.id, { actor: "user:test" })).rejects.toThrow(
      LessonStateError,
    );
    await expect(
      rejectLesson(tenant.db, a.id, { actor: "user:test", reason: "not_true" }),
    ).rejects.toThrow(LessonStateError);

    await rejectLesson(tenant.db, b.id, { actor: "user:test", reason: "too_generic" });
    await expect(
      rejectLesson(tenant.db, b.id, { actor: "user:test", reason: "too_generic" }),
    ).rejects.toThrow(LessonStateError);
    await expect(retireLesson(tenant.db, b.id, { actor: "user:test" })).rejects.toThrow(
      LessonStateError,
    );
    await expect(
      retireLesson(tenant.db, crypto.randomUUID(), { actor: "user:test" }),
    ).rejects.toThrow(LessonNotFoundError);
  });

  it("counts uses without moving updated_at, and pages by creation", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    const older = (await upsertLesson(tenant.db, sampleInput(conv, { status: "live" }))).lesson;
    const newer = (
      await upsertLesson(
        tenant.db,
        sampleInput(conv, { status: "live", cue: "When the invoice tool times out" }),
      )
    ).lesson;
    await recordLessonUses(tenant.db, [older.id]);
    const counted = await getLesson(tenant.db, older.id);
    expect(counted?.uses).toBe(1);
    expect(counted?.updatedAt).toEqual(older.updatedAt);
    // An edit of the older one does not move it ahead of the newer one.
    await updateLesson(
      tenant.db,
      older.id,
      { lesson: "Explain the rate limit; do not retry." },
      "user:test",
    );
    const page = await listLessonsPage(tenant.db, { limit: 1 });
    expect(page.lessons.map((l) => l.id)).toEqual([newer.id]);
    const rest = await listLessonsPage(tenant.db, { limit: 1, cursor: page.nextCursor ?? "" });
    expect(rest.lessons.map((l) => l.id)).toEqual([older.id]);
  });
});

describe("lesson revisions", () => {
  it("adds a revision only when the text changes, and reads any revision back as it was", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    const { lesson } = await upsertLesson(tenant.db, sampleInput(conv));
    expect(lesson.revision).toBe(1);
    // Corroborating the same cue is not a new text.
    expect((await upsertLesson(tenant.db, sampleInput(conv))).lesson.revision).toBe(1);

    const edited = await updateLesson(
      tenant.db,
      lesson.id,
      {
        lesson: "Wait a minute, then retry once.",
      },
      "user:test",
    );
    expect(edited.revision).toBe(2);
    // The same values again change nothing a turn would see.
    expect(
      (await updateLesson(tenant.db, lesson.id, { kind: "procedure" }, "user:test")).revision,
    ).toBe(2);
    await rejectLesson(tenant.db, lesson.id, { actor: "user:test", reason: "not_true" });

    const read = await readLessonRevisions(tenant.db, [
      { id: lesson.id, revision: 2 },
      { id: lesson.id, revision: 1 },
      { id: lesson.id, revision: 3 },
      { id: "not-a-uuid", revision: 1 },
    ]);
    expect(read.map((r) => [r.revision, r.lesson])).toEqual([
      [2, "Wait a minute, then retry once."],
      [1, lesson.lesson],
    ]);
  });
});

describe("matchLessons", () => {
  it("filters by live status, scope, and component, and ranks by cosine similarity over cue", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    const model = "fake/small";

    const globalTools = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        status: "live",
        scope: "global",
        component: "tools",
        cue: "When the billing tool times out on invoice lookup",
        lesson: "Ask the user to retry later instead of repeating the billing tool call.",
        embedding: { model, vector: [1, 0, 0] },
      }),
    );
    const promptSystem = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        status: "live",
        scope: "prompt:support",
        component: "system",
        cue: "When a support user asks for a refund exception",
        lesson: "Follow the escalation path in the system prompt before approving refunds.",
        embedding: { model, vector: [0.9, 0.3, 0] },
      }),
    );
    const userTools = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        status: "live",
        scope: "user:alice",
        component: "tools",
        cue: "When fetching account usage charts for dashboards",
        lesson: "Pass weekly granularity to the analytics tool for this account.",
        embedding: { model, vector: [0.6, 0.8, 0] },
      }),
    );
    // Excluded: proposed (not live), other prompt scope, other model, other dimension.
    await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        status: "proposed",
        scope: "global",
        component: "tools",
        cue: "Proposed lesson that must never be retrieved",
        lesson: "Never inject a proposed tool lesson before review.",
        embedding: { model, vector: [1, 0, 0] },
      }),
    );
    await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        status: "live",
        scope: "prompt:sales",
        component: "tools",
        cue: "Out of scope sales lesson",
        lesson: "Use the CRM tool for sales leads.",
        embedding: { model, vector: [1, 0, 0] },
      }),
    );
    await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        status: "live",
        scope: "global",
        component: "retrieval",
        cue: "Lesson embedded with another model",
        lesson: "Filter retrieval queries by product name.",
        embedding: { model: "fake/other", vector: [1, 0, 0] },
      }),
    );
    await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        status: "live",
        scope: "global",
        component: "memory",
        cue: "Lesson embedded with different dimensions",
        lesson: "Keep conversation memory concise across turns.",
        embedding: { model, vector: [1, 0, 0, 0] },
      }),
    );

    const allInScope = await matchLessons(tenant.db, {
      scopes: ["global", "prompt:support", "user:alice"],
      embedding: { model, vector: [1, 0, 0] },
      limit: 10,
    });
    expect(allInScope.map((l) => l.id)).toEqual([
      globalTools.lesson.id,
      promptSystem.lesson.id,
      userTools.lesson.id,
    ]);
    expect(allInScope[0]?.similarity).toBeCloseTo(1);
    expect(allInScope[1]?.similarity).toBeGreaterThan(allInScope[2]?.similarity ?? 0);

    // Component filter
    const toolsOnly = await matchLessons(tenant.db, {
      scopes: ["global", "prompt:support", "user:alice"],
      components: ["tools"],
      embedding: { model, vector: [1, 0, 0] },
      limit: 10,
    });
    expect(toolsOnly.map((l) => l.id)).toEqual([globalTools.lesson.id, userTools.lesson.id]);

    // Scope filter
    const globalOnly = await matchLessons(tenant.db, {
      scopes: ["global"],
      embedding: { model, vector: [1, 0, 0] },
      limit: 10,
    });
    expect(globalOnly.map((l) => l.id)).toEqual([globalTools.lesson.id]);

    // minSimilarity filter
    const tight = await matchLessons(tenant.db, {
      scopes: ["global", "prompt:support", "user:alice"],
      embedding: { model, vector: [1, 0, 0] },
      minSimilarity: 0.9,
      limit: 10,
    });
    expect(tight.map((l) => l.id)).toEqual([globalTools.lesson.id, promptSystem.lesson.id]);

    // Keyword scan when no embedding is supplied
    const keyword = await matchLessons(tenant.db, {
      scopes: ["global", "prompt:support"],
      query: "refund exception",
      limit: 10,
    });
    expect(keyword.map((l) => l.id)).toEqual([promptSystem.lesson.id]);
    expect(keyword[0]?.similarity).toBeNull();

    // Nearest live neighbour helper for already_known lint
    const nearest = await findNearestLiveLesson(tenant.db, {
      scope: "global",
      component: "tools",
      embedding: { model, vector: [0.99, 0.14, 0] },
    });
    expect(nearest?.id).toBe(globalTools.lesson.id);
    expect(nearest?.similarity).toBeGreaterThan(0.95);
    expect(
      await findNearestLiveLesson(tenant.db, {
        scope: "global",
        component: "tools",
        embedding: { model, vector: [0.99, 0.14, 0] },
        excludeId: globalTools.lesson.id,
      }),
    ).toBeUndefined();
  });

  it("matches a full sentence by any of its words, under the floor finds nothing unrelated, and finds unembedded lessons by word", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    const model = "fake/small";
    const refund = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        status: "live",
        cue: "A customer asks for a refund after thirty days",
        lesson: "Explain the thirty day policy before offering store credit.",
      }),
    );
    const unrelated = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        status: "live",
        component: "system",
        cue: "Formatting a weekly shipping report as a table",
        lesson: "Use one row per warehouse in the shipping report.",
        embedding: { model, vector: [0, 1, 0] },
      }),
    );
    const near = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        status: "live",
        component: "memory",
        cue: "Billing disputes over a charged card",
        lesson: "Look up the charge before answering a billing dispute.",
        embedding: { model, vector: [0.9, 0.1, 0] },
      }),
    );
    const sentence = "Hi there, I bought a jacket two months ago and I would like a refund please.";

    // Words alone: the sentence shares "refund" with one cue and nothing with the other.
    const byWords = await matchLessons(tenant.db, {
      scopes: ["global"],
      query: sentence,
      limit: 10,
    });
    expect(byWords.map((l) => l.id)).toEqual([refund.lesson.id]);

    // With an embedding and the floor: the unrelated lesson (similarity 0) stays out, the near one comes first, and
    // the lesson no model embedded is still found by its words.
    const both = await matchLessons(tenant.db, {
      scopes: ["global"],
      query: sentence,
      embedding: { model, vector: [1, 0, 0] },
      minSimilarity: 0.35,
      limit: 10,
    });
    expect(both.map((l) => l.id)).toEqual([near.lesson.id, refund.lesson.id]);
    expect(both.map((l) => l.id)).not.toContain(unrelated.lesson.id);
    expect(both[1]?.similarity).toBeNull();

    // A sentence with no shared word and a vector under the floor matches nothing at all.
    expect(
      await matchLessons(tenant.db, {
        scopes: ["global"],
        query: "What is the weather in Oslo?",
        embedding: { model, vector: [0, 0, 1] },
        minSimilarity: 0.35,
        limit: 10,
      }),
    ).toEqual([]);
  });

  it("respects the character budget by dropping whole lines and never truncating", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    const model = "fake/small";

    const first = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        status: "live",
        cue: "First billing timeout cue",
        lesson: "Stop retrying the billing tool immediately on timeout.",
        embedding: { model, vector: [1, 0, 0] },
      }),
    );
    const huge = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        status: "live",
        cue: "Second oversized billing cue",
        lesson: `Avoid repeating the billing tool ${"detail ".repeat(40)}`,
        embedding: { model, vector: [0.95, 0.31, 0] },
      }),
    );
    const third = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        status: "live",
        cue: "Third short billing cue",
        lesson: "Ask the user before calling the billing tool.",
        embedding: { model, vector: [0.8, 0.6, 0] },
      }),
    );

    const line1 = formatLessonLine(first.lesson);
    const line3 = formatLessonLine(third.lesson);
    // The header and footer count: the budget holds exactly the frame and two lines.
    const frame = EXPERIENCE_BLOCK_HEADER.length + 1 + 1 + EXPERIENCE_BLOCK_FOOTER.length;
    const budget = frame + line1.length + 1 + line3.length;
    expect(formatLessonLine(huge.lesson).length).toBeGreaterThan(1 + line3.length);

    const matched = await matchLessons(tenant.db, {
      scopes: ["global"],
      embedding: { model, vector: [1, 0, 0] },
      limit: 10,
      maxChars: budget,
    });
    expect(matched.map((l) => l.id)).toEqual([first.lesson.id, third.lesson.id]);
    const block = formatExperienceBlock(matched);
    expect(block.length).toBe(budget);
    expect(block).toBe(
      `${EXPERIENCE_BLOCK_HEADER}\n${line1}\n${line3}\n${EXPERIENCE_BLOCK_FOOTER}`,
    );
    // One character less and the second line no longer fits.
    expect(
      (
        await matchLessons(tenant.db, {
          scopes: ["global"],
          embedding: { model, vector: [1, 0, 0] },
          limit: 10,
          maxChars: budget - 1,
        })
      ).map((l) => l.id),
    ).toEqual([first.lesson.id]);

    // A budget smaller than every lesson returns none.
    expect(
      await matchLessons(tenant.db, {
        scopes: ["global"],
        embedding: { model, vector: [1, 0, 0] },
        limit: 10,
        maxChars: 10,
      }),
    ).toEqual([]);
  });
});

describe("the review loop's reads and edits", () => {
  it("pages the shelves, counts them, and filters by words and fields", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    const proposed = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        cue: "When a renewal invoice is disputed",
        lesson: "Open the renewal invoice with the billing tool and compare its line items.",
      }),
    );
    const live = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        cue: "When the CRM contact has no owner",
        component: "system",
        kind: "fact",
        status: "live",
      }),
    );
    const retired = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        cue: "When a ticket arrives in another language",
        component: "memory",
        kind: "preference",
        scope: "prompt:support",
      }),
    );
    await rejectLesson(tenant.db, retired.lesson.id, {
      actor: "user:test",
      reason: "too_specific",
    });
    expect(await countLessons(tenant.db)).toEqual({ pending: 1, live: 1, retired: 1 });

    const all = await listLessonsPage(tenant.db, { limit: 2 });
    expect(all.lessons).toHaveLength(2);
    expect(all.nextCursor).not.toBeNull();
    const rest = await listLessonsPage(tenant.db, { limit: 2, cursor: all.nextCursor ?? "" });
    expect(rest.lessons).toHaveLength(1);
    expect(rest.nextCursor).toBeNull();
    const ids = [...all.lessons, ...rest.lessons].map((lesson) => lesson.id).sort();
    expect(ids).toEqual([proposed.lesson.id, live.lesson.id, retired.lesson.id].sort());

    const words = await listLessonsPage(tenant.db, { q: "renewal" });
    expect(words.lessons.map((lesson) => lesson.id)).toEqual([proposed.lesson.id]);
    const lessonWords = await listLessonsPage(tenant.db, { q: "line items" });
    expect(lessonWords.lessons.map((lesson) => lesson.id)).toEqual([proposed.lesson.id]);
    expect(
      (await listLessonsPage(tenant.db, { component: "system", kind: "fact" })).lessons.map(
        (lesson) => lesson.id,
      ),
    ).toEqual([live.lesson.id]);
    expect(
      (await listLessonsPage(tenant.db, { scope: "prompt:support" })).lessons.map(
        (lesson) => lesson.id,
      ),
    ).toEqual([retired.lesson.id]);
    await expect(listLessonsPage(tenant.db, { cursor: "nope" })).rejects.toThrow(
      LessonValidationError,
    );
  });

  it("edits a lesson's fields, clears its old embedding, and refuses a retired row or a taken slot", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    const first = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        cue: "When the billing tool returns a rate limit error",
        embedding: { model: "openai/text-embedding-3-small", vector: [0.1, 0.2, 0.3] },
      }),
    );
    expect(first.lesson.embeddingModel).toBe("openai/text-embedding-3-small");
    const second = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        cue: "When the customer asks for a refund",
        component: "system",
        lesson: "Explain the refund policy in the system prompt.",
      }),
    );

    const edited = await updateLesson(
      tenant.db,
      first.lesson.id,
      {
        cue: "When the billing tool refuses a request",
        kind: "invariant",
        scope: "prompt:billing",
      },
      "user:test",
    );
    expect(edited).toMatchObject({
      cue: "When the billing tool refuses a request",
      kind: "invariant",
      scope: "prompt:billing",
      component: "tools",
    });
    // The old cue's embedding cannot describe the new one.
    expect(edited.embeddingModel).toBeNull();
    expect(edited.cueKey).not.toBe(first.lesson.cueKey);

    await expect(
      updateLesson(
        tenant.db,
        second.lesson.id,
        {
          cue: "When the billing tool refuses a request",
          component: "tools",
          scope: "prompt:billing",
        },
        "user:test",
      ),
    ).rejects.toThrow(LessonValidationError);

    await rejectLesson(tenant.db, first.lesson.id, { actor: "user:test", reason: "not_true" });
    await expect(
      updateLesson(tenant.db, first.lesson.id, { cue: "Anything else" }, "user:test"),
    ).rejects.toThrow(LessonStateError);
    await expect(
      updateLesson(tenant.db, crypto.randomUUID(), { cue: "Anything" }, "user:test"),
    ).rejects.toThrow(LessonNotFoundError);
  });

  it("finds the nearest live neighbour of a proposal's stored cue embedding", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    const near = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        cue: "When the billing tool returns a rate limit error",
        status: "live",
        embedding: { model: "m", vector: [1, 0, 0] },
      }),
    );
    await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        cue: "When the customer asks for a refund",
        status: "live",
        embedding: { model: "m", vector: [0, 1, 0] },
      }),
    );
    const proposal = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        cue: "When the billing tool answers with a temporary refusal",
        embedding: { model: "m", vector: [0.99, 0.01, 0] },
      }),
    );
    const neighbour = await findNearestLiveLessonTo(tenant.db, proposal.lesson.id);
    expect(neighbour?.id).toBe(near.lesson.id);
    expect(neighbour?.similarity).toBeGreaterThan(0.999);
    // A lesson with no embedding has no neighbour to compare.
    const plain = await upsertLesson(
      tenant.db,
      sampleInput(conv, { cue: "When a refund is requested by email", component: "system" }),
    );
    expect(await findNearestLiveLessonTo(tenant.db, plain.lesson.id)).toBeUndefined();
  });
});

describe("the timeline", () => {
  it("writes an event with its actor and before and after for every change, in the change's transaction", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    const { lesson } = await upsertLesson(tenant.db, {
      ...sampleInput(conv),
      actor: "reflection:r1",
    });
    await updateLesson(
      tenant.db,
      lesson.id,
      { lesson: "Explain the rate limit; do not retry." },
      "user:ada",
    );
    await setLessonEmbedding(tenant.db, lesson.id, lesson.cueKey, {
      model: "fake/e",
      vector: [1, 0],
    });
    await acceptLesson(tenant.db, lesson.id, { actor: "user:ada" });
    await retireLesson(tenant.db, lesson.id, { actor: "key:k1", reason: "stale" });
    const other = (
      await upsertLesson(tenant.db, sampleInput(conv, { cue: "When the invoice tool times out" }))
    ).lesson;
    await rejectLesson(tenant.db, other.id, { actor: "user:bo", reason: "too_generic" });

    const events = await listLessonEvents(tenant.db, lesson.id);
    expect(events.map((e) => [e.type, e.actor, e.revision])).toEqual([
      ["created", "reflection:r1", 1],
      ["edited", "user:ada", 2],
      ["embedded", "system", 2],
      ["accepted", "user:ada", 2],
      ["retired", "key:k1", 2],
    ]);
    expect(events[0]).toMatchObject({ conversationId: conv, seq: 1, before: null });
    expect(events[1]).toMatchObject({
      before: { lesson: lesson.lesson, status: "proposed" },
      after: { lesson: "Explain the rate limit; do not retry." },
    });
    expect(events[4]).toMatchObject({
      before: { status: "live" },
      after: { status: "retired", reason: "stale" },
    });
    expect((await listLessonEvents(tenant.db, other.id)).map((e) => [e.type, e.actor])).toEqual([
      ["created", "user:test"],
      ["rejected", "user:bo"],
    ]);
    // A change refused for its state writes no event.
    await expect(retireLesson(tenant.db, other.id, { actor: "user:bo" })).rejects.toThrow(
      LessonStateError,
    );
    expect(await listLessonEvents(tenant.db, other.id)).toHaveLength(2);
  });
});

describe("use counter", () => {
  it("counts a use on the injected lessons only", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    const { lesson } = await upsertLesson(tenant.db, sampleInput(conv, { status: "live" }));
    expect(await getLesson(tenant.db, lesson.id)).toMatchObject({ uses: 0, lastUsedAt: null });
    expect(await recordLessonUses(tenant.db, [lesson.id, lesson.id, "not-a-uuid"])).toBe(1);
    expect(await getLesson(tenant.db, lesson.id)).toMatchObject({
      uses: 1,
      lastUsedAt: expect.any(Date),
    });
    expect(await recordLessonUses(tenant.db, [])).toBe(0);
  });
});

describe("reflections, settings, and migrations", () => {
  it("records reflections uniquely per turn, and defaults to reflection on, injection off, human approval", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);

    expect(await readExperienceSettings(tenant.db)).toEqual({
      reflectionEnabled: true,
      injectionEnabled: false,
      mode: "shadow",
      approval: "human",
      reflectorModel: null,
      reflectorReasoning: null,
      curatorModel: null,
      curatorReasoning: null,
      embeddingModel: null,
      minSimilarity: 0.35,
      failedCheckRate: 1,
      signalRate: 1,
      passedRate: 0,
      updatedAt: null,
    });
    await expect(updateExperienceSettings(tenant.db, { minSimilarity: 1.5 })).rejects.toThrow(
      LessonValidationError,
    );
    await expect(updateExperienceSettings(tenant.db, { passedRate: 2 })).rejects.toThrow(
      LessonValidationError,
    );
    const updated = await updateExperienceSettings(tenant.db, {
      injectionEnabled: true,
      mode: "inject",
      approval: "auto",
      curatorModel: "openai/gpt-5",
      curatorReasoning: "high",
      passedRate: 0.1,
    });
    expect(updated).toMatchObject({
      reflectionEnabled: true,
      injectionEnabled: true,
      mode: "inject",
      approval: "auto",
      curatorModel: "openai/gpt-5",
      curatorReasoning: "high",
      reflectorModel: null,
      passedRate: 0.1,
    });
    expect(updated.updatedAt).toBeInstanceOf(Date);
    // Only what is named changes.
    expect(
      (await updateExperienceSettings(tenant.db, { reflectionEnabled: false })).curatorModel,
    ).toBe("openai/gpt-5");

    const first = await recordReflection(tenant.db, {
      conversationId: conv,
      seq: 1,
      outcome: "nothing_proposed",
    });
    expect(first.recorded).toBe(true);
    const duplicate = await recordReflection(tenant.db, {
      conversationId: conv,
      seq: 1,
      outcome: "nothing_proposed",
    });
    expect(duplicate).toMatchObject({ recorded: false, reflection: { id: first.reflection.id } });

    const { lesson } = await upsertLesson(tenant.db, sampleInput(conv));
    const recorded = await recordReflection(tenant.db, {
      conversationId: conv,
      seq: 2,
      outcome: "recorded",
      lessonId: lesson.id,
    });
    expect(recorded.reflection.lessonId).toBe(lesson.id);
    const failed = await recordReflection(tenant.db, {
      conversationId: conv,
      seq: 4,
      outcome: "failed",
      error: "the experience library is full",
    });
    expect(failed.reflection).toMatchObject({
      outcome: "failed",
      error: "the experience library is full",
    });
    await expect(
      recordReflection(tenant.db, {
        conversationId: conv,
        seq: 3,
        outcome: "declined",
        lessonId: lesson.id,
      }),
    ).rejects.toThrow(LessonValidationError);
  });

  it("applies cleanly onto an existing tenant database", async () => {
    const before = await createMigratedDatabase(
      tenantMigrationDirs.filter((dir) => dir !== experienceMigrationsDir),
    );
    const db = createTenantDb(before.url, { max: 1 });
    try {
      expect(await migrate(db, tenantMigrationDirs)).toEqual([
        "experience/0001_experience.sql",
        "experience/0002_effect.sql",
        "experience/0003_min_similarity.sql",
        "experience/0004_revisions.sql",
        "experience/0005_created_order.sql",
        "experience/0006_reflection_loop.sql",
      ]);
      expect((await readExperienceSettings(db)).injectionEnabled).toBe(false);
    } finally {
      await db.close();
      await before.drop();
    }
  });
});

describe("the effect view", () => {
  it("measures how reflections ended, injection, stale lessons and refinements waiting for a person", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);

    await recordReflection(tenant.db, {
      conversationId: conv,
      seq: 1,
      outcome: "nothing_proposed",
    });
    const first = await upsertLesson(tenant.db, sampleInput(conv, { status: "live" }));
    await recordReflection(tenant.db, {
      conversationId: conv,
      seq: 3,
      outcome: "recorded",
      lessonId: first.lesson.id,
    });
    await recordReflection(tenant.db, { conversationId: conv, seq: 5, outcome: "declined" });
    await recordReflection(tenant.db, {
      conversationId: conv,
      seq: 7,
      outcome: "error",
      error: "x",
    });

    // Injection: a retried turn overwrites its row; shadow mode never counts as injected.
    const lessons = [{ id: first.lesson.id, revision: 1 }];
    await recordTurnExperience(tenant.db, {
      conversationId: conv,
      seq: 10,
      mode: "inject",
      lessons,
      block: "a".repeat(100),
    });
    await recordTurnExperience(tenant.db, {
      conversationId: conv,
      seq: 10,
      mode: "inject",
      lessons,
      block: "a".repeat(300),
    });
    await recordTurnExperience(tenant.db, {
      conversationId: conv,
      seq: 12,
      mode: "shadow",
      lessons,
      block: "b".repeat(999),
    });
    expect(await readTurnExperience(tenant.db, conv, 10)).toEqual({
      mode: "inject",
      lessons,
      block: "a".repeat(300),
    });

    // A live lesson nobody applied for over 30 days is stale; one applied now is not.
    await tenant.db.query(
      "update lessons set created_at = now() - interval '31 days' where id = $1",
      [first.lesson.id],
    );
    const fresh = await upsertLesson(
      tenant.db,
      sampleInput(conv, { cue: "when a customer asks for a refund", status: "live" }),
    );
    await tenant.db.query("update lessons set last_used_at = now() where id = $1", [
      fresh.lesson.id,
    ]);
    // A refinement waits for a person.
    await refineLesson(
      tenant.db,
      fresh.lesson.id,
      {
        ...sampleInput(conv),
        cue: "when a customer asks for a refund",
        lesson: "Check the order date first.",
      },
      {
        approval: "human",
        actor: "reflection:r",
        evidence: { conversationId: conv, seq: 5, kind: "contrast" },
      },
    );

    const effect = await readExperienceEffect(tenant.db);
    expect(effect.admission).toEqual({
      total: 4,
      recorded: 1,
      declined: 1,
      nothingProposed: 1,
      failed: 1,
      rate: 0.25,
    });
    expect(effect.injection).toMatchObject({
      turns: 1,
      injectedTurns: 1,
      characters: 300,
      averagePerTurn: 300,
    });
    expect(effect.stale.map((lesson) => lesson.id)).toEqual([first.lesson.id]);
    expect(effect.staleDays).toBe(30);
    expect(effect.pendingRevisions.map((lesson) => lesson.id)).toEqual([fresh.lesson.id]);
  });

  it("refuses a malformed measurement and an unknown mode", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    await expect(
      recordTurnExperience(tenant.db, {
        conversationId: "not-a-uuid",
        seq: 1,
        mode: "inject",
        lessons: [],
        block: "",
      }),
    ).rejects.toThrow(LessonValidationError);
    await expect(
      recordTurnExperience(tenant.db, {
        conversationId: conv,
        seq: 1,
        mode: "always" as "inject",
        lessons: [],
        block: "",
      }),
    ).rejects.toThrow(LessonValidationError);
  });
});
