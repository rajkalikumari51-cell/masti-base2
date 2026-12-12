// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { resolveStorageKeyOwner } from './mediaKeyOwnership';

const privateVideo = {
  id: 'med_owner',
  userId: 'usr_owner',
  visibility: 'private',
  storedName: 'secret.mp4',
  fileUrl: '/uploads/secret.mp4',
  posterUrl: '/uploads/secret_poster.jpg',
  hlsFiles: { '360p': { playlist: 'hls/med_owner/360p/index.m3u8', segments: ['hls/med_owner/360p/seg_0000.ts'] } },
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('which post controls access to a stored file', () => {
  it('keeps a private video private when another user points their public post at it', () => {
    for (const field of ['posterUrl', 'thumbnailUrl', 'fileUrl', 'videoUrl']) {
      const attackerPost = {
        id: 'med_attacker',
        userId: 'usr_attacker',
        visibility: 'public',
        storedName: 'attacker.mp4',
        [field]: 'https://masti.example/uploads/secret.mp4?x=1',
        createdAt: '2026-06-01T00:00:00.000Z',
      };
      // Newest posts are stored first, which is the order that used to win.
      const owner = resolveStorageKeyOwner([attackerPost, privateVideo], 'secret.mp4');
      expect(owner.mediaId).toBe('med_owner');
      expect(owner.isPrivate).toBe(true);
      expect(owner.ownerId).toBe('usr_owner');
    }
    const viaMusic = resolveStorageKeyOwner(
      [{ id: 'med_attacker', userId: 'usr_attacker', visibility: 'public', music: { url: '/uploads/hls/med_owner/360p/seg_0000.ts' }, createdAt: '2026-06-01T00:00:00.000Z' }, privateVideo],
      'hls/med_owner/360p/seg_0000.ts'
    );
    expect(viaMusic.mediaId).toBe('med_owner');
    expect(viaMusic.isPrivate).toBe(true);
  });

  it('keeps a private poster private when a later public post references it', () => {
    const attackerPost = {
      id: 'med_attacker',
      userId: 'usr_attacker',
      visibility: 'public',
      fileUrl: '/uploads/secret_poster.jpg',
      createdAt: '2026-06-01T00:00:00.000Z',
    };
    const owner = resolveStorageKeyOwner([attackerPost, privateVideo], 'secret_poster.jpg');
    expect(owner.mediaId).toBe('med_owner');
    expect(owner.isPrivate).toBe(true);
  });

  it('still serves a normal public file and reports unknown files as not found', () => {
    const publicPost = { id: 'med_pub', userId: 'usr_a', visibility: 'public', storedName: 'open.mp4', createdAt: '2026-01-01T00:00:00.000Z' };
    const owner = resolveStorageKeyOwner([publicPost], 'open.mp4');
    expect(owner.found).toBe(true);
    expect(owner.isPrivate).toBe(false);
    expect(resolveStorageKeyOwner([publicPost], 'missing.mp4').found).toBe(false);
  });
});
