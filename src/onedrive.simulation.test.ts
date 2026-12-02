// @vitest-environment node
import { expect, it } from 'vitest';
import { createEntry } from './journal';
import { GraphDrive } from './onedrive';
import { emptySyncState, recordEntries, syncedEntries, synchronize } from './sync';

const base = process.env.SIM_GRAPH_URL;
it.skipIf(!base)('converges through real HTTP against the Graph stand-in and preserves queued writes after auth/rate-limit failures', async () => {
  const control = async (failure = 0) => {
    const response = await fetch(`${base}/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ failure, downloadBase: base }) });
    expect(response.status).toBe(200);
  };
  await control();
  const drive = new GraphDrive(async () => 'synthetic-simulation-token', base);
  const entry = { ...createEntry([], 'daily'), draft: 'Synthetic HTTP simulation diary' };
  let a = recordEntries(emptySyncState(), [], [entry]);
  let b = emptySyncState();
  const runA = () => synchronize(drive, () => a, next => { a = next; }, new AbortController().signal);
  const runB = () => synchronize(drive, () => b, next => { b = next; }, new AbortController().signal);
  await runA();
  await runB();
  expect(syncedEntries(b)[0].draft).toBe(entry.draft);
  const edited = { ...entry, draft: 'Updated on second device', updatedAt: new Date(Date.parse(entry.updatedAt) + 1000).toISOString() };
  b = recordEntries(b, [entry], [edited]);
  await runB();
  await runA();
  expect(syncedEntries(a)[0].draft).toBe(edited.draft);
  a = recordEntries(a, syncedEntries(a), [], new Date(Date.parse(edited.updatedAt) + 1000));
  await runA();
  await runB();
  expect(syncedEntries(b)).toEqual([]);
  // Now reset the stand-in and exercise errors before any upload.
  let queued = recordEntries(emptySyncState(), [], [entry]);
  const pending = [...queued.pending];
  await control(401);
  const failed = () => synchronize(drive, () => queued, next => { queued = next; }, new AbortController().signal);
  await expect(failed()).rejects.toMatchObject({ loginRequired: true });
  expect(queued.pending).toEqual(pending);
  await control(429);
  await expect(failed()).rejects.toMatchObject({ retryAfter: 120 });
  expect(queued.pending).toEqual(pending);
  await control();
  await failed();
  expect(queued.pending).toEqual([]);
});
