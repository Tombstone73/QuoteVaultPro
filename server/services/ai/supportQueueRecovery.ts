import {and,asc,eq,gte} from 'drizzle-orm';
import {feedbackAiReviews,feedbackAiTriageBriefs} from '@shared/schema';
import {db} from '../../db';
import {getAiBugReviewStaleMinutes,getAiTriageBriefStaleMinutes} from './aiBugReviewConfig';
import {aiReviewService} from './aiReviewService';
import {aiTriageBriefService} from './aiTriageBriefService';

/** Recover a missed post-commit wakeup. Never retry a processing/ambiguous
 * provider call, or revive a job past the native stale-recovery window. */
export async function recoverPendingSupportJobs() {
  const since=(minutes:number)=>new Date(Date.now()-minutes*60000);
  const [reviews,briefs]=await Promise.all([
    db.select({orgId:feedbackAiReviews.orgId,reviewId:feedbackAiReviews.id}).from(feedbackAiReviews)
      .where(and(eq(feedbackAiReviews.status,'pending'),eq(feedbackAiReviews.isCurrent,true),eq(feedbackAiReviews.reviewKind,'bug_review'),gte(feedbackAiReviews.createdAt,since(getAiBugReviewStaleMinutes())))).orderBy(asc(feedbackAiReviews.createdAt)).limit(10),
    db.select({orgId:feedbackAiTriageBriefs.orgId,briefId:feedbackAiTriageBriefs.id}).from(feedbackAiTriageBriefs)
      .where(and(eq(feedbackAiTriageBriefs.status,'pending'),gte(feedbackAiTriageBriefs.createdAt,since(getAiTriageBriefStaleMinutes())))).orderBy(asc(feedbackAiTriageBriefs.createdAt)).limit(10),
  ]);
  // The service conditionally claims the row before calling its configured provider.
  for(const job of reviews)await aiReviewService.processReview(job);
  for(const job of briefs)await aiTriageBriefService.processBrief(job);
  return { processed: reviews.length + briefs.length, nextDueAt: reviews.length === 10 || briefs.length === 10 ? new Date(Date.now() + 60_000) : null };
}
