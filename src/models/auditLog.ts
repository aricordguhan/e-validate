import { Schema, model, type InferSchemaType } from 'mongoose';
import { ACTOR_TYPES, AUDIT_ACTIONS, ROLES } from '../shared/index.js';

// Operations that would change or remove an audit entry. All of them are refused.
const BLOCKED_OPERATIONS =
  /^(updateOne|updateMany|findOneAndUpdate|replaceOne|findOneAndReplace|deleteOne|deleteMany|findOneAndDelete|findOneAndRemove|bulkWrite)$/;

export class AuditLogImmutableError extends Error {
  constructor() {
    super('Audit log entries are append-only and cannot be changed or deleted.');
    this.name = 'AuditLogImmutableError';
  }
}

const auditLogSchema = new Schema(
  {
    // null for global actions (for example a superadmin action not tied to a company).
    companyId: { type: Schema.Types.ObjectId, ref: 'Company', default: null },
    // Owner of the target, so a user's scope returns only entries about their own items.
    ownerId: { type: Schema.Types.ObjectId, default: null },
    actor: {
      type: {
        type: String,
        enum: ACTOR_TYPES,
        required: true,
      },
      // A user or ERP id, or 'system'. Never personal data.
      id: { type: String, required: true, maxlength: 60 },
      role: { type: String, enum: [...ROLES, 'system', 'erp', 'drc', null], default: null },
    },
    action: { type: String, enum: AUDIT_ACTIONS, required: true },
    target: {
      type: { type: String, maxlength: 60 },
      id: { type: String, maxlength: 60 },
      // A document or batch number. Never personal data.
      label: { type: String, maxlength: 120 },
    },
    // Redacted by the service before it is stored (no secrets, no personal data).
    details: { type: Schema.Types.Mixed, default: {} },
    ip: { type: String, maxlength: 64 },
    at: { type: Date, required: true, default: () => new Date() },
  },
  { collection: 'auditLogs', versionKey: false },
);

auditLogSchema.index({ companyId: 1, at: -1 });
auditLogSchema.index({ companyId: 1, ownerId: 1, at: -1 });
auditLogSchema.index({ 'target.id': 1, at: 1 });
auditLogSchema.index({ action: 1, at: -1 });

// Append-only: inserting is allowed, every change or removal is refused.
auditLogSchema.pre(BLOCKED_OPERATIONS, async function () {
  throw new AuditLogImmutableError();
});

auditLogSchema.pre('save', async function () {
  if (!this.isNew) throw new AuditLogImmutableError();
});

export type AuditLogDoc = InferSchemaType<typeof auditLogSchema>;
export const AuditLog = model('AuditLog', auditLogSchema);
