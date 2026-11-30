import { describe, expect, it } from 'vitest';
import { cleanupExpiredOperationalRecords } from '../functions/lib/radian-api/retention-cleanup';
import { openTestDatabase } from './support/opengym-d1';

describe('retención de registros operativos', () => {
  it('purga por lotes, conserva claves dentro de su ventana y no toca trabajos activos', async () => {
    const { database, d1 } = openTestDatabase();
    try {
      const now = '2026-11-18T12:00:00.000Z';
      for (let index = 0; index < 25; index++) database.prepare(
        'INSERT INTO gym_sync_receipts (account_id, operation_id, fingerprint, revision, write_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('account-a', `old-${index}`, 'fingerprint', 1, `write-${index}`, '2026-01-01T00:00:00.000Z');
      database.prepare(
        'INSERT INTO gym_sync_receipts (account_id, operation_id, fingerprint, revision, write_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('account-a', 'recent', 'fingerprint', 1, 'write-recent', '2026-10-29T12:00:00.000Z');
      database.prepare('INSERT INTO gym_pair_tombstones (pair_id, revoked_at, retain_until) VALUES (?, ?, ?), (?, ?, ?)')
        .run('expired', '2025-01-01', '2026-01-01', 'retained', '2026-01-01', '2027-01-01');
      database.prepare(`INSERT INTO gym_durable_jobs
        (job_id, account_id, owner_type, owner_key, job_type, idempotency_key, status, payload_json, attempt, run_at, created_at, updated_at)
        VALUES (?, ?, 'account', ?, 'push', ?, ?, '{}', 0, ?, ?, ?), (?, ?, 'account', ?, 'push', ?, ?, '{}', 0, ?, ?, ?)`)
        .run('terminal-old', 'account-a', 'account-a', 'terminal-old', 'succeeded', now, '2026-01-01', '2026-01-01',
          'active-old', 'account-a', 'account-a', 'active-old', 'queued', now, '2026-01-01', '2026-01-01');

      const first = await cleanupExpiredOperationalRecords(d1, now, 10);
      expect(first.byTable.gym_sync_receipts).toBe(10);
      expect(first.byTable.gym_pair_tombstones).toBe(1);
      expect(first.byTable.gym_durable_jobs).toBe(1);
      expect(database.prepare('SELECT COUNT(*) AS count FROM gym_sync_receipts WHERE operation_id LIKE ?').get('old-%'))
        .toEqual({ count: 15 });
      expect(database.prepare('SELECT COUNT(*) AS count FROM gym_sync_receipts WHERE operation_id = ?').get('recent'))
        .toEqual({ count: 1 });
      expect(database.prepare('SELECT job_id, status FROM gym_durable_jobs ORDER BY job_id').all())
        .toEqual([{ job_id: 'active-old', status: 'queued' }]);

      const next = await cleanupExpiredOperationalRecords(d1, now, 10);
      expect(next.byTable.gym_sync_receipts).toBe(10);
      expect(database.prepare('SELECT COUNT(*) AS count FROM gym_sync_receipts WHERE operation_id LIKE ?').get('old-%'))
        .toEqual({ count: 5 });
    } finally { database.close(); }
  });

  it('purga solicitudes/códigos/tokens/clientes MCP caducados, códigos de reinicio de contraseña y propuestas terminales del Coach', async () => {
    const { database, d1 } = openTestDatabase();
    try {
      const now = '2026-11-18T12:00:00.000Z';

      database.prepare('INSERT INTO mcp_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?)')
        .run(
          'client-orphan-old', 'Orphan Old', '["https://app.example/cb"]', '2026-09-01T00:00:00.000Z',
          'client-orphan-new', 'Orphan New', '["https://app.example/cb"]', '2026-11-10T00:00:00.000Z',
          'client-active', 'Active Client', '["https://app.example/cb"]', '2026-09-01T00:00:00.000Z',
        );

      database.prepare(
        `INSERT INTO mcp_authorization_requests
         (id, client_id, user_id, redirect_uri, code_challenge, scope, state, csrf_token_hash, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?), (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      ).run(
        'req-expired', 'client-orphan-old', 'account-a', 'https://app.example/cb', 'x'.repeat(43), 'read', 'csrf-1', '2026-11-18T11:00:00.000Z',
        'req-active', 'client-active', 'account-a', 'https://app.example/cb', 'y'.repeat(43), 'read', 'csrf-2', '2026-11-18T13:00:00.000Z',
      );

      database.prepare(
        `INSERT INTO mcp_authorization_codes
         (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, created_at, expires_at, used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'code-expired', 'client-orphan-old', 'account-a', 'https://app.example/cb', 'x'.repeat(43), 'read', '2026-11-01T00:00:00.000Z', '2026-11-01T01:00:00.000Z', null,
        'code-used-old', 'client-orphan-old', 'account-a', 'https://app.example/cb', 'x'.repeat(43), 'read', '2026-10-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-10-01T00:05:00.000Z',
        'code-active', 'client-active', 'account-a', 'https://app.example/cb', 'y'.repeat(43), 'read', '2026-11-18T11:55:00.000Z', '2026-11-18T12:15:00.000Z', null,
      );

      database.prepare(
        `INSERT INTO mcp_tokens
         (token_hash, token_type, client_id, user_id, scope, created_at, expires_at, revoked_at)
         VALUES (?, 'access', ?, ?, 'read', ?, ?, ?), (?, 'refresh', ?, ?, 'read', ?, ?, ?), (?, 'access', ?, ?, 'read', ?, ?, ?)`,
      ).run(
        'tok-expired', 'client-orphan-old', 'account-a', '2026-10-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', null,
        'tok-revoked-old', 'client-orphan-old', 'account-a', '2026-10-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', '2026-10-02T00:00:00.000Z',
        'tok-active', 'client-active', 'account-a', '2026-11-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z', null,
      );

      database.prepare('INSERT INTO users (id, display_name, created_at) VALUES (?, ?, ?), (?, ?, ?)')
        .run('account-c', 'Cora', '2026-01-01T00:00:00.000Z', 'account-d', 'Dina', '2026-01-01T00:00:00.000Z');
      database.prepare(
        `INSERT INTO gym_password_reset_codes (account_id, code_hash, expires_at, created_at, used_at)
         VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)`,
      ).run(
        'account-a', 'hash-exp', '2026-11-10T00:00:00.000Z', '2026-11-09T00:00:00.000Z', null,
        'account-c', 'hash-used-old', '2027-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z',
        'account-d', 'hash-active', '2026-11-19T00:00:00.000Z', '2026-11-18T11:00:00.000Z', null,
      );

      database.prepare(
        `INSERT INTO gym_durable_jobs
         (job_id, account_id, owner_type, owner_key, job_type, idempotency_key, status, payload_json, attempt, run_at, created_at, updated_at)
         VALUES (?, ?, 'account', ?, 'coach', ?, 'succeeded', '{}', 0, ?, ?, ?),
                (?, ?, 'account', ?, 'coach', ?, 'succeeded', '{}', 0, ?, ?, ?),
                (?, ?, 'account', ?, 'coach', ?, 'succeeded', '{}', 0, ?, ?, ?)`,
      ).run(
        'job-prop-old', 'account-a', 'account-a', 'k-1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
        'job-prop-recent', 'account-c', 'account-c', 'k-2', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z',
        'job-prop-pending', 'account-d', 'account-d', 'k-3', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z',
      );
      database.prepare(
        `INSERT INTO gym_coach_proposals
         (account_id, proposal_id, job_id, status, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, 'accepted', '{}', ?, ?),
                (?, ?, ?, 'dismissed', '{}', ?, ?),
                (?, ?, ?, 'pending', '{}', ?, ?)`,
      ).run(
        'account-a', 'prop-old', 'job-prop-old', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
        'account-c', 'prop-recent', 'job-prop-recent', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z',
        'account-d', 'prop-pending', 'job-prop-pending', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
      );

      const cleaned = await cleanupExpiredOperationalRecords(d1, now, 50);
      expect(cleaned.byTable.mcp_authorization_requests).toBe(1);
      expect(cleaned.byTable.mcp_authorization_codes).toBe(2);
      expect(cleaned.byTable.mcp_tokens).toBe(2);
      expect(cleaned.byTable.mcp_clients).toBe(1);
      expect(cleaned.byTable.gym_password_reset_codes).toBe(2);
      expect(cleaned.byTable.gym_coach_proposals).toBe(1);

      expect(database.prepare('SELECT id FROM mcp_authorization_requests').all()).toEqual([{ id: 'req-active' }]);
      expect(database.prepare('SELECT code_hash FROM mcp_authorization_codes').all()).toEqual([{ code_hash: 'code-active' }]);
      expect(database.prepare('SELECT token_hash FROM mcp_tokens').all()).toEqual([{ token_hash: 'tok-active' }]);
      expect(database.prepare('SELECT client_id FROM mcp_clients ORDER BY client_id').all())
        .toEqual([{ client_id: 'client-active' }, { client_id: 'client-orphan-new' }]);
      expect(database.prepare('SELECT account_id FROM gym_password_reset_codes').all()).toEqual([{ account_id: 'account-d' }]);
      expect(database.prepare('SELECT proposal_id FROM gym_coach_proposals ORDER BY proposal_id').all())
        .toEqual([{ proposal_id: 'prop-pending' }, { proposal_id: 'prop-recent' }]);
    } finally { database.close(); }
  });
});
