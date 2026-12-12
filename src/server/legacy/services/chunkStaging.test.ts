// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CHUNK_STAGING_IDLE_MS,
  MAX_OPEN_UPLOADS_PER_OWNER,
  assertUploadOwner,
  stageUploadChunk,
  sweepAbandonedUploads,
} from './chunkStaging';

let root = '';
const part = (uploadId: string, index: number) => path.join(root, uploadId, `part_${index}`);
const stage = (uploadId: string, index: number, ownerId: string, size: number, extra: { max?: number; now?: number } = {}) =>
  stageUploadChunk({
    root,
    uploadDir: path.join(root, uploadId),
    chunkPath: part(uploadId, index),
    ownerId,
    bytes: new Uint8Array(size),
    maxUploadBytes: extra.max ?? 1000,
    ...(extra.now !== undefined ? { now: extra.now } : {}),
  });

describe('unfinished upload storage limits', () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-chunks-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('rejects parts once the upload passes the size limit, before it is finished', () => {
    stage('upload_aaaa', 0, 'usr_a', 600);
    // Re-sending the same part replaces it instead of counting twice.
    stage('upload_aaaa', 0, 'usr_a', 600);
    stage('upload_aaaa', 1, 'usr_a', 400);
    let status = 0;
    try {
      stage('upload_aaaa', 2, 'usr_a', 1);
    } catch (err: any) {
      status = err.statusCode;
    }
    expect(status).toBe(413);
    expect(fs.existsSync(path.join(root, 'upload_aaaa'))).toBe(false);
  });

  it('limits how many unfinished uploads one account can keep', () => {
    for (let i = 0; i < MAX_OPEN_UPLOADS_PER_OWNER; i++) stage(`upload_a_${i}`, 0, 'usr_a', 10);
    let status = 0;
    try {
      stage('upload_a_extra', 0, 'usr_a', 10);
    } catch (err: any) {
      status = err.statusCode;
    }
    expect(status).toBe(429);
    expect(fs.existsSync(path.join(root, 'upload_a_extra'))).toBe(false);
    // Another account is not affected.
    stage('upload_b_0', 0, 'usr_b', 10);
    expect(fs.existsSync(part('upload_b_0', 0))).toBe(true);
  });

  it('lets only the account that started an upload add to it or finish it', () => {
    stage('upload_aaaa', 0, 'usr_a', 10);
    expect(() => stage('upload_aaaa', 1, 'usr_b', 10)).toThrow(/another account/);
    expect(() => assertUploadOwner(path.join(root, 'upload_aaaa'), 'usr_b')).toThrow(/another account/);
    expect(() => assertUploadOwner(path.join(root, 'upload_aaaa'), 'usr_a')).not.toThrow();
  });

  it('clears abandoned uploads but keeps ones still in progress', () => {
    const start = Date.now();
    stage('upload_old', 0, 'usr_a', 10, { now: start });
    stage('upload_new', 0, 'usr_a', 10, { now: start + CHUNK_STAGING_IDLE_MS });
    const removed = sweepAbandonedUploads(root, start + CHUNK_STAGING_IDLE_MS + 1000, true);
    expect(removed).toBe(1);
    expect(fs.existsSync(path.join(root, 'upload_old'))).toBe(false);
    expect(fs.existsSync(part('upload_new', 0))).toBe(true);
  });
});
