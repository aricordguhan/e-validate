export const ROLES = ['superadmin', 'admin', 'controller', 'user'] as const;
// Enumerations shared by the database models, the API and the UI. Source: backend/docs/PLAN.md section 1.

export const COMPANY_STATUSES = ['active', 'suspended'] as const;
export const COUNTRIES = ['AE'] as const;

export const USER_STATUSES = ['active', 'inactive', 'deleted'] as const;

export const DOC_TYPES = ['invoice', 'creditNote'] as const;
export const OWNER_TYPES = ['user', 'erp'] as const;

export const DOCUMENT_STATUSES = [
  'VALIDATION_FAILED',
  'READY',
  'QUEUED',
  'SUBMITTED',
  'ACCEPTED',
  'REJECTED',
  'ERROR',
  'DISCARDED',
] as const;

export const VAT_CATEGORIES = ['S', 'Z', 'E'] as const;

export const EMIRATES = ['AUH', 'DXB', 'SHJ', 'AJM', 'UAQ', 'RAK', 'FUJ'] as const;

export const INGEST_FORMATS = ['json', 'csv', 'xml', 'xlsx'] as const;
export const BATCH_STATUSES = ['imported', 'rejected'] as const;

export const VALIDATION_SEVERITIES = ['error', 'warning'] as const;

export const DELIVERY_STATUSES = ['pending', 'delivered', 'failed'] as const;
export const TDD_STATUSES = ['pending', 'sent', 'failed'] as const;
export const FTA_VERDICTS = ['AP', 'AB', 'RE'] as const;

export const DRC_PUSH_KINDS = ['delivery', 'tdd', 'mls', 'incomingInvoice', 'error', 'unknown'] as const;
export const DRC_PUSH_PROCESSING = ['processed', 'unmatched', 'failed'] as const;

export const INCOMING_STATUSES = ['received', 'reviewed', 'archived'] as const;

export const ACTOR_TYPES = ['user', 'erp', 'system', 'drc'] as const;

export const AUDIT_ACTIONS = [
  'auth.login',
  'auth.login_failed',
  'auth.logout',
  'auth.logout_all',
  'auth.password_changed',
  'auth.refresh_reuse',
  'auth.session_revoked',
  'company.create',
  'company.suspend',
  'company.update',
  'company.delete',
  'user.create',
  'user.update',
  'user.deactivate',
  'user.activate',
  'user.delete',
  'user.password_reset',
  'erp.update',
  'drc.settings_update',
  'erp.create',
  'erp.key_rotate',
  'erp.revoke',
  'document.ingest',
  'document.fix',
  'document.edit',
  'document.revalidate',
  'document.status_checked',
  'document.submit',
  'document.status_change',
  'document.discard',
  'drc.push',
  'drc.push_rejected',
  'seed.run',
  'ingest.preview',
  'ingest.upload',
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];
export type ActorType = (typeof ACTOR_TYPES)[number];
