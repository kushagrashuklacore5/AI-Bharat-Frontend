/**
 * Which AI categories the product needs, and what a student loses without each. Used by the API at startup and by
 * tooling/setup-ai.ts, so a missing route is reported by the operator's tools, never discovered by a student.
 */
export const AI_FEATURES: Record<string, { feature: string; required: boolean }> = {
  tutoring: { feature: 'Vidya teaching, chat and raised-hand answers', required: true },
  assessment: { feature: 'practice questions and marking', required: true },
  speech_to_text: { feature: 'speaking a question (microphone / raise hand)', required: true },
  text_to_speech: { feature: "Vidya's natural voice (without it the browser's voice is used)", required: false },
  embeddings: { feature: 'search in uploaded notes', required: false },
}

export interface TaskCoverage { taskId: string; category: string; ok: boolean; model: string | null; why: string | null }
export interface CategoryCoverage { category: string; feature: string; required: boolean; ok: boolean; models: string[]; missing: { taskId: string; why: string }[] }

/** Per product category: covered only when every task in it has an eligible model. Categories not in AI_FEATURES are left out. */
export function summarizeCoverage(tasks: TaskCoverage[]): CategoryCoverage[] {
  return Object.entries(AI_FEATURES).map(([category, f]) => {
    const inCat = tasks.filter((t) => t.category === category)
    const missing = inCat.filter((t) => !t.ok).map((t) => ({ taskId: t.taskId, why: t.why ?? 'no eligible model' }))
    return { category, feature: f.feature, required: f.required, ok: inCat.length > 0 && !missing.length, models: [...new Set(inCat.flatMap((t) => (t.model ? [t.model] : [])))], missing }
  }).filter((c) => c.ok || c.missing.length || c.required)
}
