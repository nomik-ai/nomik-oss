// 🌱 Database seed — idempotent QA users. Run with `pnpm seed`.
// Inserts directly into auth.users (bcrypt-hashed). Safe to re-run (ON CONFLICT DO NOTHING).
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { Pool } from 'pg';
import { createLogger } from '@nomik/platform';

const logger = createLogger({ service: 'accounts-api-seed' });

interface SeedUser {
  email: string;
  password: string;
  display_name: string;
  role: 'admin' | 'user';
}

const SEED_USERS: SeedUser[] = [
  { email: 'admin@agentworkspace.dev', password: 'Admin123!Pass', display_name: 'Admin User', role: 'admin' },
  { email: 'qa@agentworkspace.dev', password: 'Qa123!Pass', display_name: 'QA User', role: 'user' },
];

function buildPool(): Pool {
  if (process.env.DATABASE_URL) return new Pool({ connectionString: process.env.DATABASE_URL });
  return new Pool({
    host: process.env.POSTGRES_HOST || 'localhost',
    port: parseInt(process.env.POSTGRES_PORT || '15432', 10),
    database: process.env.POSTGRES_DB || 'agentworkspace_auth',
    user: process.env.POSTGRES_USER || 'agentworkspace',
    password: process.env.POSTGRES_PASSWORD || 'postgres',
  });
}

async function seed(): Promise<void> {
  const pool = buildPool();
  try {
    for (const u of SEED_USERS) {
      const passwordHash = await bcrypt.hash(u.password, 12);
      const res = await pool.query(
        `INSERT INTO auth.users (email, password_hash, display_name, role, is_email_verified)
         VALUES ($1, $2, $3, $4, true)
         ON CONFLICT (email) DO NOTHING`,
        [u.email, passwordHash, u.display_name, u.role]
      );
      logger.info(res.rowCount ? 'seed.user.created' : 'seed.user.exists', { email: u.email });
    }
    logger.info('seed.complete');
  } finally {
    await pool.end();
  }
}

seed()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    logger.error('seed.failed', { err: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  });
