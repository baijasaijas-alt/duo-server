export function createLiveSessions({getRoom, getSeat, request, onIncoming}) {
  const get = id => document.getElementById(id);
  const options = {voice:'voice-call', video:'video-call', screen:'screen-call'};
  const status = get('live-status');
  const accept = get('live-accept');
  const stop = get('live-stop');
  const local = get('live-local');
  const remote = get('live-remote');
  const marker = get('live-pointer');
  let paired = false;
  let timer;
  let lastContact;
  let markerTimer;
  let state;
  let peer;
  let capture;
  let pointer;
  let working = false;

  function show(message) {
    status.textContent = message;
    accept.hidden = !state || state.sender === getSeat() || Boolean(state.answer) || working;
    stop.hidden = !state && !peer;
    stop.textContent = accept.hidden ? 'Stop' : 'Decline';
    for (const id of Object.values(options)) get(id).disabled = !paired || !!state || working;
  }

  const write = body => request(getRoom(), 'POST', body);

  function reset(message) {
    const closing = peer;
    peer = null;
    closing?.close();
    capture?.getTracks().forEach(track => track.stop());
    capture = null;
    state = null;
    pointer = null;
    working = false;
    local.srcObject = null;
    remote.srcObject = null;
    get('live-stage').hidden = true;
    marker.hidden = true;
    clearTimeout(markerTimer);
    show(message);
  }

  async function end(message = 'Session ended.') {
    const id = state?.id;
    const room = getRoom();
    reset(message);
    if (id && room) {
      try { await request(room, 'POST', {action:'stop', id}); }
      catch {}
    }
  }

  function bindPointer(channel, viewing) {
    pointer = channel;
    if (viewing) return;
    channel.onmessage = event => {
      try {
        const {x,y} = JSON.parse(event.data);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return;
        const video = local.getBoundingClientRect();
        const stage = get('live-stage').getBoundingClientRect();
        marker.style.left = video.left - stage.left + x * video.width + 'px';
        marker.style.top = video.top - stage.top + y * video.height + 'px';
        marker.hidden = false;
        clearTimeout(markerTimer);
        markerTimer = setTimeout(() => { marker.hidden = true; }, 1600);
      } catch {}
    };
  }

  remote.onclick = event => {
    if (state?.mode !== 'screen' || state.sender !== getSeat() || pointer?.readyState !== 'open') return;
    const bounds = remote.getBoundingClientRect();
    pointer.send(JSON.stringify({x:(event.clientX - bounds.left) / bounds.width, y:(event.clientY - bounds.top) / bounds.height}));
  };

  function makePeer(iceServers, mode, initiating) {
    const connection = new RTCPeerConnection({iceServers});
    peer = connection;
    connection.ontrack = event => {
      remote.srcObject = event.streams[0] || new MediaStream([event.track]);
      remote.hidden = false;
      get('live-stage').hidden = false;
      remote.play().catch(() => { remote.controls = true; });
    };
    connection.onconnectionstatechange = () => {
      if (peer !== connection) return;
      if (connection.connectionState === 'connected') {
        show(mode === 'screen' ? 'Screen sharing is active. Tap the shared view to point.' : 'Call connected.');
      }
      if (connection.connectionState === 'failed') void end('Could not connect. This network may need a media relay.');
    };
    if (mode === 'screen') {
      if (initiating) bindPointer(connection.createDataChannel('pointer', {ordered:false,maxRetransmits:0}), true);
      else connection.ondatachannel = event => {
        if (event.channel.label === 'pointer') bindPointer(event.channel, false);
      };
    }
    return connection;
  }

  function gather(connection) {
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(deadline);
        connection.removeEventListener('icegatheringstatechange', changed);
        resolve(connection.localDescription.sdp);
      };
      const changed = () => {
        if (connection.iceGatheringState === 'complete') finish();
      };
      const deadline = setTimeout(finish, 6500);
      connection.addEventListener('icegatheringstatechange', changed);
      changed();
    });
  }

  async function takeMedia(mode) {
    if (mode === 'screen') {
      if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Screen sharing is unavailable in this browser. Try a supported desktop browser.');
      return navigator.mediaDevices.getDisplayMedia({video:true, audio:false});
    }
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera and microphone access are unavailable in this browser.');
    return navigator.mediaDevices.getUserMedia({audio:true, video:mode === 'video'});
  }

  function addMedia(connection, stream) {
    capture = stream;
    for (const track of stream.getTracks()) {
      connection.addTrack(track, stream);
      track.addEventListener('ended', () => { if (capture === stream) void end('Sharing or device access stopped.'); }, {once:true});
    }
    local.srcObject = stream;
    local.hidden = stream.getVideoTracks().length === 0;
    remote.hidden = !remote.srcObject;
    get('live-stage').hidden = local.hidden && remote.hidden;
  }

  async function start(mode) {
    if (!paired || working || state) return;
    const room = getRoom();
    working = true;
    show('Preparing your request…');
    try {
      const details = await request(room, 'GET');
      if (!paired || getRoom() !== room || !working) return;
      if (details.active) throw new Error('A session is already waiting or active.');
      const connection = makePeer(details.iceServers, mode, true);
      if (mode === 'screen') connection.addTransceiver('video', {direction:'recvonly'});
      else {
        const stream = await takeMedia(mode);
        if (peer !== connection) { stream.getTracks().forEach(track => track.stop()); return; }
        addMedia(connection, stream);
      }
      await connection.setLocalDescription(await connection.createOffer());
      const sdp = await gather(connection);
      if (peer !== connection) return;
      const offered = await write({action:'offer', mode, sdp});
      if (peer !== connection) {
        await request(room, 'POST', {action:'stop',id:offered.id});
        return;
      }
      state = offered;
      working = false;
      show('Waiting for your friend to approve…');
    } catch (error) {
      if (working) await end(error.message);
    }
  }

  async function answer() {
    if (!state || working || state.answer || state.sender === getSeat()) return;
    const offer = state;
    working = true;
    show('Waiting for browser permission…');
    try {
      // Screen capture must be requested directly from the Accept click.
      const stream = await takeMedia(offer.mode);
      if (state?.id !== offer.id || !working) { stream.getTracks().forEach(track => track.stop()); return; }
      capture = stream;
      const details = await request(getRoom(), 'GET');
      if (state?.id !== offer.id || !working) return;
      const connection = makePeer(details.iceServers, offer.mode, false);
      await connection.setRemoteDescription({type:'offer',sdp:offer.offer});
      addMedia(connection, stream);
      await connection.setLocalDescription(await connection.createAnswer());
      const sdp = await gather(connection);
      if (peer !== connection) return;
      state = await write({action:'answer', id:offer.id, sdp});
      working = false;
      show(offer.mode === 'screen' ? 'Sharing your screen · Stop anytime' : 'Connecting call…');
    } catch (error) {
      if (state?.id === offer.id) await end(error.name === 'NotAllowedError' ? 'Permission declined.' : error.message);
    }
  }

  async function poll() {
    const room = getRoom();
    try {
      const {active} = await request(room, 'GET');
      if (!paired || room !== getRoom()) return;
      lastContact = Date.now();
      if (working) return;
      if (!active) {
        if (state) reset('Session ended or expired.');
        return;
      }
      if (!state && active.sender !== getSeat() && !active.answer) {
        state = active;
        accept.textContent = active.mode === 'screen' ? 'Choose screen to share' : 'Accept call';
        show(active.mode === 'screen' ? 'Your friend wants to see your screen.' : 'Incoming ' + active.mode + ' call');
        return;
      }
      if (state?.id === active.id && active.answer && !state.answer && peer && state.sender === getSeat()) {
        state = active;
        await peer.setRemoteDescription({type:'answer',sdp:active.answer});
        if (state?.id === active.id) show('Connecting…');
      }
    } catch (error) {
      if ((peer || state) && Date.now() - lastContact > 12000) void end('Disconnected · Session stopped.');
    } finally {
      if (paired && room === getRoom()) timer = setTimeout(poll, 1000);
    }
  }

  for (const [mode,id] of Object.entries(options)) get(id).onclick = () => { void start(mode); };
  accept.onclick = () => { void answer(); };
  stop.onclick = () => { void end(); };
  show('Invite your friend to get started.');
  return {setPaired(value) {
    if (paired === value) return;
    paired = value;
    if (!paired) {
      clearTimeout(timer);
      void end('Invite your friend to get started.');
      return;
    }
    lastContact = Date.now();
    show('Ready to call or request a screen.');
    void poll();
  }};
}

