import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { create } from 'zustand';
import { useAuthStore } from '@/stores/auth';
import { activatePush, preparePush, retryPushRevocations } from './pushReceipts';

let requestedPermission = false;
let registering: Promise<string | null> | null = null;
let lastSuccess: { tag: string; workspace: string; at: number } | null = null;

Notifications.setNotificationHandler({
  handleNotification: async () => {
    const show = !!useAuthStore.getState().token && !useAuthStore.getState().requiresAgreement;
    return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: show };
  },
});

/**
 * Ask for permission, fetch the native FCM registration token and register it
 * with the workspace. Safe to call on every launch; failures are swallowed
 * (simulators, missing google-services.json, denied permission).
 */
export async function registerForPush(): Promise<string | null> {
  if (registering) return registering;
  const scope = useAuthStore.getState();
  if (!scope.token || scope.requiresAgreement) return null;
  const tag = scope.pushActivation;
  if (lastSuccess && lastSuccess.tag === tag && lastSuccess.workspace === scope.workspaceUrl &&
      Date.now() - lastSuccess.at < 6 * 3600000) return null;
  const current = () => useAuthStore.getState();
  const stillCurrent = () => current().pushActivation === scope.pushActivation && current().token === scope.token && current().workspaceUrl === scope.workspaceUrl && !current().requiresAgreement;
  registering = (async () => {
    if (!Device.isDevice) return null;
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync('default', {
        name: 'Default', importance: Notifications.AndroidImportance.HIGH, vibrationPattern: [0, 250, 250, 250],
      });
    }
    const permission = await Notifications.getPermissionsAsync();
    let status = permission.status;
    if (status !== 'granted' && permission.canAskAgain && !requestedPermission) {
      requestedPermission = true;
      status = (await Notifications.requestPermissionsAsync()).status;
    }
    if (status !== 'granted') return null;

    // Native FCM registration token — the server talks to FCM HTTP v1 directly,
    // so there is no Expo push service and no EAS project id in the loop.
    const tokenResponse = await Notifications.getDevicePushTokenAsync();
    const token = String(tokenResponse.data);
    if (!stillCurrent() || !await preparePush(scope, current) || !stillCurrent()) return null;
    await activatePush(scope, {
      push_token: token,
      platform: Platform.OS,
      device_name: `${Device.manufacturer || ''} ${Device.modelName || ''}`.trim() || undefined,
      app_version: Constants.expoConfig?.version,
    });
    if (!stillCurrent()) return null;
    lastSuccess = { tag, workspace: scope.workspaceUrl, at: Date.now() };
    return token;
  })().catch(e => {
    console.warn('[push] registration skipped:', (e as Error).message);
    return null;
  }).finally(() => {
    registering = null;
    if (current().token && !stillCurrent() && !current().requiresAgreement) void registerForPush();
    void retryPushRevocations(current).catch(() => {});
  });
  return registering;
}

/**
 * Deep link from a tapped notification, waiting for the (app) navigator.
 *
 * On a cold start the tap arrives while the root layout is still showing
 * <Loading /> (session not hydrated), i.e. before any navigator exists.
 * expo-router queues a router.push() made at that point and replays it as
 * soon as the root navigator mounts — against the initial `index` state and
 * racing the index → (tabs) redirect — which leaves an empty navigator: a
 * white screen (TestFlight, iOS DM pushes). So the root layout never navigates
 * for a notification; it parks the href here and `(app)/_layout.tsx` pushes it
 * once the app stack (with the tabs beneath it) is on screen. The same path
 * serves warm taps, where the (app) layout is already mounted.
 */
export const usePendingNotificationHref = create<{ href: string | null; set: (href: string | null) => void }>((set) => ({
  href: null,
  set: (href) => set({ href }),
}));

/** Park the tapped notification's target route; safe to call with null. */
export function queueNotificationResponse(resp: Notifications.NotificationResponse | null | undefined): void {
  const href = resp ? hrefForNotificationData(resp.notification.request.content.data) : null;
  if (href && useAuthStore.getState().token) usePendingNotificationHref.getState().set(href);
  // A response is handled once: otherwise it would replay every time the (app)
  // layout mounts (logout → login) or the root layout re-runs its effect.
  try { Notifications.clearLastNotificationResponse(); } catch { /* older native module */ }
}

/** Route a tapped notification to the right screen. Returns an expo-router href. */
export function hrefForNotificationData(data: any): string | null {
  // Historical notifications can outlive a login. Fetch fresh activity under
  // the current account instead of following an old workspace-specific route.
  return data?.kind ? '/notifications' : null;
}
