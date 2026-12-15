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

  const release = (r: Recording) => {
    window.clearInterval(r.timer);
    r.stream.getTracks().forEach((t) => t.stop());
  };

  // Leaving the page mid-recording drops the clip and frees the microphone.
  useEffect(
    () => () => {
      const r = rec.current;
      if (!r) return;
      r.cancelled = true;
      if (r.recorder.state !== "inactive") r.recorder.stop();
      release(r);
      rec.current = null;
    },
    [],
  );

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
      toast.error(denied ? "Microphone access was refused. Allow it for this site to dictate." : `Could not open the microphone: ${errorMessage(e)}`);
      return;
    }
    const mimeType = MIME_CANDIDATES.find((t) => MediaRecorder.isTypeSupported(t));
    const recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 48_000 });
    const r: Recording = { recorder, stream, chunks: [], timer: 0, cancelled: false };
    rec.current = r;
    recorder.ondataavailable = (e) => {
      if (e.data.size) r.chunks.push(e.data);
    };
    recorder.onstop = async () => {
      release(r);
      if (rec.current === r) rec.current = null;
      if (r.cancelled) {
        setState("idle");
        return;
      }
      const blob = new Blob(r.chunks, { type: recorder.mimeType || mimeType || "audio/webm" });
      if (!blob.size) {
        setState("idle");
        return;
      }
      setState("working");
      try {
        const { text } = await transcribe(blob);
        if (text) onTextRef.current(text);
        else toast.info("No speech was recognised.");
      } catch (e) {
        toast.error(errorMessage(e));
      } finally {
        setState("idle");
      }
    };
    const started = Date.now();
    setElapsed(0);
    r.timer = window.setInterval(() => {
      const s = Math.floor((Date.now() - started) / 1000);
      setElapsed(s);
      if (s >= MAX_SECONDS) stop();
    }, 250);
    recorder.start(1000);
    setState("recording");
  };

  if (state === "recording") {
    return (
      <span className="inline-flex items-center gap-1">
        <Button type="button" variant="outline" size="sm" onClick={() => stop()} title="Stop and transcribe" className="border-destructive/40">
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
    </Button>
  );
}
