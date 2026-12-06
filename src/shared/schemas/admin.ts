// Request bodies for companies, users, ERP systems and DRC settings. All objects are strict:
// unknown fields are rejected (for example, an admin cannot send companyId to move a user).
import { z } from 'zod';
import { COUNTRIES, ROLES } from '../enums.js';

const ObjectIdString = z.string().regex(/^[a-f0-9]{24}$/i, 'must be an id');
const Trn = z.string().regex(/^\d{15}$/, 'TRN must be exactly 15 digits');
const ParticipantId = z.string().regex(/^0235:\d{10}$/, 'Participant ID must be 0235:<10-digit TIN>');
const PersonName = z.string().trim().min(2).max(120);
const Email = z.email().max(254);
const Phone = z
  .string()
  .trim()
  .max(30)
  .regex(/^[+0-9 ()-]*$/, 'phone may contain digits, spaces and + ( ) -');
const TempPassword = z.string().min(12, 'must be at least 12 characters').max(256);

export const AdminPersonSchema = z.strictObject({
  fullName: PersonName,
  email: Email,
  phone: Phone.optional(),
  tempPassword: TempPassword,
});

export const CompanyCreateSchema = z.strictObject({
  company: z.strictObject({
    name: z.string().trim().min(2).max(120),
    trn: Trn,
    country: z.enum(COUNTRIES),
    peppolParticipantId: ParticipantId,
  }),
  admin: AdminPersonSchema,
});
export type CompanyCreateBody = z.infer<typeof CompanyCreateSchema>;

export const CompanyUpdateSchema = z
  .strictObject({
    name: z.string().trim().min(2).max(120).optional(),
    peppolParticipantId: ParticipantId.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'nothing to change');

export const SuspendSchema = z.strictObject({
  reason: z.string().trim().min(3).max(300),
});

export const UserCreateSchema = z.strictObject({
  role: z.enum(ROLES),
  // Only a superadmin may send companyId. An admin's company always comes from the token.
  companyId: ObjectIdString.optional(),
  fullName: PersonName,
  email: Email,
  phone: Phone.optional(),
  tempPassword: TempPassword,
});
export type UserCreateBody = z.infer<typeof UserCreateSchema>;

export const UserUpdateSchema = z
  .strictObject({
    fullName: PersonName.optional(),
    phone: Phone.optional(),
    role: z.enum(ROLES).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'nothing to change');

export const ResetPasswordSchema = z.strictObject({
  tempPassword: TempPassword,
});

// PATCH /erp-systems/:id: a new name, the auto-submit switch, or both.
export const ErpUpdateSchema = z
  .strictObject({
    name: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .regex(/^[A-Za-z0-9._-]+$/, 'use letters, digits, dot, dash or underscore')
      .optional(),
    autoSubmit: z.boolean().optional(),
  })
  .refine((value) => value.name !== undefined || value.autoSubmit !== undefined, {
    message: 'nothing to change',
  });

export const ERP_TYPES = ['SAP', 'Oracle', 'Microsoft', 'Other'] as const;

export const ErpNameSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(/^[A-Za-z0-9._-]+$/, 'use letters, digits, dot, dash or underscore'),
  type: z.enum(ERP_TYPES).optional(),
});

const HttpsUrl = z
  .url()
  .max(300)
  .refine((value) => value.startsWith('https://'), 'must start with https://');

export const DrcSettingsSchema = z
  .strictObject({
    baseUrl: HttpsUrl.optional(),
    tokenUrl: HttpsUrl.optional(),
    clientId: z.string().min(1).max(300).optional(),
    clientSecret: z.string().min(1).max(500).optional(),
    autoSubmit: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'nothing to change');
export type DrcSettingsBody = z.infer<typeof DrcSettingsSchema>;
