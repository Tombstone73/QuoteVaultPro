export type InboundEmailImportStatus = 'waiting' | 'importing' | 'retrying' | 'complete' | 'needs_attention' | 'failed' | 'skipped';
export const inboundEmailImportLabels: Record<InboundEmailImportStatus, string> = {
  waiting: 'Waiting to import', importing: 'Importing email evidence', retrying: 'Import retry scheduled',
  complete: 'Email evidence imported', needs_attention: 'Import needs attention', failed: 'Import failed', skipped: 'Excluded by intake policy',
};
export const INBOUND_IMPORT_LEASE_MS = 5 * 60_000;
export const INBOUND_IMPORT_MAX_ATTEMPTS = 3;
export type InboundEmailImportView = {
  workKind: 'message' | 'discovery';
  id: string; mailboxId: string; inboundRecordId: string | null; status: InboundEmailImportStatus;
  linkedRequest?: InboundImportLinkedRequest | null;
  attempts: number; nextAttemptAt: string; errorCode: string | null; message: string | null; canRetry: boolean;
};

export type InboundImportLinkedRequest = {
  id: string;
  subject: string | null;
  sender: string | null;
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
