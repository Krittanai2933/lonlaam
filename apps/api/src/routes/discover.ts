import type { ListProjectsResponse, ProjectSummary, TopProjectsResponse } from '@nampu/types'
import { type SQL, and, asc, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { type AppEnv, mediaBase } from '../context'
import { creators, invoices, projects } from '../db/schema'
import { clampLimit, encodeOffsetCursor, MAX_OFFSET, parseDiscoverQuery, TOP_LIMIT, WEEK_MS } from '../lib/discover'
import { likePattern } from '../lib/supporters'
import { msatToSats } from '../lib/util'
import type { ProjectRow } from '../db/schema'
import { type ProjectCreator, toPublicProject } from '../serialize'

// Per-project correlated sum; served by the (project_id, status, paid_at) index.
const weekMsatSince = (now: number) =>
  sql<number>`coalesce((
    select sum(${invoices.amountMsat}) from ${invoices}
    where ${invoices.projectId} = ${projects.id} and ${invoices.status} = 'paid' and ${invoices.paidAt} > ${now - WEEK_MS}
  ), 0)`.mapWith(Number)

const summaryColumns = (now: number) => ({
  project: projects,
  weekMsat: weekMsatSince(now),
  creator: { handle: creators.handle, displayName: creators.displayName, npub: creators.npub },
})

type SummaryRow = { project: ProjectRow; weekMsat: number; creator: ProjectCreator }

function toSummary(r: SummaryRow, media: string): ProjectSummary {
  const { body: _body, translation: t, rewards: _rewards, ...rest } = toPublicProject(r.project, r.creator, media, undefined)
  return { ...rest, translation: t && { lang: t.lang, title: t.title, summary: t.summary }, weekSats: msatToSats(r.weekMsat) }
}

/** Public project listing for Discover. Mounted before the owner routes, so no auth. */
export const discoverRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const query = parseDiscoverQuery(c.req.query())
    const now = Date.now()
    const weekMsat = weekMsatSince(now)

    const conds: (SQL | undefined)[] = [eq(projects.status, 'active'), or(isNull(projects.endsAt), gt(projects.endsAt, now))]
    if (query.category) conds.push(eq(projects.category, query.category))
    if (query.q) {
      const pattern = likePattern(query.q)
      conds.push(sql`(${projects.title} LIKE ${pattern} ESCAPE '\\' OR ${projects.summary} LIKE ${pattern} ESCAPE '\\')`)
    }

    const order: SQL[] = {
      trending: [desc(weekMsat), desc(projects.raisedMsat)],
      new: [desc(projects.publishedAt)],
      ending: [sql`${projects.endsAt} is null`, asc(projects.endsAt)],
      funded: [sql`${projects.goalSats} is null`, desc(sql`cast(${projects.raisedMsat} as real) / (${projects.goalSats} * 1000)`)],
    }[query.sort]

    const rows = await c.var.db
      .select(summaryColumns(now))
      .from(projects)
      .innerJoin(creators, eq(creators.id, projects.creatorId))
      .where(and(...conds))
      .orderBy(...order, asc(projects.id))
      .limit(query.limit + 1)
      .offset(query.offset)

    const media = mediaBase(c.env, c.req.url)
    c.header('cache-control', 'public, max-age=30')
    return c.json({
      projects: rows.slice(0, query.limit).map((r) => toSummary(r, media)),
      nextCursor: rows.length > query.limit && query.offset + query.limit <= MAX_OFFSET ? encodeOffsetCursor(query.offset + query.limit) : null,
    } satisfies ListProjectsResponse)
  })
  // All-time ranking for /reward: closed and ended projects count too.
  .get('/top', async (c) => {
    const limit = clampLimit(c.req.query('limit'), TOP_LIMIT)
    const rows = await c.var.db
      .select(summaryColumns(Date.now()))
      .from(projects)
      .innerJoin(creators, eq(creators.id, projects.creatorId))
      .where(and(inArray(projects.status, ['active', 'closed']), gt(projects.raisedMsat, 0)))
      .orderBy(desc(projects.raisedMsat), asc(projects.id))
      .limit(limit)
    const media = mediaBase(c.env, c.req.url)
    c.header('cache-control', 'public, max-age=60')
    return c.json({ projects: rows.map((r) => toSummary(r, media)) } satisfies TopProjectsResponse)
  })
