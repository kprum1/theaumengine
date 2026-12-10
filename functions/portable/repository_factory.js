'use strict';

const { createFirestoreRepository } = require('../lib/firestore_repository');
const { createPostgresRepository } = require('../lib/postgres_repository');

function resolvePortableDbBackend(env = process.env) {
  const raw = String(env.PORTABLE_DB_BACKEND || (env.DATABASE_URL ? 'postgres' : 'firestore')).trim().toLowerCase();
  if (raw === 'postgres' || raw === 'postgresql' || raw === 'pg' || raw === 'rds') {
    return 'postgres';
  }
  return 'firestore';
}

function createPortableRuntime({ env = process.env, pgPool = null, firebaseAdmin = null } = {}) {
  const dbBackend = resolvePortableDbBackend(env);

  if (dbBackend === 'postgres') {
    let pool = pgPool;
    if (!pool) {
      let pgMod;
      try {
        // Optional peer module when running the standalone AWS/Docker PostgreSQL runtime
        pgMod = require('pg');
      } catch (_) {
        throw new Error('PORTABLE_DB_BACKEND=postgres requires the "pg" npm package or an injected pgPool.');
      }
      const { Pool } = pgMod;
      pool = new Pool({
        connectionString: env.DATABASE_URL,
        ssl: String(env.PGSSL || '').toLowerCase() === 'require' ? { rejectUnauthorized: true } : undefined,
        max: Number(env.PG_POOL_MAX || 20),
      });
    }
    return {
      dbBackend: 'postgres',
      repo: createPostgresRepository(pool, { env }),
      firebaseAuth: firebaseAdmin?.auth ? firebaseAdmin.auth() : null,
      pgPool: pool,
    };
  }

  const admin = firebaseAdmin || require('firebase-admin');
  if (!admin.apps.length) {
    admin.initializeApp();
  }
  const db = admin.firestore();
  return {
    dbBackend: 'firestore',
    repo: createFirestoreRepository(db, { env }),
    firebaseAuth: admin.auth(),
    pgPool: null,
  };
}

module.exports = {
  resolvePortableDbBackend,
  createPortableRuntime,
};
