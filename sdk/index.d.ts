export type Permission = 'lookup' | 'prepare' | 'submit';
export interface Account { id: string; label: string; scopes: Permission[]; /** When this client's assignment to the account ends, or null. */ expiresAt: string | null; /** Paused by an administrator: new requests for it are refused with account_paused. */ paused: boolean; pausedUntil: string | null }
export interface FieldSchema {
  type: 'string' | 'date' | 'boolean' | 'integer' | 'enum';
  nullable?: boolean; pattern?: string; maxLength?: number; values?: string[];
  min?: number; max?: number; description?: string;
}
export type Schema = Record<string, FieldSchema>;
export interface LookupType { type: string; description?: string; input: Schema; output: Schema }
export interface SubmissionType { type: string; description?: string; payload: Schema; receipt: Schema }
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'needs_reauth' | 'cancelled';
export interface Job {
  id: string; accountId: string; type: string | null; status: JobStatus; error: string | null;
  createdAt: string; finishedAt: string | null;
  result: Record<string, unknown> | null; resultExpired: boolean;
  /** Personal fields blanked to null because the client lacks the personal_data permission; absent when none. */
  withheld?: string[];
}
export type SubmissionStatus = 'draft' | 'pending_approval' | 'approved' | 'submitting' | 'submitted' | 'rejected'
  | 'not_submitted' | 'uncertain' | 'declined' | 'cancelled';
export interface Submission {
  id: string; accountId: string; type: string; status: SubmissionStatus; payloadHash: string; attempts: number;
  error: string | null; createdAt: string; updatedAt: string; receipt: Record<string, unknown> | null;
  /** The payload and receipt were removed under the retention policy or an erasure request. */
  contentPurged: boolean;
  /** While waiting for approval: approvals needed (2 under two-person approval) and given so far. Null otherwise. */
  approvals: { required: 1 | 2; given: number } | null;
}
export interface WebhookEvent<T = Record<string, unknown>> {
  id: string; event: 'submission.updated' | 'lookup.finished' | 'batch.finished' | 'webhook.test'; createdAt: string; data: T;
}

export type BatchStatus = 'running' | 'finished' | 'cancelled' | 'stopped';
export type BatchItemStatus = 'pending' | 'skipped' | JobStatus;
export interface Batch {
  id: string; accountId: string; type: string; status: BatchStatus;
  /** Why no more items were queued: quota_exceeded, forbidden, account_not_active, needs_reauth, no_session or unknown_lookup. */
  stopReason: string | null; total: number; counts: Record<BatchItemStatus, number>;
  createdAt: string; finishedAt: string | null;
}
export interface BatchItem {
  index: number; status: BatchItemStatus; error: string | null; jobId: string | null; finishedAt: string | null;
  input: Record<string, unknown> | null; result: Record<string, unknown> | null; resultExpired: boolean;
  withheld?: string[];
}

export interface KindUsage { used: number; remaining: number | null }
export interface Usage { period: string; timezone: string; resetsAt: string; lookup: KindUsage; submission: KindUsage; accounts: Array<{ accountId: string; lookup: KindUsage; submission: KindUsage }> }

export declare class GetApadError extends Error {
  status: number; code: string; fields?: string[]; currentStatus?: string;
  /** With invalid_input on a batch, and invalid_plate from lookupPlates: the first item that failed. */
  index?: number; requestId?: string; retryAfter?: number;
  /** Set with quota_exceeded. */
  quota?: { kind: 'lookup' | 'submission'; scope: 'grant' | 'app' | 'account' | 'tenant'; limit: number; resetsAt: string };
  /** Set with account_paused: when the pause ends by itself, or null. */
  until?: string | null;
}
export declare const JOB_FINAL: readonly JobStatus[];
export declare const SUBMISSION_FINAL: readonly SubmissionStatus[];
export declare const BATCH_FINAL: readonly BatchStatus[];

export declare class GetApadClient {
  constructor(options: { baseUrl: string; apiKey: string; fetch?: typeof fetch; maxRetries?: number; timeoutMs?: number });
  listAccounts(): Promise<Account[]>;
  getUsage(): Promise<Usage>;
  /** This client's own request log (no bodies or keys), newest first. */
  listRequests(opts?: { limit?: number; before?: string; outcome?: 'all' | 'errors' | 'ok'; error?: string }): Promise<{ requests: RequestLogEntry[]; next: string | null }>;
  listWebhookDeliveries(opts?: { status?: WebhookDeliveryStatus; limit?: number; before?: string }): Promise<{ deliveries: WebhookDelivery[]; next: string | null }>;
  replayWebhookDelivery(id: string): Promise<{ deliveryId: string }>;
  replayFailedWebhooks(opts: { since: string | Date }): Promise<{ queued: number; more: boolean }>;
  listLookups(): Promise<LookupType[]>;
  lookup(accountId: string, type: string, input: Record<string, unknown>): Promise<{ jobId: string; status: 'queued' }>;
  getJob(jobId: string): Promise<Job>;
  waitForJob(jobId: string, opts?: { timeoutMs?: number; intervalMs?: number }): Promise<Job>;
  lookupAndWait(accountId: string, type: string, input: Record<string, unknown>, opts?: { timeoutMs?: number; intervalMs?: number }): Promise<Job>;
  lookupVehicleByPlate(accountId: string, plate: string, opts?: { type?: string; timeoutMs?: number; intervalMs?: number }): Promise<Job>;
  plateLookupType(type?: string): Promise<string>;
  createBatch(accountId: string, type: string, items: Array<Record<string, unknown>>, opts?: { idempotencyKey?: string }): Promise<Batch>;
  lookupPlates(accountId: string, plates: Iterable<string>, opts?: { type?: string; idempotencyKey?: string }): Promise<Batch>;
  getBatch(id: string): Promise<Batch>;
  listBatches(opts?: { status?: BatchStatus }): Promise<Batch[]>;
  getBatchItems(id: string, opts?: { offset?: number; limit?: number }): Promise<{ batchId: string; total: number; offset: number; items: BatchItem[] }>;
  allBatchItems(id: string): Promise<BatchItem[]>;
  getBatchResultsCsv(id: string): Promise<string>;
  cancelBatch(id: string): Promise<Batch>;
  waitForBatch(id: string, opts?: { timeoutMs?: number; intervalMs?: number }): Promise<Batch>;
  submissionTypes(): Promise<SubmissionType[]>;
  createDraft(accountId: string, draft: { type: string; idempotencyKey: string; payload: Record<string, unknown> }): Promise<Submission>;
  getSubmission(id: string): Promise<Submission>;
  requestSubmission(id: string, payloadHash: string): Promise<Submission>;
  /** Set (from the last response) when this key has been rotated and works only until this time; null otherwise. */
  keyExpiresAt: Date | null;
  /** True for a sandbox key (sbx_…). */
  readonly sandbox: boolean;
  /** Sandbox keys only (404 otherwise): approve this client's own submission. */
  sandboxApprove(id: string, payloadHash: string): Promise<{ jobId: string }>;
  /** Sandbox keys only (404 otherwise): sign a test account in again. */
  sandboxSignIn(accountId: string): Promise<{ status: 'valid' }>;
  cancelSubmission(id: string): Promise<Submission>;
  prepareAndRequest(accountId: string, draft: { type: string; idempotencyKey: string; payload: Record<string, unknown> }): Promise<Submission>;
  waitForSubmission(id: string, opts?: { timeoutMs?: number; intervalMs?: number }): Promise<Submission>;
}

export declare function normalizePlate(plate: string): string;
export declare function canonicalJson(value: unknown): string;
export declare function payloadHash(payload: unknown): string;
export declare function verifyWebhook(
  headers: Record<string, string | string[] | undefined> | Headers,
  rawBody: string | Buffer,
  secrets: string | string[],
  opts?: { toleranceSec?: number; now?: number }
): WebhookEvent;

export type WebhookDeliveryStatus = 'pending' | 'delivered' | 'failed';
export interface WebhookDelivery {
  id: string; event: WebhookEvent['event']; data: Record<string, unknown>; status: WebhookDeliveryStatus;
  attempts: number; lastStatus: number | null; lastError: string | null;
  createdAt: string; deliveredAt: string | null; nextAttemptAt: string | null;
  /** How many times the notice was sent again on request. */
  replays: number; replayedAt: string | null;
}

export interface RequestLogEntry {
  id: string;
  at: string;
  method: string;
  /** Route pattern, e.g. /v1/accounts/:id/lookup. */
  route: string;
  resourceId: string | null;
  status: number;
  error: string | null;
  address: string | null;
  /** 'previous' while the old key of a rotation overlap was used. */
  key: 'current' | 'previous';
  durationMs: number;
  /** Matches the X-Request-Id response header. */
  requestId: string;
}
