// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { db } from '../db';

// Owner rule: stored data is permanent; nothing is trimmed automatically.
describe('data permanence', () => {
  it('keeps every search and watch history entry instead of dropping the oldest', () => {
    const previousState = JSON.parse(JSON.stringify(db.__snapshot()));
    try {
      db.__hydrate({
        users: [{ id: 'usr_perm', name: 'Perm', email: 'perm@example.com' }],
        media_files: [{ id: 'med_perm', userId: 'usr_perm', originalName: 'Video' }],
        search_history: [],
        watch_history: [],
      });

      for (let i = 0; i < 501; i++) db.addSearchHistory('usr_perm', `query ${i}`);
      expect(db.__snapshot().search_history.length).toBe(501);

      for (let i = 0; i < 5001; i++) {
        db.recordWatchTelemetry('med_perm', 'usr_perm', { watchTimeSec: 5, durationSec: 10 });
      }
      expect(db.__snapshot().watch_history.length).toBe(5001);
    } finally {
      db.__hydrate(previousState);
      db.__dirty = false;
    }
  });
});
