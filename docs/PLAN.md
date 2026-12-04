# eDocument Compliance Manager — Architecture Plan

Status: **draft for review**. No application code is written yet. This plan follows every rule in `AGENTS.md`; where `AGENTS.md` is silent, the choice made here is marked **(decision)**, and points that need your answer are collected in section 7.

Conventions used throughout:

- `scopeFilter(req.user, companyId?)` is the single scoping function from `AGENTS.md`. "Scoped" below means the query is `{ ...requestFilter, ...scopeFilter(req.user) }`.
- **404 on out-of-scope**: a record outside the caller's scope always returns 404. A route the caller's role may not use at all returns 403.
- `?companyId=` is honored only for `superadmin`; for everyone else it is ignored.
- All IDs are MongoDB `ObjectId`s. All times are UTC `Date`. Money is stored as `Decimal128` and serialized as a string with 2 decimals (avoids float rounding in VAT totals) **(decision)**.
- Auth routes live under `/api/auth/*` (as in `AGENTS.md`); everything else under `/api/v1/*`.

---

## 1. Database schema

Nine collections, exactly as listed in `AGENTS.md`. Legend: 🔒 = encrypted (AES-256-GCM, `{ v, iv, tag, data }`), #️⃣ = one-way hash (HMAC/SHA-256/argon2id). Every collection except `users` (super admins) carries `companyId`.

### 1.1 `companies`

| Field                         | Type                 | Notes                                              |
| ----------------------------- | -------------------- | -------------------------------------------------- |
| `_id`                         | ObjectId             |                                                    |
| `name`                        | String, required     | unique (case-insensitive collation)                |
| `trn`                         | String, required     | 15 digits, unique                                  |
| `country`                     | String, required     | enum `['AE']`                                      |
| `status`                      | String               | enum `active`, `suspended`; default `active`       |
| `peppolParticipantId`         | String, required     | `0235:<TIN>`, unique (used to route DRC pushes)    |
| `drc.baseUrl`, `drc.tokenUrl` | String               | optional overrides of env defaults                 |
| `drc.clientId`                | 🔒 Encrypted         |                                                    |
| `drc.clientSecret`            | 🔒 Encrypted         | never returned by the API (only `hasSecret: true`) |
| `drc.autoSubmit`              | Boolean              | see open question Q1                               |
| `suspendedAt`, `suspendedBy`  | Date, ObjectId→users |                                                    |
| `createdBy`                   | ObjectId→users       |                                                    |
| `createdAt`, `updatedAt`      | Date                 | timestamps                                         |

Indexes: `{ trn: 1 }` unique, `{ peppolParticipantId: 1 }` unique, `{ name: 1 }` unique (collation strength 2), `{ status: 1 }`.

### 1.2 `users`

| Field                | Type                   | Notes                                                                                          |
| -------------------- | ---------------------- | ---------------------------------------------------------------------------------------------- |
| `_id`                | ObjectId               |                                                                                                |
| `role`               | String, required       | enum `superadmin`, `admin`, `controller`, `user`                                               |
| `companyId`          | ObjectId→companies     | `null` only for `superadmin` (validator enforces both directions)                              |
| `emailHash`          | #️⃣ String, required    | `HMAC-SHA256(lowercase(email), EMAIL_HASH_PEPPER)`, unique; login lookup                       |
| `email`              | 🔒 Encrypted, required |                                                                                                |
| `fullName`           | 🔒 Encrypted, required |                                                                                                |
| `phone`              | 🔒 Encrypted           | optional                                                                                       |
| `passwordHash`       | #️⃣ String, required    | argon2id (m=19456, t=2, p=1); `select: false`                                                  |
| `status`             | String                 | enum `active`, `inactive`, `deleted` (soft delete keeps audit names resolvable) **(decision)** |
| `tokenVersion`       | Number                 | default 0; bumped by logout-all, password change, deactivate                                   |
| `mustChangePassword` | Boolean                | true for accounts created by an admin/super admin **(decision)**                               |
| `lastLoginAt`        | Date                   |                                                                                                |
| `createdBy`          | ObjectId→users         |                                                                                                |
| timestamps           | Date                   |                                                                                                |

Indexes: `{ emailHash: 1 }` unique, `{ companyId: 1, role: 1, status: 1 }`.
`toJSON` strips `passwordHash` and all 🔒 fields; decryption happens only in the user service (`AGENTS.md`).

### 1.3 `refreshTokens`

| Field                         | Type                     | Notes                                              |
| ----------------------------- | ------------------------ | -------------------------------------------------- |
| `userId`                      | ObjectId→users, required |                                                    |
| `companyId`                   | ObjectId→companies       | null for super admins                              |
| `tokenHash`                   | #️⃣ String, required      | SHA-256 of the token; unique                       |
| `familyId`                    | String, required         | one family per login; rotation stays in the family |
| `expiresAt`                   | Date, required           | 7 days                                             |
| `revokedAt`, `replacedByHash` | Date, String             | set on rotation                                    |
| `ip`, `userAgent`             | String                   | for the user's session list                        |
| `createdAt`                   | Date                     |                                                    |

Indexes: `{ tokenHash: 1 }` unique, `{ userId: 1, revokedAt: 1 }`, `{ expiresAt: 1 }` TTL (`expireAfterSeconds: 0`).

### 1.4 `erpSystems`

| Field                    | Type                         | Notes                                              |
| ------------------------ | ---------------------------- | -------------------------------------------------- |
| `companyId`              | ObjectId→companies, required |                                                    |
| `name`                   | String, required             | e.g. `SAP-S4-PROD`; unique per company             |
| `keyHash`                | #️⃣ String, required          | `HMAC-SHA256(key, API_KEY_PEPPER)`; unique         |
| `keyPrefix`              | String                       | first 8 chars, shown in the UI to identify the key |
| `status`                 | String                       | enum `active`, `revoked`                           |
| `lastUsedAt`             | Date                         |                                                    |
| `createdBy`, `revokedBy` | ObjectId→users               |                                                    |
| timestamps               | Date                         |                                                    |

Indexes: `{ keyHash: 1 }` unique, `{ companyId: 1, name: 1 }` unique.
Key format **(decision)**: `ecm_<8-char prefix>_<32 random bytes base64url>`; shown once.

### 1.5 `documents`

| Field                               | Type                         | Notes                                                                                                                                                                                                       |
| ----------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `companyId`                         | ObjectId→companies, required | from token / API key, never from the body                                                                                                                                                                   |
| `ownerId`                           | ObjectId, required           | user id or ERP system id                                                                                                                                                                                    |
| `ownerType`                         | String                       | enum `user`, `erp`                                                                                                                                                                                          |
| `country`                           | String                       | enum `['AE']`                                                                                                                                                                                               |
| `docType`                           | String                       | enum `invoice`, `creditNote` (UBL type codes 380 / 381)                                                                                                                                                     |
| `docNumber`                         | String, required             |                                                                                                                                                                                                             |
| `uuid`                              | String, required             | `cbc:UUID`; `DRC_UUID_MODE=hash` → deterministic from companyId+docType+docNumber+sellerTRN; unique                                                                                                         |
| `issueDate`, `issueTime`, `dueDate` | Date / String / Date         |                                                                                                                                                                                                             |
| `currency`                          | String                       | ISO 4217, default `AED`                                                                                                                                                                                     |
| `seller`, `buyer`                   | Party sub-doc                | `name`, `trn` (15 digits), `endpointId` (`0235:<TIN>`), `legalId`, `legalIdType`, `legalAuthority`, `address { street, city, postalZone, countryCode }`, `emirate` (enum AUH, DXB, SHJ, AJM, UAQ, RAK, FUJ) |
| `paymentMeans`                      | Sub-doc                      | `code`, `iban?`, `terms?`                                                                                                                                                                                   |
| `lines[]`                           | Line sub-doc                 | `lineNo`, `description`, `quantity`, `unitCode`, `unitPrice`, `vatCategory` (`S`,`Z`,`E`), `vatRate`, `commodityCode`, `lineNet`                                                                            |
| `totals`                            | Sub-doc                      | `lineExtension`, `taxExclusive`, `vatTotal`, `taxInclusive`, `payable`, `vatBreakdown[] { category, rate, taxable, tax }` (all computed on the server)                                                      |
| `referencedInvoice`                 | Sub-doc                      | for credit notes: `docNumber`, `issueDate`                                                                                                                                                                  |
| `status`                            | String, required             | enum `VALIDATION_FAILED`, `READY`, `QUEUED`, `SUBMITTED`, `ACCEPTED`, `REJECTED`, `ERROR`, `DISCARDED`                                                                                                      |
| `sourceSystem`                      | String                       | `upload:json`, `upload:csv`, `upload:xml`, `upload:xlsx`, `erp:<name>`                                                                                                                                      |
| `batchId`                           | ObjectId→batches             | null for ERP API                                                                                                                                                                                            |
| `validation[]`                      | Sub-doc                      | `ruleId` (e.g. `ibr-001-ae`, `COMMON-TOTALS`), `severity` (`error`,`warning`), `path` (e.g. `lines[2].vatRate`), `message`, `fix? { id, label, patch }`                                                     |
| `payloadXml`                        | String                       | PINT AE UBL 2.1; `select: false` (heavy, fetched only by the XML tab / worker)                                                                                                                              |
| `submission`                        | Sub-doc                      | `attempts`, `nextAttemptAt`, `lockedUntil`, `lastError`, `submittedAt`, `drcMessageId` (worker bookkeeping)                                                                                                 |
| `delivery`                          | Sub-doc                      | `status` (`pending`,`delivered`,`failed`), `at`, `pushId` (from `SEND/Response`)                                                                                                                            |
| `tdd`                               | Sub-doc                      | `status` (`pending`,`sent`,`failed`), `at`, `pushId` (from `MAP_AND_SEND_TDD/Response`)                                                                                                                     |
| `authorityResponse`                 | Sub-doc                      | last raw-mapped MLS: `responseCode`, `issues[] { code, text }`, `pushId`, `at`                                                                                                                              |
| `ftaVerdict`                        | String                       | enum `AP`, `AB`, `RE`; null until MLS arrives                                                                                                                                                               |
| `lockedAt`                          | Date                         | set when `ftaVerdict` arrives; any write afterwards → **409**                                                                                                                                               |
| `attachments[]`                     | Sub-doc                      | `fileName`, `mimeType` (PDF/PNG/JPEG/CSV/XLSX), `size`, `sha256`, `storageId` (GridFS id), `uploadedBy`, `at` **(decision: GridFS bucket `attachments`, max 10 MB each)**                                   |
| `discardedAt`, `discardedBy`        | Date, ObjectId               |                                                                                                                                                                                                             |
| timestamps                          | Date                         |                                                                                                                                                                                                             |

Indexes:

- Duplicate rule: `{ companyId: 1, country: 1, 'seller.trn': 1, docType: 1, docNumber: 1 }` **unique**. Replacing a duplicate updates the existing document in place, allowed only while status ∈ `VALIDATION_FAILED`, `READY`, `DISCARDED`.
- `{ uuid: 1 }` unique.
- List/dashboard: `{ companyId: 1, status: 1, createdAt: -1 }`, `{ companyId: 1, ownerId: 1, createdAt: -1 }`, `{ companyId: 1, sourceSystem: 1, createdAt: -1 }`, `{ companyId: 1, batchId: 1 }`.
- Search: `{ companyId: 1, docNumber: 1 }`, `{ companyId: 1, 'buyer.trn': 1 }`.
- Worker: `{ status: 1, 'submission.nextAttemptAt': 1 }` (partial: status in `QUEUED`).

Status flow:

```
upload / ERP ──► validate ──errors──► VALIDATION_FAILED ──fix──► validate
                    │ ok
                    ▼
                  READY ──submit (or auto, Q1)──► QUEUED ──worker──► SUBMITTED ──MLS AP/AB──► ACCEPTED 🔒
                    │                               │  ▲                 │        ──MLS RE────► REJECTED 🔒
                    ▼                               ▼  │ resubmit        ▼
                DISCARDED                         ERROR ┘          (delivery, TDD update sub-statuses)
```

### 1.6 `batches`

| Field       | Type               | Notes                                                                        |
| ----------- | ------------------ | ---------------------------------------------------------------------------- |
| `companyId` | ObjectId, required |                                                                              |
| `ownerId`   | ObjectId, required | uploading user                                                               |
| `ownerType` | String             | `user`                                                                       |
| `fileName`  | String             | sanitized                                                                    |
| `fileSize`  | Number             | bytes                                                                        |
| `sha256`    | #️⃣ String          | of the original file (file itself is not kept)                               |
| `format`    | String             | enum `json`, `csv`, `xml`, `xlsx`                                            |
| `counts`    | Sub-doc            | `total`, `ready`, `failed`, `replaced`, `duplicates`                         |
| `status`    | String             | enum `imported`, `rejected` (Excel pre-check failed: nothing imported)       |
| `errors[]`  | Sub-doc            | for rejected Excel: `sheet`, `row`, `column`, `value`, `fix` (capped at 500) |
| timestamps  | Date               |                                                                              |

Indexes: `{ companyId: 1, ownerId: 1, createdAt: -1 }`, `{ companyId: 1, createdAt: -1 }`.

### 1.7 `drcPushes`

| Field                    | Type                       | Notes                                                                        |
| ------------------------ | -------------------------- | ---------------------------------------------------------------------------- |
| `companyId`              | ObjectId                   | null when no company matched → super admins only                             |
| `ownerId`                | ObjectId                   | copied from the linked document (lets `user` scope see own document history) |
| `sha256`                 | #️⃣ String, required        | of the raw body; **unique** (dedupe)                                         |
| `rawBody`                | String, required           | full SOAP body (kept for evidence); `select: false`                          |
| `systemId`               | String                     | header value                                                                 |
| `action`, `documentType` | String                     | e.g. `SEND` / `Response`, `CREATE` / `MessageLevelResponse`                  |
| `kind`                   | String                     | enum `delivery`, `tdd`, `mls`, `incomingInvoice`, `unknown`                  |
| `participantId`          | String                     | used to match the company                                                    |
| `documentId`             | ObjectId→documents         | linked outgoing document                                                     |
| `incomingDocumentId`     | ObjectId→incomingDocuments |                                                                              |
| `processing`             | Sub-doc                    | `status` (`processed`, `unmatched`, `failed`), `error`                       |
| `receivedAt`             | Date                       |                                                                              |

Indexes: `{ sha256: 1 }` unique, `{ companyId: 1, receivedAt: -1 }`, `{ documentId: 1, receivedAt: 1 }`, `{ 'processing.status': 1 }`.

### 1.8 `incomingDocuments` (supplier invoices received through DRC)

| Field                                                   | Type                    | Notes                                   |
| ------------------------------------------------------- | ----------------------- | --------------------------------------- |
| `companyId`                                             | ObjectId, required      | matched by receiver participant ID      |
| `drcPushId`                                             | ObjectId→drcPushes      |                                         |
| `uuid`, `docType`, `docNumber`, `issueDate`, `currency` |                         | parsed from UBL                         |
| `seller`, `buyer`, `totals`                             | Party / totals sub-docs | same shape as `documents`               |
| `payloadXml`                                            | String                  | `select: false`                         |
| `status`                                                | String                  | enum `received`, `reviewed`, `archived` |
| `reviewedBy`, `reviewedAt`                              | ObjectId, Date          |                                         |
| timestamps                                              | Date                    |                                         |

Indexes: `{ companyId: 1, receivedAt: -1 }`, `{ companyId: 1, 'seller.trn': 1, docType: 1, docNumber: 1 }` unique, `{ uuid: 1 }`.
Incoming invoices have no `ownerId`: visible to the company's admins and controllers only (same rule as ERP documents).

### 1.9 `auditLogs` (append-only)

| Field       | Type             | Notes                                                                                                                                                                                       |
| ----------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `companyId` | ObjectId         | null for global (super admin) actions not tied to a company                                                                                                                                 |
| `ownerId`   | ObjectId         | owner of the target document/batch, so `scopeFilter` for `user` returns only entries about their own items                                                                                  |
| `actor`     | Sub-doc          | `type` (`user`, `erp`, `system`, `drc`), `id`, `role`                                                                                                                                       |
| `action`    | String, required | enum, e.g. `auth.login`, `auth.login_failed`, `company.create`, `user.create`, `document.ingest`, `document.fix`, `document.submit`, `document.status_change`, `drc.push`, `erp.key_rotate` |
| `target`    | Sub-doc          | `type`, `id`, `label` (e.g. doc number; never personal data)                                                                                                                                |
| `details`   | Mixed            | redacted; status from/to, rule IDs, counts                                                                                                                                                  |
| `ip`        | String           |                                                                                                                                                                                             |
| `at`        | Date, required   |                                                                                                                                                                                             |

Indexes: `{ companyId: 1, at: -1 }`, `{ companyId: 1, ownerId: 1, at: -1 }`, `{ 'target.id': 1, at: 1 }`, `{ action: 1, at: -1 }`.
Protection: Mongoose pre-hooks reject `updateOne`, `updateMany`, `findOneAndUpdate`, `replaceOne`, `deleteOne`, `deleteMany`, `findOneAndDelete`; the app's MongoDB user has only `find`+`insert` on this collection. Actor names (encrypted) are resolved and decrypted at read time, so the audit trail stores no personal data.

### 1.10 What is encrypted or hashed

| Data                             | Protection                                             | Where                                |
| -------------------------------- | ------------------------------------------------------ | ------------------------------------ |
| User full name, email, phone     | AES-256-GCM, per-value random 12-byte IV, `keyVersion` | `users`                              |
| Company DRC client ID and secret | AES-256-GCM (same module, same key ring)               | `companies.drc`                      |
| User email (lookup)              | HMAC-SHA256 + `EMAIL_HASH_PEPPER`                      | `users.emailHash`                    |
| Passwords                        | argon2id                                               | `users.passwordHash`                 |
| Refresh tokens                   | SHA-256                                                | `refreshTokens.tokenHash`            |
| ERP API keys                     | HMAC-SHA256 + `API_KEY_PEPPER`                         | `erpSystems.keyHash`                 |
| Uploaded files / DRC bodies      | SHA-256 fingerprint (for dedupe)                       | `batches.sha256`, `drcPushes.sha256` |

---

## 2. API endpoints

Common behavior:

- Browser requests: access-token cookie + CSRF header on every POST/PUT/PATCH/DELETE. ERP requests: `X-API-Key` only.
- Every request body is a Zod schema from `shared/` with `.strict()` (unknown fields → 400).
- Error shape: `{ error: { code, message, details? } }`. Codes: 400 `VALIDATION`, 401 `UNAUTHENTICATED`, 403 `FORBIDDEN`, 404 `NOT_FOUND`, 409 `CONFLICT` / `LOCKED` / `DUPLICATE`, 413, 429.
- Lists: `?page=&pageSize=` (max 100), `?sort=`, return `{ items, page, pageSize, total }`.
- Roles column: SA = superadmin, A = admin, C = controller, U = user.

### 2.1 Auth — `/api/auth`

| Method | Path               | Purpose             | Roles                 | Request → Response                                                                                                              | Scoping                                                                      |
| ------ | ------------------ | ------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| POST   | `/login`           | Log in              | public (rate-limited) | `{ email, password }` → `{ user: { id, role, companyId, fullName, mustChangePassword } }` + cookies `access`, `refresh`, `csrf` | Rejects inactive users and suspended companies with the same generic message |
| POST   | `/refresh`         | Rotate tokens       | refresh cookie        | – → `204` + new cookies                                                                                                         | Reuse of a revoked token → revoke the family and all user sessions           |
| POST   | `/logout`          | End this session    | any                   | – → `204`                                                                                                                       | Revokes this refresh token                                                   |
| POST   | `/logout-all`      | End all sessions    | any                   | – → `204`                                                                                                                       | Bumps `tokenVersion`                                                         |
| GET    | `/me`              | Current user        | any                   | → `{ id, role, companyId, company?: { id, name, status }, fullName, email }`                                                    | Own record only                                                              |
| POST   | `/change-password` | Change own password | any                   | `{ currentPassword, newPassword }` → `204`                                                                                      | Bumps `tokenVersion`; re-issues own cookies                                  |

### 2.2 Companies — `/api/v1/companies` (super admin)

| Method | Path              | Purpose                                                  | Roles   | Request → Response                                                                                                                  |
| ------ | ----------------- | -------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/`               | List companies with counts                               | SA      | `?status=&q=` → `{ items: Company[] }`                                                                                              |
| POST   | `/`               | Create company **and** its first admin (one transaction) | SA      | `{ company: { name, trn, country, peppolParticipantId }, admin: { fullName, email, phone?, tempPassword } }` → `{ company, admin }` |
| GET    | `/:id`            | Company detail                                           | SA      | → `Company`                                                                                                                         |
| PATCH  | `/:id`            | Edit name / participant ID                               | SA      | partial → `Company`                                                                                                                 |
| POST   | `/:id/suspend`    | Suspend                                                  | SA      | `{ reason }` → `Company` (bumps `tokenVersion` of all its users)                                                                    |
| POST   | `/:id/reactivate` | Reactivate                                               | SA      | → `Company`                                                                                                                         |
| GET    | `/current`        | Own company summary                                      | A, C, U | → `{ id, name, trn, status }` (scoped to `req.user.companyId`)                                                                      |

### 2.3 Company DRC settings — `/api/v1/settings/drc`

| Method | Path    | Purpose                | Roles | Request → Response                                                                               | Scoping                                     |
| ------ | ------- | ---------------------- | ----- | ------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| GET    | `/`     | Read DRC settings      | SA, A | → `{ baseUrl, tokenUrl, clientIdMasked, hasSecret, autoSubmit, peppolParticipantId, sellerTrn }` | A: own company; SA: `?companyId=` required  |
| PUT    | `/`     | Update DRC settings    | SA, A | `{ baseUrl?, tokenUrl?, clientId?, clientSecret?, autoSubmit? }` → same as GET                   | Encrypts before save; secret never returned |
| POST   | `/test` | Test OAuth token fetch | SA, A | → `{ ok, message }`                                                                              | Uses that company's settings                |

### 2.4 Users — `/api/v1/users`

| Method | Path                  | Purpose                 | Roles                         | Request → Response                                                                            | Scoping / rules                                                                                                            |
| ------ | --------------------- | ----------------------- | ----------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/`                   | List users              | SA, A                         | `?role=&status=&q=` → `{ items: { id, role, fullName, emailMasked, status, lastLoginAt }[] }` | A: own company; SA: all or `?companyId=`                                                                                   |
| POST   | `/`                   | Create user             | SA, A                         | `{ role, fullName, email, phone?, tempPassword }` → `User`                                    | A may create only `controller`/`user` in own company; SA may create any role; `companyId` from token (A) or body (SA only) |
| GET    | `/:id`                | User detail (decrypted) | SA, A, self                   | → `User`                                                                                      | Out of scope → 404                                                                                                         |
| PATCH  | `/:id`                | Edit name, phone, role  | SA, A, self (name/phone only) | partial → `User`                                                                              | A cannot set `admin`/`superadmin`, cannot change `companyId` (field rejected by schema); last-admin rule                   |
| POST   | `/:id/deactivate`     | Deactivate              | SA, A                         | → `User`                                                                                      | Last active admin / last super admin → 409                                                                                 |
| POST   | `/:id/activate`       | Reactivate              | SA, A                         | → `User`                                                                                      |                                                                                                                            |
| POST   | `/:id/reset-password` | Set temporary password  | SA, A                         | `{ tempPassword }` → `204`                                                                    | Bumps `tokenVersion`, sets `mustChangePassword`                                                                            |
| DELETE | `/:id`                | Soft-delete             | SA, A                         | → `204`                                                                                       | Same guards as deactivate                                                                                                  |

### 2.5 ERP systems — `/api/v1/erp-systems`

| Method | Path              | Purpose                        | Roles | Request → Response                                           |
| ------ | ----------------- | ------------------------------ | ----- | ------------------------------------------------------------ |
| GET    | `/`               | List                           | SA, A | → `{ items: { id, name, keyPrefix, status, lastUsedAt }[] }` |
| POST   | `/`               | Create, returns key **once**   | SA, A | `{ name }` → `{ erpSystem, apiKey }`                         |
| PATCH  | `/:id`            | Rename                         | SA, A | `{ name }` → `ErpSystem`                                     |
| POST   | `/:id/rotate-key` | New key, old key stops working | SA, A | → `{ erpSystem, apiKey }`                                    |
| POST   | `/:id/revoke`     | Disable                        | SA, A | → `ErpSystem`                                                |

Scoping: A own company; SA `?companyId=`.

### 2.6 Ingest and batches — `/api/v1/ingest`, `/api/v1/batches`

| Method | Path                        | Purpose                                                                                                        | Roles       | Request → Response                                                                                                                                                                                                                                                                                              | Scoping                                                                                                                                                                          |
| ------ | --------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/ingest/preview`           | **Pre-check (dry run) before upload**: parse, normalize, validate and check duplicates without saving anything | SA, A, C, U | `file` + `format?` → `{ fileSha256, format, fileErrors[] (sheet/row/column/value/fix), invoices: { docNumber, docType, buyerName, issueDate, total, vatTotal, outcome: 'ready' \| 'validation_failed' \| 'replace' \| 'duplicate_blocked', issues[] }[], summary: { total, ready, failed, replace, blocked } }` | Same scope as upload (duplicate check runs inside the caller's company only); nothing written except an audit entry `ingest.preview`                                             |
| POST   | `/ingest/upload`            | Upload one file (multipart, max 10 MB) after the pre-check                                                     | SA, A, C, U | `file` + `format?` + `expectedSha256` (from the preview; 409 if the file changed) + `options: { duplicates: 'replace' \| 'skip', skipInvalid: boolean, submitValid: boolean }` → `{ batch, documents: { id, docNumber, status, errorCount }[] }` or `422 { batch (rejected), errors[] }` for Excel pre-check    | `companyId` and `ownerId` from `req.user` (SA must pass `?companyId=`); whole batch in one transaction; the file is parsed again on the server (never trusts the preview result) |
| GET    | `/ingest/templates/:format` | Download Excel/CSV template and JSON sample                                                                    | all         | → file                                                                                                                                                                                                                                                                                                          | –                                                                                                                                                                                |
| GET    | `/batches`                  | List batches                                                                                                   | SA, A, C, U | → `{ items: Batch[] }`                                                                                                                                                                                                                                                                                          | U: own batches only                                                                                                                                                              |
| GET    | `/batches/:id`              | Batch detail + its documents                                                                                   | SA, A, C, U | → `{ batch, documents[] }`                                                                                                                                                                                                                                                                                      | 404 if out of scope                                                                                                                                                              |

### 2.7 ERP API — `/api/v1/documents` with `X-API-Key`

| Method | Path                              | Purpose                                  | Auth        | Request → Response                                        |
| ------ | --------------------------------- | ---------------------------------------- | ----------- | --------------------------------------------------------- |
| POST   | `/documents`                      | Submit one invoice or an array (max 100) | `X-API-Key` | `Invoice                                                  | Invoice[]`(JSON, or UBL XML with`Content-Type: application/xml`) → `{ results: { docNumber, id, uuid, status, validation[] }[] }` |
| GET    | `/documents/by-uuid/:uuid/status` | Poll status                              | `X-API-Key` | → `{ uuid, status, delivery, tdd, ftaVerdict, issues[] }` |

The API-key middleware sets `req.actor = { type: 'erp', id, companyId }`; `ownerId` = ERP system id, `ownerType = 'erp'`. A key of a suspended company or a revoked key → 401. CSRF does not apply (no cookies).

### 2.8 Documents (Cockpit) — `/api/v1/documents`

| Method | Path                    | Purpose                              | Roles             | Request → Response                                                                                     |
| ------ | ----------------------- | ------------------------------------ | ----------------- | ------------------------------------------------------------------------------------------------------ |
| GET    | `/`                     | List                                 | SA, A, C, U       | `?status=&docType=&source=&from=&to=&q=&batchId=` → `{ items: DocumentListItem[] }` (no XML, no lines) |
| GET    | `/:id`                  | Detail                               | SA, A, C, U       | → `Document` (without `payloadXml`)                                                                    |
| PATCH  | `/:id`                  | Edit fields, then re-validate        | SA, A, C, owner U | partial invoice → `Document` (409 if locked or submitted)                                              |
| POST   | `/:id/fixes/:fixId`     | Apply one suggested fix, re-validate | SA, A, C, owner U | → `Document`                                                                                           |
| POST   | `/:id/submit`           | READY → QUEUED                       | SA, A, C, owner U | → `Document` (409 unless READY)                                                                        |
| POST   | `/:id/resubmit`         | ERROR → QUEUED                       | SA, A, C, owner U | → `Document`                                                                                           |
| POST   | `/:id/discard`          | → DISCARDED                          | SA, A, C, owner U | `{ reason }` → `Document` (409 once SUBMITTED or later)                                                |
| POST   | `/bulk`                 | Bulk submit / discard                | SA, A, C, U       | `{ action, ids[] }` → `{ ok[], failed[] }` (each id scoped)                                            |
| GET    | `/:id/xml`              | PINT AE XML                          | SA, A, C, owner U | → `application/xml`                                                                                    |
| GET    | `/:id/history`          | Timeline                             | SA, A, C, owner U | → `{ events: { at, kind, actor, summary }[] }` (merged from `auditLogs` + `drcPushes`)                 |
| GET    | `/:id/attachments`      | List                                 | SA, A, C, owner U | → `Attachment[]`                                                                                       |
| POST   | `/:id/attachments`      | Add (before submit)                  | SA, A, C, owner U | multipart → `Attachment`                                                                               |
| GET    | `/:id/attachments/:aid` | Download                             | SA, A, C, owner U | → file (`Content-Disposition: attachment`)                                                             |
| DELETE | `/:id/attachments/:aid` | Remove (before submit)               | SA, A, C, owner U | → `204`                                                                                                |
| GET    | `/export`               | CSV / XLSX export of current filter  | SA, A, C, U       | `?format=csv                                                                                           | xlsx&...filters`→ file (cells starting`= + - @` escaped) |

Scoping: every lookup is `findOne({ _id, ...scopeFilter(req.user, companyId) })`; a `user` therefore gets 404 for other users' and ERP documents. Writes on a document with `lockedAt` → **409 LOCKED**.

### 2.9 Incoming invoices — `/api/v1/incoming`

| Method | Path          | Purpose                  | Roles    | Notes                        |
| ------ | ------------- | ------------------------ | -------- | ---------------------------- |
| GET    | `/`           | List                     | SA, A, C | Users get 403 (no ownership) |
| GET    | `/:id`        | Detail                   | SA, A, C |                              |
| GET    | `/:id/xml`    | Original UBL             | SA, A, C |                              |
| POST   | `/:id/review` | Mark reviewed / archived | SA, A, C | `{ status }`                 |

### 2.10 DRC push — `/api/v1/drc`

| Method | Path                    | Purpose                           | Auth                                                                                          | Notes                                                                                                                                                                                                                          |
| ------ | ----------------------- | --------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| POST   | `/push/:token`          | SAP DRC `DcpPushService` callback | `:token` == `DRC_PUSH_TOKEN` (constant-time) **and** `systemid` header ∈ `DRC_PUSH_SYSTEM_ID` | `text/xml` SOAP (max 5 MB, XXE-safe parser) → exact `DcpPushServiceResponse` SOAP with `Status=SUCCESS`; on processing error `Status=FAILURE`, `Code=ERROR`; bad token/systemid → 401 + log line, nothing stored. CSRF-exempt. |
| GET    | `/pushes`               | Raw push log                      | SA (all, incl. unmatched), A (own company)                                                    | `?kind=&status=` → list without `rawBody`                                                                                                                                                                                      |
| GET    | `/pushes/:id`           | One push incl. decoded content    | SA, A                                                                                         |                                                                                                                                                                                                                                |
| POST   | `/pushes/:id/reprocess` | Re-run mapping after a fix        | SA                                                                                            |                                                                                                                                                                                                                                |

### 2.11 Audit — `/api/v1/audit`

| Method | Path      | Roles       | Notes                                                                               |
| ------ | --------- | ----------- | ----------------------------------------------------------------------------------- |
| GET    | `/`       | SA, A, C, U | `?action=&actorId=&targetId=&from=&to=` ; U sees only entries with `ownerId = self` |
| GET    | `/export` | SA, A, C    | CSV, formula-escaped                                                                |

### 2.12 Dashboard — `/api/v1/dashboard`

| Method | Path     | Roles       | Request → Response     |
| ------ | -------- | ----------- | ---------------------- |
| GET    | `/stats` | SA, A, C, U | `?from=&to=&period=day | week | month`→`{ byStatus: {status,count}[], bySource: {source,count}[], byPeriod: {period, submitted, accepted, rejected}[], byCompany?: {companyId,name,count}[] (SA only), totals: { documents, vatTotal, acceptedRate }, needsAttention: { validationFailed, error, rejected } }` |

All aggregations start with `$match: scopeFilter(req.user, companyId)`.

### 2.13 System

| Method | Path          | Notes                                                   |
| ------ | ------------- | ------------------------------------------------------- |
| GET    | `/api/health` | Liveness (no DB details)                                |
| GET    | `/api/ready`  | DB connected + worker heartbeat (for deployment checks) |

---

## 3. Frontend pages

Layout: top bar (logo, company switcher for SA, theme toggle, user menu) + left nav filtered by role. Every page animates in (fade + 8 px slide, 200 ms) unless `prefers-reduced-motion`. Every data view has a **Skeleton** while loading, an **EmptyState** with a next action, and an **ErrorState** with a Retry button and the error code.

Shared UI kit (`src/components/ui`): `Button`, `Input`, `Select`, `Table`, `StatusBadge`, `Modal`, `Toast`, `Tabs`, `EmptyState`, `ErrorState`, `Skeleton`, plus `PageHeader`, `FilterBar`, `Pagination`, `ConfirmDialog`, `CodeBlock` (mono, for XML/IDs), `FileDrop`, `StatCard`, `Chart` (light wrapper) **(decision)**.

| Page                   | Route                  | Main components                                                                                                                                                                                                                                                                                                                                                                                                                                                   | SA                      | A           | C           | U                        | Loading / empty / error                                                                                                                                                                                                                                                                                       |
| ---------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ----------- | ----------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Login                  | `/login`               | `LoginForm`, `ThemeToggle`                                                                                                                                                                                                                                                                                                                                                                                                                                        | ✓                       | ✓           | ✓           | ✓                        | Button spinner; generic "email or password incorrect"; 429 shows wait time                                                                                                                                                                                                                                    |
| Change password        | `/account/password`    | `PasswordForm` (12+ chars meter)                                                                                                                                                                                                                                                                                                                                                                                                                                  | ✓                       | ✓           | ✓           | ✓                        | Forced on first login when `mustChangePassword`                                                                                                                                                                                                                                                               |
| Dashboard              | `/`                    | `StatCard` row (total, ready, submitted, accepted, rejected, needs attention), `StatusChart`, `SourceChart`, `PeriodChart`, `CompanyTable` (SA), `RecentActivity`                                                                                                                                                                                                                                                                                                 | all companies or picked | own company | own company | own uploads              | Skeleton cards; empty → "No documents yet, go to Ingest"; per-widget error                                                                                                                                                                                                                                    |
| Ingest                 | `/ingest`              | 3-step `IngestStepper`: **1 Select** (`FileDrop`, `FormatHints`, `TemplateDownloads`, company picker for SA) → **2 Pre-check** (`PrecheckSummary` cards: ready / will fail / will replace / blocked duplicates, `PrecheckTable` per invoice with issues, `ExcelErrorTable` for file-level errors, `ImportOptions`: duplicates replace or skip, skip invalid, submit valid right away) → **3 Import** (`BatchResult` with links to the Cockpit); `BatchList` below | ✓ (must pick company)   | ✓           | ✓           | ✓ (own batches)          | Instant browser checks before any upload (extension, size ≤ 10 MB, empty file, for Excel the `Invoices` sheet and its column headers); pre-check spinner per step; Import button disabled while file-level errors exist; "Back" keeps the chosen file; rejected Excel shows the error table, nothing imported |
| Cockpit list           | `/documents`           | `FilterBar` (status, type, source, date, search), `DocumentsTable` (mono doc numbers, `StatusBadge`), `BulkActions`, `ExportButton`                                                                                                                                                                                                                                                                                                                               | all / picked            | company     | company     | own                      | Skeleton rows; empty per filter ("No rejected documents"); error state                                                                                                                                                                                                                                        |
| Cockpit detail         | `/documents/:id`       | `DocumentHeader` (number, status, buyer, totals, actions Submit/Resubmit/Discard/Edit), `Tabs`: **History** (`Timeline`), **Validation** (`IssueList` + one-click `FixButton`), **XML** (`CodeBlock` + download), **Attachments** (`AttachmentList`, `FileDrop`), plus `StatusPipeline` (Validated → Submitted → Delivered → TDD → FTA)                                                                                                                           | ✓                       | ✓           | ✓           | own only (else 404 page) | Polls every 10 s while status is QUEUED/SUBMITTED; locked banner after FTA verdict; 404 → "Document not found"                                                                                                                                                                                                |
| Edit document          | `/documents/:id/edit`  | `InvoiceForm` (parties, lines, totals preview from server)                                                                                                                                                                                                                                                                                                                                                                                                        | ✓                       | ✓           | ✓           | own                      | Disabled when locked / submitted                                                                                                                                                                                                                                                                              |
| Incoming invoices      | `/incoming` (+ `/:id`) | `IncomingTable`, `IncomingDetail` (XML tab, review action)                                                                                                                                                                                                                                                                                                                                                                                                        | ✓                       | ✓           | ✓           | –                        | Empty → "No supplier invoices received yet"                                                                                                                                                                                                                                                                   |
| Audit Trail            | `/audit`               | `FilterBar`, `AuditTable`, `AuditDetailDrawer`, export (not U)                                                                                                                                                                                                                                                                                                                                                                                                    | all                     | company     | company     | own docs                 | Skeleton; empty per filter                                                                                                                                                                                                                                                                                    |
| Companies              | `/admin/companies`     | `CompaniesTable`, `CreateCompanyModal` (company + first admin), `SuspendDialog`                                                                                                                                                                                                                                                                                                                                                                                   | ✓                       | –           | –           | –                        |                                                                                                                                                                                                                                                                                                               |
| Users                  | `/admin/users`         | `UsersTable`, `UserModal`, `ResetPasswordDialog`, `DeactivateDialog`                                                                                                                                                                                                                                                                                                                                                                                              | any company             | own company | –           | –                        | Last-admin guard message on 409                                                                                                                                                                                                                                                                               |
| ERP systems & API keys | `/admin/erp`           | `ErpTable`, `CreateErpModal`, `ApiKeyRevealOnce` (copy button, warning)                                                                                                                                                                                                                                                                                                                                                                                           | any                     | own         | –           | –                        |                                                                                                                                                                                                                                                                                                               |
| DRC settings           | `/admin/drc`           | `DrcSettingsForm` (secret write-only), `TestConnectionButton`, push log table                                                                                                                                                                                                                                                                                                                                                                                     | any                     | own         | –           | –                        |                                                                                                                                                                                                                                                                                                               |
| Not found / forbidden  | `*`                    | `EmptyState`                                                                                                                                                                                                                                                                                                                                                                                                                                                      |                         |             |             |                          |                                                                                                                                                                                                                                                                                                               |

**Design toggle.** A `ThemeToggle` in the top bar (and on the Login page) with three options: **Light**, **Dark**, **System**. Default is System (follows the OS and changes live when the OS changes). The choice is saved in `localStorage` and applied by a tiny inline script in `index.html` before React loads, so the page never flashes the wrong theme. Switching animates colors over 200 ms (off with reduced motion). Every component is designed and checked in both themes, and Playwright covers the toggle.

Frontend rules: API calls only in `src/api/` (one module per area, typed with `backend/src/shared/` types); data fetching via small hooks in `src/hooks/`; no business logic in components; route guards hide pages by role but the API enforces everything. Theme: `class` strategy, follows system, choice remembered in `localStorage`.

---

## 4. Folder structure

```
e-invoice/
├─ AGENTS.md                     project brief (source of truth)
├─ README.md                     setup for both folders
├─ .editorconfig  .gitignore  .gitleaks.toml  .nvmrc
├─ backend/                      Express API, its own package.json (npm install, npm run dev)
│  ├─ docs/PLAN.md               this plan (and DATABASE.md)
│  ├─ eslint.config.js  .prettierrc.json  tsconfig.base.json  tsconfig.json
│  ├─ src/shared/                Zod schemas + TS types, used by the API and by the frontend (@shared)
│  │  ├─ schemas/                auth, admin, ingest
│  │  ├─ enums.ts  index.ts
│  ├─ .env.example
│  ├─ src/
│  │  ├─ server.ts               start HTTP + worker, graceful shutdown
│  │  ├─ app.ts                  express app: helmet, cors, sanitize, body limits, routers, error handler
│  │  ├─ config.ts               only reader of process.env (Zod-validated, refuses to start)
│  │  ├─ db.ts                   mongoose connection, transactions helper
│  │  ├─ models/                 company, user, refreshToken, erpSystem, document, batch, drcPush, incomingDocument, auditLog
│  │  ├─ routes/                 auth, users, companies, settings, erpSystems, documents, ingest, incoming, drc, audit, dashboard
│  │  ├─ middleware/             verifyJwt, requireRole, apiKeyAuth, csrf, validate (Zod), rateLimit, companyParam, errorHandler, requestId
│  │  ├─ security/               scope.ts, crypto.ts (AES-GCM + key ring), hashing.ts (argon2, HMAC), tokens.ts (JWT, refresh), redact.ts
│  │  ├─ services/               authService, userService, companyService, erpService, documentService, batchService, incomingService, auditService, dashboardService
│  │  ├─ ingest/                 parsers: json, csv, ubl-xml (XXE-safe), xlsx; normalize.ts
│  │  ├─ validation/             engine.ts, rules/common/*.ts, rules/ae/*.ts, fixes.ts
│  │  ├─ drc/                    pintAeBuilder.ts, uuid.ts, oauthClient.ts, drcClient.ts, pushParser.ts, pushMapper.ts, soapResponse.ts
│  │  ├─ workers/                submitWorker.ts (claim → submit → status, backoff)
│  │  ├─ utils/                  logger (pino with redaction), errors, money (Decimal), csvEscape
│  │  └─ scripts/                seed.ts (super admin + demo data), createIndexes.ts
│  └─ tests/
│     ├─ setup.ts                mongodb-memory-server replica set, factories
│     ├─ fixtures/drc/           anonymized real SOAP pushes
│     ├─ fixtures/ingest/        sample JSON/CSV/XML/XLSX, good and bad
│     └─ *.test.ts               per area + isolation.test.ts (every role × every route)
└─ frontend/
   ├─ index.html  vite.config.ts  tailwind.config.ts  postcss.config.js  playwright.config.ts
   ├─ e2e/                       Playwright specs
   └─ src/
      ├─ main.tsx  App.tsx  router.tsx
      ├─ api/                    client.ts (fetch, CSRF header, 401 → refresh → retry), auth, users, companies, erp, documents, ingest, incoming, audit, dashboard
      ├─ components/ui/          design-system components
      ├─ components/layout/      AppShell, TopBar, SideNav, CompanySwitcher, ThemeToggle, PageTransition
      ├─ features/               per area: dashboard, ingest, cockpit, incoming, audit, admin (feature components)
      ├─ pages/                  one file per route, composes features
      ├─ hooks/                  useAuth, useQuery-style hooks, usePolling, useTheme, useReducedMotion
      ├─ lib/                    formatters (money, dates), roles/menu map, motion presets
      ├─ types/                  frontend-only view types
      └─ styles/                 index.css (Tailwind layers, fonts)
```

What exists today: all the folders above (empty, with `.gitkeep`) and the config files (`package.json` ×4, ESLint, Prettier, tsconfigs, Vite, Tailwind, PostCSS, Playwright, Vitest, `.env.example`). Nothing installed, no application code.

---

## 5. Build phases

Each phase ends with `npm run lint`, `npm run typecheck` and `npm test` green. "Done-check" is what you can verify yourself.

| #   | Phase                 | Deliverables                                                                                                                                                                                                                                                                            | Tests                                                                                                                                                                                                                                                          | Done-check                                                                                            |
| --- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 1   | **Setup**             | Workspaces installed, `config.ts` (Zod env, refuses to start), `app.ts` with helmet/CORS/sanitize/body limits, `/api/health`, logger with redaction, Vite app shell with fonts and theme, ESLint+Prettier wired, local MongoDB replica set instructions                                 | config refuses missing vars; health returns 200                                                                                                                                                                                                                | `npm run dev` opens an empty shell at `localhost:5173`; `/api/health` OK; lint passes                 |
| 2   | **Database**          | All 9 Mongoose models with validators, enums, indexes; audit append-only hooks; `scope.ts`; seed script (super admin from env + 2 demo companies with admin/controller/2 users each)                                                                                                    | model validation, unique indexes, audit update/delete rejected                                                                                                                                                                                                 | `npm run seed` creates data; Compass shows indexes; no plain email/name in `users`                    |
| 3   | **Auth**              | Login/refresh/logout/logout-all/me/change-password, `verifyJwt`, `requireRole`, CSRF, rate limit, company param handling, crypto + hashing modules                                                                                                                                      | JWT expiry, tampering, wrong alg, wrong issuer/audience; refresh rotation + reuse detection; suspended company; rate limit; CSRF missing/mismatch; argon2 + needsRehash; encryption round-trip + tag failure                                                   | Log in as each seeded role in the shell; tokens are HttpOnly cookies                                  |
| 4   | **Users & companies** | Companies CRUD + suspend, create company+admin transaction, users CRUD with all role rules, ERP systems + API keys, DRC settings (encrypted)                                                                                                                                            | admin cannot create admins or move users; last-admin and last-superadmin guards; **isolation suite starts** (A of company 1 → 404 on company 2)                                                                                                                | Super admin creates a company and admin via API; admin creates controller/user                        |
| 5   | **Ingest**            | Parsers (JSON, CSV, UBL XML XXE-safe, Excel `Invoices` sheet full pre-check), normalization, duplicate/replace rule, `/ingest/preview` dry run, upload with `expectedSha256` and import options, batch transaction, ERP API with `X-API-Key`                                            | each format good/bad; preview writes no documents or batches; upload with a changed file → 409; Excel error list with sheet/row/column/value/fix and nothing imported; dedupe and replace-before-submit; user sees only own batches; API key revoked/suspended | Upload sample files; documents appear with correct `ownerId`                                          |
| 6   | **Validation**        | Rule engine, common rules, UAE PINT AE rules, suggested fixes with patches, re-validate on edit                                                                                                                                                                                         | one test per rule (pass + fail) and per fix                                                                                                                                                                                                                    | Bad invoice shows errors with fixes; applying a fix makes it READY                                    |
| 7   | **SAP DRC**           | PINT AE UBL 2.1 builder with `cbc:UUID`, OAuth client, submit worker (atomic claim, retry/backoff, ERROR), push endpoint (token + systemid, SOAP parse, sha256 dedupe, company matching, mapping for SEND / TDD / MLS / incoming), exact SOAP reply, FTA lock (409), incoming documents | XML snapshot vs. golden files; worker with mocked DRC (success, 4xx, 5xx, timeout); push auth failures; each push kind from anonymized fixtures; duplicate push → success, not stored twice; 409 after verdict; unmatched push visible to SA only              | With a DRC mock (or SAP test tenant) a document goes READY → SUBMITTED → ACCEPTED via replayed pushes |
| 8   | **Frontend**          | UI kit, layout, all pages from section 3, role menus, company switcher, Ingest 3-step flow with pre-check, polling, Light/Dark/System toggle, Framer Motion, reduced motion                                                                                                             | component smoke tests where useful                                                                                                                                                                                                                             | Click through every page as each role; loading/empty/error states visible                             |
| 9   | **Testing**           | Complete isolation matrix (every role × every route × own/other company/other user), Playwright flows from `AGENTS.md`, bug fixes                                                                                                                                                       | API coverage target ≥ 85% on services/security **(decision)**                                                                                                                                                                                                  | `npm test` and `npm run test:e2e` green                                                               |
| 10  | **Security**          | Review against section 6, `npm audit`, ESLint security plugin clean, gitleaks scan, header check, dependency pinning                                                                                                                                                                    | security regression tests for every finding                                                                                                                                                                                                                    | Report with findings and fixes                                                                        |
| 11  | **Run it**            | Local run guide, seed demo data, live demo script (upload → fix → submit → push replay → locked)                                                                                                                                                                                        | –                                                                                                                                                                                                                                                              | Demo runs end to end on your PC                                                                       |

---

## 6. Security plan

### 6.1 Authentication flow

1. `POST /api/auth/login`: rate limit (5 / 15 min per IP + email hash) → look up by `emailHash` → `argon2.verify` (also on a dummy hash when the user is missing, so timing doesn't reveal accounts) → reject inactive user / suspended company with the same generic message → re-hash if `needsRehash` → issue access JWT (15 min, HS256, `iss`, `aud`, `sub`, `role`, `cid`, `tv`) and refresh token (random 32 bytes, 7 days, path `/api/auth/refresh`, SHA-256 stored) and a `csrf` cookie (readable by JS) → audit `auth.login`.
2. Every protected request: `verifyJwt` (cookie or Bearer; `algorithms: ['HS256']`, issuer, audience, expiry) → load user → check `status`, `tokenVersion`, company not suspended → `req.user = { id, role, companyId }`.
3. Access token expires → the frontend client calls `/api/auth/refresh` once and retries. Refresh rotates the token; presenting an already-rotated token revokes the whole family and bumps `tokenVersion` (theft detection).
4. Logout revokes the refresh token and clears cookies; logout-all, password change, deactivation and company suspension bump `tokenVersion`, so every outstanding access token dies within one request.

Cookies: `HttpOnly` (access, refresh), `Secure` (via `COOKIE_SECURE`, true in production), `SameSite=Strict`. The frontend is served from the same origin as the API (Vite proxy in dev, reverse proxy in production), so CORS stays closed.

### 6.2 Role checks and isolation

- `requireRole(...)` on every router, checked on the server. Menus are convenience only.
- `scopeFilter(req.user, companyId)` merged into **every** query, including by-id lookups, counts, aggregates, updates and deletes. A lint-style test greps services for `Model.find/findOne/updateOne/aggregate…` calls that don't use the scoped repository helper **(decision: a small `scopedRepo(model, req.user)` wrapper makes forgetting harder)**.
- `companyId` and `ownerId` are never accepted from the client (Zod schemas don't contain them); writes set them from `req.user`/API key. `?companyId=` is read only when `role === 'superadmin'`.
- Out-of-scope record → 404; wrong role → 403.
- `user` role: list, detail, counts, search, export, history, audit all filtered by `ownerId`. ERP-owned and incoming documents never match a user's filter.
- Super admin actions inside a company are audited with `companyId` set and the super admin as actor.
- Isolation test matrix (phase 9): for each route × each role × {own, same-company-other-user, other-company} → expected 200/403/404.

### 6.3 Encryption and hashing

- One module, `security/crypto.ts`: AES-256-GCM, 12-byte random IV per value, stored `{ v, iv, tag, data }`. Key ring = `USER_DATA_KEY` (current version) + `USER_DATA_KEYS_OLD`. Decrypts with the version on the value; re-encrypts on next save. GCM tag failure throws and logs only the record id.
- Encrypted: user name, email, phone; company DRC client ID/secret. Hashed: passwords (argon2id), email lookup (HMAC + pepper), API keys (HMAC + pepper), refresh tokens (SHA-256).
- Decryption only in services, only for allowed viewers; lists return masked email (`j***@domain.ae`).

### 6.4 Secrets

- Only `config.ts` reads `process.env` (enforced by ESLint `no-restricted-properties`); missing or weak values (JWT secret < 32 bytes, key not 32 bytes, password < 12) stop the app at start.
- `.env` git-ignored; `.env.example` has names only. gitleaks runs before each release.
- Logs (pino) redact `authorization`, `cookie`, `set-cookie`, `password*`, `*Secret`, `apiKey`, `x-api-key`, `token`, and any base64 longer than 200 chars.
- MongoDB app user has least privilege (no delete on `auditLogs`, no admin roles).

### 6.5 Main risks and how each is handled

| Risk                                                   | Handling                                                                                                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cross-company data leak (forgotten scope)              | `scopedRepo` wrapper, 404 policy, isolation test matrix for every route and role                                                                             |
| User sees colleagues' uploads                          | `ownerId` in `scopeFilter` for `user`; same filter on dashboard aggregates, export, audit, history                                                           |
| Duplicate-number check reveals another user's document | Message says only "This document number already exists in your company" without owner or link; accepted as minimal, company-internal disclosure **(see Q4)** |
| Privilege escalation (admin creates admin, moves user) | Zod schemas exclude `companyId`; service rules; tests                                                                                                        |
| JWT forgery / alg confusion                            | HS256 only, issuer/audience checks, 32+ byte secret, `tokenVersion` revocation                                                                               |
| Stolen refresh token                                   | Rotation + reuse detection → revoke family and all sessions                                                                                                  |
| CSRF                                                   | SameSite=Strict + double-submit token on all state-changing browser requests                                                                                 |
| Brute force / credential stuffing                      | Rate limit per IP + email, generic message, argon2id cost, dummy verify for unknown users                                                                    |
| Forged DRC push                                        | Secret path token (constant-time compare) + `systemid` allow-list; 401 and log line, nothing stored; recommend IP allow-list at the reverse proxy            |
| Replayed DRC push                                      | sha256 dedupe, still reply SUCCESS                                                                                                                           |
| Changing a document after the FTA verdict              | `lockedAt` checked in the service and in the update query (`lockedAt: null`) → 409                                                                           |
| Race: two workers submit the same document             | Atomic `findOneAndUpdate` claim with `lockedUntil`; `uuid` unique; DRC also dedupes by UUID                                                                  |
| XXE / billion laughs in UBL or SOAP                    | Parser with DTD and external entities disabled, size limits                                                                                                  |
| NoSQL injection                                        | `express-mongo-sanitize`, Zod strict schemas, no raw query objects from clients                                                                              |
| CSV/Excel formula injection                            | Escape cells starting with `=`, `+`, `-`, `@` on export                                                                                                      |
| Malicious uploads (zip bombs in XLSX, huge files)      | 10 MB limit, row cap (e.g. 5,000), streaming parse with limits, MIME + magic-byte checks; files not stored                                                   |
| Audit tampering                                        | Pre-hooks block update/delete; DB user has no delete; no admin endpoint to edit                                                                              |
| Secrets in logs                                        | pino redaction list + tests that assert redaction                                                                                                            |
| Key loss / rotation                                    | Versioned key ring; documented rotation procedure; backups keep the key ring separately from the DB                                                          |
| Vulnerable dependencies                                | `npm audit` + ESLint security plugin in CI; lockfile committed                                                                                               |

---

## 7. Open questions — DECIDED

All six were accepted as recommended on 2026-12-03 (the user said "accept your recommended answers").

1. **Q1 — Auto-submit: DECIDED.** The worker takes only `QUEUED` documents. A per-company `autoSubmit` setting (default on for ERP documents, off for uploads) moves `READY` → `QUEUED` automatically; otherwise a person clicks Submit. **Note:** this changes the worker rule written in `AGENTS.md` ("takes `READY`/`QUEUED`"); `AGENTS.md` is not edited here and should be updated by its owner.
2. **Q2 — DRC credentials: DECIDED.** Per-company settings are required in production. Env `DRC_*` values are a fallback for local and demo use only.
3. **Q3 — Super admin uploads: DECIDED.** A super admin must pick a company before uploading. The documents are owned by the super admin inside that company (visible to its admins and controllers).
4. **Q4 — Duplicate across users: DECIDED.** A number that another user already has is rejected as a duplicate with a neutral message that does not show the owner.
5. **Q5 — MongoDB: DECIDED.** Local MongoDB 7 Community as a single-node replica set (needed for transactions). Tests use `mongodb-memory-server` in replica-set mode.
6. **Q6 — SAP DRC access: DECIDED.** Build against a local DRC mock that records submissions and replays anonymized real pushes. Switch to the real tenant in phase 7.

### 1.11 Phase 2 decisions (recorded during the build)

- `refreshTokens`: the index `{ companyId, userId, revokedAt }` replaces `{ userId, revokedAt }`, so every
  collection has a `companyId`-first index as AGENTS.md requires. The TTL index on `expiresAt` is unchanged.
- `USER_DATA_KEY_VERSION` (default 1) is an added setting: it names the version of the current key.
  `USER_DATA_KEYS_OLD` lists older keys as `version:base64key`.
- `companies.drc.autoSubmit` defaults to `false`; the per-source defaults from Q1 are set in phase 7.
- Documents' `uuid` is UUID-shaped and deterministic in the demo seed; the real derivation is in phase 7 (DRC_UUID_MODE).
- Demo logins and ERP API keys are generated per seed run and printed once. Nothing is stored in plain text.
- The audit log blocks update, replace, delete and bulk writes at model level; `backend/docs/DATABASE.md` shows the
  database-level grant that does the same.

### 1.12 Phase 3 decisions (auth)

- Access token: HS256 JWT, 15 minutes, claims `sub`, `role`, `cid`, `tv` (tokenVersion), `fam` (session family).
  `verifyJwt` checks signature (HS256 only), issuer, audience, expiry, active user, tokenVersion, suspended
  company, and that the session family still has a live refresh token (so logout takes effect at once).
- Refresh token: opaque 256-bit value, stored only as SHA-256. Rotated on every use with an atomic claim.
  Reusing a revoked token revokes every session of that user, bumps tokenVersion, and writes `auth.refresh_reuse`.
- Logout ends the session's family (found from the access token, even if it has expired). Logout-all bumps
  tokenVersion and revokes every refresh token. Password change does the same and gives the current session new tokens.
- CSRF: `GET /api/auth/csrf` sets the readable `csrf` cookie and returns the token. Every POST, PUT, PATCH and DELETE
  needs `X-CSRF-Token` equal to that cookie. Requests with an `Authorization` or `X-API-Key` header are exempt
  (no cookie is sent with them), and so is the DRC push route.
- Login rate limit: 5 attempts per 15 minutes per client address and e-mail, counted before the password check; 429 after that.
- Unknown e-mail, wrong password and inactive user all return the same 401 message. An unknown e-mail still runs an
  argon2 check against a dummy hash, so the response time is similar. A suspended company is reported (403) only
  after the password is correct.
- Cookies: `access_token` (path `/`) and `refresh_token` (path `/api/auth/refresh`) are HttpOnly and SameSite=Strict,
  and Secure when `COOKIE_SECURE=true`.

### 1.13 Phase 4 decisions (users, companies, ERP systems, DRC settings)

- Error codes: the API uses lowercase snake_case codes (`validation_failed`, `not_found`, `forbidden`, `duplicate`,
  `last_admin`, `self_action`), not the uppercase codes in section 2. Section 2 should be read with that mapping.
- Duplicate values (names, TRN, e-mail, ERP name) answer 409 `duplicate` with a generic message; the response never
  names the owner of the value.
- The users collection is scoped by company and by self, not by `scopeFilter`: users have no `ownerId`.
- Text search on users (`?q=`) decrypts names and e-mails and filters in memory, limited to 5,000 users per company.
- Last-admin rule: the last active admin of a company, and the last active superadmin, cannot be deactivated,
  deleted or demoted (409). Nobody can deactivate or delete their own account (409).
- Admins may manage controllers and users only. Superadmin accounts cannot be created or edited by a company admin,
  and their role is not changed through the API (400).
- Suspending a company ends every session of its users in the same transaction.
- Deferred to phase 7: `POST /api/v1/settings/drc/test` (needs the OAuth token fetch).
- Open: `mustChangePassword` is set and returned, but the API does not yet block other routes until the password is
  changed. The frontend (phase 8) redirects; server enforcement is added with the ingest routes.

### 1.14 Phase 5 decisions (ingest and ERP API)

- Upload and preview send the raw file as the request body; options are in the query string (`format`, `expectedSha256`,
  `duplicates`, `skipInvalid`, `submitValid`, `fileName`). Plan section 2.6 says multipart: this needs `multer` (not yet approved).
- JSON, CSV and UBL XML are supported. The XML reader is in-house and XXE-safe: DOCTYPE and ENTITY declarations are refused,
  only the five predefined and numeric entities are decoded. Excel (.xlsx) is NOT supported yet: it needs an Excel reader
  (`exceljs` proposed, not yet approved). The Excel template returns 404 `not_available`.
- Any invoice that fails the schema or normalization is `validation_failed`. Without `skipInvalid`, the whole file is refused
  (422) and nothing is saved. With `skipInvalid=true`, those invoices are counted and not saved.
  PLAN section 1.5 expects such invoices to be stored as VALIDATION_FAILED so they can be fixed in the cockpit: this is a
  deviation, to be revisited in phase 6 with the validation engine.
- Saved invoices are `READY` (or `QUEUED` with `submitValid=true`). Business rules (phase 6) do not run yet.
- Duplicates: same company, country AE, seller TRN, type and number. A re-sent invoice replaces the existing one in place only
  while its status is VALIDATION_FAILED, READY or DISCARDED, it is not locked, and the caller may see it (a user: only its own
  documents; an ERP system: only its own). Otherwise the answer is `DUPLICATE` with a neutral message. Upload default:
  `duplicates=skip`. ERP default: replace.
- Order of checks on upload: sha256 of the file must equal `expectedSha256` (409 `file_changed`), then parse and check, then save.
- One transaction per upload and per ERP request. Each saved invoice gets one audit entry (`document.ingest`); a preview writes
  one `ingest.preview` entry and no document or batch.
- Limits: upload 10 MB, at most 5,000 invoices per file; ERP body 2 MB, at most 100 invoices per request.
- The company and owner come from the token (users, admins) or the API key (ERP). A `companyId` or `ownerId` in the body is
  refused by the strict schema. A superadmin must pick `companyId` in the query string.
- ERP API key: looked up by its keyed hash; a revoked key or a key of a suspended company answers 401 `api_key_invalid`.
  The response never says which of the two it was.
- Totals are computed in whole cents (no floating-point money); VAT is rounded half-up per line.

### 1.15 Phase 6 decisions (validation)

- Two levels of failure at ingest. Structural (schema, impossible date, negative or out-of-range number): the invoice
  cannot be stored, so an upload is refused (422) unless `skipInvalid=true`. Rule failures: stored with status
  `VALIDATION_FAILED` and the issues, so the user can fix them. This replaces the phase 5 shortcut (section 1.14).
- Storage guard: the TRN and endpoint validators in the database accept an invalid value only on a `VALIDATION_FAILED`
  document. A document that can be submitted (READY and later) must hold valid values; the database refuses otherwise.
- Rules (severity; `error` blocks submission, `warning` does not):
  - AE-TRN-SELLER (error; fix), AE-TRN-BUYER (error; fix), AE-TRN-BUYER-MISSING (warning)
  - AE-ENDPOINT-SELLER (error, missing), AE-ENDPOINT-BUYER-MISSING (warning), AE-ENDPOINT-SCHEME (error)
  - AE-ENDPOINT-COMPANY (warning: seller endpoint differs from the company's participant ID)
  - AE-CREDIT-REFERENCE (error), AE-CURRENCY (error: only AED), AE-PAYMENT-MEANS-MISSING (warning), AE-PAYMENT-MEANS (error: code not in the supported UNCL 4461 subset), AE-IBAN (warning)
  - AE-VAT-CATEGORY-RATE (error: S must be 5%, Z and E must be 0%)
  - COMMON-DATE-ORDER (error), COMMON-FUTURE-DATE (error), COMMON-SAME-PARTY (error), COMMON-ZERO-PAYABLE (warning, invoices only)
- Suggested fixes: only `strip-separators` (spaces and dashes removed from a seller or buyer TRN, only when 15 digits remain),
  as the README policy says. The server recomputes the value; the client names only the fix id. Party data, amounts and VAT
  are never changed automatically; the endpoint and payment means are fixed by a person through edit.
- Edit: `PATCH /api/v1/documents/:id` takes a partial invoice (strict schema), merges it with the stored invoice, normalizes,
  re-validates, and saves. Editable statuses: `VALIDATION_FAILED`, `READY`. A submitted document is 409 `not_editable`;
  a document with an FTA verdict or a lock is 409 `locked`. The UUID is fixed once the document exists.
- Cockpit subset implemented: `GET /api/v1/documents/:id` (no XML), `PATCH /:id`, `POST /:id/fixes/:fixId`. The list,
  submit, discard, XML and history endpoints come in phases 7 and 8. The ERP intake and the cockpit share the path
  `/api/v1/documents`: the X-API-Key header or the ERP POST selects the ERP intake, everything else the cockpit.
- Samples and templates now include a seller endpoint (`0235:<TIN>`). Without it, a document is `VALIDATION_FAILED`
  (AE-ENDPOINT-SELLER), as PINT AE requires.
- Not implemented (README rules with no input yet): CustomizationID and ProfileID checks (set by the XML builder in phase 7),
  the day-first date fix (dates are refused at ingest when they are not real dates), other currencies with a tax currency,
  and the declared-totals comparisons (rules 13 to 15): the input has no declared totals yet.

### 1.16 Phase 7 decisions (SAP DRC)

- **Protocol:** the document is sent as a SOAP envelope with a Standard Business Document Header (SBDH) to the Peppol Exchange service (`DRC_SUBMIT_PATH`, default `/cxf/PeppolSendDocumentTest`), with an OAuth client-credentials token. The send call only answers "received"; the outcome comes later as a push, so the worker never polls.
- **Ticket:** the SBDH instance ID (32 hex) is stored as `submission.drcMessageId`. Receipts carry it as `DocumentName`; the buyer MLS carries it as `DocumentReference/ID`.
- **UUID:** `DRC_UUID_MODE=hash` (default) writes the stored deterministic UUID; `instance` writes the SBDH instance ID. The `omit` mode of the reference is not offered (AGENTS: never omit `cbc:UUID`).
- **Settings:** a company's own DRC values win; empty fields fall back to the `DRC_*` environment values (PLAN Q2).
- **Worker:** claims one QUEUED document at a time with a 120 s lease; retryable failures (network, timeout, 429, 5xx) back off 2 s × 2^n up to 5 min, and become ERROR after 5 attempts; a DRC fault, any other 4xx, missing settings or a suspended company become ERROR at once. Success stores the XML that was sent and sets SUBMITTED.
- **Known gap:** if the process stops after DRC accepts a document but before the result is saved, the lease expires and the document is sent again. DRC is expected to reject the duplicate by UUID; this is not yet verified against a real tenant.
- **Push endpoint:** the push is stored first (sha256 unique), then mapped, then answered. The reply is `DcpPushServiceResponse` with `Status=SUCCESS`, or `FAILURE` with `Code=ERROR` for a body that cannot be read or processed. Nothing is stored for a bad token or systemid. Empty `DRC_PUSH_TOKEN` or `DRC_PUSH_SYSTEM_ID` refuses every push (stricter than the reference).
- **Company match:** by `AltPartnerId`, else `ReceiverId`, against `peppolParticipantId`. A suspended company gets FAILURE. No match: stored with no company, visible to super admins only.
- **Document match:** by DRC ticket first (receipts, MLS reference), then by number (`DocumentId`) inside the company.
- **Mapping:** delivery receipt (C3) → delivered; TDD receipt (C5) → TDD sent; buyer MLS AP/AB → delivered, RE → failed (status unchanged); FTA MLS AP → ACCEPTED, RE → REJECTED with one `FTA-<rule>` issue per rule, AB → status unchanged; DRC error → REJECTED (not after a verdict). Any FTA verdict (AP, AB or RE) locks the document, as AGENTS states. The first verdict stands.
- **Incoming invoices:** CREATE / Invoice is stored in `incomingDocuments` (read-only list for admins and controllers). Never submitted.
- **Reprocess:** a super admin can re-run the mapping of a stored push after a fix (`POST /pushes/:id/reprocess`).
- **Fixtures:** anonymized copies of six production pushes, plus reconstructed receipt headers (see `backend/tests/fixtures/drc/README.md`). The reference folder was read-only; its `.env` was not used.
- **Local DRC:** `src/drc/mockDrc.ts` (tests and `npm run drc:mock`); `npm run drc:replay` posts a saved push to the local API.
- **Not yet done in phase 7:** a real SAP DRC tenant has not been tested (PLAN Q6 chose the mock first). Cockpit list, discard, history and export, and the dashboard, come with phases 8 and 9.

### 1.17 Phase 7b decisions (Excel and file upload)

- **Packages (approved):** `exceljs` 4.4.0 (backend), `multer` 2.x with `@types/multer` (backend).
- **Audit:** `exceljs` 4.4.0 depends on `uuid` below 11.1.1 (moderate advisory: buffer bounds check in v3/v5/v6). exceljs only uses `uuid` v4, so the advisory's path is not reached, but the audit must be clean. The root `package.json` pins `uuid` to `^11.1.1` with an npm `overrides` entry (no new dependency). `npm audit --omit=dev` reports 0 vulnerabilities after the pin. Downgrading exceljs to 3.4.0 was the alternative npm offered and was not taken.
- **Excel layout:** sheet `Invoices`, row 1 is the header, same columns and rules as CSV. Every cell is read as text (Excel dates as YYYY-MM-DD, formula results, rich text plain). A missing sheet, a file that is not a workbook, or more than 20,000 rows is one file-level error with the sheet name and a fix.
- **Checked in full first:** numeric cells (quantity, unit price, VAT rate) and date cells (issue and due date) are checked per cell, for CSV and Excel alike. A problem gives sheet, row, column, value and fix, and the upload is refused with 422 with nothing saved. Blank rows are skipped but still counted, so the row numbers match the sheet.
- **Template:** `GET /api/v1/ingest/templates/xlsx` returns the same header and example line as the CSV template.
- **Multipart upload:** `POST /api/v1/ingest/preview` and `/upload` accept one file in the `file` field (multer, in memory, 10 MB). Anything over 10 MB gets 413 `file_too_large`. The format comes from `format=` or, failing that, from the file extension. The raw body still works.
- **Behaviour change:** the Excel template was 404 before; it now returns the file. A non-workbook sent as `format=xlsx` is reported in `fileErrors` (200) instead of being refused as an unknown format.

### 1.17a Old 53-column template (CSV and Excel)

- **Two templates, both accepted:** the 25-column template (the one downloaded) and the old 53-column template. Any file may use either set of names. The old names are mapped to the model names: `sellerTaxId`→`sellerTrn`, `buyerTaxId`→`buyerTrn`, `lineDescription`→`description`, `unit`→`unitCode`, `taxRate`→`vatRate`, `sellerState`→`sellerEmirate`, `buyerState`→`buyerEmirate`, `originalDocNumber`→`referencedInvoiceNumber`. `docType` `INV`/`CRN` is `invoice`/`creditNote`. An endpoint that is only the 10-digit TIN gets the `0235:` scheme.
- **Unknown columns never block a file.** They are listed in one warning line (`fileWarnings`), not one error per column.
- **Errors are grouped:** the page shows "N rows have errors", then each row with its column and message. Header and column problems sit behind "Show details".
- **New fields:** seller and buyer address (street, city, postal code, country), legal ID and authority, line discount, item code, `isService`, declared line VAT, transaction type (8 digits), customization and profile IDs, BIC, tax currency with its amount, declared totals. Postal code is optional.
- **Seller address and legal ID:** an error when the file has the address or legal ID columns (old template). Without those columns they are a warning only, so the 25-column template keeps working. The buyer's address and legal ID are not checked.
- **Arithmetic:** line VAT must equal the line net × rate, declared totals must match the calculated ones, and a discount cannot be negative or larger than quantity × unit price. Amounts are compared in whole cents with a one-cent tolerance for rounding.
- **Countries:** an address country must be an ISO 3166 code; the reserved codes (`AA`, `QM`–`QZ`, `XA`–`XZ`, `ZZ`) are refused.
- **In the XML:** address, legal ID, BIC, item code, line discount (AllowanceCharge), tax in the tax currency, and customization and profile IDs when given (they must be the PINT AE values). Transaction type, `isService` and the declared totals are stored and checked, but PINT AE has no element written here for them.
- **Document country:** the `country` column is the document's country and fills in the party address country when given.

### 1.18 Phase 8 decisions (frontend)

- **Stack as in AGENTS:** React 18, Vite, Tailwind, Framer Motion, react-router-dom 7, `@fontsource`. No chart library: the dashboard bars are plain elements.
- **API layer:** one request function (`src/api/client.ts`) adds the CSRF header and retries once after a refresh. Resource calls go to `/api/v1`; auth and health stay under `/api`. Pages never call `fetch` directly.
- **Company picker:** only a super admin's pick is sent (`?companyId=`); the API ignores it for everyone else.
- **Ingest:** three steps (select, pre-check, import). The browser checks extension, size (10 MB) and an empty file before sending. The import sends the file hash from the pre-check; a changed file is refused. Import is disabled while the file has errors.
- **New backend endpoints for the pages:** `GET /api/v1/documents` (scoped list with filters and paging, no XML or lines), `POST /:id/discard` (only before SUBMITTED), `GET /:id/history` (audit entries and DRC pushes in time order), `GET /api/v1/audit` (scoped; a user sees only entries about its own documents), `GET /api/v1/dashboard/stats`.
- **Polling:** the document page refreshes every `VITE_POLL_INTERVAL_MS` while the status is QUEUED or SUBMITTED.
- **Browser tests:** `frontend/e2e` runs against an API started by `npm run e2e:server` (in-memory MongoDB replica set, fixed known accounts, development only) and the Vite dev server. Ten tests: sign-in, theme, upload with a wrong value (row and column shown, nothing imported), user isolation, and a click-through of each role's menu.
- **Not built in phase 8 (listed so they are not assumed):** attachments (list, add, download, remove); bulk actions and CSV or XLSX export; discarding from the list; editing invoice lines (lines are read only in the edit form); the status pipeline (only the status badge); the incoming detail beyond a summary (no XML tab, no review action); the change-password page and the forced change on first sign-in (the API exists, the UI does not); the animated colour change on the status badge (it fades in but does not transition colour); the audit drawer.

### 1.19 Phase 9 decisions (testing)

- **Coverage tool (new dev dependency):** `@vitest/coverage-v8` 5.1.2 (same version as Vitest), added to the backend. The PLAN asks for a coverage target but does not name a tool. The threshold is enforced in `backend/vitest.config.ts`: lines, functions and statements 85%, branches 70%, for `services`, `security`, `validation`, `ingest`, `drc` and `workers`.
- **Isolation matrix:** `backend/tests/matrix.test.ts` runs seven actors (super admin; admin, controller and two users of company A; admin and user of company B) against company A's records (own document, colleague's document, uploads, ERP system, users, push, incoming) and company B's. Every cell states the expected status. Rows that change data assert only the actors outside the scope, because the first in-scope actor changes the record.
- **Users routes:** every signed-in user may read and edit its own record (PLAN 2.4). A colleague is not visible to a user or controller: 404 from the service. The matrix states this rule.
- **Browser flows (AGENTS):** `frontend/e2e` now has 14 tests. They cover super admin creates a company and its admin; admin creates a controller and a user; an Excel file with a wrong value is refused and the corrected file imports; a document is fixed in one click, submitted to the local DRC mock, and accepted after a replayed FTA push; plus sign-in, theme, isolation, and a click-through of each role's menu. The e2e server runs the submit worker against the DRC mock (`backend/src/scripts/e2eServer.ts`).
- **Bugs fixed in phase 9:**
  1. Submit accepted a READY document with no buyer endpoint; the worker then set it to ERROR with no explanation. The rule stays a warning (PLAN decision). Submit now refuses with 409 `not_sendable` and a message. **Decision for the owner:** whether a missing buyer endpoint should be an error at validation instead.
  2. The users list showed an empty email (the list returns the masked address, and the screen read the full field).
  3. The upload result read a `summary` the API does not return, so the screen crashed after Import. It now reads `batch.counts`.
  4. Every resource call from the browser used `/api/...` instead of `/api/v1/...` and failed with 404. Found by the browser tests.
  5. (Found while adding the Phase 8 tests.) A user's audit trail included its own sign-in events. Users now see document entries only (AGENTS).
- **Known gaps after phase 9:** the duplicate-send risk after a crash between DRC accepting a document and the result being saved (phase 7 note) is not covered by a test; workers coverage is 74% of statements.

### 1.20 Phase 10 review (security)

Tools and results at the time of the review:

- `npm audit` (all dependencies, including dev): 0 vulnerabilities.
- ESLint with the security plugin: clean (no errors, no warnings).
- gitleaks 8.30.1 on git history and on the working tree: clean after the allowlist in `.gitleaks.toml`. The allowlist covers only the fake test values listed there (names begin with `test-`, `e2e-only-`, or are listed explicitly).
- Headers: helmet headers present (CSP, nosniff); no `X-Powered-By`; CORS closed to other origins.

Findings and fixes:

1. **Temporary passwords were never enforced on the server.** `mustChangePassword` was stored but not checked, so a temporary password worked indefinitely. Fixed: `verifyJwt` refuses every route except change-password, me and logout with `403 password_change_required`. The frontend sends the user to a change-password page first.
2. **Zip bomb in Excel uploads.** A small `.xlsx` could unpack to gigabytes before any check. Fixed: `ingest/zipGuard.ts` reads the zip central directory first and refuses an unpacked total above 50 MB, a compression ratio above 100:1, a non-zip file, and ZIP64 archives.
3. **Log redaction gaps.** Nested secrets (`body.nested.apiKey`) were not redacted, and temporary or current passwords and set-cookie headers were missing. Fixed: the redaction list now covers those paths, with a test that captures real log output.
4. **Test fixtures matched the secret scanner.** The fake values are allowlisted by exact pattern, not by directory, so a real secret in a test file would still be reported.

Regression tests: `backend/tests/security.test.ts` (11 tests) covers headers, CORS, body limits, NoSQL operators, error shape, temporary passwords, log redaction and the zip guard.

Not covered by a test yet: export escaping (no export endpoint exists yet); attachments (not built); the duplicate-send risk after a crash mid-send (see 1.16).
