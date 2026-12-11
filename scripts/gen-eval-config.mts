/**
 * Generates a server-side snapshot of the per-topic evaluation config
 * (rubric + lesson context) used by the `reprocess-evaluations` Supabase
 * Edge Function to re-grade submissions whose AI evaluation failed.
 *
 * The Edge Function runs in Deno and cannot import the frontend TS data, so we
 * freeze the exact data it needs into a committed TS module. Re-run this script
 * and redeploy the function whenever topics/rubrics change:
 *
 *   npx tsx scripts/gen-eval-config.mts
 *
 * The snapshot is keyed by `topic_title` (what `submissions.topic_title` stores)
 * and mirrors how `Evaluate.tsx` builds the lesson context + evaluation context.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { topics } from "../src/data/topics";
import { rubrics } from "../src/data/rubrics";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Mirror of the lesson context string built in Evaluate.tsx (handleEvaluate).
const buildLessonContext = (topic: (typeof topics)[number]): string =>
  `
عنوان الدرس: ${topic.title}
${topic.lesson.goals?.length ? `أهداف الدرس:\n${topic.lesson.goals.map((goal) => `- ${goal}`).join("\n")}` : ""}
خطوات الدرس:
${topic.lesson.steps.map((step) => `- ${step.title}: ${step.description}`).join("\n")}
نموذج الكتابة:
${topic.writingModel.content}
أسئلة المراجعة:
${topic.reviewQuestions.map((question) => `- ${question.question} | الإجابة: ${question.answer}`).join("\n")}
  `.trim();

type TopicConfig = {
  topicId: string;
  topicTitle: string;
  evaluationTask: string;
  evaluationMode?: string;
  writingSections: unknown;
  lessonContext: string;
  rubric: unknown;
};

const config: Record<string, TopicConfig> = {};
const missing: string[] = [];

for (const rubric of rubrics) {
  const topic = topics.find((t) => t.title === rubric.topicTitle);
  if (!topic) {
    missing.push(rubric.topicTitle);
    continue;
  }
  config[rubric.topicTitle] = {
    topicId: rubric.topicId,
    topicTitle: rubric.topicTitle,
    evaluationTask: topic.evaluationTask.description,
    evaluationMode: topic.evaluationTask.mode,
    writingSections: topic.writingSections ?? null,
    lessonContext: buildLessonContext(topic),
    rubric,
  };
}

// The config lives in the Supabase table `public.eval_topic_config` (so rubrics can be
// updated with SQL, without redeploying the function). Emit one compact JSON file per
// topic under the scratchpad dir so each can be upserted with a small `execute_sql` call.
const outDir = resolve(process.env.EVAL_CONFIG_OUT_DIR || resolve(__dirname, "../.eval-config-out"));
mkdirSync(outDir, { recursive: true });

const index: Array<{ topicTitle: string; topicId: string; file: string }> = [];
for (const [topicTitle, cfg] of Object.entries(config)) {
  const file = resolve(outDir, `${cfg.topicId}.json`);
  writeFileSync(file, JSON.stringify({ topic_title: topicTitle, config: cfg }), "utf8");
  index.push({ topicTitle, topicId: cfg.topicId, file });
}
writeFileSync(resolve(outDir, "_index.json"), JSON.stringify(index, null, 2), "utf8");

console.log(`Wrote ${index.length} per-topic config files -> ${outDir}`);
for (const e of index) console.log(`  ${e.topicTitle}  ->  ${e.topicId}.json`);
if (missing.length) {
  console.warn(`WARNING: no matching topic for rubric titles: ${missing.join(", ")}`);
}
