"use client";

import * as React from "react";
import { FileArrowUp, X } from "phosphor-react";
import { ProgressBar } from "./Progress";
import { cn } from "@/lib/cn";

/**
 * FileDropzone (brief §7.14): 120px dashed hairline, drag-over tint,
 * uploaded files as rows with progress and remove. Owns its list;
 * reports changes upward via onChange.
 */
export interface DroppedFile {
  id: string;
  name: string;
  progress: number;
}

export function FileDropzone({
  label,
  onChange,
}: {
  label: string;
  onChange?: (files: DroppedFile[]) => void;
}) {
  const [files, setFiles] = React.useState<DroppedFile[]>([]);
  const [dragOver, setDragOver] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);

  const update = (next: DroppedFile[]) => {
    setFiles(next);
    onChange?.(next);
  };

  React.useEffect(() => {
    if (files.every((f) => f.progress >= 100)) return;
    const t = setInterval(() => {
      setFiles((cur) => {
        const next = cur.map((f) =>
          f.progress >= 100 ? f : { ...f, progress: Math.min(100, f.progress + 18) },
        );
        onChange?.(next);
        return next;
      });
    }, 160);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files.length, files.some((f) => f.progress < 100)]);

  const accept = (list: FileList | null) => {
    if (!list) return;
    const added: DroppedFile[] = Array.from(list)
      .slice(0, 20)
      .map((f, i) => ({ id: `${Date.now()}-${i}-${f.name}`, name: f.name, progress: 4 }));
    if (added.length) update([...files, ...added]);
  };

  const remove = (id: string) => update(files.filter((f) => f.id !== id));

  return (
    <div>
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          accept(e.dataTransfer.files);
        }}
        aria-label={label}
        className={cn(
          "flex h-[120px] w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-line-strong transition-colors duration-fast focus-visible:outline-2 focus-visible:outline-accent",
          dragOver ? "bg-accent-tint" : "hover:bg-surface-2",
        )}
      >
        <FileArrowUp size={26} aria-hidden className="text-ink-2" />
        <span className="type-subhead font-medium">{label}</span>
        <span className="type-footnote text-ink-2">or drag files here</span>
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        className="sr-only"
        aria-label="Choose files"
        onChange={(e) => accept(e.target.files)}
      />
      {files.length > 0 ? (
        <ul className="mt-3 flex flex-col gap-2">
          {files.map((f) => (
            <li key={f.id} className="flex items-center gap-3 rounded-md bg-surface-2 px-3 py-2">
              <span className="type-subhead min-w-0 flex-1 truncate">{f.name}</span>
              <span className="w-28 shrink-0">
                <ProgressBar value={f.progress >= 100 ? 100 : f.progress} label={`Uploading ${f.name}`} />
              </span>
              <span className="type-caption w-10 shrink-0 text-right text-ink-2 tabular-nums">
                {f.progress >= 100 ? "Done" : `${Math.round(f.progress)}%`}
              </span>
              <button
                type="button"
                onClick={() => remove(f.id)}
                aria-label={`Remove ${f.name}`}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-2 hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
              >
                <X size={15} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
