import { Loader2Icon, MicIcon, SquareIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import { transcribe, useAskConfig } from "@/lib/queries/ask";

/** Long enough for a voice note, short enough to stay well under the provider's 25 MB upload cap. */
const MAX_SECONDS = 10 * 60;
/** Containers the transcription endpoint accepts, in the order browsers are likely to record them. */
const MIME_CANDIDATES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];

/** Add dictated text after what is already there, separated by a space unless the draft ends in whitespace. */
export function appendDictation(current: string, text: string): string {
  if (!text) return current;
  if (!current) return text;
  return /\s$/.test(current) ? current + text : `${current} ${text}`;
}

function supported(): boolean {
  return typeof window !== "undefined" && typeof MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

interface Recording {
  recorder: MediaRecorder;
  stream: MediaStream;
  chunks: Blob[];
  timer: number;
  cancelled: boolean;
}

/**
 * Record from the microphone, send the clip to the configured transcription model and hand
 * the text back for the caller to put in its field, where it can be edited before use. The
 * recording lives only in memory and in the one request. Hidden when no transcription model
 * is set or the browser cannot record.
 */
export function DictateButton({ onText, disabled, label = "Dictate" }: { onText: (text: string) => void; disabled?: boolean; label?: string }) {
  const config = useAskConfig();
  const [state, setState] = useState<"idle" | "starting" | "recording" | "working">("idle");
  const [elapsed, setElapsed] = useState(0);
  const rec = useRef<Recording | null>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;
  // False once unmounted: a permission prompt answered after leaving must not start a hidden recording.
  const mounted = useRef(true);

  const release = (r: Recording) => {
    window.clearInterval(r.timer);
    r.stream.getTracks().forEach((t) => t.stop());
  };

  // Leaving the page mid-recording drops the clip and frees the microphone.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const r = rec.current;
      if (!r) return;
      r.cancelled = true;
      if (r.recorder.state !== "inactive") r.recorder.stop();
      release(r);
      rec.current = null;
    };
  }, []);

  if (!config.data?.transcribe || !supported()) return null;

  const stop = (cancel = false) => {
    const r = rec.current;
    if (!r) return;
    r.cancelled = cancel;
    if (r.recorder.state !== "inactive") r.recorder.stop();
  };

  const start = async () => {
    setState("starting");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      setState("idle");
      const denied = e instanceof DOMException && (e.name === "NotAllowedError" || e.name === "SecurityError");
      if (mounted.current) toast.error(denied ? "Microphone access was refused. Allow it for this site to dictate." : `Could not open the microphone: ${errorMessage(e)}`);
      return;
    }
    if (!mounted.current) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    const mimeType = typeof MediaRecorder.isTypeSupported === "function" ? MIME_CANDIDATES.find((t) => MediaRecorder.isTypeSupported(t)) : undefined;
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 48_000 });
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      setState("idle");
      toast.error(`Could not start recording: ${errorMessage(e)}`);
      return;
    }
    const r: Recording = { recorder, stream, chunks: [], timer: 0, cancelled: false };
    rec.current = r;
    recorder.ondataavailable = (e) => {
      if (e.data.size) r.chunks.push(e.data);
    };
    recorder.onstop = async () => {
      release(r);
      if (rec.current === r) rec.current = null;
      if (r.cancelled || !mounted.current) {
        if (mounted.current) setState("idle");
        return;
      }
      // The chunks know their container best; some WebKit builds leave recorder.mimeType empty.
      const blob = new Blob(r.chunks, { type: r.chunks.find((c) => c.type)?.type || recorder.mimeType || mimeType || "audio/webm" });
      if (!blob.size) {
        setState("idle");
        return;
      }
      setState("working");
      try {
        const { text } = await transcribe(blob);
        if (!mounted.current) return;
        if (text) onTextRef.current(text);
        else toast.info("No speech was recognised.");
      } catch (e) {
        toast.error(errorMessage(e));
      } finally {
        if (mounted.current) setState("idle");
      }
    };
    // The microphone going away (unplugged, permission revoked) ends the recording like Stop.
    recorder.onerror = () => {
      if (recorder.state !== "inactive") recorder.stop();
    };
    try {
      // One chunk at stop: Safari's timesliced MP4 fragments do not always decode once joined.
      recorder.start();
    } catch (e) {
      r.cancelled = true;
      release(r);
      rec.current = null;
      setState("idle");
      toast.error(`Could not start recording: ${errorMessage(e)}`);
      return;
    }
    const started = Date.now();
    setElapsed(0);
    r.timer = window.setInterval(() => {
      const s = Math.floor((Date.now() - started) / 1000);
      setElapsed(s);
      if (s >= MAX_SECONDS) stop();
    }, 250);
    setState("recording");
  };

  if (state === "recording") {
    return (
      <span className="inline-flex items-center gap-1">
        <span className="sr-only" role="status">
          Recording
        </span>
        <Button type="button" variant="outline" size="sm" onClick={() => stop()} title="Stop and transcribe" className="border-destructive/40" autoFocus>
          <span className="size-2 animate-pulse rounded-full bg-destructive" aria-hidden />
          <span className="tabular-nums">{clock(elapsed)}</span>
          <SquareIcon /> Stop
        </Button>
        <Button type="button" variant="ghost" size="icon-sm" onClick={() => stop(true)} aria-label="Discard recording" title="Discard recording">
          <XIcon />
        </Button>
      </span>
    );
  }

  return (
    <Button type="button" variant="ghost" size="sm" onClick={() => void start()} disabled={disabled || state !== "idle"} title="Dictate: speak, then press Stop">
      {state === "idle" ? <MicIcon /> : <Loader2Icon className="animate-spin" />}
      {state === "working" ? "Transcribing…" : label}
      {state === "working" && (
        <span className="sr-only" role="status">
          Transcribing
        </span>
      )}
    </Button>
  );
}
