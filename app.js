import { createLiveSessions } from './rtc.js';
const get = id => document.getElementById(id);
let session;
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
  onIncoming: () => openScreen('calls'),
  request: (room, method, body) => api('/' + room + '/connection', method, body)
});

const eventPath = () => '/' + session.code + '/events';
async function send(kind, value, name) {
  await api(eventPath(), 'POST', {kind, value, name});
}

const emoji = ['💜', '😂', '✨'];
const checkins = new Map();
let plan;
let firstPoll = true;
const pinned = new Set();

function render(event) {
  if (event.kind === 'plan') {
    plan = event;
    updateCountdown();
    return;
  }
  if (event.kind === 'checkin') {
    const day = Math.floor(event.at / 86400000);
    const friends = checkins.get(day) || new Set();
    friends.add(event.sender);
    checkins.set(day, friends);
    updateStreak();
    return;
  }
  if (event.kind === 'pin') {
    if (pinned.has(event.value)) return;
    const source = messages.querySelector('[data-id="' + Number(event.value) + '"]');
    if (source) {
      pinned.add(event.value);
      const card = source.cloneNode(true);
      card.querySelector('.reactions')?.remove();
      get('memories').prepend(card);
    }
    return;
  }
  if (event.kind === 'nudge') {
    if (!firstPoll && event.sender !== localSeat) showNudge(event.value);
    return;
  }
  if (['song', 'playback', 'jam', 'track', 'game'].includes(event.kind)) return;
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
  if (event.kind === 'sticker') {
    const sticker = document.createElement('span');
    sticker.className = 'sticker';
    sticker.textContent = event.value;
    item.append(sticker);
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
  if (['voice', 'gif', 'visual', 'daily-photo'].includes(event.kind)) {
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
    if (['visual','daily-photo'].includes(event.kind)) {
      const card = document.createElement('article');
      const preview = media.cloneNode(true);
      const download = document.createElement('a');
      download.href = url;
      download.download = 'duo-' + event.id + '.' + mimeType.split('/')[1];
      download.textContent = 'Save to device';
      card.append(preview, download);
      if (media.tagName === 'VIDEO') {
        watchVideos.set(event.id,url);
        const watch = document.createElement('button');
        watch.type = 'button';
        watch.textContent = 'Watch together';
        watch.onclick = action(async () => { await send('watch','select:' + event.id); openScreen('together'); });
        card.append(watch);
      }
      get('album').prepend(card);
    }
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
  const pin = document.createElement('button');
  pin.textContent = 'Pin memory';
  pin.onclick = action(() => send('pin', String(event.id)));
  reactions.append(pin);
  item.append(reactions);
  messages.append(item);
  while (messages.children.length > 150) {
    const oldest = messages.firstElementChild;
    const media = oldest.querySelector('img, audio, video, a[download]');
    if (media && !get('memories').querySelector('[src=' + JSON.stringify(media.src || media.href) + '], [href=' + JSON.stringify(media.src || media.href) + ']') && !get('album').querySelector('[href=' + JSON.stringify(media.src || media.href) + ']')) {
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
    firstPoll = false;
    applyWatch(data.watch, data.now);
    photoDays = data.photoDays || {};
    gameState = data.game || {tile:0,last:null};
    updateStreak();
    updateGame(data.paired);
    if (data.paired && get('friend-location').offsetParent !== null) void readFriendLocation(active);
    live.setPaired(data.paired);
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
  void stopLocation();
  closeCamera();
  photoDays = {};
  watchVideos.clear();
  applyWatch(null);
  live.setPaired(false);
  session = undefined;
  clearTimeout(polling);
  if (recorder?.state === 'recording') recorder.stop();
  localStorage.removeItem('duo-room');
  sessionStorage.removeItem('duo-room');
  messages.replaceChildren();
  get('memories').replaceChildren();
  pinned.clear();
  checkins.clear();
  firstPoll = true;
  plan = undefined;
  updateStreak();
  updateCountdown();
  get('album').replaceChildren();
  for (const url of mediaUrls) URL.revokeObjectURL(url);
  mediaUrls.clear();
  get('invite').textContent = 'Copy invite';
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
    const stopWave = drawWave(stream);
    recording.onstop = async () => {
      stopWave();
      clearTimeout(timer);
      stream.getTracks().forEach(track => track.stop());
      if (recorder === recording) {
        recorder = undefined;
        button.textContent = 'Record voice note';
      }
      try {
        if (session === active && !recording.discarded) await sendFile('voice', new Blob(chunks, {type:mimeType}));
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


const pages = [...document.querySelectorAll('[data-screen]')];
const tabs = [...document.querySelectorAll('[data-open]')];
function openScreen(screen) {
  for (const page of pages) page.hidden = page.dataset.screen !== screen;
  for (const tab of tabs) {
    if (tab.dataset.open === screen) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  if (screen === 'chat') messages.scrollTop = messages.scrollHeight;
}
for (const tab of tabs) tab.onclick = () => openScreen(tab.dataset.open);
function applyAppearance() {
  document.documentElement.dataset.theme = get('theme').value;
  document.documentElement.style.setProperty('--accent', get('accent').value);
  const rgb = get('accent').value.slice(1).match(/../g).map(channel => {
    const value = parseInt(channel,16) / 255;
    return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
  });
  const luminance = .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
  document.documentElement.style.setProperty('--accent-ink', luminance > .179 ? '#000' : '#fff');
  localStorage.setItem('duo-theme', get('theme').value);
  localStorage.setItem('duo-accent', get('accent').value);
}
get('theme').value = localStorage.getItem('duo-theme') === 'dark' ? 'dark' : 'light';
get('accent').value = localStorage.getItem('duo-accent') || '#633a8a';
get('theme').onchange = applyAppearance;
get('accent').oninput = applyAppearance;
applyAppearance();

get('cancel-voice').onclick = () => {
  if (recorder?.state === 'recording') {
    recorder.discarded = true;
    recorder.stop();
  }
};

function drawWave(stream) {
  const canvas = get('wave');
  const context = canvas.getContext('2d');
  const started = performance.now();
  let audio, analyser, samples, frame;
  try {
    audio = new AudioContext();
    analyser = audio.createAnalyser();
    analyser.fftSize = 256;
    samples = new Uint8Array(analyser.fftSize);
    audio.createMediaStreamSource(stream).connect(analyser);
    audio.resume().catch(() => {});
  } catch {}
  get('recording').hidden = false;
  function draw(now) {
    const elapsed = Math.floor((now - started) / 1000);
    get('record-time').textContent = Math.floor(elapsed / 60) + ':' + String(elapsed % 60).padStart(2, '0');
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.beginPath();
    context.strokeStyle = '#a95aca';
    context.lineWidth = 2;
    analyser?.getByteTimeDomainData(samples);
    const count = samples?.length || 2;
    for (let index = 0; index < count; index++) {
      const x = index * canvas.width / (count - 1);
      const y = (samples?.[index] ?? 128) * canvas.height / 256;
      if (index === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    }
    context.stroke();
    frame = requestAnimationFrame(draw);
  }
  frame = requestAnimationFrame(draw);
  return () => {
    cancelAnimationFrame(frame);
    audio?.close().catch(() => {});
    get('recording').hidden = true;
  };
}

const stickerPicker = get('stickers');
const stickerToggle = get('stickers-toggle');
stickerToggle.onclick = () => {
  stickerPicker.hidden = !stickerPicker.hidden;
  stickerToggle.setAttribute('aria-expanded', String(!stickerPicker.hidden));
};
for (const symbol of ['💜', '😂', '✨', '🫶', '🥹', '🎉']) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'sticker';
  button.textContent = symbol;
  button.setAttribute('aria-label', 'Send ' + symbol + ' sticker');
  button.onclick = action(async () => {
    await send('sticker', symbol);
    stickerPicker.hidden = true;
    stickerToggle.setAttribute('aria-expanded', 'false');
  });
  stickerPicker.append(button);
}
get('call-fullscreen').onclick = action(async () => {
  const stage = get('live-stage');
  if (stage.hidden) throw new Error('Start a video call or screen share first.');
  if (document.fullscreenElement) await document.exitFullscreen();
  else if (stage.requestFullscreen) await stage.requestFullscreen();
  else if (get('live-remote').webkitEnterFullscreen) get('live-remote').webkitEnterFullscreen();
  else throw new Error('Full screen is unavailable in this browser.');
});

const duoGifs = [["Heart","data:image/gif;base64,R0lGODlhGAAYAIAAAPrr/+VQiyH/C05FVFNDQVBFMi4wAwEAAAAh+QQADQAAACwAAAAAGAAYAAAC/wRBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBMAzDMAzDMAxBEARBEARBEATBMAzDMAzDMAxDEARBEARBEATDMAzDMAzDMAzDEARBEARBEATDMAzDMAzDMAzDEARBEARBEATDMAzDMAzDMAzDEARBEARBEATDMAzDMAzDMAzDEARBEARBEATBMAzDMAzDMAxDEARBEARBEATBMAzDMAzDMAxDEARBEARBEARBMAzDMAzDMAxBEARBEARBELIEQRAMwzAMwzAEQRAEQRAEQRAEQRAEwzAMwxAEQRAEQRAEQRAEQRAEwTAMQxAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAFACH5BAANAAAALAAAAAAYABgAAAL/BEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBMEwDEMQBMEwDEMQBEEQBEEQBMMwDMMwDMMwDMMQBEEQBEEQDMMwDMMwDMMwDMMwBEEQBEEwDMMwDMMwDMMwDMMwDEEQBEEwDMMwDMMwDMMwDMMwDEEQBEEwDMMwDMMwDMMwDMMwDEEQBEEwDMMwDMMwDMMwDMMwDEEQBEEwDMMwDMMwDMMwDMMwDEEQBEEwDMMwDMMwDMMwDMMwDEEQBEEQDMMwDMMwDMMwDMMwBEEQBEEQDMMwDMMwDMMwDMMwBEEQBEEQBMMwDMMwDMMwDMMQBEEQBEEQsgTBMAzDMAzDMAxDEARBEARBEARBMAzDMAzDMAxBEARBEARBEARBEAzDMAzDMARBEARBEARBEARBEATDMAzDEARBEARBEARBEARBEATBMAxDEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEAUAIfkEAA0AAAAsAAAAABgAGAAAAv8EQRAEQRAEQRAEQRAEQRAEQRAEQRAEwzAMQxAEwTAMwxAEQRAEQTAMwzAMwzAMwzAMwzAMQRAEQTAMwzAMwzAMwzAMwzAMQRAEwTAMwzAMwzAMwzAMwzAMQxAEwTAMwzAMwzAMwzAMwzAMQxAEwTAMwzAMwzAMwzAMwzAMQxAEwTAMwzAMwzAMwzAMwzAMQxAEwTAMwzAMwzAMwzAMwzAMQxAEwTAMwzAMwzAMwzAMwzAMQxAEwTAMwzAMwzAMwzAMwzAMQxAEQTAMwzAMwzAMwzAMwzAMQRAEQTAMwzAMwzAMwzAMwzAMQRAEQRAMwzAMwzAMwzAMwzAEQRAEQRCyBMMwDMMwDMMwDMMQBEEQBEEQBMMwDMMwDMMwDMMQBEEQBEEQBMEwDMMwDMMwDEMQBEEQBEEQBEEQDMMwDMMwBEEQBEEQBEEQBEEQBMMwDMMQBEEQBEEQBEEQBEEQBMEwDEMQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBQAh+QQADQAAACwAAAAAGAAYAAAC/wRBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEATBMAxDEATBMAxDEARBEARBEATDMAzDMAzDMAzDEARBEARBEAzDMAzDMAzDMAzDMARBEARBMAzDMAzDMAzDMAzDMAxBEARBMAzDMAzDMAzDMAzDMAxBEARBMAzDMAzDMAzDMAzDMAxBEARBMAzDMAzDMAzDMAzDMAxBEARBMAzDMAzDMAzDMAzDMAxBEARBMAzDMAzDMAzDMAzDMAxBEARBEAzDMAzDMAzDMAzDMARBEARBEAzDMAzDMAzDMAzDMARBEARBEATDMAzDMAzDMAzDEARBEARBELIEwTAMwzAMwzAMQxAEQRAEQRAEQTAMwzAMwzAMQRAEQRAEQRAEQRAMwzAMwzAEQRAEQRAEQRAEQRAEwzAMwxAEQRAEQRAEQRAEQRAEwTAMQxAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAFADs="],["Sparkle","data:image/gif;base64,R0lGODlhGAAYAIAAAPrr/6Zk5CH/C05FVFNDQVBFMi4wAwEAAAAh+QQADQAAACwAAAAAGAAYAAAC/wRBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBMAxBEARBEARBEARBEARBEARBMAxBEARBEARBEARBEARBEATBMAxDEARBEARBEARBEARBEATDMAzDEARBEARBEARBEARBEAzDMAzDMARBEARBEARBEARBEAzDMAzDMARBEARBEARBEARBEATDMAzDEARBEARBEARBELIEQRAEwTAMQxAEQRAEQRAEQRAEQRAEQTAMQRAEQRAEQRAEQRAEQRAEQTAMQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAFACH5BAANAAAALAAAAAAYABgAAAL/BEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEwDEEQBEEQBEEQBEEQBEEQBMEwDEMQBEEQBEEQBEEQBEEQBMMwDMMQBEEQBEEQBEEQBEEQDMMwDMMwBEEQBEEQBEEQBEEQDMMwDMMwBEEQBEEQBEEQBEEwDMMwDMMwDEEQBEEQBEEQBEEwDMMwDMMwDEEQBEEQBEEQBEEQDMMwDMMwBEEQBEEQBEEQsgRBEAzDMAzDMARBEARBEARBEARBEATDMAzDEARBEARBEARBEARBEATBMAxDEARBEARBEARBEARBEARBMAxBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEAUAIfkEAA0AAAAsAAAAABgAGAAAAv8EQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQTAMQRAEQRAEQRAEQRAEQRAEwTAMQxAEQRAEQRAEQRAEQRAEwzAMwxAEQRAEQRAEQRAEQRAEwzAMwxAEQRAEQRAEQRAEQRAMwzAMwzAEQRAEQRAEQRAEQTAMwzAMwzAMQRAEQRAEQRAEwTAMwzAMwzAMQxAEQRAEQRAEwTAMwzAMwzAMQxAEQRAEQRAEQTAMwzAMwzAMQRAEQRAEQRCyBEEQDMMwDMMwBEEQBEEQBEEQBEEQBMMwDMMQBEEQBEEQBEEQBEEQBMMwDMMQBEEQBEEQBEEQBEEQBMEwDEMQBEEQBEEQBEEQBEEQBEEwDEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQBQAh+QQADQAAACwAAAAAGAAYAAAC/wRBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBMAxBEARBEARBEARBEARBEATBMAxDEARBEARBEARBEARBEATDMAzDEARBEARBEARBEARBEAzDMAzDMARBEARBEARBEARBEAzDMAzDMARBEARBEARBEARBMAzDMAzDMAxBEARBEARBEARBMAzDMAzDMAxBEARBEARBEARBEAzDMAzDMARBEARBEARBELIEQRAMwzAMwzAEQRAEQRAEQRAEQRAEwzAMwxAEQRAEQRAEQRAEQRAEwTAMQxAEQRAEQRAEQRAEQRAEQTAMQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAFADs="],["Confetti","data:image/gif;base64,R0lGODlhGAAYAIAAAPrr/zirkSH/C05FVFNDQVBFMi4wAwEAAAAh+QQADQAAACwAAAAAGAAYAAAC/wTBEAzBEAzBEAzBEAzBEAxBEARBMARDMARDMARDMARDMARDEARBEAzBEAzBEAzBEAzBEAxBEARBEARDMARDMARDMARDMARBEARBEARBEATBEAzBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBEARBMARDMARDMARBEARBEARBEAzBEAzBEAzBEAzBEARBEARBMARDMARDMARDMARDMARBEATBEAzBEAzBEAzBEAzBEAxBEARBMARDMARDMARDMARDMARDEARBEAzBEAzBEAzBEAzBEAxBEARBELIEQzAEQzAEQzAEQzAEQRAEQRAEQRAMwRAMwRAMQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQzAEQxAEQRAEQRAEQRAMwRAMwRAMwRAMwRAEQRAEQTAEQzAEQzAEQzAEQzAEQRAEwRAMwRAMwRAMwRAMwRAMQRAEQTAEQzAEQzAEQzAEQzAEQxAFACH5BAANAAAALAAAAAAYABgAAAL/BEEQBEEQBEEQBEEQBEEQBEEQBEEQBEEQDEEQBEEQBEEwBMEQBEMQDEEwBEMQDEEwBMEQBEEwBEEQBEEQDEEwBEEQBEEwBMEQBEEQBEEQBEEQBEEQBEEQBEEQBEMQDEEwBEMQDEEwBMEQBEEwDEEQBEMQDEEwBEEQDEEwBMEQBEEQBEEQBEEQBEEQBEEQBEEQBEMQDEEwBEMQDEEwBMEQBEEwDEEQBEMQDEEwBEEQDEEwBMEQBEEQBEEQBEEQBEEQBEEQBEEQBEMQDEEwBEMQDEEwBMEQBEEwDEEQBEMQDEEwBMEQDEEwBMEQBEEQBEEQBEEQBEEQBEEQBEEQBEMQsgxBMARBEAxBMATBEARBMAxBEARDEAxBMATBEAxBMATBEARBEARBEARBEARBEARBEARBEARDEAxBMARBEAxBMATBEARBMAxBEARDEAxBMATBEAxBMATBEARBEARBEARBEARBEARBEARBEARDEAxBEARBEAxBMARBEARBEAxBEARDEAxBMATBEAxBMATBEARDEAxBEARBEARBMARBEARBEARBEARBEARBEARBEARBEARBEAUAIfkEAA0AAAAsAAAAABgAGAAAAv8EQRAEQRAEQRAEQRAEQRAEQRAMQTAEwRAEQxAMQTAEQTAEwRAEQxAMQRAMQTAEwRAEQxAMQTAEQRAEQRAEQRAEQRAEQRAEQRAMQTAEwRAEQxAMQTAEQTAEwRAEQRAEQRAEQRAEQRAEQRAEQRAEQxAMQRAMQTAEwRAEQxAMQTAMQTAEwRAEQxAMQTAEQTAEwRAEQRAEQRAEQRAEQRAEQRAEQRAEQxAMQRAMQTAEwRAEQxAMQTAEQRAEQRAEQRAEQRAEQRAEQRAMQTAEwRAEQxAMQTAEQTAEwRAEQxAMQRAMQTAEwRAEQxAMQTAEQRAEQRAEQRAEQRAEQRAEQRAMQTCyBMEQBEMQDEEwBEEwBMEQBEEQBEEQBEEQBEEQBEEQBEEQBEMQDEEQDEEwBMEQBEMQDEEwDEEwBMEQBEMQDEEwBEEwBMEQBEEQBEEQBEEQBEEQBEEQBEEQBEMQDEEQDEEwBMEQBEMQDEEwBEEQBEEQBEEQBEEQBEEQBEEQDEEwBMEQBEMQDEEwBEEwBMEQBEMQDEEQDEEwBMEQBEMQDEEwBEEQBEEQBEEQBEEQBEEQBEEQBQAh+QQADQAAACwAAAAAGAAYAAAC/wRBEARBEARBEARBEARBEARBEARBEARBEAxBEARBEARBMATBEARDEAxBMARDEAxBMATBEARBMARBEARBEAxBMARBEARBMATBEARBEARBEARBEARBEARBEARBEARDEAxBMARDEAxBMATBEARBMAxBEARDEAxBMARBEAxBMATBEARBEARBEARBEARBEARBEARBEARDEAxBMARDEAxBMATBEARBMAxBEARDEAxBMARBEAxBMATBEARBEARBEARBEARBEARBEARBEARDEAxBMARDEAxBMATBEARBMAxBEARDEAxBMATBEAxBMATBEARBEARBEARBEARBEARBEARBEARDELIMQTAEQRAMQTAEwRAEQTAMQRAEQxAMQTAEwRAMQTAEwRAEQRAEQRAEQRAEQRAEQRAEQRAEQxAMQTAEQRAMQTAEwRAEQTAMQRAEQxAMQTAEwRAMQTAEwRAEQRAEQRAEQRAEQRAEQRAEQRAEQxAMQRAEQRAMQTAEQRAEQRAMQRAEQxAMQTAEwRAMQTAEwRAEQxAMQRAEQRAEQTAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAFADs="]];
for (const [label, source] of duoGifs) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label + ' GIF';
  button.onclick = action(async () => {
    await send('gif', source);
    stickerPicker.hidden = true;
    stickerToggle.setAttribute('aria-expanded', 'false');
  });
  stickerPicker.append(button);
}


function updateCountdown() {
  const label = get('countdown');
  if (!plan) {
    label.textContent = '';
    return;
  }
  const minutes = Math.max(0, Math.ceil((Date.parse(plan.value) - Date.now()) / 60000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  label.textContent = plan.name + ' · ' + (minutes ? days + 'd ' + hours + 'h ' + minutes % 60 + 'm' : 'It’s time!');
}

function updateStreak() {
  const today = Math.floor(Date.now() / 86400000);
  let day = photoDays[today] === 3 ? today : today - 1;
  let streak = 0;
  while (photoDays[day] === 3) {
    streak++;
    day--;
  }
  get('streak').textContent = streak + ' day photo streak · both send a camera photo daily (UTC)';

}

let nudgeAudio;
function showNudge(message) {
  get('nudge-text').textContent = message;
  const dialog = get('nudge-pop');
  if (!dialog.open) dialog.showModal();
  if (nudgeAudio?.state !== 'running') return;
  const tone = nudgeAudio.createOscillator();
  const volume = nudgeAudio.createGain();
  const now = nudgeAudio.currentTime;
  tone.frequency.setValueAtTime(523, now);
  tone.frequency.setValueAtTime(784, now + .11);
  volume.gain.setValueAtTime(.08, now);
  volume.gain.exponentialRampToValueAtTime(.001, now + .3);
  tone.connect(volume).connect(nudgeAudio.destination);
  tone.start(now);
  tone.stop(now + .31);
}
document.addEventListener('click', () => {
  try {
    nudgeAudio ||= new AudioContext();
    nudgeAudio.resume().catch(() => {});
  } catch {}
}, {once:true});

get('check-in').onclick = action(async () => { openScreen('album'); await openCamera(); });
get('nudge-form').onsubmit = action(async () => {
  const field = get('nudge');
  await send('nudge', field.value.trim() || get('nudge-preset').value);
  field.value = '';
});
get('plan-form').onsubmit = action(async () => {
  const date = new Date(get('plan-date').value);
  const title = get('plan-title').value.trim();
  if (!title || date <= new Date()) throw new Error('Enter a title and a future date.');
  await send('plan', date.toISOString(), title);
});
setInterval(() => {
  updateCountdown();
  updateStreak();
}, 15000);



let photoDays = {};
let gameState = {tile:0,last:null};
const gameTiles = [7,2,9,4,1,6,8,3,5].map(number => {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = number;
  button.onclick = action(() => send('game', String(number)));
  get('game-grid').append(button);
  return {number, button};
});
function updateGame(paired) {
  for (const {number, button} of gameTiles) {
    button.disabled = !paired || number !== gameState.tile + 1 || gameState.last === localSeat;
    button.classList.toggle('lit', number <= gameState.tile);
  }
  get('game-reset').disabled = !paired;
  get('game-status').textContent = !paired ? 'Invite your friend to play.' : gameState.tile === 9
    ? 'You solved it together!' : gameState.last === localSeat ? 'Your friend’s turn' : 'Find tile ' + (gameState.tile + 1);
}
updateGame(false);
get('game-reset').onclick = action(() => send('game', 'reset'));

const cameraVideo = document.createElement('video');
cameraVideo.muted = true;
cameraVideo.playsInline = true;
const cameraCanvas = get('camera-view');
const brush = cameraCanvas.getContext('2d');
let cameraStream, cameraFrame, cameraRecording, openingCamera;

async function openCamera() {
  if (cameraStream || openingCamera) return;
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera access is unavailable.');
  const room = session;
  const ticket = {};
  openingCamera = ticket;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({video:{width:{ideal:640},height:{ideal:480}},audio:false});
    if (openingCamera !== ticket || room !== session) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    cameraStream = stream;
    cameraVideo.srcObject = stream;
    await cameraVideo.play();
    if (cameraStream !== stream) return;
    get('camera-tools').hidden = false;
    paintCamera();
  } catch (error) {
    if (openingCamera === ticket) closeCamera();
    throw error;
  } finally {
    if (openingCamera === ticket) openingCamera = null;
  }
}

function paintCamera() {
  const effect = get('camera-effect').value;
  const {width,height} = cameraCanvas;
  brush.filter = {none:'none',space:'hue-rotate(30deg) saturate(1.45)',forest:'sepia(.35) saturate(1.5)',party:'saturate(1.9)',comic:'contrast(1.7) saturate(2.3)'}[effect];
  brush.drawImage(cameraVideo,0,0,width,height);
  brush.filter = 'none';
  if (effect !== 'none') {
    brush.font = '64px sans-serif';
    brush.textAlign = 'center';
    const symbols = {space:['🪐','🧑‍🚀','✨'],forest:['🌿','🍃','🦋'],party:['🎉','🥸','🎈'],comic:['💥','⚡','💬']}[effect];
    symbols.forEach((symbol,index) => brush.fillText(symbol, width * (index + 1) / 4, index === 1 ? 110 : 215));
  }
  cameraFrame = requestAnimationFrame(paintCamera);
}

function closeCamera() {
  openingCamera = null;
  if (cameraRecording?.state === 'recording') {
    cameraRecording.discard = true;
    cameraRecording.stop();
  }
  cancelAnimationFrame(cameraFrame);
  cameraStream?.getTracks().forEach(track => track.stop());
  cameraStream = null;
  cameraVideo.srcObject = null;
  get('camera-tools').hidden = true;
}
get('camera-open').onclick = action(openCamera);
get('camera-close').onclick = closeCamera;
get('camera-photo').onclick = action(() => send('daily-photo', cameraCanvas.toDataURL('image/jpeg',.83)));
get('camera-video').onclick = action(() => {
  if (cameraRecording?.state === 'recording') {
    cameraRecording.stop();
    return;
  }
  if (!cameraCanvas.captureStream || !window.MediaRecorder) throw new Error('Filtered video recording is unavailable here.');
  const mimeType = ['video/webm','video/mp4'].find(type => MediaRecorder.isTypeSupported(type));
  if (!mimeType) throw new Error('This browser does not support a Duo video format.');
  const room = session;
  const stream = cameraCanvas.captureStream(16);
  const recorder = new MediaRecorder(stream,{mimeType,videoBitsPerSecond:600000});
  cameraRecording = recorder;
  const chunks = [];
  recorder.ondataavailable = event => chunks.push(event.data);
  const timeout = setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, 15000);
  recorder.onstop = async () => {
    clearTimeout(timeout);
    stream.getTracks().forEach(track => track.stop());
    get('camera-video').textContent = 'Record clip';
    if (!recorder.discard && session === room) {
      try { await sendFile('visual',new Blob(chunks,{type:mimeType})); }
      catch (error) { get('error').textContent = error.message; }
    }
  };
  recorder.start();
  get('camera-video').textContent = 'Stop and save clip';
});

let locationWatch;
let locationRoom;
let locationPending = Promise.resolve();
let locationRead = false;
function locationPath(room) { return '/' + room.code + '/location'; }
get('location-start').onclick = action(() => {
  if (!navigator.geolocation) throw new Error('Location is unavailable in this browser.');
  if (locationWatch !== undefined) return;
  locationRoom = session;
  const room = session;
  get('location-start').disabled = true;
  get('location-stop').disabled = false;
  get('location-state').textContent = 'Waiting for location permission…';
  locationWatch = navigator.geolocation.watchPosition(position => {
    locationPending = locationPending.catch(() => {}).then(async () => {
      if (locationRoom !== room || session !== room) return;
      try {
        await api(locationPath(room),'POST',{lat:position.coords.latitude,lon:position.coords.longitude});
        if (locationRoom === room) get('location-state').textContent = 'Sharing with your friend.';
      } catch (error) {
        if (locationRoom === room) get('location-state').textContent = error.message;
      }
    });
  }, error => { get('location-state').textContent = error.message; },{maximumAge:10000,timeout:20000});
});
async function stopLocation() {
  const room = locationRoom;
  const pending = locationPending;
  locationRoom = null;
  if (locationWatch !== undefined) navigator.geolocation.clearWatch(locationWatch);
  locationWatch = undefined;
  get('location-start').disabled = false;
  get('location-stop').disabled = true;
  get('location-state').textContent = 'Location is off.';
  if (room) {
    await pending.catch(() => {});
    if (session === room) await api(locationPath(room),'POST',{stop:true});
  }
}
get('location-stop').onclick = action(stopLocation);
async function readFriendLocation(room) {
  if (locationRead) return;
  locationRead = true;
  try {
    const {position} = await api(locationPath(room));
    if (session !== room) return;
    const output = get('friend-location');
    output.replaceChildren('Your friend’s location is unavailable.');
    if (position) {
      const link = document.createElement('a');
      link.href = 'https://www.openstreetmap.org/?mlat=' + position.lat + '&mlon=' + position.lon + '#map=15/' + position.lat + '/' + position.lon;
      link.textContent = 'Open friend’s location';
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      output.replaceChildren(link,' · Updated ' + new Date(position.at).toLocaleTimeString());
    }
  } catch {} finally { locationRead = false; }
}

const wallpaper = get('wallpaper');
const wallpaperFile = get('wallpaper-file');
function applyWallpaper() {
  const custom = localStorage.getItem('duo-wallpaper-picture');
  document.documentElement.dataset.wallpaper = custom ? 'custom' : wallpaper.value;
  document.documentElement.style.setProperty('--wallpaper-image',custom ? 'url("' + custom + '")' : 'none');
}
wallpaper.value = localStorage.getItem('duo-wallpaper') || 'plain';
wallpaper.onchange = () => {
  localStorage.removeItem('duo-wallpaper-picture');
  localStorage.setItem('duo-wallpaper',wallpaper.value);
  applyWallpaper();
};
wallpaperFile.onchange = action(async () => {
  const file = wallpaperFile.files[0];
  if (!file) return;
  if (file.size > 1024 * 1024 || !['image/png','image/jpeg','image/webp'].includes(file.type)) {
    throw new Error('Choose a PNG, JPEG, or WebP picture up to 1 MiB.');
  }
  const reader = new FileReader();
  const data = await new Promise((resolve,reject) => {
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
  localStorage.setItem('duo-wallpaper-picture',data);
  applyWallpaper();
});
get('wallpaper-clear').onclick = () => {
  localStorage.removeItem('duo-wallpaper-picture');
  wallpaper.value = 'plain';
  wallpaper.onchange();
};
applyWallpaper();

const watchVideos = new Map();
const watchPlayer = get('watch-video');
let watchState;
let watchJoined = false;
let watchClock = 0;
function applyWatch(next, serverNow) {
  if (Number.isFinite(serverNow)) watchClock = serverNow - Date.now();
  if (!next || !watchVideos.has(next.id)) {
    if (watchState) {
      watchPlayer.pause();
      watchPlayer.removeAttribute('src');
      watchPlayer.load();
    }
    watchState = null;
    watchJoined = false;
    get('watch-panel').hidden = true;
    return;
  }
  if (watchState?.id !== next.id) {
    watchPlayer.src = watchVideos.get(next.id);
    watchJoined = false;
    get('watch-join').textContent = 'Join playback';
  }
  watchState = next;
  get('watch-panel').hidden = false;
  syncWatch();
}
function syncWatch() {
  if (!watchState || !Number.isFinite(watchPlayer.duration)) return;
  const playing = watchState.mode === 'play';
  const elapsed = playing ? Math.max(0,Date.now() + watchClock - watchState.at) / 1000 : 0;
  const position = Math.min(watchPlayer.duration,watchState.position + elapsed);
  const seek = get('watch-seek');
  seek.max = watchPlayer.duration;
  if (document.activeElement !== seek) seek.value = position;
  if (Math.abs(watchPlayer.currentTime - position) > .6) watchPlayer.currentTime = position;
  if (!playing || position >= watchPlayer.duration) watchPlayer.pause();
  else if (watchJoined && watchPlayer.paused) watchPlayer.play().catch(() => { watchJoined = false; });
}
watchPlayer.onloadedmetadata = syncWatch;
get('watch-join').onclick = action(async () => {
  await watchPlayer.play();
  watchJoined = true;
  get('watch-join').textContent = 'Playback joined';
  syncWatch();
});
get('watch-play').onclick = action(() => send('watch','play:' + watchPlayer.currentTime.toFixed(3)));
get('watch-pause').onclick = action(() => send('watch','pause:' + watchPlayer.currentTime.toFixed(3)));
get('watch-seek').onchange = action(() => send('watch',(watchState?.mode || 'pause') + ':' + Number(get('watch-seek').value).toFixed(3)));
