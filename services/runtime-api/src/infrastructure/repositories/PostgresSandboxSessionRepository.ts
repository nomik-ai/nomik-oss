// 🟡 INFRASTRUCTURE LAYER - PostgreSQL Sandbox Session Repository (Production Implementation)

import { PoolClient } from 'pg';
import { SandboxSession, SandboxSessionId, SessionStatus, createSessionId, SessionConfiguration } from '../../domain/entities/SandboxSession';
import { SandboxSessionRepository } from '../../domain/repositories/SandboxSessionRepository';
import { Database, createLogger } from '@nomik/platform';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'PostgresSandboxSessionRepository' });

interface SessionRecord {
  id: string;
  agent_id: string;
  sandbox_id: string;
  status: string;
  container_id: string | null;
  pty_id: string | null;
  shell: string;
  working_directory: string;
  terminal_cols: number;
  terminal_rows: number;
  environment: any;
  connection_count: number;
  user_id: string | null;
  workspace_id: string | null;
  last_activity: Date;
  created_at: Date;
  updated_at: Date;
}

export class PostgresSandboxSessionRepository implements SandboxSessionRepository {
  constructor(private readonly databaseConnection: Database) {}

  async save(session: SandboxSession): Promise<void> {
    const client = await this.databaseConnection.getClient();
    try {
      await client.query('BEGIN');

      // WS-ISO PR3d: workspace_id comes from the request's RLS context so the FORCE
      // INSERT policy (workspace_id = current_setting('app.current_workspace')) is
      // automatically satisfied. user_id stays on the entity (audit attribution).
      const query = `
        INSERT INTO sandbox_sessions (
          id, agent_id, sandbox_id, status, container_id, pty_id,
          shell, working_directory, terminal_cols, terminal_rows, environment,
          user_id, workspace_id
        ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10, $11, $12::uuid,
                  current_setting('app.current_workspace', true)::uuid)
        ON CONFLICT (id) DO UPDATE SET
          status = EXCLUDED.status,
          container_id = EXCLUDED.container_id,
          pty_id = EXCLUDED.pty_id,
          terminal_cols = EXCLUDED.terminal_cols,
          terminal_rows = EXCLUDED.terminal_rows,
          environment = EXCLUDED.environment,
          updated_at = CURRENT_TIMESTAMP
      `;

      const values = [
        session.id.value,
        session.agentId,
        session.sandboxId,
        session.status,
        session.containerId || null,
        session.ptyId || null,
        session.configuration.shell,
        session.configuration.workingDirectory,
        session.configuration.dimensions.cols,
        session.configuration.dimensions.rows,
        JSON.stringify(session.configuration.environment),
        session.userId || null
      ];

      await client.query(query, values);

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw new Error(`Failed to save session: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async findById(id: SandboxSessionId): Promise<SandboxSession | null> {
    const client = await this.databaseConnection.getClient();
    try {
      const result = await client.query(
        'SELECT * FROM sandbox_sessions WHERE id = $1::uuid',
        [id.value]
      );

      if (result.rows.length === 0) {
        return null;
      }

      return this.mapToSession(result.rows[0]);
    } catch (error) {
      throw new Error(`Failed to find session by ID: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async update(session: SandboxSession): Promise<void> {
    const client = await this.databaseConnection.getClient();
    try {
      const query = `
        UPDATE sandbox_sessions SET
          status = $1,
          container_id = $2,
          pty_id = $3,
          shell = $4,
          working_directory = $5,
          terminal_cols = $6,
          terminal_rows = $7,
          environment = $8,
          last_activity = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $9::uuid
      `;

      const values = [
        session.status,
        session.containerId || null,
        session.ptyId || null,
        session.configuration.shell,
        session.configuration.workingDirectory,
        session.configuration.dimensions.cols,
        session.configuration.dimensions.rows,
        JSON.stringify(session.configuration.environment),
        session.id.value
      ];

      const result = await client.query(query, values);

      if (result.rowCount === 0) {
        throw new Error(`Session ${session.id.value} not found for update`);
      }
    } catch (error) {
      throw new Error(`Failed to update session: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async delete(id: SandboxSessionId): Promise<void> {
    const client = await this.databaseConnection.getClient();
    try {
      await client.query('DELETE FROM sandbox_sessions WHERE id = $1::uuid', [id.value]);
    } catch (error) {
      throw new Error(`Failed to delete session: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async findAll(limit?: number, offset?: number): Promise<SandboxSession[]> {
    const client = await this.databaseConnection.getClient();
    try {
      let query = 'SELECT * FROM sandbox_sessions ORDER BY created_at DESC';
      const params: any[] = [];

      if (limit !== undefined) {
        query += ` LIMIT $${params.length + 1}`;
        params.push(limit);
      }

      if (offset !== undefined) {
        query += ` OFFSET $${params.length + 1}`;
        params.push(offset);
      }

      const result = await client.query(query, params);
      return result.rows.map(row => this.mapToSession(row));
    } catch (error) {
      throw new Error(`Failed to find sessions: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  // Workspace-scoped sibling of findAll. The explicit `workspace_id = $1` predicate
  // is the tenant boundary — it does NOT rely on RLS (inert here; see the interface
  // doc + INCIDENT-2026-05-29). Every request-context caller MUST use this.
  async findByWorkspace(workspaceId: string, limit?: number, offset?: number): Promise<SandboxSession[]> {
    const client = await this.databaseConnection.getClient();
    try {
      let query = 'SELECT * FROM sandbox_sessions WHERE workspace_id = $1::uuid ORDER BY created_at DESC';
      const params: any[] = [workspaceId];

      if (limit !== undefined) {
        query += ` LIMIT $${params.length + 1}`;
        params.push(limit);
      }

      if (offset !== undefined) {
        query += ` OFFSET $${params.length + 1}`;
        params.push(offset);
      }

      const result = await client.query(query, params);
      return result.rows.map(row => this.mapToSession(row));
    } catch (error) {
      throw new Error(`Failed to find sessions by workspace: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async findByAgentId(agentId: string): Promise<SandboxSession[]> {
    const client = await this.databaseConnection.getClient();
    try {
      const result = await client.query(
        'SELECT * FROM sandbox_sessions WHERE agent_id = $1::uuid ORDER BY created_at DESC',
        [agentId]
      );

      return result.rows.map(row => this.mapToSession(row));
    } catch (error) {
      throw new Error(`Failed to find sessions by agent ID: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async findActiveByAgentId(agentId: string): Promise<SandboxSession[]> {
    const client = await this.databaseConnection.getClient();
    try {
      const result = await client.query(
        `SELECT * FROM sandbox_sessions
         WHERE agent_id = $1 AND status IN ('connecting', 'active')
         ORDER BY created_at DESC`,
        [agentId]
      );

      return result.rows.map(row => this.mapToSession(row));
    } finally {
      client.release();
    }
  }

  async findBySandboxId(sandboxId: string): Promise<SandboxSession[]> {
    const client = await this.databaseConnection.getClient();
    try {
      const result = await client.query(
        'SELECT * FROM sandbox_sessions WHERE sandbox_id = $1 ORDER BY created_at DESC',
        [sandboxId]
      );

      return result.rows.map(row => this.mapToSession(row));
    } finally {
      client.release();
    }
  }

  async findByStatus(status: SessionStatus): Promise<SandboxSession[]> {
    const client = await this.databaseConnection.getClient();
    try {
      const result = await client.query(
        'SELECT * FROM sandbox_sessions WHERE status = $1 ORDER BY last_activity DESC',
        [status]
      );

      return result.rows.map(row => this.mapToSession(row));
    } finally {
      client.release();
    }
  }

  async findActiveSessions(): Promise<SandboxSession[]> {
    const client = await this.databaseConnection.getClient();
    try {
      const result = await client.query(
        `SELECT * FROM sandbox_sessions
         WHERE status IN ('connecting', 'active')
         ORDER BY last_activity DESC`
      );

      return result.rows.map(row => this.mapToSession(row));
    } finally {
      client.release();
    }
  }

  // Workspace-scoped sibling of findActiveSessions — same active definition
  // (status IN ('connecting','active')) plus the explicit tenant predicate.
  async findActiveByWorkspace(workspaceId: string): Promise<SandboxSession[]> {
    const client = await this.databaseConnection.getClient();
    try {
      const result = await client.query(
        `SELECT * FROM sandbox_sessions
         WHERE workspace_id = $1::uuid AND status IN ('connecting', 'active')
         ORDER BY last_activity DESC`,
        [workspaceId],
      );

      return result.rows.map(row => this.mapToSession(row));
    } finally {
      client.release();
    }
  }

  async findStaleSessions(maxIdleMinutes: number): Promise<SandboxSession[]> {
    const client = await this.databaseConnection.getClient();
    try {
      const result = await client.query(
        `SELECT * FROM sandbox_sessions
         WHERE last_activity < CURRENT_TIMESTAMP - ($1 * INTERVAL '1 minute')
         AND connection_count = 0
         AND status NOT IN ('terminated', 'error')`,
        [maxIdleMinutes]
      );

      return result.rows.map(row => this.mapToSession(row));
    } finally {
      client.release();
    }
  }

  async countActiveSessionsByAgent(agentId: string): Promise<number> {
    const client = await this.databaseConnection.getClient();
    try {
      const result = await client.query(
        `SELECT COUNT(*) as count FROM sandbox_sessions
         WHERE agent_id = $1 AND status IN ('connecting', 'active')`,
        [agentId]
      );

      return parseInt(result.rows[0].count);
    } finally {
      client.release();
    }
  }

  async findSessionsWithConnections(): Promise<SandboxSession[]> {
    const client = await this.databaseConnection.getClient();
    try {
      const result = await client.query(
        'SELECT * FROM sandbox_sessions WHERE connection_count > 0 ORDER BY last_activity DESC'
      );

      return result.rows.map(row => this.mapToSession(row));
    } finally {
      client.release();
    }
  }

  async findAgentWorkspaceLinks(): Promise<Array<{ agentId: string; workspaceId: string }>> {
    const client = await this.databaseConnection.getClient();
    try {
      const result = await client.query(
        `SELECT DISTINCT ON (agent_id) agent_id, workspace_id
           FROM sandbox_sessions
          WHERE workspace_id IS NOT NULL AND agent_id IS NOT NULL
          ORDER BY agent_id, created_at DESC`
      );
      return result.rows.map((r: any) => ({ agentId: r.agent_id, workspaceId: r.workspace_id }));
    } finally {
      client.release();
    }
  }

  async deleteByAgentId(agentId: string): Promise<void> {
    const client = await this.databaseConnection.getClient();
    try {
      await client.query('DELETE FROM sandbox_sessions WHERE agent_id = $1', [agentId]);
    } finally {
      client.release();
    }
  }

  async deleteBySandboxId(sandboxId: string): Promise<void> {
    const client = await this.databaseConnection.getClient();
    try {
      await client.query('DELETE FROM sandbox_sessions WHERE sandbox_id = $1', [sandboxId]);
    } finally {
      client.release();
    }
  }

  async deleteStaleSessions(maxIdleMinutes: number): Promise<number> {
    const client = await this.databaseConnection.getClient();
    try {
      const result = await client.query(
        `DELETE FROM sandbox_sessions
         WHERE last_activity < CURRENT_TIMESTAMP - ($1 * INTERVAL '1 minute')
         AND connection_count = 0
         AND status NOT IN ('terminated', 'error')`,
        [maxIdleMinutes]
      );
      return result.rowCount ?? 0;
    } finally {
      client.release();
    }
  }

  // Connection management methods removed - not supported by current schema

  private mapToSession(record: SessionRecord): SandboxSession {
    const sessionId = createSessionId(record.id);

    const environment = typeof record.environment === 'string'
      ? JSON.parse(record.environment)
      : record.environment;

    const configuration: SessionConfiguration = {
      shell: record.shell,
      workingDirectory: record.working_directory,
      dimensions: {
        cols: record.terminal_cols || 120,
        rows: record.terminal_rows || 30
      },
      environment: environment || {}
    };

    // Use the factory method to create the session
    const session = SandboxSession.create(
      sessionId,
      record.sandbox_id,
      record.agent_id,
      configuration,
      record.user_id || undefined,
      record.workspace_id || undefined
    );

    // Set additional properties that aren't part of the factory method
    if (record.container_id) {
      session.startSession(record.container_id, record.pty_id || `pty-${record.id}`);

      if (record.status === 'active') {
        session.markActive();
      }
    }

    if (record.status === 'terminated') {
      session.terminate();
    }

    return session;
  }

  // Health check method
  async healthCheck(): Promise<boolean> {
    try {
      const client = await this.databaseConnection.getClient();
      try {
        await client.query('SELECT 1');
        return true;
      } finally {
        client.release();
      }
    } catch (error) {
      logger.error('db.healthcheck.failed', {
        err: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  // Cleanup method for graceful shutdown
  async close(): Promise<void> {
    await this.databaseConnection.close();
  }
}