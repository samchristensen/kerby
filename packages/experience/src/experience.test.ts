import { setTimeout as sleep } from "node:timers/promises";
import { insertConversation, tenantMigrationDirs } from "@kerby/conversations";
import { createTestTenant, type TestTenant } from "@kerby/conversations/testing";
import { createTenantDb, migrate } from "@kerby/db";
import { createMigratedDatabase } from "@kerby/db/testing";
import { describe, expect, it } from "vitest";
import {
  acceptLesson,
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
  listLessons,
  listLessonsPage,
  MAX_LESSONS,
  matchLessons,
  readExperienceEffect,
  readExperienceSettings,
  readLessonRevisions,
  recordLessonEffect,
  recordLessonUses,
  recordReflection,
  recordTurnExperience,
  rejectLesson,
  retireLesson,
  supersedeLesson,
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
    verdict: "helped",
    confidence: 0.6,
    evidence: { conversationId, seq: 1, kind: "adopted" },
    ...overrides,
  };
}

describe("upsertLesson and evidence", () => {
  it("upserts identical cues into one row, adds evidence, and raises uses and confidence", async () => {
    await using tenant = await createTestTenant();
    const firstConv = await conversation(tenant);
    const secondConv = await conversation(tenant);

    const first = await upsertLesson(tenant.db, sampleInput(firstConv, { confidence: 0.6 }));
    expect(first.created).toBe(true);
    expect(first.lesson.status).toBe("proposed");
    expect(first.lesson.uses).toBe(0);
    expect(first.lesson.confidence).toBeCloseTo(0.6);

    // Same cue modulo casing and whitespace: updates the same row rather than inserting a second.
    const second = await upsertLesson(
      tenant.db,
      sampleInput(secondConv, {
        cue: "  WHEN  the billing tool returns a   rate limit error ",
        confidence: 0.5,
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
    expect(second.lesson.uses).toBe(1);
    // Noisy-OR: 1 - (1 - 0.6) * (1 - 0.5) = 0.8
    expect(second.lesson.confidence).toBeCloseTo(0.8);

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
      `insert into lessons (kind, component, cue, lesson, scope, status, verdict, confidence, cue_key)
       select 'fact', 'system', 'cue ' || i, 'Use system prompt rule ' || i, 'global', 'proposed', 'confounded', 0.5, 'key-' || i
         from generate_series(1, $1) as i`,
      [MAX_LESSONS],
    );

    await expect(upsertLesson(tenant.db, sampleInput(conv))).rejects.toThrow(LessonLimitError);

    // Retiring one frees a slot.
    const { rows } = await tenant.db.query<{ id: string }>("select id from lessons limit 1");
    const firstId = rows[0]?.id ?? expect.fail("no row");
    await rejectLesson(tenant.db, firstId, "not_worth_it");
    const added = await upsertLesson(tenant.db, sampleInput(conv));
    expect(added.created).toBe(true);
  });
});

describe("supersede and retire", () => {
  it("supersedes a contradicting lesson, keeps both rows, and removes the old row from retrieval", async () => {
    await using tenant = await createTestTenant();
    const conv1 = await conversation(tenant);
    const conv2 = await conversation(tenant);

    const first = await upsertLesson(
      tenant.db,
      sampleInput(conv1, {
        status: "live",
        lesson: "Retry the billing tool once immediately after HTTP 429.",
        embedding: { model: "fake/e", vector: [1, 0, 0] },
      }),
    );

    const result = await supersedeLesson(
      tenant.db,
      first.lesson.id,
      sampleInput(conv2, {
        status: "live",
        lesson: "Do not retry the billing tool on HTTP 429; inform the user instead.",
        embedding: { model: "fake/e", vector: [1, 0, 0] },
        evidence: { conversationId: conv2, seq: 2, kind: "contrast" },
      }),
    );

    expect(result.superseded.id).toBe(first.lesson.id);
    expect(result.superseded.supersededBy).toBe(result.lesson.id);
    expect(result.lesson.id).not.toBe(first.lesson.id);
    expect(result.lesson.supersededBy).toBeNull();

    // Both rows exist in storage, default listLessons hides the superseded one, includeSuperseded shows both.
    expect((await listLessons(tenant.db)).map((l) => l.id)).toEqual([result.lesson.id]);
    expect(
      (await listLessons(tenant.db, { includeSuperseded: true })).map((l) => l.id).sort(),
    ).toEqual([first.lesson.id, result.lesson.id].sort());

    // Only the replacement is retrievable.
    const matched = await matchLessons(tenant.db, {
      scopes: ["global"],
      embedding: { model: "fake/e", vector: [1, 0, 0] },
      limit: 10,
    });
    expect(matched.map((m) => m.id)).toEqual([result.lesson.id]);

    // A superseded lesson cannot be superseded or accepted again.
    await expect(supersedeLesson(tenant.db, first.lesson.id, sampleInput(conv2))).rejects.toThrow(
      LessonValidationError,
    );
    await expect(acceptLesson(tenant.db, first.lesson.id)).rejects.toThrow(LessonStateError);
  });

  it("retires a lesson so it is not retrievable, frees its cue slot, and refuses re-activation", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);

    const created = await upsertLesson(
      tenant.db,
      sampleInput(conv, { embedding: { model: "fake/e", vector: [1, 0] } }),
    );
    const live = await acceptLesson(tenant.db, created.lesson.id);
    expect(live.status).toBe("live");
    expect(
      await matchLessons(tenant.db, {
        scopes: ["global"],
        embedding: { model: "fake/e", vector: [1, 0] },
        limit: 5,
      }),
    ).toHaveLength(1);

    const retired = await retireLesson(tenant.db, live.id, "not_true");
    expect(retired.status).toBe("retired");
    expect(retired.retiredReason).toBe("not_true");

    expect(
      await matchLessons(tenant.db, {
        scopes: ["global"],
        embedding: { model: "fake/e", vector: [1, 0] },
        limit: 5,
      }),
    ).toEqual([]);
    await expect(acceptLesson(tenant.db, retired.id)).rejects.toThrow(LessonStateError);
    await expect(supersedeLesson(tenant.db, retired.id, sampleInput(conv))).rejects.toThrow(
      LessonStateError,
    );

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
      `insert into lessons (kind, component, cue, lesson, scope, status, verdict, confidence, cue_key)
       select 'fact', 'system', 'cue ' || i, 'Use system prompt rule ' || i, 'global', 'proposed', 'confounded', 0.5, 'key-' || i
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
        `insert into lessons (kind, component, cue, lesson, scope, status, verdict, confidence, cue_key)
         values ('fact', 'system', 'the last cue', 'Use the last rule', 'global', 'proposed', 'confounded', 0.5, 'key-last')`,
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

    await expect(retireLesson(tenant.db, a.id)).rejects.toThrow(
      "only a live lesson can be retired; this one is proposed",
    );
    // Edited after it was read: the old revision is not the one that goes live.
    await updateLesson(tenant.db, a.id, { lesson: "Explain the rate limit; do not retry." });
    await expect(acceptLesson(tenant.db, a.id, a.revision)).rejects.toThrow(
      /changed since it was read/,
    );
    const live = await acceptLesson(tenant.db, a.id, a.revision + 1);
    expect(live.status).toBe("live");
    await expect(acceptLesson(tenant.db, a.id)).rejects.toThrow(LessonStateError);
    await expect(rejectLesson(tenant.db, a.id, "not_true")).rejects.toThrow(LessonStateError);

    await rejectLesson(tenant.db, b.id, "too_generic");
    await expect(rejectLesson(tenant.db, b.id, "too_generic")).rejects.toThrow(LessonStateError);
    await expect(retireLesson(tenant.db, b.id)).rejects.toThrow(LessonStateError);
    await expect(retireLesson(tenant.db, crypto.randomUUID())).rejects.toThrow(LessonNotFoundError);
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
    await recordLessonEffect(tenant.db, [older.id], "win");
    const counted = await getLesson(tenant.db, older.id);
    expect(counted?.uses).toBe(1);
    expect(counted?.updatedAt).toEqual(older.updatedAt);
    // An edit of the older one does not move it ahead of the newer one.
    await updateLesson(tenant.db, older.id, { lesson: "Explain the rate limit; do not retry." });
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

    const edited = await updateLesson(tenant.db, lesson.id, {
      lesson: "Wait a minute, then retry once.",
    });
    expect(edited.revision).toBe(2);
    // The same values again change nothing a turn would see.
    expect((await updateLesson(tenant.db, lesson.id, { kind: "procedure" })).revision).toBe(2);
    await rejectLesson(tenant.db, lesson.id, "not_true");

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
    await rejectLesson(tenant.db, retired.lesson.id, "too_specific");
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

    const edited = await updateLesson(tenant.db, first.lesson.id, {
      cue: "When the billing tool refuses a request",
      kind: "invariant",
      scope: "prompt:billing",
    });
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
      updateLesson(tenant.db, second.lesson.id, {
        cue: "When the billing tool refuses a request",
        component: "tools",
        scope: "prompt:billing",
      }),
    ).rejects.toThrow(LessonValidationError);

    await rejectLesson(tenant.db, first.lesson.id, "not_true");
    await expect(
      updateLesson(tenant.db, first.lesson.id, { cue: "Anything else" }),
    ).rejects.toThrow(LessonStateError);
    await expect(updateLesson(tenant.db, crypto.randomUUID(), { cue: "Anything" })).rejects.toThrow(
      LessonNotFoundError,
    );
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

describe("effect counters", () => {
  it("counts a use and an outcome on the injected lessons only", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    const { lesson } = await upsertLesson(tenant.db, sampleInput(conv, { status: "live" }));

    const before = await getLesson(tenant.db, lesson.id);
    expect(before).toMatchObject({ uses: 0, wins: 0, losses: 0, lastUsedAt: null });

    expect(await recordLessonUses(tenant.db, [lesson.id, lesson.id, "not-a-uuid"])).toBe(1);
    const used = await getLesson(tenant.db, lesson.id);
    expect(used).toMatchObject({ uses: 1, lastUsedAt: expect.any(Date) });
    // Only a lesson actually injected is passed: a proposed lesson never gets a use this way.
    expect(await recordLessonUses(tenant.db, [])).toBe(0);

    expect(await recordLessonEffect(tenant.db, [lesson.id], "win")).toBe(1);
    expect(await getLesson(tenant.db, lesson.id)).toMatchObject({ wins: 1, losses: 0 });

    expect(await recordLessonEffect(tenant.db, [lesson.id], "loss")).toBe(1);
    expect(await getLesson(tenant.db, lesson.id)).toMatchObject({ wins: 1, losses: 1 });
    await expect(
      recordLessonEffect(tenant.db, [lesson.id], "maybe" as unknown as "win"),
    ).rejects.toThrow(RangeError);
  });
});

describe("reflections, settings, and migrations", () => {
  it("records reflections uniquely per (conversation_id, seq) and defaults experience_settings to disabled", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);

    const settings = await readExperienceSettings(tenant.db);
    expect(settings).toEqual({
      enabled: false,
      mode: "shadow",
      curatorModel: null,
      embeddingModel: null,
      minSimilarity: 0.35,
      updatedAt: null,
    });
    await expect(updateExperienceSettings(tenant.db, { minSimilarity: 1.5 })).rejects.toThrow(
      LessonValidationError,
    );
    expect((await updateExperienceSettings(tenant.db, { minSimilarity: 0.5 })).minSimilarity).toBe(
      0.5,
    );

    const updated = await updateExperienceSettings(tenant.db, {
      enabled: true,
      mode: "inject",
      curatorModel: "openai/gpt-5",
      embeddingModel: "openai/text-embedding-3-small",
    });
    expect(updated).toMatchObject({
      enabled: true,
      mode: "inject",
      curatorModel: "openai/gpt-5",
      embeddingModel: "openai/text-embedding-3-small",
    });
    expect(updated.updatedAt).toBeInstanceOf(Date);

    // no_entry reflection is unique per (conversation_id, seq).
    const first = await recordReflection(tenant.db, {
      conversationId: conv,
      seq: 1,
      outcome: "no_entry",
    });
    expect(first.recorded).toBe(true);
    expect(first.reflection.lessonId).toBeNull();

    const duplicate = await recordReflection(tenant.db, {
      conversationId: conv,
      seq: 1,
      outcome: "no_entry",
    });
    expect(duplicate.recorded).toBe(false);
    expect(duplicate.reflection.id).toBe(first.reflection.id);

    // entry reflection references its lesson.
    const { lesson } = await upsertLesson(tenant.db, sampleInput(conv));
    const entry = await recordReflection(tenant.db, {
      conversationId: conv,
      seq: 2,
      outcome: "entry",
      lessonId: lesson.id,
    });
    expect(entry.recorded).toBe(true);
    expect(entry.reflection.lessonId).toBe(lesson.id);

    await expect(
      recordReflection(tenant.db, {
        conversationId: conv,
        seq: 3,
        outcome: "no_entry",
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
      ]);
      expect((await readExperienceSettings(db)).enabled).toBe(false);
    } finally {
      await db.close();
      await before.drop();
    }
  });
});

describe("the effect view", () => {
  it("measures admission, confounding, injection, stale lessons and undecided contradictions", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);

    // Admission: one proposal, one no_entry.
    await recordReflection(tenant.db, { conversationId: conv, seq: 1, outcome: "no_entry" });
    const first = await upsertLesson(
      tenant.db,
      sampleInput(conv, { status: "live", verdict: "confounded" }),
    );
    await recordReflection(tenant.db, {
      conversationId: conv,
      seq: 3,
      outcome: "entry",
      lessonId: first.lesson.id,
    });

    // Injection: a retried turn overwrites its row; shadow mode never counts as injected.
    await recordTurnExperience(tenant.db, {
      conversationId: conv,
      seq: 10,
      mode: "inject",
      lessons: 1,
      characters: 100,
    });
    await recordTurnExperience(tenant.db, {
      conversationId: conv,
      seq: 10,
      mode: "inject",
      lessons: 1,
      characters: 300,
    });
    await recordTurnExperience(tenant.db, {
      conversationId: conv,
      seq: 12,
      mode: "shadow",
      lessons: 1,
      characters: 999,
    });

    // A live lesson nobody applied for over 30 days is stale; one applied now is not.
    await tenant.db.query(
      "update lessons set created_at = now() - interval '31 days' where id = $1",
      [first.lesson.id],
    );
    const fresh = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        cue: "when a customer asks for a refund",
        status: "live",
        verdict: "helped",
      }),
    );
    await tenant.db.query("update lessons set last_used_at = now() where id = $1", [
      fresh.lesson.id,
    ]);

    // A contradiction replaced a lesson with a proposal nobody has decided yet.
    const replaced = await upsertLesson(
      tenant.db,
      sampleInput(conv, {
        cue: "when the account is missing",
        status: "live",
        verdict: "confounded",
      }),
    );
    const replacement = await supersedeLesson(
      tenant.db,
      replaced.lesson.id,
      sampleInput(conv, {
        cue: "when the account is missing",
        lesson: "Search by email before creating an account; the account lookup is the system's.",
        status: "proposed",
        verdict: "confounded",
        evidence: { conversationId: conv, seq: 5, kind: "contrast" },
      }),
    );

    const effect = await readExperienceEffect(tenant.db);
    expect(effect.admission).toEqual({ total: 2, entries: 1, noEntries: 1, rate: 0.5 });
    expect(effect.confounding).toEqual({ lessons: 3, confounded: 2, share: 2 / 3 });
    expect(effect.injection).toMatchObject({
      turns: 1,
      injectedTurns: 1,
      characters: 300,
      averagePerTurn: 300,
    });
    expect(effect.stale.map((lesson) => lesson.id)).toEqual([first.lesson.id]);
    expect(effect.staleDays).toBe(30);
    expect(effect.contradictions).toHaveLength(1);
    expect(effect.contradictions[0]?.superseded.id).toBe(replaced.lesson.id);
    expect(effect.contradictions[0]?.replacement.id).toBe(replacement.lesson.id);
  });

  it("refuses a malformed measurement and an unknown mode", async () => {
    await using tenant = await createTestTenant();
    const conv = await conversation(tenant);
    await expect(
      recordTurnExperience(tenant.db, {
        conversationId: "not-a-uuid",
        seq: 1,
        mode: "inject",
        lessons: 0,
        characters: 0,
      }),
    ).rejects.toThrow(LessonValidationError);
    await expect(
      recordTurnExperience(tenant.db, {
        conversationId: conv,
        seq: 1,
        mode: "always" as "inject",
        lessons: 0,
        characters: 0,
      }),
    ).rejects.toThrow(LessonValidationError);
    await expect(
      recordTurnExperience(tenant.db, {
        conversationId: conv,
        seq: 1,
        mode: "inject",
        lessons: 0,
        characters: -1,
      }),
    ).rejects.toThrow(RangeError);
  });
});
