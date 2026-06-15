// 🟡 INFRASTRUCTURE LAYER - PostgreSQL Sandbox Repository (Production-Grade Implementation)

import { Sandbox, SandboxId, SandboxStatus, SandboxConfiguration, SandboxMetrics, createSandboxId } from '../../domain/entities/Sandbox';
import { SandboxRepository } from '../../domain/repositories/SandboxRepository';
import { Database, createLogger } from '@nomik/platform';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'PostgresSandboxRepository' });
import { ImageIdentity } from '../../domain/messaging/AgentProfile';

export class PostgresSandboxRepository implements SandboxRepository {
  constructor(private readonly databaseConnection: Database) {}

  async save(sandbox: Sandbox): Promise<void> {
    const client = await this.databaseConnection.getClient();
    try {
      // WS-ISO PR3d: workspace_id comes from the request's RLS context (set by the
       // workspaceContext middleware on the session router) so the FORCE INSERT policy
       // (workspace_id = current_setting('app.current_workspace')) is automatically met.
      const query = `
        INSERT INTO sandboxes (
          id, agent_id, configuration, status, created_at, updated_at,
          container_id, workspace_path, cpu_usage, memory_usage,
          network_rx, network_tx, disk_usage, metrics_timestamp, image_identity, workspace_id
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
          current_setting('app.current_workspace', true)::uuid
        )
        ON CONFLICT (id) DO UPDATE SET
          configuration = EXCLUDED.configuration,
          status = EXCLUDED.status,
          updated_at = EXCLUDED.updated_at,
          container_id = EXCLUDED.container_id,
          workspace_path = EXCLUDED.workspace_path,
          cpu_usage = EXCLUDED.cpu_usage,
          memory_usage = EXCLUDED.memory_usage,
          network_rx = EXCLUDED.network_rx,
          network_tx = EXCLUDED.network_tx,
          disk_usage = EXCLUDED.disk_usage,
          metrics_timestamp = EXCLUDED.metrics_timestamp,
          image_identity = COALESCE(EXCLUDED.image_identity, sandboxes.image_identity)
      `;

      const values = [
        sandbox.id.value,
        sandbox.agentId,
        JSON.stringify(sandbox.configuration),
        sandbox.status,
        sandbox.createdAt,
        sandbox.updatedAt,
        sandbox.containerId,
        sandbox.workspacePath,
        sandbox.metrics?.cpuUsage,
        sandbox.metrics?.memoryUsage,
        sandbox.metrics?.networkRx,
        sandbox.metrics?.networkTx,
        sandbox.metrics?.diskUsage,
        sandbox.metrics?.timestamp,
        sandbox.imageIdentity ? JSON.stringify(sandbox.imageIdentity) : null
      ];

      await client.query(query, values);
      logger.info(`✅ Sandbox ${sandbox.id.value} saved to PostgreSQL repository`);
    } catch (error) {
      logger.error('❌ Failed to save sandbox:', error);
      throw new Error(`Failed to save sandbox: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async findById(id: SandboxId): Promise<Sandbox | null> {
    const client = await this.databaseConnection.getClient();
    try {
      const query = `
        SELECT * FROM sandboxes WHERE id = $1 AND status != $2
      `;

      const result = await client.query(query, [id.value, SandboxStatus.DESTROYED]);

      if (result.rows.length === 0) {
        logger.info(`🔍 Sandbox ${id.value} not found in PostgreSQL repository`);
        return null;
      }

      const row = result.rows[0];
      const sandbox = this.mapRowToSandbox(row);

      logger.info(`🔍 Found sandbox ${id.value} in PostgreSQL repository`);
      return sandbox;
    } catch (error) {
      logger.error('❌ Failed to find sandbox by ID:', error);
      throw new Error(`Failed to find sandbox: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async update(sandbox: Sandbox): Promise<void> {
    const client = await this.databaseConnection.getClient();
    try {
      const query = `
        UPDATE sandboxes SET
          configuration = $2,
          status = $3,
          updated_at = $4,
          container_id = $5,
          workspace_path = $6,
          cpu_usage = $7,
          memory_usage = $8,
          network_rx = $9,
          network_tx = $10,
          disk_usage = $11,
          metrics_timestamp = $12,
          image_identity = COALESCE($13::jsonb, image_identity)
        WHERE id = $1
      `;

      const values = [
        sandbox.id.value,
        JSON.stringify(sandbox.configuration),
        sandbox.status,
        sandbox.updatedAt,
        sandbox.containerId,
        sandbox.workspacePath,
        sandbox.metrics?.cpuUsage,
        sandbox.metrics?.memoryUsage,
        sandbox.metrics?.networkRx,
        sandbox.metrics?.networkTx,
        sandbox.metrics?.diskUsage,
        sandbox.metrics?.timestamp,
        sandbox.imageIdentity ? JSON.stringify(sandbox.imageIdentity) : null
      ];

      const result = await client.query(query, values);

      if (result.rowCount === 0) {
        throw new Error(`Sandbox ${sandbox.id.value} not found for update`);
      }

      logger.info(`✅ Sandbox ${sandbox.id.value} updated in PostgreSQL repository`);
    } catch (error) {
      logger.error('❌ Failed to update sandbox:', error);
      throw new Error(`Failed to update sandbox: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async delete(id: SandboxId): Promise<void> {
    const client = await this.databaseConnection.getClient();
    try {
      const query = `
        UPDATE sandboxes SET
          status = $2,
          updated_at = $3,
          container_id = NULL,
          workspace_path = NULL
        WHERE id = $1
      `;

      const result = await client.query(query, [id.value, SandboxStatus.DESTROYED, new Date()]);

      if (result.rowCount === 0) {
        throw new Error(`Sandbox ${id.value} not found for deletion`);
      }

      logger.info(`🗑️ Sandbox ${id.value} marked as destroyed in PostgreSQL repository`);
    } catch (error) {
      logger.error('❌ Failed to delete sandbox:', error);
      throw new Error(`Failed to delete sandbox: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async findByAgentId(agentId: string): Promise<Sandbox[]> {
    const client = await this.databaseConnection.getClient();
    try {
      const query = `
        SELECT * FROM sandboxes
        WHERE agent_id = $1 AND status != $2
        ORDER BY created_at DESC
      `;

      const result = await client.query(query, [agentId, SandboxStatus.DESTROYED]);
      const sandboxes = result.rows.map(row => this.mapRowToSandbox(row));

      logger.info(`🔍 Found ${sandboxes.length} sandboxes for agent ${agentId}`);
      return sandboxes;
    } catch (error) {
      logger.error('❌ Failed to find sandboxes by agent ID:', error);
      throw new Error(`Failed to find sandboxes: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async findByStatus(status: string): Promise<Sandbox[]> {
    const client = await this.databaseConnection.getClient();
    try {
      const query = `
        SELECT * FROM sandboxes
        WHERE status = $1
        ORDER BY created_at DESC
      `;

      const result = await client.query(query, [status]);
      const sandboxes = result.rows.map(row => this.mapRowToSandbox(row));

      logger.info(`🔍 Found ${sandboxes.length} sandboxes with status ${status}`);
      return sandboxes;
    } catch (error) {
      logger.error('❌ Failed to find sandboxes by status:', error);
      throw new Error(`Failed to find sandboxes: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async findAll(): Promise<Sandbox[]> {
    const client = await this.databaseConnection.getClient();
    try {
      const query = `
        SELECT * FROM sandboxes
        WHERE status != $1
        ORDER BY created_at DESC
      `;

      const result = await client.query(query, [SandboxStatus.DESTROYED]);
      const sandboxes = result.rows.map(row => this.mapRowToSandbox(row));

      logger.info(`🔍 Found ${sandboxes.length} total sandboxes`);
      return sandboxes;
    } catch (error) {
      logger.error('❌ Failed to find all sandboxes:', error);
      throw new Error(`Failed to find sandboxes: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async deleteByAgentId(agentId: string): Promise<void> {
    const client = await this.databaseConnection.getClient();
    try {
      const query = `
        UPDATE sandboxes SET
          status = $2,
          updated_at = $3,
          container_id = NULL,
          workspace_path = NULL
        WHERE agent_id = $1 AND status != $2
      `;

      const result = await client.query(query, [agentId, SandboxStatus.DESTROYED, new Date()]);

      logger.info(`🗑️ Marked ${result.rowCount} sandboxes as destroyed for agent ${agentId}`);
    } catch (error) {
      logger.error('❌ Failed to delete sandboxes by agent ID:', error);
      throw new Error(`Failed to delete sandboxes: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async countByStatus(): Promise<Map<string, number>> {
    const client = await this.databaseConnection.getClient();
    try {
      const query = `
        SELECT status, COUNT(*) as count
        FROM sandboxes
        WHERE status != $1
        GROUP BY status
      `;

      const result = await client.query(query, [SandboxStatus.DESTROYED]);
      const statusCounts = new Map<string, number>();

      result.rows.forEach(row => {
        statusCounts.set(row.status, parseInt(row.count));
      });

      logger.info(`📊 Retrieved status counts for ${statusCounts.size} different statuses`);
      return statusCounts;
    } catch (error) {
      logger.error('❌ Failed to count sandboxes by status:', error);
      throw new Error(`Failed to count sandboxes: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async findUnhealthySandboxes(): Promise<Sandbox[]> {
    const client = await this.databaseConnection.getClient();
    try {
      // Threshold off the metrics columns the table actually has. (There is no
      // sandbox_limits table; a per-sandbox memory cap can be reintroduced if one
      // is ever added.)
      const query = `
        SELECT * FROM sandboxes
        WHERE status = $1
          AND (cpu_usage > 90 OR memory_usage > 90)
        ORDER BY metrics_timestamp DESC
      `;

      const result = await client.query(query, [SandboxStatus.RUNNING]);
      const unhealthySandboxes = result.rows.map(row => this.mapRowToSandbox(row));

      logger.info(`🔍 Found ${unhealthySandboxes.length} unhealthy sandboxes`);
      return unhealthySandboxes;
    } catch (error) {
      logger.error('❌ Failed to find unhealthy sandboxes:', error);
      throw new Error(`Failed to find unhealthy sandboxes: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  async findStaleContainers(olderThanMinutes: number): Promise<Sandbox[]> {
    const client = await this.databaseConnection.getClient();
    try {
      const cutoffTime = new Date(Date.now() - (olderThanMinutes * 60 * 1000));

      const query = `
        SELECT * FROM sandboxes
        WHERE status IN ($1, $2)
          AND updated_at < $3
        ORDER BY updated_at ASC
      `;

      const result = await client.query(query, [SandboxStatus.RUNNING, SandboxStatus.STOPPED, cutoffTime]);
      const staleContainers = result.rows.map(row => this.mapRowToSandbox(row));

      logger.info(`🔍 Found ${staleContainers.length} stale containers older than ${olderThanMinutes} minutes`);
      return staleContainers;
    } catch (error) {
      logger.error('❌ Failed to find stale containers:', error);
      throw new Error(`Failed to find stale containers: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }

  private mapRowToSandbox(row: any): Sandbox {
    const metrics: SandboxMetrics | undefined = row.cpu_usage !== null ? {
      cpuUsage: row.cpu_usage,
      memoryUsage: row.memory_usage,
      networkRx: row.network_rx,
      networkTx: row.network_tx,
      diskUsage: row.disk_usage,
      timestamp: row.metrics_timestamp
    } : undefined;

    // `configuration` is a jsonb column: the pg driver already returns it parsed.
    const configuration = (typeof row.configuration === 'string'
      ? JSON.parse(row.configuration)
      : row.configuration) as SandboxConfiguration;

    // `image_identity` is a jsonb column (migration 008). Nullable for pre-migration rows.
    const imageIdentity: ImageIdentity | undefined = row.image_identity == null
      ? undefined
      : (typeof row.image_identity === 'string'
          ? JSON.parse(row.image_identity)
          : row.image_identity);

    return Sandbox.restore(
      createSandboxId(row.id),
      row.agent_id,
      configuration,
      row.status as SandboxStatus,
      row.created_at,
      row.updated_at,
      row.container_id,
      row.workspace_path,
      metrics,
      imageIdentity
    );
  }

  // Development helper
  async getStats() {
    const client = await this.databaseConnection.getClient();
    try {
      const query = `
        SELECT
          COUNT(*) as total_sandboxes,
          COUNT(CASE WHEN status = $1 THEN 1 END) as running_sandboxes,
          COUNT(CASE WHEN status = $2 THEN 1 END) as stopped_sandboxes,
          COUNT(CASE WHEN status = $3 THEN 1 END) as error_sandboxes
        FROM sandboxes
        WHERE status != $4
      `;

      const result = await client.query(query, [
        SandboxStatus.RUNNING,
        SandboxStatus.STOPPED,
        SandboxStatus.ERROR,
        SandboxStatus.DESTROYED
      ]);

      return result.rows[0];
    } catch (error) {
      logger.error('❌ Failed to get stats:', error);
      throw new Error(`Failed to get stats: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      client.release();
    }
  }
}