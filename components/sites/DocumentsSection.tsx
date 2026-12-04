"use client";

import { useMutation, useQuery } from "convex/react";
import { useState } from "react";
import { errorMessage } from "@/components/errors";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";

const ACCEPT = ".pdf,.docx,.pptx,.xlsx,.csv,.txt,.md";

const STATUS: Record<string, string> = {
  fetching: "Processing…",
  fetched: "Ready",
  processed: "Ready",
  fetch_failed: "Couldn't read",
};

const size = (b: number | null) => (b === null ? "" : b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

/** M05.6: upload documents (brochures, price lists, menus, decks) and add owner notes. */
export function DocumentsSection({ siteId }: { siteId: Id<"sites"> }) {
  const data = useQuery(api.ingestion.docs.public.list, { siteId });
  return (
    <div className="flex flex-col gap-6 text-sm">
      <Uploader siteId={siteId} />
      {data && data.documents.length > 0 && (
        <ul className="flex flex-col divide-y divide-zinc-100 rounded-md border border-zinc-200">
          {data.documents.map((d) => (
            <DocumentRow key={d.id} doc={d} />
          ))}
        </ul>
      )}
      <Notes siteId={siteId} notes={data?.notes ?? []} />
    </div>
  );
}

function Uploader({ siteId }: { siteId: Id<"sites"> }) {
  const uploadUrl = useMutation(api.ingestion.docs.public.generateUploadUrl);
  const register = useMutation(api.ingestion.docs.public.registerUpload);
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);

  async function send(files: FileList) {
    const problems: string[] = [];
    for (const file of Array.from(files)) {
      setBusy(`Uploading ${file.name}…`);
      try {
        const res = await fetch(await uploadUrl({}), { method: "POST", headers: { "Content-Type": file.type || "application/octet-stream" }, body: file });
        if (!res.ok) throw new Error("upload");
        const { storageId } = (await res.json()) as { storageId: Id<"_storage"> };
        const result = await register({ siteId, storageId, fileName: file.name });
        if (!result.ok) problems.push(`${file.name}: ${result.error}`);
      } catch (e) {
        problems.push(`${file.name}: ${e instanceof Error && e.message === "upload" ? "upload failed, try again" : errorMessage(e)}`);
      }
    }
    setBusy(null);
    setErrors(problems);
  }

  return (
    <div className="flex flex-col gap-1">
      <label className="flex w-fit cursor-pointer items-center gap-2 rounded-md border border-dashed border-zinc-400 px-4 py-3 hover:bg-zinc-50">
        <input
          type="file"
          multiple
          accept={ACCEPT}
          className="hidden"
          disabled={busy !== null}
          onChange={(e) => {
            const files = e.target.files;
            if (files && files.length) void send(files);
            e.target.value = "";
          }}
        />
        <span>{busy ?? "Upload documents"}</span>
      </label>
      <span className="text-xs text-zinc-500">PDF, Word, PowerPoint, Excel, CSV or text, up to 50 MB each. Brochures, price lists and menus help most.</span>
      {errors.map((e) => (
        <span key={e} className="text-red-600">
          {e}
        </span>
      ))}
    </div>
  );
}

type DocRow = {
  id: Id<"sources">;
  title: string;
  fileName: string | null;
  status: string;
  error: string | null;
  bytes: number | null;
  pages: number | null;
  parser: string | null;
  stage: string | null;
};

function DocumentRow({ doc }: { doc: DocRow }) {
  const remove = useMutation(api.ingestion.docs.public.remove);
  const failed = doc.status === "fetch_failed";
  return (
    <li className="flex items-start justify-between gap-4 px-3 py-2">
      <div className="min-w-0">
        <div className="truncate font-medium">{doc.title}</div>
        <div className="truncate text-xs text-zinc-500">
          {doc.fileName}
          {doc.bytes !== null && ` · ${size(doc.bytes)}`}
          {doc.pages ? ` · ${doc.pages} page${doc.pages === 1 ? "" : "s"}` : ""}
          {doc.parser === "claude_pdf" && " · transcribed"}
        </div>
        {failed && doc.error && <div className="text-xs text-red-600">{doc.error}</div>}
      </div>
      <div className="flex shrink-0 items-center gap-3">
        <span className={failed ? "text-red-600" : doc.status === "fetching" ? "text-zinc-500" : "text-emerald-700"}>
          {doc.status === "fetching" && doc.stage?.startsWith("transcribing") ? `Reading scanned pages (${doc.stage.split(" ")[1]})…` : (STATUS[doc.status] ?? doc.status)}
        </span>
        <button
          onClick={() => window.confirm(`Remove "${doc.title}"?`) && remove({ sourceId: doc.id })}
          className="text-xs text-zinc-500 underline"
        >
          remove
        </button>
      </div>
    </li>
  );
}

type NoteRow = { id: Id<"sources">; title: string; noteText: string | null; status: string };

function Notes({ siteId, notes }: { siteId: Id<"sites">; notes: NoteRow[] }) {
  const add = useMutation(api.ingestion.docs.public.addOwnerNote);
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-3">
      <div>
        <h3 className="font-medium">Things we should know about you</h3>
        <p className="text-xs text-zinc-500">Facts that aren&apos;t on your website: opening hours, guarantees, awards, what makes you different. These count more than your website when they disagree.</p>
      </div>
      {notes.map((n) => (
        <NoteItem key={n.id} note={n} />
      ))}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setError(null);
          try {
            await add({ siteId, title: title || undefined, text });
            setTitle("");
            setText("");
          } catch (err) {
            setError(errorMessage(err));
          }
        }}
        className="flex flex-col gap-2"
      >
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title (optional)" className="w-72 rounded-md border border-zinc-300 px-2 py-1.5" />
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} placeholder="e.g. Every job has a 2-year guarantee. We never charge call-out fees." className="rounded-md border border-zinc-300 px-2 py-1.5" />
        <button disabled={text.trim().length < 3} className="self-start rounded-md border border-zinc-300 px-3 py-1.5 disabled:opacity-50">
          Add note
        </button>
        {error && <span className="text-red-600">{error}</span>}
      </form>
    </div>
  );
}

function NoteItem({ note }: { note: NoteRow }) {
  const update = useMutation(api.ingestion.docs.public.updateOwnerNote);
  const remove = useMutation(api.ingestion.docs.public.remove);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(note.noteText ?? "");
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="rounded-md border border-zinc-200 p-3">
      <div className="flex items-center justify-between">
        <span className="font-medium">{note.title}</span>
        <div className="flex gap-3 text-xs text-zinc-500">
          {!editing && (
            <button onClick={() => setEditing(true)} className="underline">
              edit
            </button>
          )}
          <button onClick={() => window.confirm(`Remove "${note.title}"?`) && remove({ sourceId: note.id })} className="underline">
            remove
          </button>
        </div>
      </div>
      {editing ? (
        <div className="mt-2 flex flex-col gap-2">
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} className="rounded-md border border-zinc-300 px-2 py-1.5" />
          <div className="flex gap-2">
            <button
              onClick={async () => {
                setError(null);
                try {
                  await update({ sourceId: note.id, text });
                  setEditing(false);
                } catch (e) {
                  setError(errorMessage(e));
                }
              }}
              className="rounded-md bg-zinc-900 px-3 py-1 text-white"
            >
              Save
            </button>
            <button onClick={() => setEditing(false)} className="text-xs underline">
              cancel
            </button>
          </div>
          {error && <span className="text-red-600">{error}</span>}
        </div>
      ) : (
        <p className="mt-1 whitespace-pre-wrap text-zinc-700">{note.noteText}</p>
      )}
    </div>
  );
}
