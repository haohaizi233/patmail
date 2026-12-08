// Import from the PatMail MV3 service worker and call startDesktopBridge().
const HOST = 'com.patmail.desktop_manager';
const ALARM = 'patmail.desktop.heartbeat';
let onStarted = false;
let port;
const pending = new Map();
let sessionNonce;
let pollBusy = false;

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
  if (!['hello', 'status', 'heartbeat', 'poll_commands', 'ack_command'].includes(command)) {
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
    for (const command of result.commands) {
      if (!validCommand(command)) continue;
      // No business action is admitted until the extension implements and verifies
      // global quiescence across every writer and durable WAL.
      await bridgeRequest('ack_command', runtime, {
        commandId: command.commandId, transactionId: command.transactionId,
        status: 'rejected', detail: 'global_business_admission_unavailable'
      });
    }
  } catch { /* disconnected desktop remains fail-closed */ }
  finally { pollBusy = false; }
}

export function startDesktopBridge(runtime = chrome.runtime, alarms = chrome.alarms) {
  if (onStarted) return;
  onStarted = true;
  const hello = () => { void bridgeRequest('hello', runtime).then(() => poll(runtime)).catch(() => {}); };
  runtime.onStartup.addListener(hello);
  runtime.onInstalled.addListener(hello);
  alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM) void bridgeRequest('heartbeat', runtime).then(() => poll(runtime)).catch(() => {});
  });
  alarms.create(ALARM, {periodInMinutes: 1});
  setInterval(() => { if (port && sessionNonce) void poll(runtime); }, 1250);
  hello();
}

