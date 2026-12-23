// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cloud = vi.hoisted(() => ({
  state: { media_files: [] as any[], users: [] },
  version: '2026-12-23T00:00:00.000Z',
  fail: false,
  reads: [] as string[],
}));

vi.mock('@/integrations/supabase/client.server', () => ({
  supabaseAdmin: {
    storage: { from: () => ({}) },
    from: () => ({ select: (columns: string) => ({ eq: () => ({ maybeSingle: async () => {
      cloud.reads.push(columns);
      return cloud.fail
        ? { data: null, error: { message: 'offline' } }
        : { data: { updated_at: cloud.version, ...(columns.includes('data') ? { data: structuredClone(cloud.state) } : {}) }, error: null };
    } }) }) }),
  },
}));

import { handleLegacy } from '../handler';
import { createSignedUploadToken } from '../middleware/auth';

let sequence = 0;
let key = '';
let mediaId = '';
const bytesFetch = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), {
  status: 206, headers: { 'Content-Range': 'bytes 0-2/9', 'Content-Length': '3' },
}));

function request(version = 1, fileKey = key) {
  const token = createSignedUploadToken(fileKey, 3600, version, mediaId);
  return handleLegacy(new Request(`https://test.local/uploads/${fileKey}?st=${token}`, {
    headers: { Range: 'bytes=0-2' },
  }));
}

beforeEach(() => {
  vi.stubEnv('VITEST', 'false');
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SUPABASE_URL', 'https://storage.test');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-only-server-key');
  vi.stubGlobal('fetch', bytesFetch);
  bytesFetch.mockClear();
  sequence++;
  mediaId = `revocation_${sequence}`;
  key = `${mediaId}.mp4`;
  cloud.version = '2026-12-23T00:00:00.000Z';
  cloud.fail = false;
  cloud.reads = [];
  cloud.state = { users: [], media_files: [{ id: mediaId, userId: 'owner', storedName: key,
    visibility: 'private', tokenVersion: 1,
    qualityFiles: { '360p': `qualities/${mediaId}_360p.mp4` },
    hlsFiles: { '360p': { segments: [`hls/${mediaId}/360p/seg_0000.ts`] } },
  }] };
});

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('Cloud media cache authorization', () => {
  it('rejects an old link immediately after another instance rotates access and accepts a new link', async () => {
    expect((await request()).status).toBe(206);
    cloud.state.media_files[0].tokenVersion = 2;
    cloud.version = '2026-12-23T00:00:01.000Z';
    expect((await request()).status).toBe(403);
    expect(bytesFetch).toHaveBeenCalledTimes(1);
    const fresh = await request(2);
    expect(fresh.status).toBe(206);
    expect(fresh.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('checks the current revision for each warm range request without reloading the snapshot', async () => {
    expect((await request()).status).toBe(206);
    const response = await request();
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 0-2/9');
    expect(cloud.reads).toEqual(['data, updated_at', 'updated_at']);
  });

  it('rejects revoked HLS segment links even when cached together with the original', async () => {
    expect((await request()).status).toBe(206);
    cloud.state.media_files[0].tokenVersion = 2;
    cloud.version = '2026-12-23T00:00:01.000Z';
    expect((await request(1, `hls/${mediaId}/360p/seg_0000.ts`)).status).toBe(403);
    expect(bytesFetch).toHaveBeenCalledTimes(1);
  });

  it('does not stream cached private bytes when the revision cannot be checked', async () => {
    expect((await request()).status).toBe(206);
    cloud.fail = true;
    expect((await request()).status).toBe(503);
    expect(bytesFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects revoked saved-quality links cached together with the original', async () => {
    expect((await request()).status).toBe(206);
    cloud.state.media_files[0].tokenVersion = 2;
    cloud.version = '2026-12-23T00:00:01.000Z';
    expect((await request(1, `qualities/${mediaId}_360p.mp4`)).status).toBe(403);
    expect(bytesFetch).toHaveBeenCalledTimes(1);
  });

  it('does not reuse a public authorization decision after the owner makes the video private', async () => {
    cloud.state.media_files[0].visibility = 'public';
    expect((await request()).status).toBe(206);
    cloud.state.media_files[0].visibility = 'private';
    cloud.state.media_files[0].tokenVersion = 2;
    cloud.version = '2026-12-23T00:00:01.000Z';
    expect((await request()).status).toBe(403);
    expect(bytesFetch).toHaveBeenCalledTimes(1);
  });

  it('does not keep streaming a file deleted on another instance', async () => {
    expect((await request()).status).toBe(206);
    cloud.state.media_files = [];
    cloud.version = '2026-12-23T00:00:01.000Z';
    expect((await request()).status).toBe(404);
    expect(bytesFetch).toHaveBeenCalledTimes(1);
  });
});