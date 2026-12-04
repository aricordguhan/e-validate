# Database setup (local)

The app uses MongoDB 7 as a **single-node replica set**. Transactions (batch ingest, company creation,
seeding) need a replica set. Tests use an in-memory replica set (`mongodb-memory-server`), so they do not
need a server installed.

## 1. Install and start MongoDB 7 Community (Windows)

1. Install **MongoDB 7 Community Server** from mongodb.com (MSI). Optional: install MongoDB Compass.
2. Create a data folder, for example `C:\data\db`.
3. Start the server as a replica set (keep the window open):

   ```powershell
   mongod --replSet rs0 --dbpath C:\data\db --bind_ip 127.0.0.1 --port 27017
   ```

4. In a second window, connect with `mongosh` and initialise the set once:

   ```js
   rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: '127.0.0.1:27017' }] });
   ```

5. `backend/.env` then uses:

   ```
   MONGODB_URI=mongodb://127.0.0.1:27017/ecm?replicaSet=rs0
   ```

## 2. Seed demo data

```powershell
Copy-Item backend\.env.example backend\.env   # then fill in every value
npm run seed
```

The seed runs only when the `users` collection is empty. It creates the superadmin from
`SUPERADMIN_INITIAL_EMAIL` / `SUPERADMIN_INITIAL_PASSWORD`, and two **fictional** demo companies
(Demo Trading A LLC, Demo Logistics B LLC) with an admin, a controller, two users, an ERP system and
eight documents covering every status. Demo logins and API keys are printed **once**.

## 3. Application database user (production)

The app connects with a dedicated user, never the administrator. Its privileges are per collection, so
`auditLogs` can only be read and inserted into (no update, no remove). The model also blocks updates and
deletes in code; the database role is the second lock.

Run as an administrator in `mongosh` and replace the password:

```js
use ecm
db.createRole({
  role: "ecmAppWrite",
  privileges: [
    { resource: { db: "ecm", collection: "companies" }, actions: ["find", "insert", "update", "remove"] },
    { resource: { db: "ecm", collection: "users" }, actions: ["find", "insert", "update", "remove"] },
    { resource: { db: "ecm", collection: "refreshTokens" }, actions: ["find", "insert", "update", "remove"] },
    { resource: { db: "ecm", collection: "erpSystems" }, actions: ["find", "insert", "update", "remove"] },
    { resource: { db: "ecm", collection: "documents" }, actions: ["find", "insert", "update", "remove"] },
    { resource: { db: "ecm", collection: "batches" }, actions: ["find", "insert", "update", "remove"] },
    { resource: { db: "ecm", collection: "drcPushes" }, actions: ["find", "insert", "update", "remove"] },
    { resource: { db: "ecm", collection: "incomingDocuments" }, actions: ["find", "insert", "update", "remove"] },
    { resource: { db: "ecm", collection: "auditLogs" }, actions: ["find", "insert"] }
  ],
  roles: []
})
db.createUser({ user: "ecm_app", pwd: passwordPrompt(), roles: [{ role: "ecmAppWrite", db: "ecm" }] })
```

The app connection string (`MONGODB_URI`) uses `ecm_app`. Transactions still need the replica set from step 1.
