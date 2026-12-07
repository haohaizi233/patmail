// Import from the PatMail MV3 service worker and call startDesktopBridge().
const HOST = 'com.patmail.desktop_manager';
const ALARM = 'patmail.desktop.heartbeat';
let onStarted = false;
let port;
const pending = new Map();

function connect(runtime) {
  if (port) return port;
  const current = runtime.connectNative(HOST);
  port = current;
  current.onMessage.addListener((message) => {
    if (message.protocolVersion !== 1) return;
    const request = pending.get(message.requestId);
    if (!request || message.messageType !== request.command + '_result') return;
    pending.delete(message.requestId);
    clearTimeout(request.timer);
    request.resolve(message.payload);
  });
  current.onDisconnect.addListener(() => {
    // Read lastError to consume normal browser diagnostics for unregistered hosts.
    void runtime.lastError;
    if (port === current) port = undefined;
    for (const [id, request] of pending) {
      clearTimeout(request.timer);
      request.reject(new Error('Desktop bridge disconnected'));
      pending.delete(id);
    }
  });
  return current;
}

export function bridgeRequest(command, runtime = chrome.runtime) {
  if (!['hello', 'status', 'heartbeat'].includes(command)) {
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
        protocolVersion: 1, requestId: id, messageType: command, command, timestamp: new Date().toISOString(),
        payload: {extensionVersion: runtime.getManifest().version}
      });
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    }
  });
}

export function startDesktopBridge(runtime = chrome.runtime, alarms = chrome.alarms) {
  if (onStarted) return;
  onStarted = true;
  const hello = () => { void bridgeRequest('hello', runtime).catch(() => {}); };
  runtime.onStartup.addListener(hello);
  runtime.onInstalled.addListener(hello);
  alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM) void bridgeRequest('heartbeat', runtime).catch(() => {});
  });
  alarms.create(ALARM, {periodInMinutes: 1});
  hello();
}

