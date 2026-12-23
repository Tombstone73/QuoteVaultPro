export type InboundEmailImportStatus = 'waiting' | 'importing' | 'retrying' | 'complete' | 'needs_attention' | 'failed' | 'skipped';
export const inboundEmailImportLabels: Record<InboundEmailImportStatus, string> = {
  waiting: 'Waiting to import', importing: 'Importing email evidence', retrying: 'Waiting to retry',
  complete: 'Email evidence imported', needs_attention: 'Import needs attention', failed: 'Import failed', skipped: 'Excluded by intake policy',
};
export const INBOUND_IMPORT_LEASE_MS = 5 * 60_000;
export const INBOUND_IMPORT_MAX_ATTEMPTS = 3;
export type ImportHeaders = { sender: string | null; subject: string | null };
export type ImportCounts = Record<'waiting' | 'importing' | 'retrying' | 'needs_attention' | 'failed', number>;
export type ImportQueue = { enabled: boolean; jobs: InboundEmailImportView[]; counts?: ImportCounts };

export function countImports(rows: Pick<InboundEmailImportView, 'status'>[]): ImportCounts {
  const counts = { waiting: 0, importing: 0, retrying: 0, needs_attention: 0, failed: 0 };
  for (const { status } of rows) {
    if (status !== 'complete' && status !== 'skipped') counts[status]++;
  }
  return counts;
}

export type InboundEmailImportView = {
  discoveredAt?: string;
  headers?: ImportHeaders;
  staffPullPending?: boolean;
  mailboxUnavailable?: boolean;
  workKind: 'message' | 'discovery';
  id: string; mailboxId: string; inboundRecordId: string | null; status: InboundEmailImportStatus;
  linkedRequest?: InboundImportLinkedRequest | null;
  attempts: number; nextAttemptAt: string; errorCode: string | null; message: string | null; canRetry: boolean;
};

export type InboundImportLinkedRequest = {
  id: string;
  subject: string | null;
  sender: string | null;
  senderName?: string;
  messageIdentified: boolean;
  disposition: import('./inboundAccountability').InboundQueueBucket;
};
export const inboundImportDispositionLabels: Record<InboundImportLinkedRequest['disposition'], string> = {
  needs_review: 'Needs review', waiting: 'Waiting', ready: 'Ready', converted: 'Completed',
  rejected: 'Rejected', ignored: 'Ignored', deleted: 'Removed from queue',
};

export type InboundMailboxMessage = {
  messageId: string;
  threadId: string | null;
  subject: string | null;
  sender: string | null;
  receivedAt: string | null;
};

export type InboundMailboxLookup = {
  mailboxId: string;
  sender?: string;
  subject?: string;
  since: string;
  through: string;
  pageToken?: string;
};
export type IgnoreSnapshot = Pick<import('./schema').InboundEmailIgnoreRule, 'id' | 'ruleType' | 'ruleValue'>;
export type EmailExclusion = { processingOutcome: string; reason: string; rule?: IgnoreSnapshot };
export type EmailRecovery = { actorUserId: string; messageId: string; fingerprint: string; rule: IgnoreSnapshot | null };
export type SenderConflict = { sender: string; domain: string; trustId: string; ignoreId: string; allowed: boolean };
export type MailboxPolicy = {
  original: EmailExclusion | null;
  current: IgnoreSnapshot | null;
  conflict: SenderConflict | null;
  canManage: boolean;
  fingerprint: string | null;
  restriction: string | null;
};

export type InboundMailboxLookupResult = {
  messages: Array<InboundMailboxMessage & { policy?: MailboxPolicy; job: InboundEmailImportView | null; request: InboundImportLinkedRequest | null }>;
  nextPageToken: string | null;
};
