/**
 * AI setup for this installation, safe to run any number of times (setup, deploys, after restoring a database):
 *   node --env-file-if-exists=../.env tooling/setup-ai.ts            set up what is missing, then report
 *   node --env-file-if-exists=../.env tooling/setup-ai.ts --check    report only, change nothing
 *
 *   tutoring + assessment  Groq: gpt-oss-120b, then gpt-oss-20b, then qwen3.8-27b
 *   speech_to_text         Groq: whisper-large-v3-turbo (the same Groq connection)
 *   text_to_speech         Sarvam bulbul (tooling/setup-sarvam.ts) when SARVAM_API_KEY is set
 *   embeddings             Gemini (tooling/setup-gemini-embeddings.ts) when GEMINI_API_KEY is set
 *
 * Student content only goes to a provider whose terms the operator confirmed, so each provider needs a confirmation:
 *   GROQ_ZERO_DATA_RETENTION=confirmed   Zero Data Retention is on for the Groq organisation (console.groq.com/settings/data-controls)
 *   SARVAM_TERMS_VERIFIED=confirmed      Sarvam does not train on API data for this account
 *   GEMINI_STUDENT_DATA=approved         uploaded student material may be sent to Gemini
 * Routes are per environment (PLATFORM_ENV): a database copied from development has no production routes.
 * Existing connections and keys are left as they are (rotate a key with tooling/rotate-provider-key.ts).
 * Exit code 1 when a required feature still has no model and PLATFORM_ENV=production (or --strict / --check).
 */
import { spawnSync } from 'node:child_process'
import { summarizeCoverage } from '@platform/ai-gateway'
import { openAiAdmin } from './ai-admin.ts'

const CHECK = process.argv.includes('--check')
const GROQ_CHAT = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b']
const GROQ_STT = 'whisper-large-v3-turbo'
const say = (m: string) => console.log(`setup-ai: ${m}`)

const { config, system, gw, tenant, slug, actor } = await openAiAdmin()
const strict = CHECK || process.argv.includes('--strict') || config.env === 'production'
if (!tenant) {
  say(`tenant "${slug}" does not exist yet: create it first (DEPLOYMENT.md, step 3), then run this again`)
  process.exit(strict && CHECK ? 1 : 0)
}
if (!actor) { console.error(`setup-ai: no platform admin or tenant admin for "${slug}" (cli.ts platform-admin --email …)`); process.exit(1) }
const covered = async (category: string) => summarizeCoverage(await gw.coverage(tenant.id)).find((c) => c.category === category)?.ok ?? false

if (!CHECK) {
  await setupGroq()
  await withScript('text_to_speech', 'SARVAM_API_KEY', 'SARVAM_TERMS_VERIFIED', 'confirmed', ['tooling/setup-sarvam.ts', '--terms-verified'], "Sarvam's terms (no training on API data)")
  await withScript('embeddings', 'GEMINI_API_KEY', 'GEMINI_STUDENT_DATA', 'approved', ['tooling/setup-gemini-embeddings.ts'], 'sending uploaded student material to Gemini')
}
process.exit(await report())

async function setupGroq() {
  const apiKey = process.env.GROQ_API_KEY?.trim()
  if (!apiKey) return say('GROQ_API_KEY is not set: Groq skipped')
  let conn = (await gw.admin.listConnections(actor!, null)).find((x: { name: string }) => x.name === 'groq') as { id: string } | undefined
  if (!conn) {
    if (process.env.GROQ_ZERO_DATA_RETENTION !== 'confirmed') return say('Groq not connected: switch on Zero Data Retention for your Groq organisation, then set GROQ_ZERO_DATA_RETENTION=confirmed and run this again')
    const dataPolicy = { processingLocation: 'US', selfHosted: false, retentionDays: 0, zeroRetention: true, trainsOnData: false, dpaInPlace: true, termsVerified: true, sourceOfTerms: `Operator confirmed Zero Data Retention in the Groq console (setup ${new Date().toISOString().slice(0, 10)}); Groq DPA; console.groq.com/docs/your-data` }
    conn = (await gw.admin.createConnection(actor!, { adapter: 'groq', name: 'groq', apiKey, timeoutMs: 60_000, dataPolicy })) as { id: string }
    const test = await gw.admin.testConnection(actor!, conn.id)
    if (!test.ok) { console.error(`setup-ai: Groq rejected the key (${test.error?.kind ?? 'unknown'})`); process.exit(1) }
    say('groq connection created')
  }
  // a model is approved once (an operator's later edits to its declared capabilities are kept)
  const approve = async (modelId: string, declared: Parameters<typeof gw.admin.approveModel>[1]['declared']) => {
    const known = (await system.query<{ approved: boolean }>('select approved from platform.ai_models where adapter = $1 and model_id = $2', ['groq', modelId])).rows[0]
    if (!known?.approved) await gw.admin.approveModel(actor!, { adapter: 'groq', modelId, declared })
  }
  for (const modelId of GROQ_CHAT) await approve(modelId, { operations: ['generate', 'stream'], structuredOutput: modelId.startsWith('openai/') ? 'json_schema' : 'json_mode', reasoningControl: true, contextWindow: 131072 })
  await approve(GROQ_STT, { operations: ['transcribe'] })
  // production routing trusts only probe-verified capabilities: an unprobed deployment serves nothing there
  const deployment = async (modelId: string) => {
    const found = (await system.query<{ id: string; verified: unknown }>('select id, verified from platform.ai_deployments where connection_id = $1 and model_id = $2 and enabled', [conn!.id, modelId])).rows[0]
    const id = found?.id ?? (await gw.admin.createDeployment(actor!, { connectionId: conn!.id, modelId })).id
    if (config.env === 'production' && !found?.verified) { // probes cost provider requests: only where routing needs them
      const r = await gw.admin.probeDeployment(actor!, id).catch((e: Error) => { say(`${modelId}: capability probe failed (${e.message})`); return null })
      if (r) say(`${modelId}: capabilities verified (${r.checks.filter((x) => x.ok).length}/${r.checks.length} checks passed)`)
    }
    return id
  }
  const chat = []
  for (const modelId of GROQ_CHAT) chat.push({ deploymentId: await deployment(modelId) })
  for (const target of ['category:tutoring', 'category:assessment']) await gw.admin.setRoute(actor!, { target, candidates: chat })
  say('tutoring and assessment use Groq (3 models)')
  // never replace a working speech route someone chose on purpose; add one only where there is none
  if (await covered('speech_to_text')) return say('speech to text already has a model, left as it is')
  await gw.admin.setRoute(actor!, { target: 'category:speech_to_text', candidates: [{ deploymentId: await deployment(GROQ_STT) }] })
  say(`speech to text uses Groq ${GROQ_STT}`)
}

/** Providers with their own setup script: run it only when the category has no model, the key is set and the operator confirmed the terms. */
async function withScript(category: string, keyVar: string, confirmVar: string, confirmValue: string, args: string[], what: string) {
  if (await covered(category)) return say(`${category} already has a model, left as it is`)
  if (!process.env[keyVar]?.trim()) return say(`${category}: ${keyVar} is not set, skipped`)
  if (process.env[confirmVar] !== confirmValue) return say(`${category}: not set up. After you have confirmed ${what}, set ${confirmVar}=${confirmValue} and run this again`)
  const r = spawnSync(process.execPath, args, { stdio: 'inherit', env: process.env })
  if (r.status !== 0) say(`${category}: ${args[0]} failed (exit ${r.status})`)
}

/** What a student can and cannot use right now, per feature; the exit code fails a deploy that lacks a required one. */
async function report(): Promise<number> {
  const rows = summarizeCoverage(await gw.coverage(tenant!.id))
  console.log(`\nAI features for "${slug}" (${config.env}):`)
  for (const c of rows) console.log(`  ${c.ok ? 'OK     ' : c.required ? 'MISSING' : 'off    '}  ${c.category.padEnd(15)} ${c.feature}${c.ok ? `  [${c.models.join(', ')}]` : `\n           why: ${c.missing[0]?.why ?? 'no task registered'}`}`)
  const missing = rows.filter((c) => c.required && !c.ok)
  if (!missing.length) return 0
  console.log(`\nsetup-ai: required features without a model: ${missing.map((c) => c.category).join(', ')}`)
  return strict ? 1 : 0
}
