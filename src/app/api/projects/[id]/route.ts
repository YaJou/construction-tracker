import { NextResponse } from "next/server";
import { supabase } from "@/lib/supabaseClient";
import { actorName, requireAuth, requireWriteAuth } from "@/lib/auth/requireAuth";
import { assertProjectAccess } from "@/lib/auth/projectAccess";
import {
  forceLocalDbMode,
  isDbUnavailableMessage,
  resolveDbMode,
} from "@/lib/dbMode";
import { getProjectLocal } from "@/lib/localProjects";
import { ensureStoreReady, flushStore, store, withStoreBatch } from "@/lib/store";

export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth();
  if (!auth.ok) return auth.response;
  try {
    const id = Number((await params).id);
    if (!id) return NextResponse.json({ error: "Неверный ID" }, { status: 400 });

    const mode = await resolveDbMode();
    if (mode === "local") {
      const local = await getProjectLocal(id);
      if (!local) return NextResponse.json({ error: "Проект не найден" }, { status: 404 });
      return NextResponse.json(
        { ...local, storage: "local" },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    const access = await assertProjectAccess(auth.ctx, id);
    if (!access.ok) return access.response;

    const { data: project, error: projectError } = await supabase
      .from("projects")
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (projectError) {
      console.error(projectError);
      if (isDbUnavailableMessage(projectError.message)) {
        forceLocalDbMode();
        const local = await getProjectLocal(id);
        if (!local) return NextResponse.json({ error: "Проект не найден" }, { status: 404 });
        return NextResponse.json(
          { ...local, storage: "local" },
          { headers: { "Cache-Control": "no-store" } }
        );
      }
      return NextResponse.json({ error: "Ошибка загрузки проекта" }, { status: 500 });
    }
    if (!project) {
      const local = await getProjectLocal(id);
      if (local) {
        return NextResponse.json(
          { ...local, storage: "local" },
          { headers: { "Cache-Control": "no-store" } }
        );
      }
      return NextResponse.json({ error: "Проект не найден" }, { status: 404 });
    }

    const [stagesRes, expensesRes, activityRes] = await Promise.all([
      supabase
        .from("stages")
        .select("*")
        .eq("project_id", id)
        .order("order_index", { ascending: true }),
      supabase.from("expenses").select("*").eq("project_id", id),
      supabase
        .from("activity_log")
        .select("*")
        .eq("project_id", id)
        .order("created_at", { ascending: false }),
    ]);

    const stageRows = stagesRes.data ?? [];
    const stageIds = stageRows.map((s) => s.id);
    let substages: { id: number; stage_id: number; name: string; completed: boolean; order_index: number }[] = [];
    if (stageIds.length > 0) {
      const substagesRes = await supabase
        .from("stage_substeps")
        .select("*")
        .in("stage_id", stageIds);
      if (!substagesRes.error) substages = substagesRes.data ?? [];
    }

    const stages = stageRows.map((s) => ({
      ...s,
      substeps: substages
        .filter((sub) => sub.stage_id === s.id)
        .sort((a, b) => a.order_index - b.order_index),
    }));
    const totalStages = stages.length;
    const completedStages = stages.filter((s) => s.status === "completed").length;
    const progress =
      totalStages > 0 ? Math.round((completedStages / totalStages) * 100) : 0;

    const expenses = expensesRes.data ?? [];
    const totalSpent = expenses.reduce((sum, e) => sum + Number(e.amount), 0);
    const budget = Number(project.budget) || 0;

    const sortedActivity = activityRes.data ?? [];
    const lastActivity = sortedActivity[0] ?? null;
    const timeline_entries = sortedActivity.slice(0, 50).map((e) => ({
      created_at: e.created_at,
      details: e.details,
    }));

    return NextResponse.json(
      {
        ...project,
        progress_percent: progress,
        total_spent: totalSpent,
        budget_remaining: budget - totalSpent,
        stages,
        last_activity: lastActivity
          ? { created_at: lastActivity.created_at, details: lastActivity.details }
          : null,
        timeline_entries,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (e) {
    console.error(e);
    return NextResponse.json({ error: "Ошибка загрузки проекта" }, { status: 500 });
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireWriteAuth();
  if (!auth.ok) return auth.response;
  try {
    const id = Number((await params).id);
    if (!id) return NextResponse.json({ error: "Неверный ID" }, { status: 400 });

    const body = await request.json();

    const mode = await resolveDbMode();
    if (mode !== "local") {
      const access = await assertProjectAccess(auth.ctx, id);
      if (!access.ok) return access.response;
    }

    // Soft-delete / restore from trash
    if (body.deleted === true || body.deleted === false) {
      const deletedAt = body.deleted ? new Date().toISOString() : null;
      if (mode === "local") {
        await ensureStoreReady();
        await withStoreBatch(() => {
          store.updateProject(id, {
            deleted_at: deletedAt,
            ...(body.deleted ? { archived: false } : {}),
          });
          store.addActivity({
            project_id: id,
            action_type: body.deleted ? "deleted" : "updated",
            entity_type: "project",
            entity_id: id,
            details: body.deleted
              ? "Объект перемещён в корзину"
              : "Объект восстановлен из корзины",
            user_name: actorName(auth.ctx),
          });
        });
        await flushStore();
        return NextResponse.json({ ok: true, storage: "local", deleted: body.deleted });
      }
      // Supabase path: prefer local store (column may not exist)
      forceLocalDbMode();
      await ensureStoreReady();
      store.updateProject(id, {
        deleted_at: deletedAt,
        ...(body.deleted ? { archived: false } : {}),
      });
      await flushStore();
      return NextResponse.json({ ok: true, storage: "local", deleted: body.deleted });
    }

    const fields = [
      "name",
      "client",
      "address",
      "phone",
      "start_date",
      "planned_end_date",
      "status",
      "budget",
      "manager",
      "foreman",
      "object_type",
      "area_sqm",
      "note",
      "archived",
    ];
    const updates: Record<string, unknown> = {};
    for (const f of fields) {
      if (body[f] !== undefined) updates[f] = body[f];
    }
    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: "Нет данных для обновления" }, { status: 400 });
    }

    updates.updated_at = new Date().toISOString();
    const archiveOnly =
      Object.keys(updates).length === 2 &&
      updates.archived !== undefined &&
      updates.updated_at !== undefined;

    if (mode === "local") {
      await ensureStoreReady();
      await withStoreBatch(() => {
        store.updateProject(id, updates as Parameters<typeof store.updateProject>[1]);
        store.addActivity({
          project_id: id,
          action_type: "updated",
          entity_type: "project",
          entity_id: id,
          details: archiveOnly
            ? updates.archived
              ? "Объект перемещён в архив"
              : "Объект восстановлен из архива"
            : "Обновлена информация по проекту",
          user_name: actorName(auth.ctx),
        });
      });
      await flushStore();
      return NextResponse.json({ ok: true, storage: "local" });
    }

    let { error: updateError } = await supabase
      .from("projects")
      .update(updates)
      .eq("id", id);

    if (updateError && String(updateError.message || "").includes("foreman")) {
      delete updates.foreman;
      ({ error: updateError } = await supabase
        .from("projects")
        .update(updates)
        .eq("id", id));
    }

    if (updateError) {
      console.error(updateError);
      if (isDbUnavailableMessage(updateError.message)) {
        forceLocalDbMode();
        await ensureStoreReady();
        store.updateProject(id, updates as Parameters<typeof store.updateProject>[1]);
        await flushStore();
        return NextResponse.json({ ok: true, storage: "local" });
      }
      return NextResponse.json({ error: "Ошибка обновления" }, { status: 500 });
    }

    await supabase.from("activity_log").insert({
      project_id: id,
      action_type: "updated",
      entity_type: "project",
      entity_id: id,
      details: "Обновлена информация по проекту",
      user_name: actorName(auth.ctx),
    });

    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error(e);
    return NextResponse.json({ error: "Ошибка обновления" }, { status: 500 });
  }
}

/** Permanent delete — removes project and related data from the shared store. */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireWriteAuth();
  if (!auth.ok) return auth.response;
  try {
    const id = Number((await params).id);
    if (!id) return NextResponse.json({ error: "Неверный ID" }, { status: 400 });

    const mode = await resolveDbMode();
    if (mode !== "local") {
      const access = await assertProjectAccess(auth.ctx, id);
      if (!access.ok) return access.response;
    }

    await ensureStoreReady();
    const existing = store.getProject(id);
    if (!existing) {
      return NextResponse.json({ error: "Проект не найден" }, { status: 404 });
    }
    store.removeProject(id);
    await flushStore();
    return NextResponse.json({ ok: true, storage: "local", purged: true });
  } catch (e) {
    console.error(e);
    return NextResponse.json({ error: "Ошибка удаления" }, { status: 500 });
  }
}
