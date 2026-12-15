import { CheckCircle2Icon, Loader2Icon, PlayIcon, PlusIcon, XCircleIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AiCheck, AiModelInfo, AiModelKind, AiModelsResult, AiProbeKind, AiProbeResult, AiSettingsInput } from "@shared/schemas/ai-settings";
import { modelKind } from "@shared/schemas/ai-settings";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { errorMessage } from "@/lib/api";
import { probeAiModel } from "@/lib/queries/ai-settings";
import { MODEL_KIND_LABELS } from "./ModelPicker";

/** Probes in flight at once: enough to be quick, few enough not to trip a provider's rate limit. */
const CONCURRENCY = 3;
const MAX_SELECTED = 24;

type RowState = { status: "running" } | { status: "done"; result: AiProbeResult } | { status: "error"; message: string };

const CHAT_CHECKS = [
  { key: "stream", label: "Streamed reply" },
  { key: "tools", label: "Tools" },
  { key: "images", label: "Images" },
] as const;

function probeKind(id: string, models: AiModelInfo[]): AiProbeKind {
  const kind = models.find((m) => m.id === id)?.kind ?? modelKind(id);
  return kind === "transcribe" ? "transcribe" : "chat";
}

function CheckCell({ check }: { check: AiCheck }) {
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap" title={check.ok ? check.detail : `${check.code}: ${check.message}`}>
      {check.ok ? <CheckCircle2Icon className="size-4 text-green-600" aria-hidden /> : <XCircleIcon className="size-4 text-destructive" aria-hidden />}
      <span className="sr-only">{check.ok ? "Passed" : "Failed"}</span>
      <span className="text-xs text-muted-foreground tabular-nums">{(check.ms / 1000).toFixed(1)} s</span>
    </span>
  );
}

function failures(r: AiProbeResult): string[] {
  const checks: [string, AiCheck][] =
    r.kind === "chat" ? CHAT_CHECKS.map((c) => [c.label, r[c.key]] as [string, AiCheck]) : [["Transcription", r.transcribe]];
  return checks.filter(([, c]) => !c.ok).map(([label, c]) => (c.ok ? "" : `${label} — ${c.code}: ${c.message}`));
}

/**
 * Pick several models from the provider's list (or type others) and run the same checks
 * on each with the card's unsaved connection: the three things Ask relies on for chat
 * models, a short transcription for speech-to-text ones. "Use" copies a model into the form.
 */
export function ModelTestDialog({
  open,
  onOpenChange,
  models,
  loadingModels,
  onLoadModels,
  connection,
  connectionKey,
  current,
  onUse,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  models: AiModelsResult | null;
  loadingModels: boolean;
  onLoadModels: () => void;
  connection: () => AiSettingsInput;
  /** Changes whenever the connection does; results from another one are dropped. */
  connectionKey: string;
  current: { model: string; transcribeModel: string };
  onUse: (kind: AiProbeKind, id: string) => void;
}) {
  const list = useMemo(() => (models?.ok ? models.models : []), [models]);
  const [selected, setSelected] = useState<string[]>([]);
  const [extra, setExtra] = useState("");
  const [filter, setFilter] = useState("");
  const [showOther, setShowOther] = useState(false);
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [running, setRunning] = useState(false);
  const runId = useRef(0);

  useEffect(() => {
    if (!open) return;
    if (!models && !loadingModels) onLoadModels();
    setSelected((s) => (s.length ? s : [...new Set([current.model, current.transcribeModel].filter(Boolean))]));
    // Only on opening: later edits to the form should not reset the selection.
  }, [open]);

  // Closing abandons a run (no further models are started); results already in stay, the
  // ones that never finished read "Stopped".
  useEffect(() => {
    if (open) return;
    runId.current++;
    setRunning(false);
    setRows((r) => Object.fromEntries(Object.entries(r).map(([id, row]) => [id, row.status === "running" ? { status: "error", message: "Stopped" } : row])));
  }, [open]);

  // Leaving the page mid-run must not keep starting paid requests.
  useEffect(
    () => () => {
      runId.current++;
    },
    [],
  );

  // Results describe one connection and extra body: any change makes them stale, and a run
  // still going for the old one stops starting probes.
  useEffect(() => {
    runId.current++;
    setRunning(false);
    setRows({});
  }, [connectionKey]);

  const toggle = (id: string, on: boolean) => setSelected((s) => (on ? (s.includes(id) || s.length >= MAX_SELECTED ? s : [...s, id]) : s.filter((x) => x !== id)));

  const addTyped = () => {
    const id = extra.trim();
    if (!id) return;
    toggle(id, true);
    setExtra("");
  };

  const run = async () => {
    const mine = ++runId.current;
    const queue = [...selected];
    const conn = connection();
    setRows(Object.fromEntries(queue.map((id) => [id, { status: "running" } as RowState])));
    setRunning(true);
    const worker = async () => {
      for (;;) {
        const id = queue.shift();
        if (id === undefined || runId.current !== mine) return;
        let state: RowState;
        try {
          state = { status: "done", result: await probeAiModel({ ...conn, probeModel: id, kind: probeKind(id, list) }) };
        } catch (e) {
          state = { status: "error", message: errorMessage(e) };
        }
        if (runId.current !== mine) return;
        setRows((r) => ({ ...r, [id]: state }));
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    if (runId.current === mine) setRunning(false);
  };

  const q = filter.trim().toLowerCase();
  const kinds: AiModelKind[] = showOther ? ["chat", "transcribe", "other"] : ["chat", "transcribe"];
  const typedOnly = selected.filter((id) => !list.some((m) => m.id === id));
  const order = [...selected].sort((a, b) => Number(probeKind(a, list) === "transcribe") - Number(probeKind(b, list) === "transcribe"));
  const chatRows = order.filter((id) => rows[id] && probeKind(id, list) === "chat");
  const sttRows = order.filter((id) => rows[id] && probeKind(id, list) === "transcribe");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90vh] flex-col sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Test models</DialogTitle>
          <DialogDescription>
            Runs what Ask needs against each chosen model with the settings in the form (saved or not): a streamed reply, a function tool call and an image.
            Speech-to-text models transcribe a second of silence. A chat model costs three small requests.
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 flex-1 gap-4 overflow-y-auto sm:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]">
          <div className="flex min-h-0 flex-col gap-2">
            <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter models…" aria-label="Filter models" spellCheck={false} />
            <div className="max-h-72 min-h-0 overflow-y-auto rounded-md border p-1 sm:max-h-none sm:flex-1">
              {loadingModels && (
                <p className="flex items-center gap-2 p-2 text-xs text-muted-foreground">
                  <Loader2Icon className="size-3 animate-spin" /> Loading the provider's models…
                </p>
              )}
              {models && !models.ok && (
                <p className="p-2 text-xs text-muted-foreground">
                  No model list ({models.message}). Add models by name below.
                </p>
              )}
              {[...typedOnly.map((id) => ({ id, kind: modelKind(id), typed: true })), ...list.map((m) => ({ id: m.id, kind: m.kind, typed: false }))]
                .filter((m) => (m.typed || kinds.includes(m.kind)) && (!q || m.id.toLowerCase().includes(q)))
                .map((m) => (
                  <label key={`${m.typed ? "t" : "l"}:${m.id}`} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-xs hover:bg-muted">
                    <Checkbox checked={selected.includes(m.id)} onCheckedChange={(v) => toggle(m.id, v === true)} />
                    <span className="min-w-0 flex-1 truncate font-mono">{m.id}</span>
                    {m.kind !== "chat" && <span className="shrink-0 text-muted-foreground">{MODEL_KIND_LABELS[m.kind]}</span>}
                  </label>
                ))}
            </div>
            {list.some((m) => m.kind === "other") && (
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Checkbox checked={showOther} onCheckedChange={(v) => setShowOther(v === true)} /> Show embeddings, image, realtime and other models
              </label>
            )}
            <form
              className="flex gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                addTyped();
              }}
            >
              <Input value={extra} onChange={(e) => setExtra(e.target.value)} placeholder="Add a model by name" aria-label="Add a model by name" spellCheck={false} className="h-8 text-xs" />
              <Button type="submit" variant="outline" size="icon" className="size-8" aria-label="Add model" disabled={!extra.trim()}>
                <PlusIcon />
              </Button>
            </form>
            <p className="text-xs text-muted-foreground">
              {selected.length} selected{selected.length >= MAX_SELECTED ? ` (at most ${MAX_SELECTED})` : ""}
              {selected.length > 0 && (
                <>
                  {" · "}
                  <button type="button" className="underline underline-offset-2" onClick={() => setSelected([])}>
                    clear
                  </button>
                </>
              )}
            </p>
          </div>

          <div className="flex min-w-0 flex-col gap-4">
            {chatRows.length === 0 && sttRows.length === 0 && (
              <p className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">Choose models on the left and press Run.</p>
            )}
            {chatRows.length > 0 && (
              <ResultTable
                ids={chatRows}
                rows={rows}
                columns={CHAT_CHECKS.map((c) => c.label)}
                cells={(r) => (r.kind === "chat" ? CHAT_CHECKS.map((c) => r[c.key]) : [])}
                current={current.model}
                onUse={(id) => onUse("chat", id)}
              />
            )}
            {sttRows.length > 0 && (
              <ResultTable
                ids={sttRows}
                rows={rows}
                columns={["Transcription"]}
                cells={(r) => (r.kind === "transcribe" ? [r.transcribe] : [])}
                current={current.transcribeModel}
                onUse={(id) => onUse("transcribe", id)}
              />
            )}
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          <Button type="button" onClick={() => void run()} disabled={running || selected.length === 0}>
            {running ? <Loader2Icon className="animate-spin" /> : <PlayIcon />} Run {selected.length > 0 ? `on ${selected.length}` : ""}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ResultTable({
  ids,
  rows,
  columns,
  cells,
  current,
  onUse,
}: {
  ids: string[];
  rows: Record<string, RowState>;
  columns: string[];
  cells: (r: AiProbeResult) => AiCheck[];
  current: string;
  onUse: (id: string) => void;
}) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Model</TableHead>
          {columns.map((c) => (
            <TableHead key={c}>{c}</TableHead>
          ))}
          <TableHead className="w-0" />
        </TableRow>
      </TableHeader>
      <TableBody>
        {ids.map((id) => {
          const row = rows[id]!;
          const problems = row.status === "done" ? failures(row.result) : row.status === "error" ? [row.message] : [];
          return (
            <TableRow key={id} className="align-top">
              <TableCell className="max-w-56 whitespace-normal">
                <div className="font-mono text-xs break-all">{id}</div>
                {row.status === "done" && problems.length === 0 && (
                  <div className="mt-1 text-xs text-muted-foreground">
                    {cells(row.result)
                      .map((c) => (c.ok ? c.detail : ""))
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                )}
                {problems.map((p) => (
                  <div key={p} className="mt-1 text-xs text-destructive">
                    {p}
                  </div>
                ))}
              </TableCell>
              {row.status === "done"
                ? cells(row.result).map((c, i) => (
                    <TableCell key={columns[i]}>
                      <CheckCell check={c} />
                    </TableCell>
                  ))
                : columns.map((c) => (
                    <TableCell key={c}>
                      {row.status === "running" ? (
                        <Loader2Icon className="size-4 animate-spin text-muted-foreground" aria-label="Running" />
                      ) : (
                        <XCircleIcon className="size-4 text-destructive" aria-label="Failed" />
                      )}
                    </TableCell>
                  ))}
              <TableCell>
                {id === current ? (
                  <span className="text-xs whitespace-nowrap text-muted-foreground">Current</span>
                ) : (
                  <Button type="button" variant="outline" size="xs" onClick={() => onUse(id)} disabled={row.status === "running"}>
                    Use
                  </Button>
                )}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
