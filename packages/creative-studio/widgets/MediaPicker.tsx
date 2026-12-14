// The wizard's footage picker: choose photos and videos before the studio
// exists. They are uploaded after the chat is adopted (start.ts); nothing is
// sent from here. Previews are local object URLs, revoked on change.
import { useEffect, useMemo, useRef, useState } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import { CloseGlyph, UploadGlyph } from "./glyphs.tsx";
import { PhotoGlyph, VideoGlyph } from "./MediaGlyphs.tsx";
import { checkMediaFile, formatBytes, MEDIA_ACCEPT } from "./mediaUploads.ts";
import { fill } from "./strings.ts";
import type { MediaStrings } from "./mediaStrings.ts";
import { MAX_MEDIA } from "../src/media.ts";

interface Props {
  host: WebPackageHost;
  m: MediaStrings;
  files: readonly File[];
  onChange(files: File[]): void;
  /** Heading element id, for aria-labelledby. */
  labelId?: string;
  invalid?: boolean;
  hint: string;
}

const fileKey = (file: File) => `${file.name}:${file.size}:${file.lastModified}`;

export default function MediaPicker({ host, m, files, onChange, labelId, invalid, hint }: Props) {
  const { IconButton } = host.ui.components;
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [refused, setRefused] = useState<string[]>([]);

  const previews = useMemo(() => files.map((file) => {
    if (!/\.(jpe?g|png|webp|gif|bmp)$/i.test(file.name) || typeof URL.createObjectURL !== "function") return null;
    try { return URL.createObjectURL(file); } catch { return null; }
  }), [files]);
  useEffect(() => () => { for (const url of previews) if (url) URL.revokeObjectURL(url); }, [previews]);

  const add = (picked: Iterable<File>) => {
    const next = [...files];
    const problems: string[] = [];
    for (const file of picked) {
      if (next.some((existing) => fileKey(existing) === fileKey(file))) continue;
      const check = checkMediaFile(file, next.length);
      if (check.ok) next.push(file);
      else problems.push(fill(check.reason === "heic" ? m.rejectHeic : check.reason === "too-large" ? m.rejectTooLarge : check.reason === "limit" ? m.rejectLimit : m.rejectUnsupported, { name: file.name }));
    }
    setRefused(problems);
    if (next.length !== files.length) onChange(next.slice(0, MAX_MEDIA));
  };

  return (
    <div className="cs-footage" aria-labelledby={labelId}>
      <div
        className="cs-songcard cs-footage-drop"
        data-filled={files.length > 0 || undefined}
        data-dragging={dragging || undefined}
        data-invalid={invalid || undefined}
        onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => { event.preventDefault(); setDragging(false); add(event.dataTransfer.files); }}
      >
        <button type="button" className="cs-songcard-pick" onClick={() => input.current?.click()}>
          <span className="cs-songcard-art" aria-hidden="true"><UploadGlyph /></span>
          <span className="cs-songcard-text">
            <strong>{m.footageDrop}</strong>
            <span>{files.length ? fill(m.footageFiles, { count: files.length }) : m.footageDropHint}</span>
          </span>
        </button>
        <input ref={input} hidden multiple type="file" accept={MEDIA_ACCEPT} data-testid="footage-input" onChange={(event) => { add([...(event.target.files ?? [])]); event.target.value = ""; }} />
      </div>
      {files.length > 0 && (
        <ul className="cs-footage-list">
          {files.map((file, index) => {
            const video = /\.(mp4|mov|m4v|webm|mkv|avi|mts|m2ts|3gp)$/i.test(file.name);
            const Glyph = video ? VideoGlyph : PhotoGlyph;
            return (
              <li key={fileKey(file)}>
                <span className="cs-footage-thumb" aria-hidden="true">{previews[index] ? <img src={previews[index]!} alt="" /> : <Glyph />}</span>
                <span className="cs-footage-name"><strong dir="auto">{file.name}</strong><span>{formatBytes(file.size)}</span></span>
                <IconButton icon={CloseGlyph} label={fill(m.footageRemove, { name: file.name })} size="sm" variant="ghost" onClick={() => onChange(files.filter((_, at) => at !== index))} />
              </li>
            );
          })}
        </ul>
      )}
      {refused.length > 0 && <ul className="cs-media-notices" role="alert">{refused.map((text) => <li key={text}><span dir="auto">{text}</span></li>)}</ul>}
      <p className={invalid ? "cs-field-error" : "cs-field-hint"}>{hint}</p>
    </div>
  );
}
