import { useEffect, useId, useState } from "react";
import { version } from "../package.json";
import UpdateSection from "./updates/UpdateSection";
import type { AppUpdatesController } from "./updates/types";

interface ReleaseData {
  releases: { version: string; changes: string[] }[];
  upgradeNotes: { title: string; text: string }[];
}

let cachedReleases: ReleaseData | null = null;

export default function About({ onClose, updates }: { onClose: () => void; updates: AppUpdatesController }) {
  const [tab, setTab] = useState<"releases" | "upgrade">("releases");
  const [data, setData] = useState<ReleaseData | null>(cachedReleases);
  const id = useId();

  useEffect(() => {
    if (cachedReleases) return;
    let alive = true;
    void fetch("/releases.json")
      .then((r) => r.json() as Promise<ReleaseData>)
      .then((json) => { cachedReleases = json; if (alive) setData(json); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  return (
    <section className="tp-about" aria-label="关于 TypePro">
      <div className="tp-about-brand">
        <img src="/typepro-logo.png" alt="" />
        <div><strong>TypePro</strong><span>版本 {version}</span></div>
      </div>
      <UpdateSection updates={updates} />
      <div
        className="tp-about-tabs"
        role="tablist"
        aria-label="版本信息"
        onKeyDown={(e) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
          e.preventDefault();
          const next = e.key === "Home" ? "releases" : e.key === "End" ? "upgrade" : tab === "releases" ? "upgrade" : "releases";
          setTab(next);
          e.currentTarget.querySelector<HTMLButtonElement>(`[data-tab="${next}"]`)?.focus();
        }}
      >
        {([["releases", "更新记录"], ["upgrade", "升级说明"]] as const).map(([key, label]) => (
          <button
            type="button"
            key={key}
            id={`${id}-${key}`}
            data-tab={key}
            role="tab"
            aria-selected={tab === key}
            aria-controls={`${id}-panel`}
            tabIndex={tab === key ? 0 : -1}
            className={tab === key ? "tp-active" : ""}
            onClick={() => setTab(key)}
          >{label}</button>
        ))}
      </div>
      <div id={`${id}-panel`} className="tp-about-panel" role="tabpanel" aria-labelledby={`${id}-${tab}`} tabIndex={0}>
        {!data ? (
          <p className="muted">正在载入版本信息…</p>
        ) : tab === "releases" ? (
          data.releases.map((r) => (
            <article className="tp-release" key={r.version}>
              <h3>{r.version}{r.version === version && <span>当前版本</span>}</h3>
              <ul>{r.changes.map((c) => <li key={c}>{c}</li>)}</ul>
            </article>
          ))
        ) : (
          data.upgradeNotes.map((n) => (
            <article className="tp-upgrade-note" key={n.title}><h3>{n.title}</h3><p>{n.text}</p></article>
          ))
        )}
      </div>
      <footer className="tp-about-footer">
        <button className="tp-button tp-primary" type="button" onClick={onClose}>完成</button>
      </footer>
    </section>
  );
}
