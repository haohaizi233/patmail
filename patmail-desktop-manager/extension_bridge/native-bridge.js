// Import from the PatMail MV3 service worker and call startDesktopBridge().
//
// Business commands (prepare / reload / restore) are only acknowledged as
// "accepted" after a *global quiescence audit* (spec §8): every durable WAL
// writer slot is resolved, no download is in flight and no automation job is
// running. The audit result travels with the ack as evidence (flat, matching
// the desktop verifier's envelope contract) and the desktop verifies it
// independently. Anything unwired, unknown or failing denies — there is no
// mock path and no unconditional allow.
//
// An "accepted" command also drives its side effects, in this order:
//   prepare → persist an update lease into chrome.storage.local before the
//             receipt is sent, so the reloaded Service Worker recognizes the
//             same admitted transaction (durable lease, spec §8);
//   reload  → call chrome.runtime.reload() *after* the receipt is delivered
//             (only ever after the audited ack was accepted);
//   restore → retire the lease before its receipt.
// A lease that cannot be persisted denies the command (fail-closed).
//
// Wiring (from the extension's service worker):
//   import { startDesktopBridge } from './native-bridge.js'
//   startDesktopBridge(chrome.runtime, chrome.alarms, {
//     recoveryTransport,           // RecoveryTransport (recovery/client.ts)
//     downloadsApi: chrome.downloads,
//     activeJobs: () => number,    // live automation jobs the extension owns
//     storageApi: chrome.storage.local, // durable update lease (defaults to it)
//   })
const HOST = 'com.patmail.desktop_manager';
const ALARM = 'patmail.desktop.heartbeat';

export const REQUIRED_WRITER_SLOTS = Object.freeze([
  'workflow-desk', 'billing-desk', 'limit-query', 'limit-mail', 'limit-mail-intent',
  'file-mail', 'file-desk', 'workflow-exec', 'workflow-write', 'mail-exec',
  'filing-export', 'file-query'
]);
const RESOLVED_STATES = new Set(['completed', 'not-sent']);
// These slots persist UI/query checkpoints, not external write receipts.
// External writes are independently guarded by workflow-write and the job ledger.
const SNAPSHOT_SLOTS = new Set(['workflow-desk', 'billing-desk', 'limit-query', 'file-desk', 'filing-export', 'file-query']);
const MAIL_MARK_SLOTS = new Set(['limit-mail', 'file-mail', 'limit-mail-intent']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function headState(slot, head) {
  if (typeof head?.scope !== 'string' || !head.scope) return '';
  const payload = head.payload;
  if (SNAPSHOT_SLOTS.has(slot) && record(payload) && !Object.hasOwn(payload, 'state')) return 'snapshot';
  if (slot === 'workflow-exec' && head.scope === 'local|hague-workspace-v1' &&
      record(payload) && payload.version === 1 && Array.isArray(payload.rows) &&
      record(payload.batch) && payload.batch.active === 0 && !payload.activeBatch &&
      (payload.current === null || payload.current?.status === 'saved')) return 'snapshot';
  if (MAIL_MARK_SLOTS.has(slot)) {
    const marks = slot === 'limit-mail-intent'
      ? (record(payload) ? Object.values(payload) : null)
      : (Array.isArray(payload) ? payload : null);
    if (marks && marks.every(mark => record(mark) && typeof mark.mailId === 'string')) {
      if (marks.every(mark => mark.state === 'submitted' && mark.mailId.length > 0)) return 'completed';
      if (marks.some(mark => mark.state === 'created' || mark.state === 'unknown')) return 'pending';
    }
    return '';
  }
  return typeof payload?.state === 'string' && payload.state !== 'snapshot' ? payload.state : '';
}

let onStarted = false;
let port;
const pending = new Map();
let sessionNonce;
let pollBusy = false;
let auditSources = {};

function connect(runtime) {
  if (port) return port;
  const current = runtime.connectNative(HOST);
  port = current;
  current.onMessage.addListener((message) => {
    if (message.protocolVersion !== 2) return;
    const request = pending.get(message.requestId);
    if (!request || message.messageType !== request.command + '_result') return;
    pending.delete(message.requestId);
    clearTimeout(request.timer);
    if (request.command === 'hello' && typeof message.payload?.sessionNonce === 'string') sessionNonce = message.payload.sessionNonce;
    request.resolve(message.payload);
  });
  current.onDisconnect.addListener(() => {
    // Read lastError to consume normal browser diagnostics for unregistered hosts.
    void runtime.lastError;
    if (port === current) {
      port = undefined;
      sessionNonce = undefined;
    }
    for (const [id, request] of pending) {
      clearTimeout(request.timer);
      request.reject(new Error('Desktop bridge disconnected'));
      pending.delete(id);
    }
  });
  return current;
}

export function bridgeRequest(command, runtime = chrome.runtime, extraPayload = {}) {
  if (!['hello', 'status', 'heartbeat', 'poll_commands', 'ack_command', 'telemetry_append_batch', 'telemetry_query_status', 'telemetry_sync_request'].includes(command)) {
    return Promise.reject(new Error('Unsupported desktop command'));
  }
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const current = connect(runtime);
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Desktop bridge timeout'));
    }, 2500);
    pending.set(id, {command, timer, resolve, reject});
    try {
      current.postMessage({
        protocolVersion: 2, requestId: id, messageType: command, command, timestamp: new Date().toISOString(),
        payload: {extensionVersion: runtime.getManifest().version, ...(sessionNonce ? {sessionNonce} : {}), ...extraPayload}
      });
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    }
  });
}

/** Prove global business silence across every writer this extension owns. */
export async function auditGlobalQuiescence(sources = auditSources) {
  const reasons = [];
  const walHeads = {};
  const {recoveryTransport, downloadsApi, activeJobs, activityRevision} = sources || {};
  const revisionBefore = activityRevision?.();

  if (typeof recoveryTransport !== 'function') {
    return {silent: false, reasons: ['audit_unavailable:recovery_transport'], evidence: null};
  }
  for (const slot of REQUIRED_WRITER_SLOTS) {
    let heads;
    try {
      const reply = await recoveryTransport({op: 'heads', slot});
      heads = reply?.payload;
    } catch {
      return {silent: false, reasons: [`audit_failed:${slot}`], evidence: null};
    }
    if (!Array.isArray(heads)) {
      return {silent: false, reasons: [`audit_failed:${slot}`], evidence: null};
    }
    walHeads[slot] = heads.map((head) => ({
      scope: typeof head?.scope === 'string' ? head.scope : '',
      state: headState(slot, head),
      at: typeof head?.payload?.at === 'number' ? head.payload.at : null
    }));
    for (const entry of walHeads[slot]) {
      if (entry.state === 'pending') reasons.push(`wal_pending:${slot}:${entry.scope}`);
      else if (!RESOLVED_STATES.has(entry.state) && entry.state !== 'snapshot') reasons.push(`wal_unknown:${slot}:${entry.scope}:${entry.state}`);
    }
  }

  let downloadsInProgress = 0;
  if (typeof downloadsApi?.search !== 'function') {
    reasons.push('audit_unavailable:downloads');
  } else {
    try {
      const items = await downloadsApi.search({state: 'in_progress'});
      if (!Array.isArray(items)) {
        downloadsInProgress = -1;
        reasons.push('audit_failed:downloads');
      } else {
        downloadsInProgress = items.length;
        if (items.length) reasons.push(`downloads_in_progress:${items.length}`);
      }
    } catch {
      downloadsInProgress = -1;
      reasons.push('audit_failed:downloads');
    }
  }

  let automationJobsActive = 0;
  if (typeof activeJobs !== 'function') {
    reasons.push('audit_unavailable:automation_jobs');
  } else {
    try {
      const jobs = await activeJobs();
      if (!Number.isInteger(jobs) || jobs < 0) {
        automationJobsActive = -1;
        reasons.push('audit_failed:automation_jobs');
      } else {
        automationJobsActive = jobs;
        if (jobs > 0) reasons.push(`automation_jobs_active:${jobs}`);
      }
    } catch {
      automationJobsActive = -1;
      reasons.push('audit_failed:automation_jobs');
    }
  }

  if (activityRevision && revisionBefore !== activityRevision()) {
    reasons.push('audit_changed:business_activity');
  }
  return {
    silent: reasons.length === 0,
    reasons,
    evidence: {auditedAt: new Date().toISOString(), walHeads, downloadsInProgress, automationJobsActive}
  };
}

/** How long an admitted update lease stays recognizable across reloads. */
export const LEASE_TTL_MS = 120_000;

function storageOf(sources) {
  return sources?.storageApi ?? (typeof chrome !== 'undefined' ? chrome.storage?.local : undefined);
}

/** The persisted update lease, or null when absent/expired/unreadable. */
export async function readUpdateLease(storage, now = Date.now()) {
  if (!storage || typeof storage.get !== 'function') return null;
  try {
    const stored = await storage.get('updateLease');
    const lease = stored?.updateLease;
    if (!lease || typeof lease !== 'object') return null;
    if (!Number.isFinite(lease.expiresAt) || lease.expiresAt <= now) return null;
    return lease;
  } catch {
    return null;
  }
}

/**
 * Apply one accepted command's lease side effect *before* its receipt.
 * prepare → persist the grant, reload → extend it, restore → retire it.
 * Returns the post-transition lease state; throws when persistence fails
 * (the caller must then deny the command).
 */
export async function applyLeaseTransition(command, storage, now = Date.now()) {
  if (command.action === 'restore') {
    if (storage && typeof storage.remove === 'function') await storage.remove('updateLease');
    return null;
  }
  if (command.action === 'prepare') {
    if (!storage || typeof storage.set !== 'function') {
      throw new Error('update lease storage unavailable');
    }
    const lease = {
      commandId: command.commandId,
      transactionId: command.transactionId,
      action: 'prepare',
      grantedAt: now,
      expiresAt: now + LEASE_TTL_MS
    };
    await storage.set({updateLease: lease});
    return lease;
  }
  const existing = await readUpdateLease(storage, now);
  if (command.action === 'reload' && existing && typeof storage?.set === 'function') {
    const extended = {...existing, expiresAt: now + LEASE_TTL_MS};
    await storage.set({updateLease: extended});
    return extended;
  }
  return existing;
}

/** Post-receipt side effects of an accepted command (spec §8: the bound
 * extension itself calls chrome.runtime.reload(), and only after the audited
 * ack was accepted). */
export function finishAcceptedCommand(command, runtime) {
  if (command.action === 'reload' && typeof runtime?.reload === 'function') runtime.reload();
}

/** Flat receipt envelope — the desktop verifier's contract (test_backend_admission). */
export function buildReceipt(command, audit, priorLease, lease, extensionVersion) {
  const base = {commandId: command.commandId, transactionId: command.transactionId};
  if (!audit.silent) {
    return {...base, status: 'rejected', detail: (audit.reasons || []).join('; ').slice(0, 400)};
  }
  return {
    ...base,
    status: 'accepted',
    ...audit.evidence,
    extensionVersion,
    priorLease: priorLease ?? null,
    updateLease: lease ?? null
  };
}

/**
 * Build one command receipt and apply its lease side effects.
 * A lease that cannot be persisted denies the command (fail-closed).
 */
export async function commandExchange(command, audit, runtime, storage, now = Date.now()) {
  const priorLease = await readUpdateLease(storage, now);
  let lease = null;
  let effective = audit;
  if (audit.silent) {
    try {
      lease = await applyLeaseTransition(command, storage, now);
    } catch (error) {
      effective = {
        silent: false,
        reasons: [...audit.reasons, `lease_persist_failed:${String(error?.message || error)}`],
        evidence: null
      };
    }
  }
  return buildReceipt(command, effective, priorLease, lease, runtime.getManifest().version);
}

function validCommand(command) {
  return command && typeof command.commandId === 'string' && typeof command.transactionId === 'string' &&
    typeof command.issuedAt === 'string' && typeof command.expiresAt === 'string' &&
    ['prepare', 'reload', 'restore', 'status'].includes(command.action) &&
    Number.isFinite(Date.parse(command.issuedAt)) && Number.isFinite(Date.parse(command.expiresAt)) &&
    Date.parse(command.expiresAt) > Date.now() && Date.parse(command.issuedAt) <= Date.now();
}

async function poll(runtime) {
  if (pollBusy || !sessionNonce) return;
  pollBusy = true;
  try {
    const result = await bridgeRequest('poll_commands', runtime);
    if (result?.error === 'invalid_or_expired_session') {
      sessionNonce = undefined;
      await bridgeRequest('hello', runtime);
      return;
    }
    if (result?.sessionNonce !== sessionNonce || !Array.isArray(result.commands) || result.commands.length > 1) return;
    const storage = storageOf(auditSources);
    for (const command of result.commands) {
      if (!validCommand(command)) continue;
      const audit = await auditGlobalQuiescence(auditSources);
      const receipt = await commandExchange(command, audit, runtime, storage);
      await bridgeRequest('ack_command', runtime, receipt);
      if (receipt.status === 'accepted') finishAcceptedCommand(command, runtime);
    }
  } catch { /* disconnected desktop remains fail-closed */ }
  finally { pollBusy = false; }
}

export function startDesktopBridge(runtime = chrome.runtime, alarms = chrome.alarms, options = {}) {
  if (onStarted) return;
  onStarted = true;
  auditSources = options || {};
  const hello = () => { void bridgeRequest('hello', runtime).then(() => poll(runtime)).catch(() => {}); };
  runtime.onStartup.addListener(hello);
  runtime.onInstalled.addListener(hello);
  alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM) {
      if (!sessionNonce) hello();
      else void bridgeRequest('heartbeat', runtime).then(() => poll(runtime)).catch(() => {});
    }
  });
  alarms.create(ALARM, {periodInMinutes: 1});
  setInterval(() => { if (port && sessionNonce) void poll(runtime); }, 1250);
  hello();
}
