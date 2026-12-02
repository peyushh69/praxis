/* Praxis Service Worker — Native Phone Notifications & Background Alarm Sync */

const DB_NAME = 'praxis_alarms_sw_db';
const STORE_NAME = 'state';
const SW_VERSION = 'praxis-sw-v2';

let cachedAlarms = [];
let swCheckTimer = null;

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      await self.clients.claim();
      await loadAlarmsFromDB();
      startSwAlarmCheck();
    })()
  );
});

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveAlarmsToDB(alarms) {
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(alarms, 'alarms');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore IndexedDB quota/privacy errors
  }
}

async function loadAlarmsFromDB() {
  try {
    const db = await openDB();
    const data = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get('alarms');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (Array.isArray(data)) {
      cachedAlarms = data;
    }
  } catch {
    // Ignore
  }
  return cachedAlarms;
}

async function showAlarmNotification(alarm, options = {}) {
  const tag = `praxis-alarm-${alarm.id}`;
  const title = alarm.title ? `ALARM: ${alarm.title}` : 'PRAXIS ALARM';
  const body = alarm.linkedTaskTitle
    ? `Task: ${alarm.linkedTaskTitle} — Tap STOP to dismiss`
    : 'Scheduled alarm is ringing — Tap STOP to dismiss';

  const notifOptions = {
    body,
    icon: '/pwa-192x192.png?v=4',
    badge: '/pwa-192x192.png?v=4',
    tag,
    renotify: true,
    requireInteraction: true,
    silent: false,
    vibrate: [300, 120, 300, 120, 300, 400, 300, 120, 300],
    actions: [
      { action: 'stop', title: 'STOP' },
      { action: 'open', title: 'OPEN APP' },
    ],
    data: {
      alarmId: alarm.id,
      url: '/',
    },
    ...options,
  };

  try {
    await self.registration.showNotification(title, notifOptions);
  } catch {
    // Fallback without actions if platform restricts notification actions
    delete notifOptions.actions;
    try {
      await self.registration.showNotification(title, notifOptions);
    } catch {
      // Ignore
    }
  }
}

async function scheduleTimestampTriggersIfSupported(alarms) {
  if (typeof self.TimestampTrigger === 'undefined') return;

  try {
    // Clear existing scheduled trigger notifications first
    const existing = await self.registration.getNotifications({ includeTriggered: true });
    existing.forEach((n) => {
      if (n.tag && n.tag.startsWith('praxis-trigger-')) {
        n.close();
      }
    });

    const now = Date.now();
    for (const alarm of alarms) {
      if (
        alarm &&
        alarm.enabled &&
        typeof alarm.targetTimestamp === 'number' &&
        alarm.targetTimestamp > now + 2000
      ) {
        await showAlarmNotification(alarm, {
          tag: `praxis-trigger-${alarm.id}`,
          showTrigger: new self.TimestampTrigger(alarm.targetTimestamp),
        });
      }
    }
  } catch {
    // TimestampTrigger not enabled on this browser build
  }
}

async function checkDueAlarmsInSW() {
  if (!cachedAlarms || cachedAlarms.length === 0) {
    await loadAlarmsFromDB();
  }
  if (!cachedAlarms || cachedAlarms.length === 0) return;

  const now = Date.now();
  let modified = false;

  // Check if any open visible client is already handling it
  const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const hasVisibleClient = windowClients.some((c) => c.visibilityState === 'visible');

  for (let i = 0; i < cachedAlarms.length; i++) {
    const alarm = cachedAlarms[i];
    if (
      alarm &&
      alarm.enabled &&
      typeof alarm.targetTimestamp === 'number' &&
      now >= alarm.targetTimestamp &&
      !alarm._swNotifiedAt
    ) {
      alarm._swNotifiedAt = now;
      modified = true;

      if (!hasVisibleClient) {
        await showAlarmNotification(alarm);
      }
    }
  }

  if (modified) {
    await saveAlarmsToDB(cachedAlarms);
  }
}

function startSwAlarmCheck() {
  if (swCheckTimer) clearInterval(swCheckTimer);
  swCheckTimer = setInterval(() => {
    checkDueAlarmsInSW();
  }, 15000);
}

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'SYNC_ALARMS' && Array.isArray(data.alarms)) {
    cachedAlarms = data.alarms.map((a) => ({ ...a }));
    event.waitUntil(
      Promise.all([
        saveAlarmsToDB(cachedAlarms),
        scheduleTimestampTriggersIfSupported(cachedAlarms),
      ])
    );
    startSwAlarmCheck();
  } else if (data.type === 'SHOW_ALARM_NOTIFICATION' && data.alarm) {
    event.waitUntil(showAlarmNotification(data.alarm));
  } else if (data.type === 'CLOSE_ALARM_NOTIFICATION' && data.alarmId) {
    event.waitUntil(
      self.registration.getNotifications({ tag: `praxis-alarm-${data.alarmId}` }).then((list) => {
        list.forEach((n) => n.close());
      })
    );
  } else if (data.type === 'SHOW_GENERIC_NOTIFICATION' && data.title) {
    event.waitUntil(
      self.registration.showNotification(data.title, {
        body: data.body || '',
        icon: '/pwa-192x192.png?v=4',
        badge: '/pwa-192x192.png?v=4',
        vibrate: [200, 100, 200],
        ...(data.options || {}),
      })
    );
  }
});

self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'praxis-alarm-check') {
    event.waitUntil(checkDueAlarmsInSW());
  }
});

self.addEventListener('notificationclick', (event) => {
  const notification = event.notification;
  const action = event.action;
  const alarmId = notification.data && notification.data.alarmId;

  notification.close();

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      if (action === 'stop' && alarmId) {
        for (const client of windowClients) {
          client.postMessage({ type: 'STOP_ALARM', alarmId });
        }
        return;
      }

      for (const client of windowClients) {
        if ('focus' in client) {
          await client.focus();
          return;
        }
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow('/');
      }
    })()
  );
});
