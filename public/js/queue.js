/* Oynatma listesi: sıradaki videolar ve video bitince çıkan geri sayım. */
import { $, state, socket, canControl, emit } from './core.js';

const TYPE_ICON = { youtube: '▶️', url: '🔗', file: '📁', live: '📡' };

function button(text, title, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'ghost tiny';
  b.textContent = text;
  b.title = title;
  b.setAttribute('aria-label', title);
  b.addEventListener('click', onClick);
  return b;
}

export function setQueue(items) {
  state.queue = items || [];
  renderQueue();
}

export function renderQueue() {
  const allowed = canControl();
  const items = state.queue;
  $('#queueCount').textContent = items.length;
  $('#queueEmpty').hidden = items.length > 0;
  $('#queueNextBtn').hidden = !items.length || !allowed;
  $('#queueTools').hidden = !allowed;
  $('#queueList').replaceChildren(
    ...items.map((it, i) => {
      const li = document.createElement('li');
      const title = document.createElement('span');
      title.className = 'queue-title';
      title.textContent = `${TYPE_ICON[it.source.type] || ''} ${it.source.title}`;
      title.title = `${it.source.title} — ekleyen: ${it.by}`;
      li.append(title);
      if (allowed) {
        const id = it.id;
        li.append(button('▶', `Şimdi oynat: ${it.source.title}`, () => emit('queue:play', { id })));
        if (i > 0) li.append(button('↑', `Yukarı taşı: ${it.source.title}`, () => emit('queue:move', { id, dir: -1 })));
        li.append(button('✕', `Listeden çıkar: ${it.source.title}`, () => emit('queue:remove', { id })));
      }
      return li;
    })
  );
}

let countdown = null;
export function showUpNext(info) {
  clearInterval(countdown);
  countdown = null;
  const box = $('#upNext');
  box.hidden = !info;
  if (!info) return;
  const end = Date.now() + info.inMs;
  const tick = () => {
    $('#upNextText').textContent = `Sıradaki (${Math.max(0, Math.ceil((end - Date.now()) / 1000))} sn): ${info.title}`;
  };
  tick();
  countdown = setInterval(tick, 250);
  $('#upNextNow').hidden = !canControl();
  $('#upNextCancel').hidden = !canControl();
}

$('#queueNextBtn').addEventListener('click', () => emit('queue:next', {}));
$('#upNextNow').addEventListener('click', () => emit('queue:next', {}));
$('#upNextCancel').addEventListener('click', () => emit('upnext:cancel', {}));
socket.on('queue', ({ items }) => setQueue(items));
socket.on('upnext', showUpNext);
