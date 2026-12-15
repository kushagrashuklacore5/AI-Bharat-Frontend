/**
 * Connects Sarvam text-to-speech through the AI Gateway (idempotent).
 *   set -a; . ./.env; set +a; node tooling/setup-sarvam.ts [--terms-verified]
 * The key is read from SARVAM_API_KEY, stored encrypted by the gateway and never printed.
 *
 * Lesson text can come from a student's documents, so the gateway only routes it to a provider whose terms were
 * checked. Pass --terms-verified ONLY after you have confirmed in Sarvam's terms that API data is not used for training.
 */
import { openAiAdmin } from './ai-admin.ts'

const MODEL = 'bulbul:v4-flash'
const apiKey = process.env.SARVAM_API_KEY?.trim()
if (!apiKey) { console.error('SARVAM_API_KEY is not set in .env'); process.exit(1) }
const verified = process.argv.includes('--terms-verified')

const { system, gw, actor: opAdmin, slug } = await openAiAdmin()
if (!opAdmin) { console.error(`No platform admin or tenant admin for "${slug}"`); process.exit(1) }
const actor = opAdmin

const dataPolicy = { processingLocation: 'IN', selfHosted: false, retentionDays: null, zeroRetention: false, trainsOnData: verified ? false : null, dpaInPlace: false, termsVerified: verified, sourceOfTerms: verified ? 'confirmed by the operator running this script' : undefined }
const existing = (await gw.admin.listConnections(actor, null)).find((x: { adapter: string }) => x.adapter === 'sarvam') as { id: string } | undefined
let connectionId = existing?.id
if (connectionId) { await gw.admin.rotateKey(actor, connectionId, apiKey); await gw.admin.setDataPolicy(actor, connectionId, dataPolicy) }
else connectionId = (await gw.admin.createConnection(actor, { adapter: 'sarvam', name: 'Sarvam speech', apiKey, timeoutMs: 30_000, dataPolicy })).id

const test = await gw.admin.testConnection(actor, connectionId)
if (!test.ok) { console.error(`Sarvam rejected the connection: ${test.error?.kind ?? 'unknown'}`); process.exit(1) }
await gw.admin.approveModel(actor, { adapter: 'sarvam', modelId: MODEL, declared: { operations: ['synthesize'] } })
const found = (await system.query<{ id: string }>('select id from platform.ai_deployments where connection_id = $1 and model_id = $2', [connectionId, MODEL])).rows[0]
// ₹2 per 1,000 characters = 2,000 micro-rupees per character, metered as input tokens
const deploymentId = found?.id ?? (await gw.admin.createDeployment(actor, { connectionId, modelId: MODEL, pricing: { currency: 'INR', inputPerMTok: 2000, outputPerMTok: 0 } as never })).id
await gw.admin.probeDeployment(actor, deploymentId).catch(() => undefined)
try { await gw.admin.setRoute(actor, { target: 'category:text_to_speech', candidates: [{ deploymentId }] }) }
catch (e) {
  if ((e as { code?: string }).code !== 'route_invalid') throw e
  console.error('Sarvam key works, but lesson speech stays OFF: the data policy blocks student content. Opt out of training in your Sarvam account, then re-run with --terms-verified.')
  process.exit(2)
}
console.log(`Sarvam connected. Student-content routing: ${verified ? 'enabled' : 'BLOCKED until you re-run with --terms-verified'}.`)
process.exit(0)
