/**
 * Shared start for the AI setup scripts: config, gateway (with every module's tasks registered) and the operator
 * acting on it. The actor is the first platform admin (production: created with `cli.ts platform-admin`), else the
 * demo tenant's admin; the tenant is TUTOR_TENANT (default demo-univ), the one Vidya teaches in.
 */
import { loadConfig } from '@platform/core'
import { configureLogging } from '@platform/observability'
import { createDatabase } from '@platform/tenancy-db'
import { createSystemDatabase } from '@platform/tenancy-db/system'
import { ADAPTERS, createGateway, keyManagerFromConfig, type Actor } from '@platform/ai-gateway'
import { buildPlatform } from '@platform/module-runtime'
import { MODULES } from '../apps/api/src/modules.generated.ts'

export async function openAiAdmin(o: { embeddingDimensions?: number } = {}) {
  configureLogging({ level: 'warn' })
  const c = loadConfig()
  const db = createDatabase(c.appDatabaseUrl)
  const system = createSystemDatabase(c.systemDatabaseUrl)
  const slug = process.env.TUTOR_TENANT?.trim() || 'demo-univ'
  const tenant = (await system.query<{ id: string }>('select id from platform.tenants where slug = $1', [slug])).rows[0] ?? null
  const admin = (await system.query<{ id: string }>(
    `select id from (
       (select u.id, 0 as rank, u.created_at from platform.users u where u.is_platform_admin)
       union all
       (select u.id, 1, u.created_at from platform.memberships m join platform.users u on u.id = m.user_id
          where m.tenant_id = $1 and 'tenant_admin' = any(m.roles))
     ) a order by rank, created_at limit 1`, [tenant?.id ?? null])).rows[0] ?? null
  const actor: Actor | null = admin && tenant ? { userId: admin.id, tenantId: tenant.id, isPlatformAdmin: true, roles: ['tenant_admin'] } : null
  let gw: ReturnType<typeof createGateway>
  const platform = buildPlatform(MODULES, { db, gateway: () => gw, embeddingDimensions: o.embeddingDimensions ?? Number(process.env.EMBEDDING_DIMENSIONS ?? 1024), documents: {} as never, retrieval: {} as never })
  // the same key manager as the API (cloud KMS in production), or stored keys could not be read back by the API
  const keyManager = await keyManagerFromConfig(c.kms, { env: c.env, masterKey: c.masterKey })
  gw = createGateway({ system, keyManager, environment: c.env, adapters: ADAPTERS, tasks: platform.tasks })
  return { config: c, system, gw, platform, tenant: tenant ? { id: tenant.id, slug } : null, slug, actor }
}
