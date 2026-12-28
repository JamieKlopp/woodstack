import type { VoiceTransport, VoiceTransportCallbacks } from '../shared/types'

interface SpeechRecognitionLike {
  continuous: boolean
  interimResults: boolean
  lang: string
  onresult: ((event: any) => void) | null
  onerror: ((event: any) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as Record<string, unknown>
  const ctor = (w.SpeechRecognition ?? w.webkitSpeechRecognition) as SpeechRecognitionCtor | undefined
  return typeof ctor === 'function' ? ctor : null
}

function getSpeechSynthesis(): SpeechSynthesis | null {
  if (typeof window === 'undefined') return null
  return typeof window.speechSynthesis !== 'undefined' ? window.speechSynthesis : null
}

/**
 * Default browser-native Web Speech API VoiceTransport.
 * Designed behind the pluggable VoiceTransport interface so a future BYOAI / WebRTC / Whisper+TTS
 * provider can drop in without changing LiveCommsDock.
 */
export function createBrowserVoiceTransport(): VoiceTransport {
  let recognition: SpeechRecognitionLike | null = null
  let levelTimer: ReturnType<typeof setInterval> | null = null
  let accumulatedFinal = ''

  const clearMeter = () => {
    if (levelTimer !== null) {
      clearInterval(levelTimer)
      levelTimer = null
    }
  }

  return {
    id: 'browser-web-speech',
    get sttSupported() {
      return getSpeechRecognitionCtor() !== null
    },
    get ttsSupported() {
      return getSpeechSynthesis() !== null && typeof SpeechSynthesisUtterance !== 'undefined'
    },
    startListening(callbacks: VoiceTransportCallbacks): boolean {
      // Instant human barge-in (<100ms): cancel any active agent TTS immediately
      try {
        getSpeechSynthesis()?.cancel()
      } catch {
        // ignore
      }
      const Ctor = getSpeechRecognitionCtor()
      if (!Ctor) {
        callbacks.onError?.('unsupported')
        return false
      }
      try {
        if (recognition) {
          try {
            recognition.abort()
          } catch {
            // ignore
          }
          recognition = null
        }
        const rec = new Ctor()
        rec.continuous = true
        rec.interimResults = true
        rec.lang = (typeof navigator !== 'undefined' && navigator.language) || 'en-US'
        accumulatedFinal = ''

        rec.onresult = (event: any) => {
          let interim = ''
          let finalPart = ''
          for (let i = event.resultIndex ?? 0; i < (event.results?.length ?? 0); i++) {
            const res = event.results[i]
            const text = String(res?.[0]?.transcript ?? '')
            if (res?.isFinal) finalPart += text
            else interim += text
          }
          if (finalPart) {
            accumulatedFinal = (accumulatedFinal ? accumulatedFinal + ' ' : '') + finalPart.trim()
          }
          const combined = (accumulatedFinal + (interim ? ' ' + interim.trim() : '')).trim()
          if (combined) callbacks.onPartial?.(combined)
          callbacks.onLevel?.(interim || finalPart ? 0.65 : 0.25)
        }

        rec.onerror = (event: any) => {
          const code = String(event?.error ?? '')
          clearMeter()
          if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
            callbacks.onError?.('permission_denied', code)
          } else if (code === 'aborted') {
            callbacks.onError?.('aborted', code)
          } else if (code === 'network') {
            callbacks.onError?.('network', code)
          } else if (code !== 'no-speech') {
            callbacks.onError?.('other', code)
          }
        }

        rec.onend = () => {
          clearMeter()
          const finalText = accumulatedFinal.trim()
          accumulatedFinal = ''
          recognition = null
          if (finalText) callbacks.onFinal?.(finalText)
          callbacks.onEnd?.()
        }

        recognition = rec
        rec.start()
        // Calm neutral meter tick while listening
        clearMeter()
        levelTimer = setInterval(() => {
          callbacks.onLevel?.(0.2 + Math.random() * 0.35)
        }, 220)
        return true
      } catch (err) {
        clearMeter()
        callbacks.onError?.('permission_denied', err instanceof Error ? err.message : String(err))
        return false
      }
    },
    stopListening() {
      clearMeter()
      if (!recognition) return
      try {
        recognition.stop()
      } catch {
        recognition = null
      }
    },
    abortListening() {
      clearMeter()
      accumulatedFinal = ''
      if (!recognition) return
      try {
        recognition.abort()
      } catch {
        // ignore
      }
      recognition = null
    },
    speak(text: string, opts?: { onEnd?: () => void; rate?: number }): boolean {
      const synth = getSpeechSynthesis()
      if (!synth || typeof SpeechSynthesisUtterance === 'undefined') return false
      const clean = text.trim()
      if (!clean) return false
      try {
        synth.cancel()
        const utt = new SpeechSynthesisUtterance(clean)
        utt.rate = opts?.rate ?? 1.05
        if (opts?.onEnd) {
          utt.onend = opts.onEnd
          utt.onerror = opts.onEnd
        }
        synth.speak(utt)
        return true
      } catch {
        return false
      }
    },
    cancelSpeech() {
      try {
        getSpeechSynthesis()?.cancel()
      } catch {
        // ignore
      }
    },
  }
}

let activeTransport: VoiceTransport | null = null

export function getVoiceTransport(): VoiceTransport {
  if (!activeTransport) activeTransport = createBrowserVoiceTransport()
  return activeTransport
}

/** Swap the active VoiceTransport (e.g. BYOAI / WebRTC / Whisper+TTS provider or test double). */
export function setVoiceTransport(transport: VoiceTransport | null): void {
  activeTransport = transport
}
