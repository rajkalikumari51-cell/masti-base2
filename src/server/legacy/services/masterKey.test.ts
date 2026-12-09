import { afterEach, describe, expect, it } from 'vitest';
import { db } from '../db';

const KEY = 'mb_live_test_configured_master_key_0001';

describe('owner-configured connection key', () => {
  afterEach(() => {
    delete process.env['ADMIN_API_KEY'];
  });

  it('is accepted for the owner after a saved snapshot is loaded', () => {
    const snapshot = JSON.parse(JSON.stringify((db as any).data));
    snapshot.users = [{ id: 'usr_owner_x', email: 'rajkalikumar8789@gmail.com', name: 'Owner', apiKey: 'mb_live_other_key_000000000' }];
    snapshot.api_keys = [];
    snapshot.revoked_api_keys = [];
    process.env['ADMIN_API_KEY'] = KEY;
    db.__hydrate(snapshot);
    expect(db.findUserByApiKey(KEY)?.id).toBe('usr_owner_x');
    expect(db.findUserByApiKey('mb_live_other_key_000000000')?.id).toBe('usr_owner_x');
  });

  it('stays rejected once the owner has revoked it', () => {
    const snapshot = JSON.parse(JSON.stringify((db as any).data));
    snapshot.users = [{ id: 'usr_owner_x', email: 'rajkalikumar8789@gmail.com', name: 'Owner' }];
    snapshot.api_keys = [];
    snapshot.revoked_api_keys = [KEY];
    process.env['ADMIN_API_KEY'] = KEY;
    db.__hydrate(snapshot);
    expect(db.findUserByApiKey(KEY)).toBeUndefined();
  });
});
