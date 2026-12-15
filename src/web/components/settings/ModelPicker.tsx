import { ChevronsUpDownIcon, Loader2Icon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import type { AiModelInfo, AiModelKind, AiModelsResult } from "@shared/schemas/ai-settings";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Input } from "@/components/ui/input";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

export const MODEL_KIND_LABELS: Record<AiModelKind, string> = { chat: "Chat", transcribe: "Speech to text", other: "Other" };

/** Kinds in display order, the wanted one first. */
export function kindOrder(prefer: AiModelKind): AiModelKind[] {
  return [prefer, ...(["chat", "transcribe", "other"] as const).filter((k) => k !== prefer)];
}

export function createdLabel(m: AiModelInfo): string | null {
  return m.created ? new Date(m.created * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short" }) : null;
}

/**
 * A free-text model field with a searchable list of what the provider reports beside it.
 * The list is loaded on first open (through the card, so both pickers share one fetch)
 * and typing a name the list does not have still works: gateways and local servers
 * often accept models they do not list.
 */
export function ModelPicker({
  id,
  value,
  onChange,
  prefer,
  models,
  loading,
  onLoad,
  placeholder,
  disabled,
}: {
  id: string;
  value: string;
  onChange: (id: string) => void;
  prefer: AiModelKind;
  models: AiModelsResult | null;
  loading: boolean;
  onLoad: () => void;
  placeholder?: string;
  /** The list needs a base URL to ask. */
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const list = models?.ok ? models.models : [];

  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o && !models && !loading) onLoad();
      }}
    >
      <PopoverAnchor asChild>
        <div className="flex gap-1">
          <Input id={id} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} spellCheck={false} className="min-w-0 flex-1" />
          <PopoverTrigger asChild>
            <Button type="button" variant="outline" size="icon" aria-label="Choose from the provider's models" title="Choose from the provider's models" disabled={disabled}>
              <ChevronsUpDownIcon />
            </Button>
          </PopoverTrigger>
        </div>
      </PopoverAnchor>
      <PopoverContent align="end" className="w-[min(28rem,calc(100vw-2rem))] p-0" onOpenAutoFocus={(e) => list.length === 0 && e.preventDefault()}>
        {loading ? (
          <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
            <Loader2Icon className="size-4 animate-spin" /> Asking the provider for its models…
          </div>
        ) : models && !models.ok ? (
          <div className="flex flex-col gap-2 p-4 text-sm">
            <p>
              <span className="font-medium">{models.code}</span>: {models.message}
            </p>
            <p className="text-xs text-muted-foreground">Not every server lists its models; you can still type a name.</p>
            <Button type="button" variant="outline" size="sm" className="self-start" onClick={onLoad}>
              <RefreshCwIcon /> Try again
            </Button>
          </div>
        ) : (
          <Command filter={(item, search) => (item.toLowerCase().includes(search.trim().toLowerCase()) ? 1 : 0)}>
            <CommandInput placeholder="Search models…" />
            <CommandList className="max-h-80">
              <CommandEmpty>No model matches. Type the name in the field instead.</CommandEmpty>
              {kindOrder(prefer).map((kind) => {
                const group = list.filter((m) => m.kind === kind);
                if (!group.length) return null;
                return (
                  <CommandGroup key={kind} heading={`${MODEL_KIND_LABELS[kind]} (${group.length})`}>
                    {group.map((m) => (
                      <CommandItem
                        key={m.id}
                        value={m.id}
                        data-checked={m.id === value}
                        onSelect={() => {
                          onChange(m.id);
                          setOpen(false);
                        }}
                      >
                        <span className="min-w-0 flex-1 truncate font-mono text-xs">{m.id}</span>
                        {createdLabel(m) && <span className="shrink-0 text-xs text-muted-foreground">{createdLabel(m)}</span>}
                      </CommandItem>
                    ))}
                  </CommandGroup>
                );
              })}
            </CommandList>
            <div className="flex items-center justify-between border-t px-3 py-2 text-xs text-muted-foreground">
              <span>{list.length} models from the provider</span>
              <Button type="button" variant="ghost" size="xs" onClick={onLoad}>
                <RefreshCwIcon /> Refresh
              </Button>
            </div>
          </Command>
        )}
      </PopoverContent>
    </Popover>
  );
}
