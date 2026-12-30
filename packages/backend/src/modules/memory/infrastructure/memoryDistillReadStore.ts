// RFC-359 W4-B4 —— 记忆蒸馏读存储：一份实现，两个 provider 共用。

import type {
  ClarifyAnswerQueries,
  ReviewFeedbackSourceQueries,
} from '@/modules/collaboration/public/queries'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, asc, eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { MemoryDistillReadStore } from '../application/ports/distillReadStore'

export class DrizzleMemoryDistillReadStore implements MemoryDistillReadStore {
  constructor(
    private readonly db: PersistenceDb,
    private readonly clarifyAnswers: ClarifyAnswerQueries,
    /** RFC-657: collaboration's review and feedback source reads (bootstrap builds them on the root db). */
    private readonly reviewFeedbackSources: ReviewFeedbackSourceQueries,
  ) {}

  async findJob(jobId: string) {
    const { memoryDistillJobs } = tablesOf(this.db)
    const rows = await this.db
      .select()
      .from(memoryDistillJobs)
      .where(eq(memoryDistillJobs.id, jobId))
      .limit(1)
    return rows[0] ?? null
  }

  async listSiblingJobs(debounceKey: string) {
    const { memoryDistillJobs } = tablesOf(this.db)
    return await this.db
      .select()
      .from(memoryDistillJobs)
      .where(eq(memoryDistillJobs.debounceKey, debounceKey))
      .orderBy(asc(memoryDistillJobs.createdAt))
  }

  async listEvents(jobId: string) {
    const { memoryDistillEvents } = tablesOf(this.db)
    return await this.db
      .select({
        id: memoryDistillEvents.id,
        attemptIndex: memoryDistillEvents.attemptIndex,
        sessionId: memoryDistillEvents.sessionId,
        parentSessionId: memoryDistillEvents.parentSessionId,
        ts: memoryDistillEvents.ts,
        kind: memoryDistillEvents.kind,
        payload: memoryDistillEvents.payload,
      })
      .from(memoryDistillEvents)
      .where(eq(memoryDistillEvents.distillJobId, jobId))
      .orderBy(
        asc(memoryDistillEvents.attemptIndex),
        asc(memoryDistillEvents.ts),
        asc(memoryDistillEvents.id),
      )
  }

  async listClarifySources(ids: readonly string[]) {
    return this.clarifyAnswers.listSelfQuestions(ids)
  }

  async listReviewSources(ids: readonly string[]) {
    return this.reviewFeedbackSources.listReviewDocuments(ids)
  }

  async listFeedbackSources(ids: readonly string[]) {
    return this.reviewFeedbackSources.listFeedback(ids)
  }

  async listCandidates(jobId: string) {
    const { memories } = tablesOf(this.db)
    return await this.db
      .select({
        id: memories.id,
        title: memories.title,
        bodyMd: memories.bodyMd,
        scopeType: memories.scopeType,
        scopeId: memories.scopeId,
        distillAction: memories.distillAction,
        status: memories.status,
        referenceMemoryId: memories.referenceMemoryId,
        supersedesId: memories.supersedesId,
        createdAt: memories.createdAt,
      })
      .from(memories)
      .where(and(eq(memories.distillJobId, jobId)))
      .orderBy(asc(memories.createdAt))
  }

  /** 蒸馏作业列表（可选按状态过滤，按创建时间升序）——「蒸馏队列现在有什么」只有这一份投影。 */
  async listJobs(status?: string) {
    const { memoryDistillJobs } = tablesOf(this.db)
    const query = this.db.select().from(memoryDistillJobs)
    return status === undefined
      ? await query.orderBy(asc(memoryDistillJobs.createdAt))
      : await query
          .where(eq(memoryDistillJobs.status, status as 'pending'))
          .orderBy(asc(memoryDistillJobs.createdAt))
  }
}
