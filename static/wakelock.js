// Opt-in "Keep tab awake" for the drop page, via the Screen Wake Lock API.
//
// The site only exists while this tab is open and running, and a sleeping screen can freeze or
// throttle the tab. A screen wake lock keeps the display (and so the tab) awake while the user
// has opted in. Browsers release the lock whenever the page is hidden, so we re-acquire it on
// `visibilitychange` when the page comes back. Dependency-free and injectable for tests.

/**
 * True when this environment exposes the Screen Wake Lock API.
 * @param {any} [nav]
 */
export function wakeLockSupported(nav = globalThis.navigator) {
  return Boolean(nav && nav.wakeLock && typeof nav.wakeLock.request === "function");
}

/**
 * Create a wake-lock controller.
 * Returns { supported, enabled, active, enable(), disable(), destroy() }.
 * `onChange({ enabled, active, error })` fires whenever the state changes.
 *
 * @param {{ nav?: any, doc?: any,
 *   onChange?: (state: { enabled: boolean, active: boolean, error: any }) => void }} [opts]
 */
export function createWakeLock({
  nav = globalThis.navigator,
  doc = globalThis.document,
  onChange = () => {},
} = {}) {
  const supported = wakeLockSupported(nav);
  /** @type {any} */
  let sentinel = null;
  let enabled = false;
  /** @type {Promise<void> | null} */
  let acquiring = null;

  const emit = (error = null) => onChange({ enabled, active: Boolean(sentinel), error });

  const onRelease = () => {
    // The browser released it (tab hidden, battery saver…). Keep `enabled` so we re-acquire.
    sentinel = null;
    emit();
  };

  /** @returns {Promise<void>} */
  async function acquire() {
    if (!supported || !enabled || sentinel) return;
    if (doc && doc.visibilityState && doc.visibilityState !== "visible") return;
    if (acquiring) return acquiring;
    acquiring = (async () => {
      try {
        const s = await nav.wakeLock.request("screen");
        if (!enabled) {
          // Disabled while the request was in flight.
          await s.release?.();
          return;
        }
        sentinel = s;
        s.addEventListener?.("release", onRelease, { once: true });
        emit();
      } catch (err) {
        // NotAllowedError (policy, battery saver, no user activation…): report and stay off.
        enabled = false;
        emit(err);
      } finally {
        acquiring = null;
      }
    })();
    return acquiring;
  }

  const onVisibility = () => {
    if (doc.visibilityState === "visible") acquire();
  };
  if (supported && doc?.addEventListener) doc.addEventListener("visibilitychange", onVisibility);

  return {
    supported,
    get enabled() {
      return enabled;
    },
    get active() {
      return Boolean(sentinel);
    },
    async enable() {
      if (!supported) return false;
      enabled = true;
      await acquire();
      return Boolean(sentinel);
    },
    async disable() {
      enabled = false;
      const s = sentinel;
      sentinel = null;
      if (s) {
        s.removeEventListener?.("release", onRelease);
        try {
          await s.release();
        } catch {
          // already released
        }
      }
      emit();
    },
    destroy() {
      if (supported && doc?.removeEventListener) {
        doc.removeEventListener("visibilitychange", onVisibility);
      }
      return this.disable();
    },
  };
}
