// Database compare-and-swap replaces a process-wide promise lock. PostgreSQL
// checks the version atomically, including across separate server instances.
export class SnapshotConflict extends Error {
  constructor() { super('Account state changed concurrently'); }
}

interface SnapshotClient {
  from(table: string): {
    update(value: { data: unknown; updated_at: string }): {
      eq(column: string, value: string | number): {
        eq(column: string, value: string): {
          select(columns: string): {
            maybeSingle(): PromiseLike<{ data: { updated_at: string } | null; error: { message: string } | null }>;
          };
        };
      };
    };
  };
}

export async function commitSnapshot(client: SnapshotClient, snapshot: unknown, expectedVersion: string): Promise<string> {
  const previousMs = Date.parse(expectedVersion);
  if (!Number.isFinite(previousMs)) throw new Error('Invalid account state version');
  const nextVersion = new Date(Math.max(Date.now(), previousMs + 1)).toISOString();
  const { data, error } = await client.from('app_state')
    .update({ data: snapshot, updated_at: nextVersion })
    .eq('id', 1).eq('updated_at', expectedVersion).select('updated_at').maybeSingle();
  if (error) throw new Error(`Account state save failed: ${error.message}`);
  if (!data) throw new SnapshotConflict();
  return data.updated_at;
}

export function canReplayDatabaseAction(method: string, path: string): boolean {
  if (method === 'GET') return !/\/call(?:s)?\//.test(path);
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return false;
  // These handlers only change the loaded database. Never replay uploads,
  // external sign-in, key management, admin actions or financial operations.
  // Companion-app routes put the target video/user ID before the action. They
  // must retry the same way as the flat Masti Base social routes, from fresh state.
  if (method === 'POST' && /^\/api\/videos\/social\/videos\/[^/]+\/(?:like|save|comments|share|view|watch|report)$/.test(path)) return true;
  if (method === 'POST' && /^\/api\/videos\/social\/users\/[^/]+\/(?:follow|block|mute)$/.test(path)) return true;
  if (method === 'POST' && /^\/api\/videos\/(?:watch|view)$/.test(path)) return true;
  if (method === 'PUT' && path === '/api/videos/social/profile/me') return true;
  if (method === 'DELETE' && path === '/api/videos/social/search/history') return true;
  return /^\/api\/(?:videos\/)?social\/(?:like|likes|comment|comments|share|shares|bookmark|bookmarks|save|saves|follow|following|unfollow|watch|view|notifications|chat)(?:\/|$)/.test(path);
}