// supabase/functions/reprocess-evaluations/index.ts
//
// Server-side "جرد" (sweep) that rescues submissions whose AI evaluation failed.
// It scans for ungraded drafts (ai_response IS NULL) that still hold real text,
// re-runs the SAME grading + error-location the client does, and writes the result
// back — so a student never stays stuck with a saved-but-ungraded submission.
//
// It is designed NOT to conflict with the student's own "re-evaluate" button:
//   1. Age gate — only drafts older than REPROCESS_MIN_AGE_MINUTES are touched, so a
//      student actively retrying right now is never disturbed.
//   2. Conditional write — the UPDATE only applies while ai_response IS STILL NULL, so
//      if the student (or anyone) grades it first, their result is never overwritten.
//
// Auth: gated by the `x-reprocess-secret` header (REPROCESS_SECRET). Deployed with
// verify_jwt = false so pg_cron / pg_net can call it with just that header.
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { evaluateSubmission, type Rubric, type WritingSection, type WritingValues } from "./evaluation-core.ts";

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const openRouterKey = Deno.env.get("OPENROUTER_API_KEY")!;

// How many drafts to grade per invocation. Each draft is up to 2 model calls, so keep
// this small to stay well under Supabase's ~150s function kill.
const BATCH = parseInt(Deno.env.get("REPROCESS_BATCH") || "5", 10);
// Only rescue drafts at least this old (minutes). Leaves fresh failures to the student.
const MIN_AGE_MINUTES = parseInt(Deno.env.get("REPROCESS_MIN_AGE_MINUTES") || "360", 10);
// Hard ceiling for the whole run, below Supabase's kill, so we always return a summary.
const TOTAL_BUDGET_MS = 110000;
// Stop starting a new draft if less than this remains (a draft needs headroom for 2 calls).
const PER_DRAFT_HEADROOM_MS = 20000;

const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-reprocess-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });

type SubmissionRow = {
  id: number;
  student_id: string;
  topic_title: string;
  submission_data: Record<string, unknown> | null;
};

const toWritingValues = (raw: Record<string, unknown> | null): WritingValues | null => {
  if (!raw || typeof raw !== "object") return null;
  const out: WritingValues = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length ? out : null;
};

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders, status: 200 });
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: corsHeaders });

  // --- Auth gate: require the shared secret stored in public.app_config. ---
  // The secret lives in the DB (RLS-locked; only service_role / postgres can read it)
  // so pg_cron can read it to call us, without any value living in the function env.
  const provided = req.headers.get("x-reprocess-secret") || "";
  const { data: cfg } = await supabaseAdmin
    .from("app_config")
    .select("value")
    .eq("key", "reprocess_secret")
    .maybeSingle();
  const expected = cfg?.value || "";
  if (!expected || provided !== expected) {
    return json({ success: false, error: "unauthorized" }, 401);
  }

  const started = Date.now();
  const deadline = started + TOTAL_BUDGET_MS;

  // Optional overrides from the request body (e.g. a manual backfill with a smaller age).
  let bodyBatch = BATCH;
  let bodyMinAge = MIN_AGE_MINUTES;
  try {
    const body = await req.json();
    if (body && typeof body === "object") {
      if (Number.isFinite(body.batch)) bodyBatch = Math.max(1, Math.min(20, Math.floor(body.batch)));
      if (Number.isFinite(body.minAgeMinutes)) bodyMinAge = Math.max(0, Math.floor(body.minAgeMinutes));
    }
  } catch {
    // no body — use env defaults
  }

  const cutoffIso = new Date(Date.now() - bodyMinAge * 60_000).toISOString();

  const { data: rows, error: queryError } = await supabaseAdmin
    .from("submissions")
    .select("id, student_id, topic_title, submission_data")
    .is("ai_response", null)
    .lt("created_at", cutoffIso)
    .order("created_at", { ascending: true })
    .limit(bodyBatch);

  if (queryError) {
    console.error("[reprocess] query failed:", queryError.message);
    return json({ success: false, error: "query failed", detail: queryError.message }, 500);
  }

  const summary = {
    scanned: rows?.length ?? 0,
    graded: 0,
    skipped_no_config: 0,
    skipped_no_text: 0,
    skipped_raced: 0,
    failed: 0,
    details: [] as Array<{ id: number; result: string; score?: number }>,
  };

  // Cache per-topic config (rubric + lesson context) read from public.eval_topic_config.
  const configCache = new Map<string, any | null>();
  const getConfig = async (topicTitle: string) => {
    if (configCache.has(topicTitle)) return configCache.get(topicTitle);
    const { data } = await supabaseAdmin
      .from("eval_topic_config")
      .select("config")
      .eq("topic_title", topicTitle)
      .maybeSingle();
    const cfg = data?.config ?? null;
    configCache.set(topicTitle, cfg);
    return cfg;
  };

  // Cache student name/grade so we don't re-query the same student repeatedly.
  const profileCache = new Map<string, { full_name?: string; grade?: string }>();
  const getProfile = async (studentId: string) => {
    if (profileCache.has(studentId)) return profileCache.get(studentId)!;
    const { data } = await supabaseAdmin
      .from("profiles")
      .select("full_name, grade")
      .eq("id", studentId)
      .maybeSingle();
    const p = { full_name: data?.full_name ?? undefined, grade: data?.grade ?? undefined };
    profileCache.set(studentId, p);
    return p;
  };

  for (const row of (rows ?? []) as SubmissionRow[]) {
    if (Date.now() > deadline - PER_DRAFT_HEADROOM_MS) break;

    const config = await getConfig(row.topic_title);
    if (!config) {
      summary.skipped_no_config += 1;
      summary.details.push({ id: row.id, result: "no_config" });
      continue;
    }

    const writingValues = toWritingValues(row.submission_data);
    if (!writingValues) {
      summary.skipped_no_text += 1;
      summary.details.push({ id: row.id, result: "no_text" });
      continue;
    }

    const profile = await getProfile(row.student_id);

    const outcome = await evaluateSubmission(
      openRouterKey,
      writingValues,
      config.rubric as Rubric,
      {
        topicTitle: config.topicTitle,
        evaluationTask: config.evaluationTask,
        evaluationMode: config.evaluationMode,
        writingSections: (config.writingSections ?? null) as WritingSection[] | null,
        studentName: profile.full_name,
        studentGrade: profile.grade,
        lessonContext: config.lessonContext,
      },
      deadline
    );

    if (!outcome.ok) {
      summary.failed += 1;
      summary.details.push({ id: row.id, result: `failed:${outcome.error}` });
      continue;
    }

    // Conditional write: only fill it while it is STILL ungraded, so a student's own
    // re-evaluation (or any other writer) is never overwritten.
    const { data: updated, error: updateError } = await supabaseAdmin
      .from("submissions")
      .update({
        ai_response: outcome.aiResponse,
        ai_grade: outcome.aiResponse.score,
        ai_errors: outcome.aiErrors,
      })
      .eq("id", row.id)
      .is("ai_response", null)
      .select("id");

    if (updateError) {
      summary.failed += 1;
      summary.details.push({ id: row.id, result: `update_error:${updateError.message}` });
      continue;
    }
    if (!updated || updated.length === 0) {
      // Someone graded it between our read and write — leave their result alone.
      summary.skipped_raced += 1;
      summary.details.push({ id: row.id, result: "raced" });
      continue;
    }

    summary.graded += 1;
    summary.details.push({ id: row.id, result: "graded", score: outcome.aiResponse.score });
  }

  console.log(
    `[reprocess] done in ${Date.now() - started}ms:`,
    JSON.stringify({ ...summary, details: undefined })
  );
  return json({ success: true, ...summary, took_ms: Date.now() - started });
});
