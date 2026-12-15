import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Check, ImagePlus, Notebook } from "lucide-react";
import { native, resolveAsset, resolveAssetUrl } from "./lib/bridge";

function CustomCover({ path }: { path: string }) {
  const [url, setUrl] = useState(() => {
    const src = native && resolveAssetUrl(path);
    return typeof src === "string" ? src : "";
  });
  useEffect(() => {
    if (native) return;
    let active = true;
    void resolveAsset(path).catch(() => "").then(src => { if (active) setUrl(src); });
    return () => { active = false; };
  }, [path]);
  return url ? <img src={url} alt="" onError={() => setUrl("")} /> : <Notebook />;
}

export function NotebookCover({ cover, className = "" }: { cover?: string; className?: string }) {
  const preset = /^preset:([0-5])$/.exec(cover || "");
  const local = cover?.startsWith("../../assets/") ? cover : null;
  const index = preset ? Number(preset[1]) : 0;
  const style: CSSProperties | undefined = preset ? {
    backgroundImage: 'url("/covers/typepro-covers.jpg")',
    backgroundSize: "300% 200%",
    backgroundPosition: `${(index % 3) * 50}% ${Math.floor(index / 3) * 100}%`,
  } : undefined;
  return <span className={`tp-notebook-cover ${className}`} style={style} aria-hidden="true">
    {local ? <CustomCover key={local} path={local} /> : !preset && <Notebook />}
  </span>;
}

export interface CoverPickerProps {
  value: string;
  uploading: boolean;
  onChange: (value: string) => void;
  onUpload: () => Promise<string | null>;
}

export default function CoverPicker({ value, uploading, onChange, onUpload }: CoverPickerProps) {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [error, setError] = useState("");
  async function upload() {
    setError("");
    try {
      const path = await onUpload();
      if (mounted.current && path) onChange(path);
    } catch (error) {
      if (mounted.current) setError(error instanceof Error ? error.message : String(error));
    }
  }
  return <section className="tp-cover-picker" aria-label="笔记图片">
    <div className="tp-cover-heading"><span>笔记图片</span><button className="tp-button tp-outline tp-small" type="button" disabled={uploading} onClick={upload}><ImagePlus />{uploading ? "上传中…" : "上传图片"}</button></div>
    <div className="tp-cover-grid">{Array.from({ length: 6 }, (_, index) => <button key={index} className={`tp-cover-option ${value === `preset:${index}` ? "tp-selected" : ""}`} type="button" disabled={uploading} aria-label={`内置图片 ${index + 1}`} aria-pressed={value === `preset:${index}`} onClick={() => { setError(""); onChange(`preset:${index}`); }}>
      <NotebookCover cover={`preset:${index}`} />{value === `preset:${index}` && <span className="tp-cover-check"><Check /></span>}
    </button>)}</div>
    {value.startsWith("../../assets/") && <div className="tp-custom-cover"><NotebookCover cover={value} /><span>自定义图片</span><Check aria-label="已选择" /></div>}
    {error && <p className="tp-field-error" role="alert">{error}</p>}
  </section>;
}
