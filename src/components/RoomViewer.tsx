"use client";

import { useEffect, useState, useRef, useCallback, useMemo } from "react";
import { QRCodeSVG } from "qrcode.react";
import DeviceCard, { BroadcastRequest, CardStatus } from "./DeviceCard";
import ConnectionLoader from "./ConnectionLoader";
import { socketService, ConnectionState, JoinError, RoomInfo, RoomTarget, SignalState } from "@/lib/socket";
import { Peer, PeerManager } from "@/lib/peerManager";
import { SavedItem } from "@/lib/fileTransfer";
import { useAppTheme, ThemeColors, defaultTheme } from "@/lib/themeContext";
import { toFluxFiles, supportsDirectoryInput, formatBytes } from "@/lib/fileUtils";

const CODE_LENGTH = 5;
const EMPTY_CODE: string[] = Array(CODE_LENGTH).fill('');

function joinErrorText({ reason, code }: JoinError): string {
  return reason === 'too_many_attempts'
    ? 'Too many wrong codes. Wait a minute, then try again.'
    : `No open room has the code ${code}. Check the code on the other device.`;
}

/** Keep ?room= in the address bar only while it leads somewhere a reload should return to. */
function setRoomParam(code: string | null) {
  const url = new URL(window.location.href);
  if (code) url.searchParams.set('room', code);
  else url.searchParams.delete('room');
  window.history.replaceState({}, '', url.toString());
}

export default function RoomViewer() {
  const [connectionState, setConnectionState] = useState<ConnectionState>('connecting');
  const [signalState, setSignalState] = useState<SignalState>('online');
  const [room, setRoom] = useState<RoomInfo | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [cardStatuses, setCardStatuses] = useState<Record<string, CardStatus>>({});
  const [savedItems, setSavedItems] = useState<SavedItem[]>([]);
  const [broadcast, setBroadcast] = useState<BroadcastRequest | null>(null);
  const [copied, setCopied] = useState<'code' | 'link' | null>(null);
  const [isRescanning, setIsRescanning] = useState(false);
  const [codeDigits, setCodeDigits] = useState<string[]>(EMPTY_CODE);
  const { setTheme } = useAppTheme();

  const managerRef = useRef<PeerManager | null>(null);
  const targetRef = useRef<RoomTarget>({ kind: 'network' });
  const globalFileInputRef = useRef<HTMLInputElement>(null);
  const globalFolderInputRef = useRef<HTMLInputElement>(null);
  const codeInputRefs = useRef<(HTMLInputElement | null)[]>([]);

  // ── Session ───────────────────────────────────────────────

  const startSession = useCallback(() => {
    managerRef.current?.reset();
    const manager = new PeerManager(setPeers);
    managerRef.current = manager;

    socketService.connect(targetRef.current, {
      onStateChange: setConnectionState,
      onSignalChange: setSignalState,
      onRoomInfo: info => {
        setRoom(info);
        setRoomParam(info.isNetworkRoom ? null : info.pin);
      },
      onJoinError: error => {
        targetRef.current = { kind: 'network' };
        setJoinError(joinErrorText(error));
      },
      onReset: () => manager.reset(),
      onUserJoined: peer => manager.handleUserJoined(peer),
      onExistingUsers: list => manager.handleExistingUsers(list),
      onUserLeft: id => manager.handleUserLeft(id),
      onOffer: (sender, offer) => manager.handleOffer(sender, offer),
      onAnswer: (sender, answer) => manager.handleAnswer(sender, answer),
      onCandidate: (sender, candidate) => manager.handleCandidate(sender, candidate),
    }, manager.loadIceServers());
  }, []);

  useEffect(() => {
    // An invite link or QR code carries the room it leads to.
    const invited = new URLSearchParams(window.location.search).get('room') ?? '';
    if (/^\d{5}$/.test(invited)) targetRef.current = { kind: 'code', code: invited };
    startSession();

    // Hang up properly when the page closes. Otherwise the others only notice once
    // their connection times out, and keep showing a device that is gone.
    const hangUp = () => managerRef.current?.reset();
    window.addEventListener('pagehide', hangUp);
    return () => {
      window.removeEventListener('pagehide', hangUp);
      managerRef.current?.reset();
      socketService.disconnect();
    };
  }, [startSession]);

  const activeStatuses = useMemo(() => peers.map(p => cardStatuses[p.id] ?? 'idle'), [peers, cardStatuses]);
  const hasActiveTransfer = activeStatuses.some(s => s === 'sending' || s === 'receiving');

  const switchRoom = useCallback((target: RoomTarget) => {
    if (hasActiveTransfer && !window.confirm('A transfer is still running. Leave this room and stop it?')) return;
    setJoinError(null);
    setCodeDigits(EMPTY_CODE);
    targetRef.current = target;
    socketService.switchRoom(target);
  }, [hasActiveTransfer]);

  const setCardStatus = useCallback((id: string, status: CardStatus) => {
    setCardStatuses(prev => (prev[id] === status ? prev : { ...prev, [id]: status }));
  }, []);

  const handleRescan = useCallback(() => {
    setIsRescanning(true);
    socketService.rescan();
    setTimeout(() => setIsRescanning(false), 1200);
  }, []);

  // ── Join code input ───────────────────────────────────────

  const handleCodeChange = (index: number, value: string) => {
    const digits = value.replace(/\D/g, '');
    setJoinError(null);
    // Typing one digit advances; pasting/autofilling several fills the rest.
    setCodeDigits(prev => {
      const next = [...prev];
      if (!digits) next[index] = '';
      for (let i = 0; i < digits.length && index + i < CODE_LENGTH; i++) next[index + i] = digits[i];
      return next;
    });
    if (digits) codeInputRefs.current[Math.min(index + digits.length, CODE_LENGTH - 1)]?.focus();
  };

  const handleCodeKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace' && !codeDigits[index] && index > 0) codeInputRefs.current[index - 1]?.focus();
    if (e.key === 'ArrowLeft' && index > 0) codeInputRefs.current[index - 1]?.focus();
    if (e.key === 'ArrowRight' && index < CODE_LENGTH - 1) codeInputRefs.current[index + 1]?.focus();
  };

  const handleCodePaste = (index: number, e: React.ClipboardEvent<HTMLInputElement>) => {
    const digits = e.clipboardData.getData('text').replace(/\D/g, '');
    if (!digits) return;
    e.preventDefault();
    handleCodeChange(index, digits);
  };

  const enteredCode = codeDigits.join('');
  const handleJoin = (e: React.FormEvent) => {
    e.preventDefault();
    if (enteredCode.length !== CODE_LENGTH) return;
    if (enteredCode === room?.pin) {
      setJoinError('That is the code of the room you are already in.');
      return;
    }
    switchRoom({ kind: 'code', code: enteredCode });
  };

  // ── While something is moving ─────────────────────────────

  // Only interrupt a page close when there is something to lose. The old
  // unconditional guard nagged on every navigation away from an idle room.
  useEffect(() => {
    if (!hasActiveTransfer) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasActiveTransfer]);

  // A phone that dims and locks suspends the page and kills the transfer.
  useEffect(() => {
    if (!hasActiveTransfer || !('wakeLock' in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let finished = false;
    const acquire = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const next = await navigator.wakeLock.request('screen');
        if (finished) void next.release();
        else lock = next;
      } catch {} // refused in battery saver mode, which is fine
    };
    void acquire();
    // The browser drops the lock whenever the page is hidden.
    document.addEventListener('visibilitychange', acquire);
    return () => {
      finished = true;
      document.removeEventListener('visibilitychange', acquire);
      void lock?.release().catch(() => {});
    };
  }, [hasActiveTransfer]);

  // ── Received files ────────────────────────────────────────
  // Kept here rather than on the device card, so they can still be saved after
  // the sender has closed the page.

  const addSavedItem = useCallback((item: SavedItem) => setSavedItems(prev => [...prev, item]), []);
  const dismissSavedItems = () => {
    savedItems.forEach(item => URL.revokeObjectURL(item.url));
    setSavedItems([]);
  };

  // ── Theme ─────────────────────────────────────────────────
  const computedTheme = useMemo((): ThemeColors => {
    if (connectionState !== 'connected') {
      return { themeText: "text-amber-400", themeBg: "bg-amber-400", themeBorder: "border-amber-400", themeShadow: "shadow-[0_0_10px_#f59e0b]", themeHover: "hover:bg-amber-400 hover:text-black hover:shadow-[0_0_15px_#f59e0b] hover:border-transparent", glowColor: "bg-amber-400/20", accent: "#f59e0b" };
    } else if (activeStatuses.includes('error') || peers.some(p => p.state === 'failed')) {
      return { themeText: "text-red-500", themeBg: "bg-red-500", themeBorder: "border-red-500", themeShadow: "shadow-[0_0_10px_#ef4444]", themeHover: "hover:bg-red-500 hover:text-black hover:shadow-[0_0_15px_#ef4444] hover:border-transparent", glowColor: "bg-red-500/20", accent: "#ef4444" };
    } else if (activeStatuses.includes('incoming_req')) {
      return { themeText: "text-purple-500", themeBg: "bg-purple-500", themeBorder: "border-purple-500", themeShadow: "shadow-[0_0_10px_#a855f7]", themeHover: "hover:bg-purple-500 hover:text-black hover:shadow-[0_0_15px_#a855f7] hover:border-transparent", glowColor: "bg-purple-500/30", accent: "#a855f7" };
    } else if (activeStatuses.includes('done')) {
      return { themeText: "text-green-500", themeBg: "bg-green-500", themeBorder: "border-green-500", themeShadow: "shadow-[0_0_10px_#4ade80]", themeHover: "hover:bg-green-400 hover:text-black hover:shadow-[0_0_15px_#4ade80] hover:border-transparent", glowColor: "bg-green-500/20", accent: "#4ade80" };
    } else if (hasActiveTransfer) {
      return { themeText: "text-neon-blue", themeBg: "bg-neon-blue", themeBorder: "border-neon-blue", themeShadow: "shadow-[0_0_10px_#00f0ff]", themeHover: "hover:bg-neon-blue hover:text-black hover:shadow-[0_0_15px_#00f0ff] hover:border-transparent", glowColor: "bg-neon-blue/40 animate-pulse", accent: "#00f0ff" };
    }
    return defaultTheme;
  }, [connectionState, peers, activeStatuses, hasActiveTransfer]);

  useEffect(() => { setTheme(computedTheme); }, [computedTheme, setTheme]);

  const roomUrl = room ? `${window.location.origin}/?room=${room.pin}` : '';

  const copyToClipboard = useCallback(async (value: string, kind: 'code' | 'link') => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // Clipboard API needs a secure context; fall back to a hidden textarea.
      const el = document.createElement('textarea');
      el.value = value;
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      try { document.execCommand('copy'); } catch {}
      document.body.removeChild(el);
    }
    setCopied(kind);
    setTimeout(() => setCopied(null), 1800);
  }, []);

  const isConnected = connectionState === 'connected';
  const inRoom = peers.length > 0;

  // Destructure computed theme for use in JSX
  const { themeText, themeBg, themeBorder, themeShadow, themeHover, glowColor } = computedTheme;

  // Multicast Feature — each card runs its own sender so progress, cancelling
  // and per-peer errors stay independent.
  const handleGlobalSend = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = toFluxFiles(e.target.files);
    e.target.value = "";
    if (files.length === 0) return;
    setBroadcast({ token: Date.now(), files });
  };

  return (
    <>
    <div className={`fixed top-0 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[800px] h-[400px] rounded-[100%] blur-[120px] pointer-events-none transition-colors duration-1000 ${glowColor}`} />

    {/* Global Header Integrated Into Room Context */}
    <header className="w-full pt-12 pb-6 px-6 sm:px-14 flex justify-between items-center gap-4 z-50 relative">
      <div>
        <h1 className="text-4xl font-bold tracking-tighter text-white flex items-baseline">
          FLU<span className={`${themeText} text-[42px] ml-1.5 transition-colors duration-500`}>X</span>
        </h1>
        <p className="text-sm font-medium text-white/50 tracking-widest uppercase mt-1">
          P2P LAN Transfer
        </p>
      </div>

      <div className="flex items-center gap-3 bg-white/5 border border-white/10 px-4 py-2 rounded-full glass-panel">
        <div className={`w-2 h-2 rounded-full animate-pulse transition-all duration-500 ${
          signalState === 'online' ? `${themeBg} ${themeShadow}`
            : 'bg-amber-400 shadow-[0_0_10px_#f59e0b]'
        }`} />
        <span className="text-xs text-white/70 font-medium">
           {signalState === 'online'
             ? (isConnected ? socketService.deviceName : "Connecting...")
              : 'Reconnecting…'}
        </span>
      </div>
    </header>

    {!isConnected ? <ConnectionLoader state={connectionState} onRetry={startSession} /> : (
    <div className="w-full max-w-6xl mx-auto py-1 px-6">
      {typeof RTCPeerConnection === 'undefined' && (
        <div className="mb-6 p-4 bg-amber-500/10 border border-amber-500/20 rounded-2xl flex items-start gap-4">
          <div className="bg-amber-500/20 p-2 rounded-lg">
            <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#f59e0b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
          </div>
          <div>
            <h4 className="text-amber-400 font-bold text-sm">This browser cannot connect directly</h4>
            <p className="text-white/60 text-xs leading-relaxed mt-1">
              Direct transfers (WebRTC) are missing or switched off here. Try Chrome, Edge, Firefox or Safari,
              and check for a privacy extension that blocks WebRTC.
            </p>
          </div>
        </div>
      )}

      {signalState !== 'online' && (
        <div className="mb-6 p-4 bg-amber-500/10 border border-amber-500/20 rounded-2xl flex items-center gap-4">
          <div className="w-4 h-4 border-2 border-amber-400/30 border-t-amber-400 rounded-full animate-spin shrink-0" />
          <p className="text-white/70 text-xs leading-relaxed">
            Lost contact with the Flux server. Running transfers keep going; new devices appear once it is back.
          </p>
        </div>
      )}

      <div className="flex flex-col lg:flex-row items-stretch justify-start mt-4 gap-8 max-w-[1400px] mx-auto px-4 w-full h-full min-h-[600px]">

        {/* Left Side: Dynamic Workspace */}
        <div className="flex flex-col flex-1 w-full min-w-0">
          {savedItems.length > 0 && (
            <div className="flex flex-col gap-2 rounded-2xl bg-green-500/5 border border-green-500/20 p-4 mb-6 flux-pop">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-green-400/90 text-sm font-semibold">Ready to save</h2>
                <button onClick={dismissSavedItems} className="text-white/50 hover:text-white/80 text-xs transition-colors px-2 py-1">
                  Clear
                </button>
              </div>
              <div className="flex flex-col gap-2 max-h-60 overflow-y-auto">
                {savedItems.map(item => (
                  <a
                    key={item.url}
                    href={item.url}
                    download={item.name}
                    className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-lg bg-white/5 border border-white/10 hover:bg-green-500/20 hover:border-green-500/40 transition-all"
                  >
                    <span className="text-white/80 text-sm truncate" title={item.name}>{item.name}</span>
                    <span className="text-white/40 text-xs shrink-0">{formatBytes(item.size)}</span>
                  </a>
                ))}
              </div>
              <p className="text-white/40 text-xs leading-relaxed">
                Tap a file if your browser did not download it by itself. Clearing the list removes files you have not saved.
              </p>
            </div>
          )}

          {peers.length > 1 && (
            <div className="flex justify-start mb-6">
              <input type="file" multiple ref={globalFileInputRef} onChange={handleGlobalSend} className="hidden" />
              <input type="file" {...{webkitdirectory: "", directory: ""} as Record<string, string>} multiple ref={globalFolderInputRef} onChange={handleGlobalSend} className="hidden" />
              <div className="flex flex-wrap gap-4">
                <button
                  onClick={() => globalFileInputRef.current?.click()}
                  className={`flex items-center gap-2 bg-transparent border ${themeBorder} ${themeText} font-semibold px-5 py-2.5 rounded-xl transition-all duration-300 ${themeHover} shadow-lg`}
                >
                  <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 2L11 13"/><path d="M22 2L15 22L11 13L2 9L22 2Z"/></svg>
                  Send to All
                </button>
                {supportsDirectoryInput() && (
                  <button
                    onClick={() => globalFolderInputRef.current?.click()}
                    className={`flex items-center gap-2 bg-transparent border ${themeBorder} ${themeText} font-semibold px-5 py-2.5 rounded-xl transition-all duration-300 ${themeHover} shadow-lg`}
                  >
                    <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
                    Send Folder to All
                  </button>
                )}
              </div>
            </div>
          )}

          {peers.length === 0 ? (
            <div className="flex flex-col items-center justify-center p-10 bg-white/[0.02] border border-white/5 rounded-3xl relative overflow-hidden transition-all hover:bg-white/[0.03] flex-1 min-h-[500px]">
               <div className="absolute top-0 left-0 w-full h-[1px] bg-gradient-to-r from-transparent via-neon-blue to-transparent opacity-30" />
               <div className="w-24 h-24 rounded-full border-2 border-dashed border-white/20 animate-[spin_4s_linear_infinite] flex items-center justify-center mb-8 relative">
                <div className="w-3 h-3 bg-neon-blue rounded-full absolute top-1 blur-[1px]" />
              </div>
              <h2 className="text-3xl font-semibold text-white mb-4">{room?.isNetworkRoom ? 'Scanning Network...' : 'Waiting for Devices...'}</h2>
              <p className="text-white/40 max-w-sm text-center leading-relaxed text-lg">
                {room?.isNetworkRoom
                  ? 'Open FLUX on another device connected to the exact same Wi-Fi network.'
                  : 'Share the code, link or QR code. Anyone who has it can join this room.'}
              </p>
              {room?.isNetworkRoom && (
                <p className="text-white/40 max-w-sm text-center leading-relaxed text-sm mt-3">
                  On a different network? Scan the QR code or type the join code from the other device.
                </p>
              )}
              <button
                onClick={handleRescan}
                disabled={isRescanning}
                className="mt-8 flex items-center gap-2 px-5 py-2.5 bg-white/5 border border-white/10 rounded-xl text-white/60 text-sm font-medium hover:bg-white/10 hover:text-white/90 hover:border-white/20 transition-all duration-300 disabled:opacity-50"
              >
                <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={isRescanning ? 'animate-spin' : ''}><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>
                {isRescanning ? 'Scanning…' : 'Scan again'}
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-8 auto-rows-max">
              {peers.map(peer => (
                <DeviceCard
                  key={peer.id}
                  peer={peer}
                  broadcast={broadcast}
                  status={cardStatuses[peer.id] ?? 'idle'}
                  onStatusChange={(status) => setCardStatus(peer.id, status)}
                  onRetryConnection={() => managerRef.current?.retry(peer.id)}
                  onFileSaved={addSavedItem}
                />
              ))}
            </div>
          )}
        </div>

        {/* Divider */}
        <div className="hidden lg:block w-px border-l border-dashed border-white/10" />
        <div className="lg:hidden h-px w-full border-t border-dashed border-white/10 my-2" />

        {/* Right Side: Persistent Manual Pin Side */}
        <div className="flex flex-col items-center justify-center p-6 lg:p-8 bg-white/[0.02] border border-white/5 rounded-3xl w-full lg:w-[320px] xl:w-[360px] flex-shrink-0 relative transition-all hover:bg-white/[0.03] min-h-[500px]">
           <div className="absolute top-0 left-0 w-full h-[1px] bg-gradient-to-r from-transparent via-white/10 to-transparent" />
           <h2 className="text-white/60 font-medium mb-8 uppercase tracking-widest text-xs">
             {room?.isNetworkRoom ? 'Your Network Room' : 'Private Room'}
           </h2>

           {room ? (
             <div className="flex flex-col gap-6 items-center w-full justify-center">
               <div className="p-4 bg-white rounded-2xl shadow-[0_0_30px_rgba(255,255,255,0.1)]">
                 <QRCodeSVG value={roomUrl} size={110} />
               </div>
               <div className="flex flex-col items-center w-full">
                 <p className="text-white/40 text-[10px] uppercase tracking-widest mb-2 font-semibold">Join Code</p>
                 <button
                   onClick={() => copyToClipboard(room.pin, 'code')}
                   title="Copy join code"
                   className="group text-4xl font-mono text-white tracking-widest px-5 py-2.5 bg-white/5 border border-white/10 rounded-2xl shadow-inner hover:border-white/25 transition-colors flex items-center gap-3"
                 >
                   {room.pin}
                   <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-white/25 group-hover:text-white/60 transition-colors"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                 </button>
                 <button
                   onClick={() => copyToClipboard(roomUrl, 'link')}
                   className="mt-3 text-white/40 hover:text-white/80 text-[11px] uppercase tracking-widest font-semibold transition-colors"
                 >
                   {copied === 'link' ? 'Link copied' : copied === 'code' ? 'Code copied' : 'Copy invite link'}
                 </button>
               </div>
             </div>
           ) : (
              <div className="h-[260px] flex items-center justify-center"><div className="w-8 h-8 border-2 border-white/20 border-t-white rounded-full animate-spin"/></div>
           )}

           <div className="w-full h-px bg-white/5 my-8" />

           <form onSubmit={handleJoin} className="w-full flex flex-col items-center gap-6">
             <h3 className="text-white/50 text-[10px] uppercase tracking-widest font-semibold text-center">Join Another Room</h3>
             <div className="flex gap-2 w-full justify-center">
               {codeDigits.map((digit, i) => (
                 <input
                   key={i}
                   ref={el => { codeInputRefs.current[i] = el; }}
                   value={digit}
                   onChange={e => handleCodeChange(i, e.target.value)}
                   onKeyDown={e => handleCodeKeyDown(i, e)}
                   onPaste={e => handleCodePaste(i, e)}
                   onFocus={e => e.target.select()}
                   inputMode="numeric"
                   autoComplete={i === 0 ? "one-time-code" : "off"}
                   aria-label={`Join code digit ${i + 1}`}
                   aria-invalid={!!joinError}
                   className="w-10 h-12 bg-black/40 border border-white/10 rounded-xl text-center text-xl font-mono text-white focus:outline-none focus:border-neon-blue focus:ring-1 focus:ring-neon-blue/50 transition-all shadow-inner"
                 />
               ))}
             </div>
             {joinError && <p role="alert" className="text-red-400 text-sm text-center leading-relaxed -my-2">{joinError}</p>}
             <button
               type="submit"
               disabled={enteredCode.length !== CODE_LENGTH || signalState !== 'online'}
               className="w-full bg-white/10 text-white font-bold py-3.5 rounded-xl disabled:opacity-30 disabled:cursor-not-allowed hover:bg-neon-blue hover:text-black transition-all duration-300 shadow-xl tracking-wide uppercase text-sm"
             >
               Join
             </button>
           </form>

           {room && !room.isNetworkRoom && (
             <button
               onClick={() => switchRoom({ kind: 'network' })}
               className="w-full mt-4 bg-red-500/10 border border-red-500/20 text-red-400 font-bold py-3.5 rounded-xl hover:bg-red-500 hover:text-white transition-all duration-300 shadow-xl tracking-wide uppercase text-sm flex items-center justify-center gap-2"
             >
               <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
               Exit Room
             </button>
           )}

           {room?.isNetworkRoom && room.canGoPrivate && (
             <div className="w-full mt-6 flex flex-col items-center gap-2">
               <button
                 onClick={() => switchRoom({ kind: 'private' })}
                 className="text-white/60 hover:text-white text-sm font-medium underline underline-offset-4 transition-colors py-1"
               >
                 {inRoom ? 'Leave for a private room' : 'Open a private room'}
               </button>
               <p className="text-white/40 text-xs text-center leading-relaxed">
                 Devices on your internet connection join this room by themselves. A private room needs the code.
               </p>
             </div>
           )}
        </div>
      </div>
    </div>
    )}
    </>
  );
}
