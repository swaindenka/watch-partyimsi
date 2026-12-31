/* Sohbet ve tepkiler (tam ekranda yazma dahil). */
import { $, state, emit, colorFor } from './core.js';
import { isFullscreen, updateControls } from './controls.js';

export function renderMessages(messages) {
  $('#messages').innerHTML = '';
  state.messages = [];
  messages.forEach(appendMessage);
}

export function appendMessage(msg) {
  state.messages.push(msg);
  if (state.messages.length > 100) state.messages.shift();
  const list = $('#messages');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  const li = document.createElement('li');
  if (msg.system) {
    li.className = 'system';
    li.textContent = msg.text;
  } else {
    if (state.me && msg.userId === state.me.id) li.className = 'mine';
    const head = document.createElement('div');
    head.className = 'meta';
    const who = document.createElement('b');
    who.textContent = msg.name;
    who.style.color = colorFor(msg.userId).replace('45%)', '70%)');
    const time = document.createElement('time');
    time.textContent = new Date(msg.ts).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
    head.append(who, time);
    const body = document.createElement('div');
    body.className = 'text';
    body.textContent = msg.text;
    li.append(head, body);
  }
  list.append(li);
  if (atBottom || (state.me && msg.userId === state.me.id)) list.scrollTop = list.scrollHeight;
}

export function renderReactions(reactions) {
  const box = $('#reactions');
  box.innerHTML = '';
  for (const emoji of reactions) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'react';
    b.textContent = emoji;
    b.addEventListener('click', () => emit('react', { emoji }));
    box.append(b);
  }
}

export function floatEmoji(emoji, by) {
  const el = document.createElement('div');
  el.className = 'floater';
  el.style.left = `${10 + Math.random() * 80}%`;
  const e = document.createElement('span');
  e.textContent = emoji;
  const n = document.createElement('small');
  n.textContent = by;
  el.append(e, n);
  $('#floaters').append(el);
  setTimeout(() => el.remove(), 3000);
}

$('#chatForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#chatInput');
  const text = input.value.trim();
  if (!text) return;
  emit('chat', { text });
  input.value = '';
});

// ---- tam ekrandayken sohbete yazma
export function openFsChat() {
  if (!isFullscreen()) return;
  $('#fsChat').hidden = false;
  $('#fsChatInput').focus();
  updateControls();
}
export function closeFsChat() {
  $('#fsChat').hidden = true;
  $('#fsChatInput').value = '';
  $('#fsChatInput').blur();
  updateControls();
}
$('#fsChat').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('#fsChatInput').value.trim();
  if (text) emit('chat', { text });
  closeFsChat();
});
$('#fsChatInput').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeFsChat();
});
