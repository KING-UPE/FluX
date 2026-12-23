"use client";

import { ConnectionState } from "@/lib/socket";

interface ConnectionLoaderProps {
  state: ConnectionState;
  onRetry: () => void;
}

const MESSAGES: Record<ConnectionState, { title: string; subtitle: string }> = {
  connecting: {
    title: "Connecting",
    subtitle: "Getting your room ready..."
  },
  waking: {
    title: "Waking Up the Server",
    subtitle: "It goes to sleep when nobody is using Flux. This usually takes a few seconds, at most a minute."
  },
  connected: {
    title: "Connected",
    subtitle: "You're in the room!"
  },
  failed: {
    title: "Connection Failed",
    subtitle: "Could not reach the Flux server. Check your internet connection and try again."
  }
};

export default function ConnectionLoader({ state, onRetry }: ConnectionLoaderProps) {
  const { title, subtitle } = MESSAGES[state];
  const progressWidth = state === 'connected' ? 'w-full' : 'animate-cold-start-progress';

  return (
    <div className="flex flex-col items-center justify-center min-h-[60vh] text-center px-6">
      
      {/* Animated Ring */}
      <div className="relative w-24 h-24 mb-10">
        {/* Outer spinning ring */}
        <div className={`absolute inset-0 rounded-full border-2 border-transparent ${
          state === 'failed' ? 'border-t-red-500' : 'border-t-neon-blue'
        } ${state !== 'failed' ? 'animate-spin' : ''}`} 
        style={{ animationDuration: '1.5s' }} />
        
        {/* Middle pulsing ring */}
        <div className={`absolute inset-3 rounded-full border border-white/10 ${
          state === 'waking' ? 'animate-pulse' : ''
        }`} />
        
        {/* Center dot */}
        <div className="absolute inset-0 flex items-center justify-center">
          <div className={`w-4 h-4 rounded-full ${
            state === 'connected' ? 'bg-green-400 shadow-[0_0_20px_#4ade80]' 
            : state === 'failed' ? 'bg-red-500 shadow-[0_0_20px_#ef4444]'
            : 'bg-neon-blue shadow-[0_0_20px_#00f0ff] animate-pulse'
          }`} />
        </div>

        {/* Orbiting particle (only during waking) */}
        {state === 'waking' && (
          <div className="absolute inset-[-8px] animate-spin" style={{ animationDuration: '3s' }}>
            <div className="w-2 h-2 bg-neon-blue/60 rounded-full" />
          </div>
        )}
      </div>

      {/* Status Text */}
      <h2 className="text-2xl font-semibold text-white mb-3">{title}</h2>
      <p className="text-white/40 max-w-sm text-sm leading-relaxed mb-8">{subtitle}</p>

      {/* Progress Bar */}
      {state !== 'failed' && (
        <div className="w-64 h-1 bg-white/5 rounded-full overflow-hidden">
          <div className={`h-full bg-neon-blue rounded-full transition-all duration-1000 ease-out ${progressWidth}`} />
        </div>
      )}

      {/* Retry Button */}
      {state === 'failed' && (
        <button
          onClick={() => onRetry()}
          className="mt-6 px-6 py-2.5 bg-white/5 border border-white/10 rounded-xl text-white/70 text-sm font-medium hover:bg-white/10 hover:border-white/20 transition-all duration-300"
        >
          Try Again
        </button>
      )}
    </div>
  );
}
