/* Cihaz: izlerken telefonun / bilgisayarın ekranı kapanmasın; yayıncı sekmeyi yanlışlıkla kapatmasın. */
import { state } from './core.js';

let lock = null;
let asking = false;
async function updateWakeLock() {
  if (!('wakeLock' in navigator) || asking) return;
  const want = document.visibilityState === 'visible' && Boolean(state.player && state.pb && state.pb.playing);
  if (!want && lock) {
    const l = lock;
    lock = null;
    l.release().catch(() => {});
  } else if (want && !lock) {
    asking = true;
    try {
      const l = await navigator.wakeLock.request('screen');
      l.addEventListener('release', () => lock === l && (lock = null)); // sekme arkaya alınınca tarayıcı bırakır
      lock = l;
    } catch {
      /* düşük pil modu gibi durumlarda verilmez */
    } finally {
      asking = false;
    }
  }
}
setInterval(updateWakeLock, 2000);
document.addEventListener('visibilitychange', updateWakeLock);
export const hasWakeLock = () => Boolean(lock);

// Canlı yayın bu sekmeden gidiyor: kapatılırsa herkesin görüntüsü kesilir
window.addEventListener('beforeunload', (e) => {
  if (state.liveRole !== 'sharer' || state.users.length < 2) return;
  e.preventDefault();
  e.returnValue = ''; // eski tarayıcılar
});
