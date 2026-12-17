import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(process.env.DUO_DB || 'duo.sqlite');
db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, updated INTEGER NOT NULL, state TEXT NOT NULL)');
const loadRoom = db.prepare('SELECT state FROM rooms WHERE code = ?');
const saveRoom = db.prepare('INSERT INTO rooms (code, updated, state) VALUES (?, ?, ?) ON CONFLICT(code) DO UPDATE SET updated = excluded.updated, state = excluded.state');
const deleteRoom = db.prepare('DELETE FROM rooms WHERE code = ?');
const countRooms = db.prepare('SELECT count(*) AS count FROM rooms');
const removeExpired = db.prepare('DELETE FROM rooms WHERE updated < ?');
const historyWindow = 30 * 24 * 3600000;
const limit = 3 * 1024 * 1024;
const token = () => randomBytes(24).toString('base64url');

function getRoom(code) {
  const row = loadRoom.get(code);
  return row && JSON.parse(row.state);
}

function save(code, room) {
  saveRoom.run(code, Date.now(), JSON.stringify(room));
}

function reply(res, status, body) {
  res.writeHead(status, {'Content-Type':'application/json', 'Cache-Control':'no-store'});
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('Upload is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

function add(room, event) {
  room.events.push({...event, id: ++room.seq});
  room.bytes += event.value.length;
  while (room.events.length > 150 || room.bytes > 12 * 1024 * 1024) {
    room.bytes -= room.events.shift().value.length;
  }
}

const assistance = new Map();
const sessions = new Map();

function assist(code, sender, command) {
  const role = state => state.requester === sender ? 'viewer' : 'owner';
  let state = assistance.get(code);
  const now = Date.now();
  if (state && (state.expires <= now || (state.approved && now - state.ownerSeen > 10000))) {
    assistance.delete(code);
    state = null;
  }
  if (!command) {
    if (!state) return [200, {}];
    const viewer = role(state) === 'viewer';
    if (state.approved && viewer) state.viewerSeen = now;
    let audio;
    if (viewer && state.audioQueue?.length) {
      audio = Buffer.concat(state.audioQueue).toString('base64');
      state.audioQueue = [];
    }
    return [200, {id:state.id, role:role(state), approved:state.approved,
      control:state.control, frame:role(state) === 'viewer' ? state.frame : undefined,
      audio,
      audioId:role(state) === 'viewer' ? state.audioId : undefined}];
  }
  if (command.action === 'request' && !state) {
    state = {id:token(), requester:sender, approved:false, control:false, expires:now + 60000};
    assistance.set(code, state);
    return [201,{id:state.id}];
  }
  if (!state || state.id !== command.id) return [409,{error:'Session expired'}];
  if (command.action === 'stop') {
    assistance.delete(code);
    return [200,{}];
  }
  if (command.action === 'approve' && role(state) === 'owner' && !state.approved) {
    Object.assign(state,{approved:true,control:command.control === true,audio:command.audio === true,ownerSeen:now,viewerSeen:now,expires:now+300000});
    return [200,{}];
  }
  if (command.action === 'frame' && role(state) === 'owner' && state.approved &&
      typeof command.jpeg === 'string' && command.jpeg.length <= 200000 &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(command.jpeg)) {
    if (now - state.viewerSeen > 10000) {
      assistance.delete(code);
      return [409,{error:'Viewer disconnected'}];
    }
    state.ownerSeen = now;
    state.frame = command.jpeg;
    if (state.audio && typeof command.audio === 'string' && command.audio.length <= 28000 &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(command.audio)) {
      const sample = Buffer.from(command.audio,'base64');
      if (sample.length && sample.length % 2 === 0) {
        state.audioQueue ||= [];
        state.audioQueue.push(sample.subarray(Math.max(0,sample.length - 20000)));
        while (state.audioQueue.reduce((length,part) => length + part.length,0) > 20000) state.audioQueue.shift();
      }
      state.audioId = (state.audioId || 0) + 1;
    }
    const gesture = state.gesture;
    state.gesture = undefined;
    return [200,{gesture:gesture?.at > now - 1500 ? gesture : undefined}];
  }
  if (command.action === 'touch' && role(state) === 'viewer' && state.approved && state.control &&
      [command.x,command.y,command.endX,command.endY].every(value => Number.isFinite(value) && value >= 0 && value <= 1) &&
      Number.isInteger(command.duration) && command.duration > 0 && command.duration <= 750) {
    if (state.gesture || now - (state.lastTouch ?? 0) < 150) return [429,{error:'Wait for the previous gesture'}];
    state.lastTouch = now;
    const {x,y,endX,endY,duration} = command;
    state.gesture = {x,y,endX,endY,duration,at:now};
    return [200,{}];
  }
  return [403,{error:'Action requires owner approval and the correct session role'}];
}

setInterval(() => {
  const now = Date.now();
  for (const [code,state] of assistance) {
    if (state.expires <= now || (state.approved && now - state.ownerSeen > 10000)) assistance.delete(code);
  }
}, 5000).unref();
const locations = new Map();
const requestWindow = 90_000;
const sessionWindow = 30 * 60_000;
const relayUrls = (process.env.DUO_TURN_URLS || '').split(',').filter(Boolean);
const iceServers = [{urls:'stun:stun.l.google.com:19302'}];
if (relayUrls.length && process.env.DUO_TURN_USER && process.env.DUO_TURN_PASSWORD) {
  iceServers.push({urls:relayUrls, username:process.env.DUO_TURN_USER, credential:process.env.DUO_TURN_PASSWORD});
}

async function connection(req, res, code, sender) {
  const saved = sessions.get(code);
  const active = saved && saved.expires > Date.now() ? saved : null;
  if (req.method === 'GET') return reply(res, 200, {active, iceServers});
  if (req.method !== 'POST') return reply(res, 405, {error:'Method unavailable'});
  const {action, id, mode, sdp} = await readBody(req);
  // A membership check after reading the body prevents reviving an unpaired room.
  const current = getRoom(code);
  if (!current || current.members.length !== 2 ||
      req.headers.authorization !== 'Bearer ' + current.members[sender]) {
    return reply(res, 403, {error:'An active pair is required'});
  }
  const latest = sessions.get(code);
  const state = latest && latest.expires > Date.now() ? latest : null;
  if (action === 'offer' && !state && ['screen','video','voice'].includes(mode) &&
      typeof sdp === 'string' && sdp.length > 0 && sdp.length < 100_000) {
    const next = {id:token(), sender, mode, offer:sdp, expires:Date.now() + requestWindow};
    sessions.set(code, next);
    return reply(res, 201, next);
  }
  if (state && state.id === id && action === 'answer' && state.sender !== sender &&
      !state.answer && typeof sdp === 'string' && sdp.length > 0 && sdp.length < 100_000) {
    state.answer = sdp;
    state.expires = Date.now() + sessionWindow;
    return reply(res, 200, state);
  }
  if (state && state.id === id && action === 'stop') {
    sessions.delete(code);
    return reply(res, 200, {});
  }
  return reply(res, 409, {error:'Request expired or another session is active'});
}

setInterval(() => {
  for (const [code, positions] of locations) {
    if (positions.every(position => !position || position.at <= Date.now() - 90000)) locations.delete(code);
  }
  for (const [code, state] of sessions) {
    if (state.expires <= Date.now()) sessions.delete(code);
  }
}, 60_000).unref();

const assets = {
  '/rtc.js': ['rtc.js', 'text/javascript'],
  '/': ['index.html', 'text/html'],
  '/sw.js': ['sw.js', 'text/javascript'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css']
};

createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; media-src blob:; frame-ancestors 'none'; base-uri 'none'");
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return reply(res, 200, {ok:true});
    }
    if (req.method === 'GET' && Object.hasOwn(assets, url.pathname)) {
      const [file, type] = assets[url.pathname];
      res.setHeader('Content-Type', type + '; charset=utf-8');
      return res.end(await readFile(new URL(file, import.meta.url)));
    }
    if (req.method === 'POST' && url.pathname === '/api/rooms') {
      removeExpired.run(Date.now() - historyWindow);
      if (countRooms.get().count >= 64) return reply(res, 503, {error:'Room limit reached'});
      const code = token();
      const member = token();
      save(code, {members:[member], events:[], seq:0, bytes:0, track:null});
      return reply(res, 201, {code, member});
    }
    const match = /^\/api\/rooms\/([\w-]{32})\/(join|events|unpair|connection|location|assist)$/.exec(url.pathname);
    const room = match && getRoom(match[1]);
    if (!room) return reply(res, 404, {error:'Room unavailable or expired'});
    if (match[2] === 'join' && req.method === 'POST') {
      if (room.members.length === 2) return reply(res, 409, {error:'Both seats are already taken'});
      const member = token();
      room.members.push(member);
      save(match[1], room);
      return reply(res, 201, {code:match[1], member});
    }
    const sender = room.members.indexOf(/^Bearer ([\w-]{32})$/.exec(req.headers.authorization || '')?.[1]);
    if (sender < 0) return reply(res, 401, {error:'Room membership required'});
    if (match[2] === 'unpair' && req.method === 'POST') {
      sessions.delete(match[1]);
      assistance.delete(match[1]);
      locations.delete(match[1]);
      deleteRoom.run(match[1]);
      return reply(res, 200, {});
    }
    if (match[2] === 'assist') {
      if (req.method !== 'GET' && req.method !== 'POST') return reply(res,405,{error:'Method unavailable'});
      const command = req.method === 'POST' ? await readBody(req) : null;
      const current = getRoom(match[1]);
      if (current?.members.length !== 2 || current.members[sender] !== room.members[sender]) {
        return reply(res,403,{error:'An active pair is required'});
      }
      const [status, body] = assist(match[1],sender,command);
      return reply(res,status,body);
    }
    if (match[2] === 'location') {
      const code = match[1];
      if (room.members.length !== 2) return reply(res, 403, {error:'Pair with your friend first'});
      if (req.method === 'GET') {
        const position = locations.get(code)?.[1 - sender];
        return reply(res, 200, {position:position?.at > Date.now() - 90000 ? position : null});
      }
      if (req.method !== 'POST') return reply(res, 405, {error:'Method unavailable'});
      const {lat, lon, stop} = await readBody(req);
      if (getRoom(code)?.members[sender] !== room.members[sender]) return reply(res, 403, {error:'Room ended'});
      const positions = locations.get(code) || [null, null];
      if (stop === true) positions[sender] = null;
      else if (Number.isFinite(lat) && Math.abs(lat) <= 90 && Number.isFinite(lon) && Math.abs(lon) <= 180) {
        positions[sender] = {lat, lon, at:Date.now()};
      } else return reply(res, 400, {error:'Invalid location'});
      if (positions.some(Boolean)) locations.set(code, positions);
      else locations.delete(code);
      return reply(res, 200, {});
    }
    if (match[2] === 'connection') {
      if (room.members.length !== 2) return reply(res, 403, {error:'Invite your friend first'});
      return await connection(req, res, match[1], sender);
    }
    if (match[2] !== 'events') return reply(res, 405, {error:'Method unavailable'});
    if (req.method === 'GET') {
      const after = Number(url.searchParams.get('after')) || 0;
      return reply(res, 200, {paired:room.members.length === 2, game:room.game, watch:room.watch, photoDays:room.photoDays, now:Date.now(), track:room.track, events:room.events.filter(event => event.id > after)});
    }
    if (req.method !== 'POST') return reply(res, 405, {error:'Method unavailable'});
    const {kind, value, name} = await readBody(req);
    let reaction;
    if (kind === 'reaction' && typeof value === 'string' && value.length < 64) {
      try { reaction = JSON.parse(value); } catch {}
    }
    const audioPattern = /^data:audio\/(?:mpeg|mp4|ogg|wav|webm);base64,[A-Za-z0-9+/]+={0,2}$/;
    const valid = typeof value === 'string' && (
      (kind === 'file' && typeof name === 'string' && name.length > 0 && name.length <= 180 &&
        !/[\u0000-\u001f\u007f/\\]/.test(name) &&
        value.length <= 2796204 && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value) &&
        Buffer.from(value, 'base64').length <= 2 * 1024 * 1024) ||
      (kind === 'jam' && value.length <= 2048 && /^https:\/\/(?:spotify\.link\/[a-zA-Z0-9_-]+|open\.spotify\.com\/(?:jam|socialsession)\/[a-zA-Z0-9_-]+)(?:\?[^\s#]*)?$/.test(value)) ||
      (kind === 'reaction' && Array.isArray(reaction) && reaction.length === 2 &&
        Number.isSafeInteger(reaction[0]) && ['💜', '😂', '✨'].includes(reaction[1])) ||
      (kind === 'daily-photo' && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) ||
      (kind === 'watch' && /^(select:\d{1,12}|(?:play|pause):\d{1,5}(?:\.\d{1,3})?)$/.test(value)) ||
      (kind === 'game' && /^(reset|[1-9])$/.test(value)) ||
      (kind === 'visual' && /^data:(image\/(jpeg|png|webp)|video\/(mp4|webm));base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) ||
      (kind === 'song' && typeof name === 'string' && name.length > 0 && name.length <= 180 && audioPattern.test(value)) ||
      (kind === 'playback' && /^(play|pause):\d+(?:\.\d{1,3})?$/.test(value) && Number(value.split(':')[1]) <= 86400) ||
      (kind === 'sticker' && ['💜', '😂', '✨', '🫶', '🥹', '🎉'].includes(value)) ||
      (kind === 'nudge' && value.trim() && value.length <= 120) ||
      (kind === 'checkin' && value === 'today') ||
      (kind === 'pin' && /^\d{1,12}$/.test(value)) ||
      (kind === 'plan' && typeof name === 'string' && name.trim() && name.length <= 120 &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value))) ||
      (kind === 'text' && value.trim() && value.length <= 4000) ||
      (kind === 'track' && /^https:\/\/open\.spotify\.com\/track\/[a-zA-Z0-9]{22}$/.test(value)) ||
      (kind === 'gif' && /^data:image\/gif;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) ||
      (kind === 'voice' && /^data:audio\/(webm|ogg|mp4);base64,[A-Za-z0-9+/]+={0,2}$/.test(value))
    );
    if (!valid) return reply(res, 400, {error:'Unsupported message'});
    const current = getRoom(match[1]);
    if (!current) return reply(res, 404, {error:'Room unavailable or expired'});
    if (current.members[sender] !== room.members[sender]) return reply(res, 401, {error:'Room membership required'});
    if (kind === 'reaction' && !current.events.some(event => event.id === reaction[0] && event.kind !== 'reaction')) {
      return reply(res, 404, {error:'That message is no longer available'});
    }
    if (kind === 'playback' && !current.events.some(event => event.kind === 'song')) {
      return reply(res, 409, {error:'Choose a song first'});
    }
    if (kind === 'pin' && !current.events.some(event => event.id === Number(value) &&
        ['text','visual','daily-photo','voice','gif','file','sticker'].includes(event.kind))) {
      return reply(res, 404, {error:'That message is no longer available'});
    }
    if (kind === 'checkin' && current.events.some(event => event.kind === 'checkin' &&
        event.sender === sender && Math.floor(event.at / 86400000) === Math.floor(Date.now() / 86400000))) {
      return reply(res, 200, {});
    }
    if (kind === 'watch') {
      const [mode, number] = value.split(':');
      if (mode === 'select') {
        const target = current.events.find(event => event.id === Number(number) &&
          event.kind === 'visual' && event.value.startsWith('data:video/'));
        if (!target) return reply(res, 404, {error:'That video is unavailable'});
        current.watch = {id:target.id, mode:'pause', position:0, at:Date.now()};
      } else {
        if (!current.watch) return reply(res, 409, {error:'Choose a video first'});
        current.watch = {...current.watch, mode, position:Number(number), at:Date.now()};
      }
      save(match[1], current);
      return reply(res, 201, {});
    }
    if (kind === 'game') {
      const game = current.game || {tile:0, last:null};
      if (value === 'reset') current.game = {tile:0,last:null};
      else if (Number(value) === game.tile + 1 && game.last !== sender && current.members.length === 2) {
        current.game = {tile:Number(value),last:sender};
      } else return reply(res, 409, {error:'Wait for your friend or choose the next tile'});
    }
    if (kind === 'daily-photo') {
      const day = Math.floor(Date.now() / 86400000);
      current.photoDays ||= {};
      current.photoDays[day] = (current.photoDays[day] || 0) | (1 << sender);
    }
    if (kind === 'track') current.track = value;
    add(current, {kind, value, sender, name, at:Date.now()});
    save(match[1], current);
    return reply(res, 201, {});
  } catch (error) {
    if (!res.headersSent) reply(res, 400, {error:'Request could not be read'});
  }
}).listen(Number(process.env.PORT || 4173), '0.0.0.0', () => console.log('Duo is running at http://localhost:' + (process.env.PORT || 4173)));

setInterval(() => removeExpired.run(Date.now() - historyWindow), 60000).unref();












