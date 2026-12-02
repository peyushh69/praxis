import { MiniAlarm } from '../types';
import { getTimeframeDailySlots, parseTimeToMinutes } from '../components/MiniAlarmSection';

let swRegistration: ServiceWorkerRegistration | null = null;

/**
 * Registers /sw.js so Android Chrome & Desktop PWAs can display real OS-level notifications
 * (Android Chrome rejects `new Notification()` and requires `registration.showNotification()`).
 */
export async function registerAlarmServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }

  try {
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    swRegistration = reg;

    // Request Periodic Background Sync if browser supports it
    try {
      const anyReg = reg as unknown as {
        periodicSync?: { register: (tag: string, opts: { minInterval: number }) => Promise<void> };
      };
      if (anyReg.periodicSync) {
        await anyReg.periodicSync.register('praxis-alarm-check', {
          minInterval: 15 * 60 * 1000,
        });
      }
    } catch {
      // Periodic sync requires installed PWA permission; ignore if unavailable
    }

    return reg;
  } catch (err) {
    console.warn('Service worker registration failed:', err);
    return null;
  }
}

async function postToSW(message: Record<string, unknown>): Promise<void> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  try {
    const reg = swRegistration || (await navigator.serviceWorker.ready);
    const target = reg.active || reg.waiting || reg.installing || navigator.serviceWorker.controller;
    if (target) {
      target.postMessage(message);
    }
  } catch {
    // Ignore
  }
}

/**
 * Syncs all current alarms to the Service Worker so it tracks them in IndexedDB
 * and schedules OS notification triggers where supported.
 */
export function syncAlarmsToServiceWorker(alarms: MiniAlarm[]): void {
  postToSW({
    type: 'SYNC_ALARMS',
    alarms: alarms.map((a) => ({
      id: a.id,
      title: a.title,
      enabled: a.enabled,
      targetTimestamp: a.targetTimestamp,
      linkedTaskTitle: a.linkedTaskTitle || null,
    })),
  });
}

/**
 * Displays a real OS/Android system notification with vibration and STOP/OPEN buttons.
 */
export async function showNativeAlarmNotification(alarm: MiniAlarm): Promise<void> {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;

  try {
    if ('serviceWorker' in navigator) {
      const reg = swRegistration || (await navigator.serviceWorker.ready);
      if (reg && reg.showNotification) {
        const title = alarm.title ? `ALARM: ${alarm.title}` : 'PRAXIS ALARM';
        const body = alarm.linkedTaskTitle
          ? `Task: ${alarm.linkedTaskTitle} — Tap STOP to dismiss`
          : 'Scheduled alarm is ringing — Tap STOP to dismiss';

        const opts: NotificationOptions & {
          vibrate?: number[];
          renotify?: boolean;
          actions?: Array<{ action: string; title: string }>;
        } = {
          body,
          icon: '/pwa-192x192.png?v=4',
          badge: '/pwa-192x192.png?v=4',
          tag: `praxis-alarm-${alarm.id}`,
          renotify: true,
          requireInteraction: true,
          vibrate: [300, 120, 300, 120, 300, 400, 300, 120, 300],
          actions: [
            { action: 'stop', title: 'STOP' },
            { action: 'open', title: 'OPEN APP' },
          ],
          data: { alarmId: alarm.id },
        };

        try {
          await reg.showNotification(title, opts);
          return;
        } catch {
          delete opts.actions;
          await reg.showNotification(title, opts);
          return;
        }
      }
    }
  } catch {
    // Fallback below
  }

  // Fallback for desktop browsers without active SW
  try {
    new Notification(`ALARM: ${alarm.title}`, {
      body: alarm.linkedTaskTitle ? `Task: ${alarm.linkedTaskTitle}` : 'Alarm is ringing',
      icon: '/pwa-192x192.png?v=4',
      requireInteraction: true,
    });
  } catch {
    // Ignore
  }
}

export function closeNativeAlarmNotification(alarmId: string): void {
  postToSW({ type: 'CLOSE_ALARM_NOTIFICATION', alarmId });
}

/**
 * Subscribe to STOP actions tapped directly from the Android notification shade.
 */
export function onServiceWorkerStopAlarm(callback: (alarmId: string) => void): () => void {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return () => {};
  }
  const handler = (event: MessageEvent) => {
    if (event.data && event.data.type === 'STOP_ALARM' && event.data.alarmId) {
      callback(event.data.alarmId);
    }
  };
  navigator.serviceWorker.addEventListener('message', handler);
  return () => navigator.serviceWorker.removeEventListener('message', handler);
}

export function isAndroidDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /android/i.test(navigator.userAgent);
}

/**
 * Opens Android's built-in default Clock app with the alarm hour, minute & label pre-filled.
 * Once saved in the phone's Clock app, it rings 100% natively even if Chrome is closed or phone restarts!
 */
export function openInAndroidClock(title: string, targetTimestamp: number | null, clockTime?: string): boolean {
  if (typeof window === 'undefined') return false;

  let hour = 9;
  let minutes = 0;

  if (targetTimestamp && Number.isFinite(targetTimestamp)) {
    const d = new Date(targetTimestamp);
    hour = d.getHours();
    minutes = d.getMinutes();
  } else if (clockTime) {
    const total = parseTimeToMinutes(clockTime, 540);
    hour = Math.floor(total / 60);
    minutes = total % 60;
  }

  const cleanLabel = encodeURIComponent((title || 'Praxis Alarm').slice(0, 60));
  const intentUrl = `intent:#Intent;action=android.intent.action.SET_ALARM;i.android.intent.extra.alarm.HOUR=${hour};i.android.intent.extra.alarm.MINUTES=${minutes};S.android.intent.extra.alarm.MESSAGE=${cleanLabel};B.android.intent.extra.alarm.SKIP_UI=false;end`;

  const link = document.createElement('a');
  link.href = intentUrl;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    document.body.removeChild(link);
  }, 500);
  return true;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatICSLocalDateTime(d: Date): string {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}T${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function escapeICSText(str: string): string {
  return (str || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
}

/**
 * Generates an RFC 5545 .ics calendar file containing native OS VALARM alerts for all alarms
 * (including every hourly slot in a 9AM–9PM timeframe and every ring in a 6H 6x session).
 * Importing this file once into the phone's default Calendar guarantees native phone alerts
 * even when Chrome is completely closed.
 */
export function exportAlarmsToPhoneCalendar(alarmsToExport: MiniAlarm[]): boolean {
  if (typeof window === 'undefined' || alarmsToExport.length === 0) return false;

  const now = new Date();
  const stamp = formatICSLocalDateTime(now);
  const events: string[] = [];

  const pushEvent = (uid: string, summary: string, startDate: Date, dailyRepeat: boolean, description: string) => {
    const endDate = new Date(startDate.getTime() + 5 * 60 * 1000);
    const lines = [
      'BEGIN:VEVENT',
      `UID:${uid}@praxis.app`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${formatICSLocalDateTime(startDate)}`,
      `DTEND:${formatICSLocalDateTime(endDate)}`,
      `SUMMARY:${escapeICSText(summary)}`,
      `DESCRIPTION:${escapeICSText(description)}`,
    ];
    if (dailyRepeat) {
      lines.push('RRULE:FREQ=DAILY');
    }
    // Native OS Alert right on time (0 min before) + 1 min follow-up alert
    lines.push(
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${escapeICSText(summary)}`,
      'TRIGGER:PT0M',
      'END:VALARM',
      'BEGIN:VALARM',
      'ACTION:AUDIO',
      'TRIGGER:PT0M',
      'END:VALARM',
      'END:VEVENT'
    );
    events.push(lines.join('\r\n'));
  };

  alarmsToExport.forEach((alarm) => {
    const desc = alarm.linkedTaskTitle
      ? `Praxis Alarm — Linked Task: ${alarm.linkedTaskTitle}`
      : 'Praxis Scheduled Alarm';

    if (alarm.type === 'timeframe') {
      const slots = getTimeframeDailySlots(
        alarm.windowStartTime || '09:00',
        alarm.windowEndTime || '21:00',
        alarm.intervalMinutes || 60
      );
      slots.forEach((slotMins, idx) => {
        const hrs = Math.floor(slotMins / 60);
        const mins = slotMins % 60;
        const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hrs, mins, 0, 0);
        if (dt.getTime() <= now.getTime()) {
          dt.setDate(dt.getDate() + 1);
        }
        pushEvent(`${alarm.id}-slot-${idx}`, alarm.title, dt, true, desc);
      });
    } else if (alarm.type === 'trip_repeat') {
      const total = Math.max(1, alarm.tripTotalRings || 6);
      const completed = alarm.tripCompletedRings || 0;
      const remaining = Math.max(1, total - completed);
      const stepMs = Math.max(1, alarm.intervalMinutes || 60) * 60 * 1000;
      const firstMs =
        alarm.targetTimestamp && alarm.targetTimestamp > now.getTime()
          ? alarm.targetTimestamp
          : now.getTime() + stepMs;

      for (let i = 0; i < remaining; i++) {
        const dt = new Date(firstMs + i * stepMs);
        pushEvent(
          `${alarm.id}-trip-${i}`,
          `${alarm.title} (${completed + i + 1}/${total})`,
          dt,
          false,
          desc
        );
      }
    } else if (alarm.type === 'clock') {
      const totalMins = parseTimeToMinutes(alarm.clockTime || '09:00', 540);
      const dt = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        Math.floor(totalMins / 60),
        totalMins % 60,
        0,
        0
      );
      if (dt.getTime() <= now.getTime()) {
        dt.setDate(dt.getDate() + 1);
      }
      pushEvent(`${alarm.id}-clock`, alarm.title, dt, Boolean(alarm.repeat), desc);
    } else {
      // Interval alarm
      const stepMs = Math.max(1, alarm.intervalMinutes || 30) * 60 * 1000;
      const firstMs =
        alarm.targetTimestamp && alarm.targetTimestamp > now.getTime()
          ? alarm.targetTimestamp
          : now.getTime() + stepMs;
      const count = alarm.repeat ? Math.min(12, Math.max(1, Math.floor((12 * 60) / Math.max(5, alarm.intervalMinutes || 30)))) : 1;
      for (let i = 0; i < count; i++) {
        const dt = new Date(firstMs + i * stepMs);
        pushEvent(`${alarm.id}-int-${i}`, alarm.title, dt, false, desc);
      }
    }
  });

  if (events.length === 0) return false;

  const icsContent = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Praxis//Smart Alarms//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    ...events,
    'END:VCALENDAR',
  ].join('\r\n');

  const blob = new Blob([icsContent], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = alarmsToExport.length === 1
    ? `praxis-${alarmsToExport[0].title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24) || 'alarm'}.ics`
    : 'praxis-phone-alarms.ics';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 1500);
  return true;
}
