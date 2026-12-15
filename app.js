import { createLiveSessions } from './rtc.js';
const get = id => document.getElementById(id);
let session;
const player = get('listen-audio');
let songUrl;
let joined = false;
let playback;
let clockOffset = 0;
let cursor = 0;
let recorder;
let polling;
let localSeat = 0;
const messages = get('messages');
const mediaUrls = new Set();

async function api(path, method = 'GET', data) {
  const headers = {};
  if (session) headers.Authorization = 'Bearer ' + session.member;
  if (data) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch('/api/rooms' + path, {method, headers, body: JSON.stringify(data), signal: AbortSignal.timeout(10000)});
  } catch {
    throw new Error('Duo server is unreachable. Check the server address and your connection.');
  }
  if (response.status >= 500 && !response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('The Duo server is currently unavailable.');
  }
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), {status: response.status});
  return result;
}

function action(handler) {
  return async event => {
    event.preventDefault();
    get('error').textContent = '';
    try { await handler(); }
    catch (error) { get('error').textContent = error.message; }
  };
}

const live = createLiveSessions({
  getRoom: () => session?.code,
  getSeat: () => localSeat,
  request: (room, method, body) => api('/' + room + '/connection', method, body)
});

const eventPath = () => '/' + session.code + '/events';
async function send(kind, value, name) {
  await api(eventPath(), 'POST', {kind, value, name});
}

const emoji = ['💜', '😂', '✨'];
function render(event) {
  if (event.kind === 'song') {
    resetPlayer();
    const [header, encoded] = event.value.split(',');
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    songUrl = URL.createObjectURL(new Blob([bytes], {type:header.slice(5).split(';')[0]}));
    player.src = songUrl;
    get('listen-status').textContent = event.name;
    get('listen-play').disabled = false;
    get('listen-pause').disabled = false;
    return;
  }
  if (event.kind === 'playback') {
    const [mode, position] = event.value.split(':');
    playback = {mode, position:Number(position), at:event.at};
    return;
  }
  if (event.kind === 'reaction') {
    const [id, symbol] = JSON.parse(event.value);
    const button = messages.querySelector('[data-id="' + Number(id) + '"]')?.querySelectorAll('.reactions button')[emoji.indexOf(symbol)];
    if (button) {
      const seats = new Set((button.dataset.seats || '').split(',').filter(Boolean));
      const seat = String(event.sender);
      if (seats.has(seat)) seats.delete(seat);
      else seats.add(seat);
      button.dataset.seats = [...seats].join(',');
      button.textContent = symbol + (seats.size ? ' ' + seats.size : '');
      button.setAttribute('aria-pressed', String(seats.has(String(localSeat))));
    }
    return;
  }
  const item = document.createElement('article');
  item.dataset.id = event.id;
  item.classList.toggle('mine', event.sender === localSeat);
  item.textContent = event.sender === localSeat ? 'You \u00b7 ' : 'Friend \u00b7 ';
  if (event.kind === 'text') item.append(event.value);
  if (event.kind === 'track') item.append('Shared a Spotify track');
  if (event.kind === 'jam') {
    const link = document.createElement('a');
    link.href = event.value;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Join Jam in Spotify';
    item.append(link, ' · Playback is controlled in Spotify.');
  }
  if (event.kind === 'file') {
    const bytes = Uint8Array.from(atob(event.value), char => char.charCodeAt(0));
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([bytes], {type:'application/octet-stream'}));
    link.download = event.name;
    link.textContent = 'Download ' + event.name;
    mediaUrls.add(link.href);
    item.append(link);
  }
  if (['voice', 'gif', 'visual'].includes(event.kind)) {
    const [header, data] = event.value.split(',');
    const mimeType = header.slice(5).split(';')[0];
    const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], {type:mimeType}));
    mediaUrls.add(url);
    const media = document.createElement(mimeType.startsWith('image/') ? 'img' : mimeType.startsWith('video/') ? 'video' : 'audio');
    media.src = url;
    if (media.tagName === 'IMG') media.alt = 'Photo or GIF from chat';
    else media.controls = true;
    item.append(media);
  }
  const reactions = document.createElement('div');
  reactions.className = 'reactions';
  for (const symbol of emoji) {
    const button = document.createElement('button');
    button.textContent = symbol;
    button.setAttribute('aria-label', 'React ' + symbol);
    button.setAttribute('aria-pressed', 'false');
    button.onclick = action(() => send('reaction', JSON.stringify([event.id, symbol])));
    reactions.append(button);
  }
  item.append(reactions);
  messages.append(item);
  while (messages.children.length > 150) {
    const oldest = messages.firstElementChild;
    const media = oldest.querySelector('img, audio, video, a[download]');
    if (media) {
      const url = media.src || media.href;
      URL.revokeObjectURL(url);
      mediaUrls.delete(url);
    }
    oldest.remove();
  }
  messages.scrollTop = messages.scrollHeight;
}

async function poll() {
  const active = session;
  try {
    const data = await api(eventPath() + '?after=' + cursor);
    if (active !== session) return;
    get('status').textContent = data.paired ? 'Room paired' : 'Waiting for your friend';
    const incoming = cursor > 0 && data.events.some(event => event.sender !== localSeat && event.kind !== 'reaction');
    if (incoming && document.hidden && 'Notification' in window && Notification.permission === 'granted' && alerts) {
      try { await alerts.showNotification('Duo 💜', {body:'Your bestie sent a message', tag:'duo-chat'}); } catch {}
      if (active !== session) return;
    }
    for (const event of data.events) {
      render(event);
      cursor = event.id;
    }
    if (Number.isFinite(data.now)) clockOffset = data.now - Date.now();
    live.setPaired(data.paired);
    syncPlayer();
    const track = get('current-track');
    track.hidden = !data.track;
    if (data.track) track.href = data.track;
  } catch (error) {
    if (active === session && [401, 404].includes(error.status)) {
      leave();
      get('status').textContent = 'Pair again to start a new chat';
    } else if (active === session) get('status').textContent = 'Disconnected · ' + error.message;
  } finally {
    if (active === session) polling = setTimeout(poll, 1000);
  }
}

function enter(credentials, seat) {
  session = credentials;
  localSeat = seat;
  cursor = 0;
  localStorage.setItem('duo-room', JSON.stringify({credentials, seat}));
  get('status').textContent = 'Connecting…';
  get('invite-code').textContent = session.code;
  get('room').hidden = false;
  get('lobby').hidden = true;
  poll();
}

get('create').onclick = action(async () => enter(await api('', 'POST'), 0));
get('join').onsubmit = action(async () => enter(await api('/' + get('code').value.trim() + '/join', 'POST'), 1));
get('invite').onclick = action(async () => {
  if (!navigator.clipboard) throw new Error('Open \u201cShow invite code\u201d to copy it manually.');
  const link = new URL(location.origin);
  link.hash = session.code;
  await navigator.clipboard.writeText(link.href);
  get('invite').textContent = 'Invite copied';
});
function leave() {
  live.setPaired(false);
  resetPlayer();
  joined = false;
  get('listen-status').textContent = 'Pick a song to play together. No Spotify account needed.';
  session = undefined;
  clearTimeout(polling);
  if (recorder?.state === 'recording') recorder.stop();
  localStorage.removeItem('duo-room');
  sessionStorage.removeItem('duo-room');
  messages.replaceChildren();
  for (const url of mediaUrls) URL.revokeObjectURL(url);
  mediaUrls.clear();
  get('invite').textContent = 'Copy invite';
  get('current-track').hidden = true;
  get('room').hidden = true;
  get('lobby').hidden = false;
  get('status').textContent = 'Pair with a friend';
}

get('leave').onclick = action(async () => {
  if (!confirm('Unpair and remove this chat for both phones?')) return;
  await api('/' + session.code + '/unpair', 'POST');
  leave();
});

get('chat').onsubmit = action(async () => {
  const field = get('message');
  const value = field.value.trim();
  if (!value) return;
  await send('text', value);
  if (field.value.trim() === value) field.value = '';
});

async function sendFile(kind, file) {
  if (file.size > 2 * 1024 * 1024) throw new Error('Choose a file under 2 MB');
  const active = session;
  const data = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read attachment'));
    reader.readAsDataURL(file);
  });
  if (active !== session) return;
  if (kind === 'file') await send(kind, data.slice(data.indexOf(',') + 1), file.name.slice(0, 180));
  else await send(kind, data);
}

get('attachment').onchange = action(async () => {
  const file = get('attachment').files[0];
  get('attachment').value = '';
  if (file) await sendFile('file', file);
});

get('jam').onsubmit = action(async () => {
  const field = get('jam-link');
  await send('jam', field.value.trim());
  field.value = '';
});

get('gif').onchange = action(async () => {
  const file = get('gif').files[0];
  get('gif').value = '';
  if (file) await sendFile('gif', file);
});

get('voice').onclick = action(async () => {
  if (recorder?.state === 'recording') {
    recorder.stop();
    return;
  }
  if (!navigator.mediaDevices || !window.MediaRecorder) throw new Error('Open Duo over HTTPS to record voice notes on your phone.');
  const active = session;
  const button = get('voice');
  const mimeType = ['audio/webm', 'audio/ogg', 'audio/mp4'].find(type => MediaRecorder.isTypeSupported(type));
  if (!mimeType) throw new Error('This browser cannot record a supported audio format.');
  button.disabled = true;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({audio:true});
    if (active !== session) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    recorder = new MediaRecorder(stream, {mimeType});
    const recording = recorder;
    const chunks = [];
    let timer;
    recording.ondataavailable = event => chunks.push(event.data);
    recording.onstop = async () => {
      clearTimeout(timer);
      stream.getTracks().forEach(track => track.stop());
      if (recorder === recording) {
        recorder = undefined;
        button.textContent = 'Record voice note';
      }
      try {
        if (session === active) await sendFile('voice', new Blob(chunks, {type:mimeType}));
      } catch (error) { get('error').textContent = error.message; }
    };
    recording.start();
    timer = setTimeout(() => {
      if (recording.state === 'recording') recording.stop();
    }, 60000);
    button.textContent = 'Stop and send voice note';
  } catch (error) {
    stream?.getTracks().forEach(track => track.stop());
    throw error;
  } finally {
    button.disabled = false;
  }
});

get('spotify').onsubmit = action(async () => {
  const url = new URL(get('track').value);
  if (url.origin !== 'https://open.spotify.com' || !/^\/track\/[a-zA-Z0-9]{22}$/.test(url.pathname)) {
    throw new Error('Paste an open.spotify.com track link.');
  }
  await send('track', url.origin + url.pathname);
  get('track').value = '';
});

if (/^#[\w-]{32}$/.test(location.hash)) get('code').value = location.hash.slice(1);
const saved = localStorage.getItem('duo-room') || sessionStorage.getItem('duo-room');
if (saved) {
  const {credentials, seat} = JSON.parse(saved);
  enter(credentials, seat);
}

let alerts;
get('notify').onclick = action(async () => {
  if (!('Notification' in window) || !('serviceWorker' in navigator)) {
    throw new Error('This browser cannot show Duo alerts here.');
  }
  if (await Notification.requestPermission() !== 'granted') throw new Error('Allow notifications in your browser settings to enable alerts.');
  alerts = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  get('notify').textContent = 'Alerts enabled';
});
if ('serviceWorker' in navigator) navigator.serviceWorker.getRegistration().then(registration => { alerts ||= registration; }).catch(() => {});

get('visual').onchange = action(async () => {
  const file = get('visual').files[0];
  get('visual').value = '';
  if (file) await sendFile('visual', file);
});

function resetPlayer() {
  player.pause();
  player.removeAttribute('src');
  player.load();
  if (songUrl) URL.revokeObjectURL(songUrl);
  songUrl = undefined;
  playback = undefined;
  get('listen-play').disabled = true;
  get('listen-pause').disabled = true;
}

function syncPlayer() {
  if (!joined || !songUrl || !playback || player.readyState === 0) return;
  const playing = playback.mode === 'play';
  const elapsed = playing ? Math.max(0, Date.now() + clockOffset - playback.at) / 1000 : 0;
  const time = Math.min(player.duration || Infinity, playback.position + elapsed);
  if (Math.abs(player.currentTime - time) > 0.65) player.currentTime = time;
  if (!playing || time >= player.duration) player.pause();
  else if (player.paused) player.play().catch(() => {
    joined = false;
    get('listen-join').textContent = 'Tap to join listening';
  });
}

player.onloadedmetadata = syncPlayer;
get('song').onchange = action(async () => {
  const input = get('song');
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  if (file.size > 2 * 1024 * 1024) throw new Error('Choose an audio file up to 2 MiB');
  const active = session;
  const data = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read the audio file'));
    reader.readAsDataURL(file);
  });
  if (active === session) await send('song', data, file.name.slice(0, 180));
});
get('listen-join').onclick = action(async () => {
  if (!songUrl) throw new Error('Choose a song first');
  await player.play();
  joined = true;
  get('listen-join').textContent = 'Listening joined';
  if (!playback || playback.mode === 'pause') player.pause();
  syncPlayer();
});
get('listen-play').onclick = action(async () => {
  if (!joined) throw new Error('Tap Join listening first');
  const position = player.ended ? 0 : player.currentTime;
  await send('playback', 'play:' + position.toFixed(3));
});
get('listen-pause').onclick = action(() => {
  const position = playback?.mode === 'play'
    ? playback.position + Math.max(0, Date.now() + clockOffset - playback.at) / 1000
    : player.currentTime;
  return send('playback', 'pause:' + Math.min(player.duration || position, position).toFixed(3));
});

