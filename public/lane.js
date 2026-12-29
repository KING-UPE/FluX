// One hidden part of the Flux page. A browser gives each page process about one
// processor core for WebRTC, which is far less than a good network can carry. This
// file runs on its own subdomain, so it gets its own process and its own core.
// It only moves bytes between its port and its connection. See src/lib/lanes.ts.
(() => {
  // https://lane3.flux.upendradasanayaka.com belongs to https://flux.upendradasanayaka.com,
  // and to nobody else.
  const owner = location.origin.replace(/\/\/lane\d+\./, '//');
  if (window.parent === window || owner === location.origin) return;

  const HIGH_WATER = 256 * 1024;
  const LOW_WATER = 128 * 1024;

  function openLane(port, { iceServers, offerer }) {
    const pc = new RTCPeerConnection({ iceServers });
    const channel = pc.createDataChannel('lane', { negotiated: true, id: 0, ordered: false });
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = LOW_WATER;

    const waiting = [];        // blocks the browser has no room for yet
    const early = [];          // candidates that came before the description
    let closed = false;

    const close = () => {
      if (closed) return;
      closed = true;
      port.postMessage({ closed: true });
      port.close();
      pc.close();
    };

    const describe = async () => {
      await pc.setLocalDescription();
      const { type, sdp } = pc.localDescription;
      port.postMessage({ signal: { description: { type, sdp } } });
    };

    // Every block handed to the browser makes room for one more from the page.
    const pump = () => {
      while (waiting.length > 0 && channel.readyState === 'open' && channel.bufferedAmount < HIGH_WATER) {
        channel.send(waiting.shift());
        port.postMessage({ took: 1 });
      }
    };

    channel.onopen = () => port.postMessage({ open: true });
    channel.onbufferedamountlow = pump;
    channel.onmessage = e => port.postMessage(e.data, [e.data]);
    channel.onclose = close;
    pc.onicecandidate = e => { if (e.candidate) port.postMessage({ signal: { candidate: e.candidate.toJSON() } }); };
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') close(); };

    port.onmessage = async ({ data }) => {
      if (closed) return;
      try {
        if (data instanceof ArrayBuffer) {
          waiting.push(data);
          pump();
        } else if (data.close) {
          close();
        } else if (data.signal.description) {
          await pc.setRemoteDescription(data.signal.description);
          early.splice(0).forEach(c => pc.addIceCandidate(c).catch(() => {}));
          if (data.signal.description.type === 'offer') await describe();
        } else if (data.signal.candidate) {
          if (pc.remoteDescription) pc.addIceCandidate(data.signal.candidate).catch(() => {});
          else early.push(data.signal.candidate);
        }
      } catch (e) {
        console.warn('[lane] closed after an error:', e);
        close();
      }
    };

    if (offerer) describe().catch(close);
  }

  window.addEventListener('message', e => {
    if (e.origin !== owner || e.source !== window.parent || !e.data || !e.data.openLane || !e.ports[0]) return;
    openLane(e.ports[0], e.data.openLane);
  });
  window.parent.postMessage({ laneUp: true }, owner);
})();
