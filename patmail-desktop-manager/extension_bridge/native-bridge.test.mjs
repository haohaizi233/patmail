// node --test extension_bridge/native-bridge.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  auditGlobalQuiescence,
  commandExchange,
  finishAcceptedCommand,
  readUpdateLease,
  LEASE_TTL_MS,
  REQUIRED_WRITER_SLOTS
} from './native-bridge.js';

function headsTransport(states = {}) {
  return async ({op, slot}) => {
    assert.equal(op, 'heads');
    const entries = states[slot] ?? [];
    return {payload: entries.map(([scope, state, at = null]) => ({scope, payload: {state, at}, revision: 1}))};
  };
}

const silentSources = {
  recoveryTransport: headsTransport({}),
  downloadsApi: {search: async () => []},
  activeJobs: () => 0
};

test('complete silence admits and covers every writer slot', async () => {
  const audit = await auditGlobalQuiescence(silentSources);
  assert.equal(audit.silent, true);
  assert.deepEqual(audit.reasons, []);
  assert.deepEqual(Object.keys(audit.evidence.walHeads).sort(), [...REQUIRED_WRITER_SLOTS].sort());
  assert.equal(audit.evidence.downloadsInProgress, 0);
  assert.equal(audit.evidence.automationJobsActive, 0);
  assert.ok(!Number.isNaN(Date.parse(audit.evidence.auditedAt)));
});

test('a pending WAL head anywhere blocks', async () => {
  const audit = await auditGlobalQuiescence({
    ...silentSources,
    recoveryTransport: headsTransport({'workflow-write': [['easy:42', 'pending', 1]]})
  });
  assert.equal(audit.silent, false);
  assert.ok(audit.reasons.includes('wal_pending:workflow-write:easy:42'));
});

test('unknown head states are never silence', async () => {
  const audit = await auditGlobalQuiescence({
    ...silentSources,
    recoveryTransport: headsTransport({'mail-exec': [['m', 'mystery']]})
  });
  assert.equal(audit.silent, false);
  assert.ok(audit.reasons.includes('wal_unknown:mail-exec:m:mystery'));
});

test('real desk checkpoints and submitted mail marks are not unfinished writes', async () => {
  const payloads = {
    'file-query': {pageIndex: 1, rows: []},
    'limit-mail': [{procId: 'p', mailId: 'm', state: 'submitted'}],
    'file-mail': [{fileId: 'f', mailId: 'm', state: 'submitted'}],
    'limit-mail-intent': {p: {mailId: 'm', at: 1, state: 'submitted'}}
  };
  const audit = await auditGlobalQuiescence({
    ...silentSources,
    recoveryTransport: async ({slot}) => ({
      payload: Object.hasOwn(payloads, slot) ? [{scope: 'local', payload: payloads[slot]}] : []
    })
  });
  assert.equal(audit.silent, true);
  assert.equal(audit.evidence.walHeads['file-query'][0].state, 'snapshot');
  assert.equal(audit.evidence.walHeads['limit-mail-intent'][0].state, 'completed');
});

test('unconfirmed mail and fake snapshot write receipts stay blocked', async () => {
  const audit = await auditGlobalQuiescence({
    ...silentSources,
    recoveryTransport: async ({slot}) => ({
      payload: slot === 'limit-mail-intent'
        ? [{scope: 'local', payload: {p: {state: 'unknown', mailId: '', at: 1}}}]
        : slot === 'workflow-write' ? [{scope: 'write', payload: {state: 'snapshot'}}] : []
    })
  });
  assert.equal(audit.silent, false);
  assert.ok(audit.reasons.includes('wal_pending:limit-mail-intent:local'));
  assert.ok(audit.reasons.some(r => r.startsWith('wal_unknown:workflow-write:write:')));
});

test('unwired or failing sources deny', async () => {
  const unwired = await auditGlobalQuiescence({});
  assert.equal(unwired.silent, false);
  assert.equal(unwired.evidence, null);
  assert.ok(unwired.reasons.includes('audit_unavailable:recovery_transport'));

  const throwing = await auditGlobalQuiescence({
    ...silentSources,
    recoveryTransport: async () => { throw new Error('no ledger'); }
  });
  assert.equal(throwing.silent, false);
  assert.ok(throwing.reasons.some((r) => r.startsWith('audit_failed:')));

  const malformed = await auditGlobalQuiescence({
    ...silentSources,
    recoveryTransport: async () => ({payload: {not: 'a list'}})
  });
  assert.equal(malformed.silent, false);

  const noDownloads = await auditGlobalQuiescence({...silentSources, downloadsApi: undefined});
  assert.ok(noDownloads.reasons.includes('audit_unavailable:downloads'));

  const noJobs = await auditGlobalQuiescence({...silentSources, activeJobs: undefined});
  assert.ok(noJobs.reasons.includes('audit_unavailable:automation_jobs'));
});

test('downloads and automation jobs block', async () => {
  const busy = await auditGlobalQuiescence({
    ...silentSources,
    downloadsApi: {search: async () => [{id: 1}, {id: 2}]},
    activeJobs: () => 3
  });
  assert.equal(busy.silent, false);
  assert.ok(busy.reasons.includes('downloads_in_progress:2'));
  assert.ok(busy.reasons.includes('automation_jobs_active:3'));
  assert.equal(busy.evidence.downloadsInProgress, 2);
  assert.equal(busy.evidence.automationJobsActive, 3);

  const brokenJobs = await auditGlobalQuiescence({...silentSources, activeJobs: () => 'many'});
  assert.equal(brokenJobs.silent, false);
  assert.ok(brokenJobs.reasons.includes('audit_failed:automation_jobs'));
});

test('a job started and completed during the audit invalidates its proof', async () => {
  let revision = 0;
  const audit = await auditGlobalQuiescence({
    ...silentSources,
    activityRevision: () => revision,
    activeJobs: () => { revision++; return 0; }
  });
  assert.equal(audit.silent, false);
  assert.ok(audit.reasons.includes('audit_changed:business_activity'));
});

test('a missing slot in the transport reply is an audit failure', async () => {
  const partial = async (request) => {
    if (request.slot === 'filing-export') return {};
    return headsTransport({})(request);
  };
  const audit = await auditGlobalQuiescence({...silentSources, recoveryTransport: partial});
  assert.equal(audit.silent, false);
  assert.ok(audit.reasons.includes('audit_failed:filing-export'));
});

// ------------------------------------------------- update lease & receipts

function fakeStorage(initial = {}) {
  const data = {...initial};
  return {
    data,
    async get(key) { return {[key]: data[key]}; },
    async set(values) { Object.assign(data, values); },
    async remove(key) { delete data[key]; }
  };
}

function command(action) {
  return {
    commandId: 'cmd-1',
    transactionId: 'tx-1',
    action,
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5000).toISOString()
  };
}

const silentAudit = {
  silent: true,
  reasons: [],
  evidence: {
    auditedAt: new Date().toISOString(),
    walHeads: {},
    downloadsInProgress: 0,
    automationJobsActive: 0
  }
};

const runtime = {getManifest: () => ({version: '2.0.0'})};

test('an accepted receipt is flat and carries the lease', async () => {
  const storage = fakeStorage();
  const receipt = await commandExchange(command('prepare'), silentAudit, runtime, storage);
  assert.equal(receipt.status, 'accepted');
  assert.equal(receipt.extensionVersion, '2.0.0');
  assert.ok(receipt.auditedAt, 'the audit evidence is spread flat into the envelope');
  assert.equal(receipt.evidence, undefined);
  assert.equal(receipt.updateLease.commandId, 'cmd-1');
  assert.equal(receipt.priorLease, null);
  assert.equal(storage.data.updateLease.transactionId, 'tx-1', 'the grant is persisted before the receipt');
});

test('the lease survives a reload and is retired by restore', async () => {
  const storage = fakeStorage();
  await commandExchange(command('prepare'), silentAudit, runtime, storage);
  const reload = await commandExchange(command('reload'), silentAudit, runtime, storage);
  assert.equal(reload.priorLease.commandId, 'cmd-1', 'the reloaded worker recognizes the grant');
  assert.equal(reload.updateLease.commandId, 'cmd-1');
  const restore = await commandExchange(command('restore'), silentAudit, runtime, storage);
  assert.equal(restore.updateLease, null);
  assert.equal(storage.data.updateLease, undefined);
});

test('an expired lease is not recognized', async () => {
  const storage = fakeStorage();
  await commandExchange(command('prepare'), silentAudit, runtime, storage, 1000);
  assert.notEqual(await readUpdateLease(storage, 1500), null);
  assert.equal(await readUpdateLease(storage, 1000 + LEASE_TTL_MS + 1), null);
});

test('a lease that cannot be persisted denies the command', async () => {
  const storage = {
    async get() { return {}; },
    async set() { throw new Error('storage down'); }
  };
  const receipt = await commandExchange(command('prepare'), silentAudit, runtime, storage);
  assert.equal(receipt.status, 'rejected');
  assert.ok(receipt.detail.includes('lease_persist_failed'));
});

test('reload side effects run only after an accepted receipt', () => {
  const calls = [];
  const reloading = {reload: () => calls.push('reload')};
  finishAcceptedCommand(command('reload'), reloading);
  finishAcceptedCommand(command('prepare'), reloading);
  finishAcceptedCommand(command('restore'), reloading);
  assert.deepEqual(calls, ['reload']);
});
