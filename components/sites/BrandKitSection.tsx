"use client";

import { useMutation, useQuery } from "convex/react";
import { useState } from "react";
import { errorMessage } from "@/components/errors";
import { IMAGE_TYPES, LIST_LIMITS, type ListField } from "@/convex/brandKits/rules";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";

const STYLES = [
  ["photo", "Photos"],
  ["flat_illustration", "Flat illustration"],
  ["3d", "3D"],
  ["isometric", "Isometric"],
  ["mixed", "Mixed"],
] as const;

const LISTS: Array<{ field: ListField; label: string; hint: string }> = [
  { field: "bannedWords", label: "Words to avoid", hint: "One per line" },
  { field: "bannedClaims", label: "Claims we must never make", hint: 'One per line, e.g. "cures anxiety"' },
  { field: "requiredDisclaimers", label: "Disclaimers to include", hint: "One per line" },
];

const lines = (s: string) => s.split("\n");

/** M03.3 brand kit editor: colours, image style, lists, logo and photo library. */
export function BrandKitSection({ siteId }: { siteId: Id<"sites"> }) {
  const kit = useQuery(api.brandKits.public.get, { siteId });
  if (!kit) return <p className="text-sm text-zinc-600">Loading…</p>;
  // Remount the form when the stored kit changes elsewhere (key = content).
  return (
    <div className="flex flex-col gap-6">
      <Uploads siteId={siteId} logo={kit.logo} media={kit.media} maxMedia={kit.maxMedia} />
      <KitForm key={JSON.stringify([kit.colors, kit.imageStyle, kit.bannedWords, kit.bannedClaims, kit.requiredDisclaimers])} siteId={siteId} kit={kit} />
    </div>
  );
}

type Kit = { colors: string[]; imageStyle: (typeof STYLES)[number][0]; bannedWords: string[]; bannedClaims: string[]; requiredDisclaimers: string[] };

function KitForm({ siteId, kit }: { siteId: Id<"sites">; kit: Kit }) {
  const update = useMutation(api.brandKits.public.update);
  const [colors, setColors] = useState(kit.colors.join(", "));
  const [imageStyle, setStyle] = useState(kit.imageStyle);
  const [lists, setLists] = useState<Record<ListField, string>>({
    bannedWords: kit.bannedWords.join("\n"),
    bannedClaims: kit.bannedClaims.join("\n"),
    requiredDisclaimers: kit.requiredDisclaimers.join("\n"),
  });
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  async function save() {
    try {
      await update({
        siteId,
        colors: colors.split(/[,\s]+/).filter(Boolean),
        imageStyle,
        bannedWords: lines(lists.bannedWords),
        bannedClaims: lines(lists.bannedClaims),
        requiredDisclaimers: lines(lists.requiredDisclaimers),
      });
      setStatus({ ok: true, text: "Saved" });
    } catch (e) {
      setStatus({ ok: false, text: errorMessage(e) });
    }
  }

  return (
    <div className="flex flex-col gap-4 text-sm">
      <label className="flex flex-col gap-1">
        <span className="font-medium">Brand colours</span>
        <div className="flex items-center gap-2">
          <input value={colors} onChange={(e) => setColors(e.target.value)} placeholder="#0f766e, #f59e0b" className="w-72 rounded-md border border-zinc-300 px-2 py-1.5 font-mono" />
          {kit.colors.map((c) => (
            <span key={c} className="h-6 w-6 rounded border border-zinc-300" style={{ background: c }} title={c} />
          ))}
        </div>
      </label>
      <label className="flex flex-col gap-1">
        <span className="font-medium">Image style</span>
        <select value={imageStyle} onChange={(e) => setStyle(e.target.value as Kit["imageStyle"])} className="w-56 rounded-md border border-zinc-300 px-2 py-1.5">
          {STYLES.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {LISTS.map(({ field, label, hint }) => (
        <label key={field} className="flex flex-col gap-1">
          <span className="font-medium">{label}</span>
          <textarea
            value={lists[field]}
            onChange={(e) => setLists({ ...lists, [field]: e.target.value })}
            rows={3}
            className="rounded-md border border-zinc-300 px-2 py-1.5"
          />
          <span className="text-xs text-zinc-500">
            {hint}. Up to {LIST_LIMITS[field].items}.
          </span>
        </label>
      ))}
      <div className="flex items-center gap-3">
        <button onClick={save} className="self-start rounded-md bg-zinc-900 px-4 py-2 text-white">
          Save brand kit
        </button>
        {status && <span className={status.ok ? "text-emerald-700" : "text-red-600"}>{status.text}</span>}
      </div>
    </div>
  );
}

type Stored = { storageId: Id<"_storage">; url: string | null };

function Uploads({ siteId, logo, media, maxMedia }: { siteId: Id<"sites">; logo: Stored | null; media: Stored[]; maxMedia: number }) {
  const uploadUrl = useMutation(api.brandKits.public.generateUploadUrl);
  const setLogo = useMutation(api.brandKits.public.setLogo);
  const addMedia = useMutation(api.brandKits.public.addMedia);
  const removeMedia = useMutation(api.brandKits.public.removeMedia);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function upload(file: File, attach: (storageId: Id<"_storage">) => Promise<{ ok: boolean; error?: string }>) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(await uploadUrl({}), { method: "POST", headers: { "Content-Type": file.type }, body: file });
      if (!res.ok) throw new Error("upload failed");
      const { storageId } = (await res.json()) as { storageId: Id<"_storage"> };
      const result = await attach(storageId);
      if (!result.ok) setError(result.error ?? "Upload rejected");
    } catch (e) {
      setError(e instanceof Error && e.message === "upload failed" ? "Upload failed. Try again." : errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const accept = IMAGE_TYPES.join(",");
  return (
    <div className="flex flex-col gap-4 text-sm">
      <div className="flex flex-col gap-1">
        <span className="font-medium">Logo</span>
        <div className="flex items-center gap-3">
          {logo?.url && (
            // eslint-disable-next-line @next/next/no-img-element -- Convex storage URL, not a static asset
            <img src={logo.url} alt="Logo" className="h-12 max-w-40 object-contain" />
          )}
          <input
            type="file"
            accept={accept}
            disabled={busy}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void upload(f, (storageId) => setLogo({ siteId, storageId }));
            }}
          />
          {logo && (
            <button onClick={() => setLogo({ siteId, storageId: null })} className="text-xs text-zinc-500 underline">
              remove
            </button>
          )}
        </div>
        <span className="text-xs text-zinc-500">PNG, JPEG, WebP or GIF, under 2 MB.</span>
      </div>
      <div className="flex flex-col gap-1">
        <span className="font-medium">
          Your photos ({media.length}/{maxMedia})
        </span>
        <p className="text-xs text-zinc-500">We prefer your own photos over stock images. Under 10 MB each.</p>
        <div className="flex flex-wrap gap-2">
          {media.map((m) => (
            <div key={m.storageId} className="relative">
              {m.url && (
                // eslint-disable-next-line @next/next/no-img-element -- Convex storage URL
                <img src={m.url} alt="" className="h-20 w-20 rounded object-cover" />
              )}
              <button
                onClick={() => removeMedia({ siteId, storageId: m.storageId })}
                className="absolute right-1 top-1 rounded bg-white/90 px-1 text-xs"
                aria-label="Remove photo"
              >
                ×
              </button>
            </div>
          ))}
        </div>
        {media.length < maxMedia && (
          <input
            type="file"
            accept={accept}
            disabled={busy}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void upload(f, (storageId) => addMedia({ siteId, storageId }));
            }}
          />
        )}
      </div>
      {busy && <span className="text-zinc-600">Uploading…</span>}
      {error && <span className="text-red-600">{error}</span>}
    </div>
  );
}
