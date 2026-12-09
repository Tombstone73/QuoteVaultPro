import { and, asc, eq } from "drizzle-orm";
import { db } from "../../db";
import { bugReportNotes, bugReports } from "@shared/schema";
import { DrizzleAiReviewsRepository, toAiReviewDto } from "../../storage/aiReviews.repo";
import {
  formatBugReportForChatGPT,
  reportScreenshotAttachments,
  type ShareableBugReport,
} from "../../lib/bugReportSharing";

export function mayReadBugReports(role: string | undefined): boolean {
  return role === "owner" || role === "admin";
}

export async function readSharedBugReport(orgId: string, selector: { id?: string; referenceNumber?: string }) {
  const lookup = selector.id ? eq(bugReports.id, selector.id) : selector.referenceNumber
    ? eq(bugReports.referenceNumber, selector.referenceNumber) : null;
  if (!lookup) return null;
  const [report] = await db.select({
    id: bugReports.id,
    referenceNumber: bugReports.referenceNumber,
    type: bugReports.type,
    title: bugReports.title,
    description: bugReports.description,
    severity: bugReports.severity,
    status: bugReports.status,
    url: bugReports.url,
    userAgent: bugReports.userAgent,
    screenWidth: bugReports.screenWidth,
    screenHeight: bugReports.screenHeight,
    createdAt: bugReports.createdAt,
    createdByEmail: bugReports.createdByEmail,
    metadata: bugReports.metadata,
    screenshotUrl: bugReports.screenshotUrl,
    screenshotUrls: bugReports.screenshotUrls,
    screenshotAttachments: bugReports.screenshotAttachments,
  }).from(bugReports).where(and(eq(bugReports.orgId, orgId), lookup)).limit(1);
  if (!report) return null;
  const notes = await db.select({
    note: bugReportNotes.note,
    createdAt: bugReportNotes.createdAt,
    createdByEmail: bugReportNotes.createdByEmail,
  }).from(bugReportNotes).where(and(eq(bugReportNotes.orgId, orgId), eq(bugReportNotes.bugReportId, report.id))).orderBy(asc(bugReportNotes.createdAt));
  const currentReview = await new DrizzleAiReviewsRepository().getCurrentReviewForBugReport(orgId, report.id);
  const attachments = reportScreenshotAttachments(report as ShareableBugReport);
  const text = formatBugReportForChatGPT(report as ShareableBugReport, notes, attachments, currentReview ? toAiReviewDto(currentReview) : null);
  return { report, notes, currentReview: currentReview ? toAiReviewDto(currentReview) : null, attachments, text, orgId };
}
