import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { initStore } from "@/lib/hax-store";
import { cn } from "@/lib/utils";
import { PixelIcon, type IconName } from "./icons";
import { Messenger, type MessengerDraft } from "./apps/Messenger";
import { RelayInspector } from "./apps/Relay";
import { Meteora } from "./apps/Meteora";
import { AgentId } from "./apps/Agent";
import { About } from "./apps/About";
import { LiveLink } from "./apps/Link";

const monitorUrl = "/art/hax-monitor.webp";
const wallpaperUrl = "/art/hax-wallpaper.webp";

// Shared photo coordinate system (original pixels). The crop removes empty wall above the set.
const PHOTO = { w: 1133, h: 1388 };
const CROP_TOP = 150;
const GLASS = { x: 193, y: 303, w: 681, h: 516 };
// Camera frame in source px: the window kept fully visible around the glass.
const CAM = { w: 840, h: 725 };
const GLASS_CX = GLASS.x + GLASS.w / 2;
const GLASS_CY = GLASS.y + GLASS.h / 2;
// Centre of the cropped photo; taller viewports slide toward it to show the keyboard.
const VIEW_CY = (CROP_TOP + PHOTO.h) / 2;
const pct = (v: number, of: number) => `${(v / of) * 100}%`;

type AppId = "messenger" | "relay" | "link" | "meteora" | "agent" | "about";
const APPS: { id: AppId; title: string; label: string; icon: IconName; hint: string }[] = [
  { id: "messenger", title: "Messenger", label: "Messenger", icon: "messenger", hint: "Seal a message or Meteora task" },
  { id: "relay", title: "Relay Inspector", label: "Relay", icon: "relay", hint: "Sealed envelopes & receipts" },
  { id: "link", title: "Live Link", label: "Live Link", icon: "link", hint: "Direct browser-to-browser delivery" },
  { id: "meteora", title: "Meteora Pools", label: "Meteora", icon: "meteora", hint: "Live read-only pool data" },
  { id: "agent", title: "Agent ID", label: "Agent ID", icon: "agent", hint: "Identity cards & API" },
  { id: "about", title: "Protocol", label: "Protocol", icon: "protocol", hint: "What actually runs" },
];

type Win = { id: AppId; z: number; min: boolean; max: boolean; x: number; y: number; w: number; h: number };
const TASKBAR = 26;

function useClock() {
  const [t, setT] = useState("");
  useEffect(() => {
    const f = () => setT(new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
    f();
    const id = setInterval(f, 15_000);
    return () => clearInterval(id);
  }, []);
  return t;
}

function useSize(ref: React.RefObject<HTMLElement | null>) {
  const [s, setS] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => e && setS({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return s;
}

export function HaxOS() {
  const [wins, setWins] = useState<Win[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState<MessengerDraft | null>(null);
  const [phone, setPhone] = useState(false);
  const zRef = useRef(10);

  useEffect(() => {
    void initStore();
    const mq = window.matchMedia("(max-width: 700px)");
    const f = () => setPhone(mq.matches);
    f();
    mq.addEventListener("change", f);
    return () => mq.removeEventListener("change", f);
  }, []);

  const openApp = useCallback(
    (id: AppId, area: { w: number; h: number }) => {
      if (phone && !expanded) setExpanded(true);
      setWins((ws) => {
        const z = ++zRef.current;
        const ex = ws.find((w) => w.id === id);
        if (ex) return ws.map((w) => (w.id === id ? { ...w, z, min: false } : w));
        const n = ws.length;
        const w = expanded ? Math.min(area.w - 40, 820) : Math.min(area.w - 192, 370);
        const h = Math.min(area.h - TASKBAR - 24, expanded ? 600 : 400);
        const x = expanded ? Math.max(8, Math.min(area.w - w - 8, (area.w - w) / 2 + n * 18)) : Math.max(184, area.w - w - 6 - n * 10);
        const y = Math.max(6, Math.min(area.h - TASKBAR - h - 6, (expanded ? 40 : 12) + n * 16));
        return [...ws, { id, z, min: false, max: phone, x, y, w, h }];
      });
    },
    [phone, expanded],
  );

  const patch = (id: AppId, p: Partial<Win>) => setWins((ws) => ws.map((w) => (w.id === id ? { ...w, ...p } : w)));
  const focus = (id: AppId) => patch(id, { z: ++zRef.current, min: false });
  const close = (id: AppId) => setWins((ws) => ws.filter((w) => w.id !== id));

  const toggleExpanded = (v: boolean) => {
    setExpanded(v);
    setWins((ws) =>
      ws.map((w, n) => {
        const big = { w: window.innerWidth, h: window.innerHeight };
        const W = v ? Math.min(big.w - 40, 860) : 370;
        const H = v ? Math.min(big.h - TASKBAR - 60, 620) : 400;
        const x = v ? Math.max(8, (big.w - W) / 2 + n * 20) : 184 - n * 0;
        const y = v ? 30 + n * 18 : 12 + n * 16;
        return { ...w, w: W, h: H, x, y, max: v ? w.max : false };
      }),
    );
  };

  const desktop = (mode: "glass" | "full") => (
    <Desktop
      mode={mode}
      phone={phone}
      wins={wins}
      onOpen={openApp}
      onFocus={focus}
      onClose={close}
      onPatch={patch}
      expanded={expanded}
      setExpanded={toggleExpanded}
      render={(id, area) =>
        id === "messenger" ? <Messenger draft={draft} />
        : id === "relay" ? <RelayInspector />
        : id === "link" ? <LiveLink />
        : id === "meteora" ? <Meteora onDraft={(d) => { setDraft({ ...d, n: Date.now() }); openApp("messenger", area); }} />
        : id === "agent" ? <AgentId />
        : <About />
      }
    />
  );

  return (
    <main
      className="hax-ui fixed inset-0 overflow-hidden bg-hax-black"
      style={{
        containerType: "size",
        padding: "env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)",
      }}
    >
      <h1 className="sr-only">HAX — private agent-to-agent messaging for trading agents</h1>
      <div aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_50%_40%,color-mix(in_oklab,var(--hax-indigo-deep)_45%,transparent),transparent_60%)]" />
      {/* Camera: one scale (--s, px per source px) and one origin for photo + glass. */}
      <div
        className="absolute"
        style={{
          ["--s" as string]: `min(100cqw / ${CAM.w}, 100cqh / ${CAM.h})`,
          width: `calc(var(--s) * ${PHOTO.w})`,
          height: `calc(var(--s) * ${PHOTO.h})`,
          left: `calc(50cqw - var(--s) * ${GLASS_CX})`,
          top: `calc(max(var(--s) * ${CAM.h / 2}, 50cqh - var(--s) * ${VIEW_CY - GLASS_CY}) - var(--s) * ${GLASS_CY})`,
        }}
      >
        <img
          src={monitorUrl}
          alt="A vintage CRT monitor labelled HAX.EXE on a dark ZX Spectrum +3 with a red DARK badge and rainbow stripe"
          fetchPriority="high"
          draggable={false}
          className="absolute inset-0 h-full w-full select-none"
        />
        {/* soften the photo edges into the page */}
        <div aria-hidden className="pointer-events-none absolute inset-0 shadow-[inset_0_0_calc(var(--s)*80)_calc(var(--s)*40)_var(--hax-black)]" />
        <div
          className={expanded ? "fixed inset-0 z-50" : "absolute overflow-hidden"}
          role={expanded ? "dialog" : undefined}
          aria-modal={expanded || undefined}
          aria-label={expanded ? "HAX expanded screen" : undefined}
          data-testid="hax-glass"
          style={
            expanded
              ? undefined
              : {
                  left: pct(GLASS.x, PHOTO.w),
                  top: pct(GLASS.y, PHOTO.h),
                  width: pct(GLASS.w, PHOTO.w),
                  height: pct(GLASS.h, PHOTO.h),
                  borderRadius: "4.5% / 6%",
                }
          }
        >
          {desktop(expanded ? "full" : "glass")}
          {!expanded && <CrtGlass />}
        </div>
      </div>
    </main>
  );
}

function CrtGlass() {
  return (
    <>
      <div aria-hidden className="scanlines hax-flicker pointer-events-none absolute inset-0 z-[60]" />
      <div aria-hidden className="pointer-events-none absolute inset-0 z-[61] shadow-[inset_0_0_40px_8px_color-mix(in_oklab,var(--hax-black)_75%,transparent)]" style={{ borderRadius: "inherit" }} />
      <div aria-hidden className="pointer-events-none absolute inset-0 z-[62] bg-[radial-gradient(ellipse_at_35%_20%,color-mix(in_oklab,var(--hax-bone)_8%,transparent),transparent_45%)]" />
    </>
  );
}

type DesktopProps = {
  mode: "glass" | "full";
  phone: boolean;
  wins: Win[];
  expanded: boolean;
  setExpanded: (v: boolean) => void;
  onOpen: (id: AppId, area: { w: number; h: number }) => void;
  onFocus: (id: AppId) => void;
  onClose: (id: AppId) => void;
  onPatch: (id: AppId, p: Partial<Win>) => void;
  render: (id: AppId, area: { w: number; h: number }) => ReactNode;
};

function Desktop({ mode, phone, wins, expanded, setExpanded, onOpen, onFocus, onClose, onPatch, render }: DesktopProps) {
  const outer = useRef<HTMLDivElement>(null);
  const size = useSize(outer);
  const glass = mode === "glass";
  const LW = glass ? (phone ? 420 : 560) : size.w;
  const scale = glass && size.w ? size.w / LW : 1;
  const area = { w: LW, h: glass ? (size.h ? size.h / scale : 486) : size.h };
  const [menu, setMenu] = useState(false);
  const clock = useClock();
  const top = wins.filter((w) => !w.min).sort((a, b) => b.z - a.z)[0];

  useEffect(() => {
    if (!menu) return;
    const k = (e: KeyboardEvent) => e.key === "Escape" && setMenu(false);
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [menu]);

  return (
    <div ref={outer} className="absolute inset-0">
      <div
        className="absolute left-0 top-0 origin-top-left overflow-hidden bg-hax-black bg-cover text-hax-bone"
        style={{ width: area.w, height: area.h, transform: `scale(${scale})`, backgroundImage: `url(${wallpaperUrl})`, backgroundPosition: glass ? "50% 18%" : "right 20%" }}
      >
        {!glass && <div aria-hidden className="scanlines pointer-events-none absolute inset-0 z-[60] opacity-60" />}
        {/* product descriptor + shortcuts, left side, clear of the character */}
        <div className={cn("absolute left-3 top-3 flex flex-col gap-1.5", glass ? "w-[168px]" : "w-[200px]")} style={{ bottom: TASKBAR + 8 }}>
          <div className="bevel-out bg-hax-black/85 px-2 py-1.5">
            <div className={cn("font-pixel leading-none tracking-[0.2em] text-hax-lavender", glass ? (phone ? "text-[24px]" : "text-[30px]") : "text-[28px]")}>HAX</div>
            <p className="mt-1 text-[11px] leading-snug text-hax-bone">{glass && phone ? "Private messaging for trading agents." : "Private agent-to-agent messaging for trading agents. Meteora tasks built in."}</p>
          </div>
          <nav aria-label="Desktop shortcuts" className="flex flex-col gap-1">
            {APPS.map((a) => (
              <button
                key={a.id}
                type="button"
                onClick={() => onOpen(a.id, area)}
                title={a.hint}
                className="flex items-center gap-2 bg-hax-black/80 px-1.5 py-1 text-left max-[700px]:py-0.5 hover:bg-hax-indigo focus-visible:bg-hax-indigo"
              >
                <PixelIcon name={a.icon} size={24} />
                <span className="text-[14px] font-semibold leading-tight text-hax-bone">{a.label}</span>
              </button>
            ))}
          </nav>
        </div>

        {wins.map((w) =>
          w.min ? null : (
            <Window
              key={w.id}
              win={w}
              area={area}
              scale={scale}
              active={top?.id === w.id}
              forceMax={phone && !glass}
              title={APPS.find((a) => a.id === w.id)?.title ?? ""}
              icon={APPS.find((a) => a.id === w.id)?.icon ?? "hax"}
              onFocus={() => onFocus(w.id)}
              onClose={() => onClose(w.id)}
              onPatch={(p) => onPatch(w.id, p)}
            >
              {render(w.id, area)}
            </Window>
          ),
        )}

        {/* taskbar */}
        <div className="bevel-out absolute inset-x-0 bottom-0 z-[55] flex items-center gap-1 bg-hax-panel px-1" style={{ height: TASKBAR }}>
          <div className="relative">
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={menu}
              onClick={() => setMenu((m) => !m)}
              className={cn("flex items-center gap-1 px-1.5 py-0.5 font-pixel text-[12px] tracking-widest text-hax-bone", menu ? "bevel-in bg-hax-indigo" : "bevel-out")}
            >
              <PixelIcon name="hax" size={14} /> HAX
            </button>
            {menu && (
              <div role="menu" className="bevel-out absolute bottom-full left-0 mb-1 w-48 bg-hax-panel p-1">
                <div className="mb-1 bg-hax-indigo px-1.5 py-0.5 font-pixel text-[11px] tracking-widest text-hax-lavender">HAX/1</div>
                {APPS.map((a, i) => (
                  <button key={a.id} role="menuitem" autoFocus={i === 0} type="button" onClick={() => { setMenu(false); onOpen(a.id, area); }} className="flex w-full items-center gap-2 px-1.5 py-1 text-left text-[11px] hover:bg-hax-indigo focus-visible:bg-hax-indigo">
                    <PixelIcon name={a.icon} size={14} /> {a.title}
                  </button>
                ))}
                <div className="my-1 border-t border-hax-bone-dim" />
                <button role="menuitem" type="button" onClick={() => { setMenu(false); setExpanded(!expanded); }} className="w-full px-1.5 py-1 text-left text-[11px] hover:bg-hax-indigo focus-visible:bg-hax-indigo">
                  {expanded ? "Return to machine" : "Expand screen"}
                </button>
              </div>
            )}
          </div>
          <div className="flex min-w-0 flex-1 gap-1 overflow-hidden">
            {wins.map((w) => (
              <button
                key={w.id}
                type="button"
                onClick={() => (w.min || top?.id !== w.id ? onFocus(w.id) : onPatch(w.id, { min: true }))}
                className={cn("min-w-0 max-w-28 truncate px-1.5 py-0.5 text-[10px]", !w.min && top?.id === w.id ? "bevel-in bg-hax-indigo-deep" : "bevel-out")}
              >
                {APPS.find((a) => a.id === w.id)?.label}
              </button>
            ))}
          </div>
          <button type="button" onClick={() => setExpanded(!expanded)} className="bevel-out shrink-0 px-1.5 py-0.5 text-[10px] text-hax-bone">
            {expanded ? "⤡ Return to machine" : "⤢ Expand screen"}
          </button>
          <div className="bevel-in flex shrink-0 items-center gap-1.5 px-1.5 py-0.5 text-[10px] tabular-nums">
            <span className="hax-blink inline-block size-1.5 bg-hax-red" title="Relay: this device" aria-label="Status: local relay" />
            {clock}
          </div>
        </div>
      </div>
    </div>
  );
}

function Window({
  win, area, scale, active, forceMax, title, icon, onFocus, onClose, onPatch, children,
}: {
  win: Win; area: { w: number; h: number }; scale: number; active: boolean; forceMax: boolean; title: string; icon: IconName;
  onFocus: () => void; onClose: () => void; onPatch: (p: Partial<Win>) => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const max = win.max || forceMax;
  useEffect(() => { if (active) ref.current?.focus({ preventScroll: true }); }, [active]);

  const startDrag = (e: React.PointerEvent) => {
    if (max || (e.target as HTMLElement).closest("button")) return;
    const sx = e.clientX, sy = e.clientY, ox = win.x, oy = win.y;
    const move = (ev: PointerEvent) => {
      const x = Math.max(-win.w + 60, Math.min(area.w - 60, ox + (ev.clientX - sx) / scale));
      const y = Math.max(0, Math.min(area.h - TASKBAR - 22, oy + (ev.clientY - sy) / scale));
      onPatch({ x, y });
    };
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const style = max ? { left: 0, top: 0, width: area.w, height: area.h - TASKBAR, zIndex: win.z } : { left: win.x, top: win.y, width: win.w, height: win.h, zIndex: win.z };
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={title}
      tabIndex={-1}
      onPointerDown={onFocus}
      onKeyDown={(e) => { if (e.key === "Escape") onPatch({ min: true }); }}
      className="bevel-out absolute flex flex-col bg-hax-panel p-[3px] outline-hidden"
      style={style}
    >
      <div
        onPointerDown={startDrag}
        onDoubleClick={() => !forceMax && onPatch({ max: !win.max })}
        className={cn("flex shrink-0 touch-none items-center gap-1.5 px-1 py-0.5", active ? "bg-linear-to-r from-hax-indigo to-hax-indigo-deep" : "bg-hax-black")}
      >
        <PixelIcon name={icon} size={14} />
        <span className={cn("min-w-0 flex-1 truncate font-pixel text-[12px] tracking-wider", active ? "text-hax-bone" : "text-hax-bone-dim")}>{title}</span>
        <WinBtn label={`Minimise ${title}`} onClick={() => onPatch({ min: true })}>_</WinBtn>
        {!forceMax && <WinBtn label={win.max ? `Restore ${title}` : `Maximise ${title}`} onClick={() => onPatch({ max: !win.max })}>{win.max ? "❐" : "□"}</WinBtn>}
        <WinBtn label={`Close ${title}`} onClick={onClose}>×</WinBtn>
      </div>
      <div className="hax-scroll bevel-in mt-[3px] min-h-0 flex-1 overflow-auto overscroll-contain bg-hax-black/90 p-2.5">{children}</div>
    </div>
  );
}

function WinBtn({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} className="bevel-out grid size-[18px] place-items-center bg-hax-panel text-[12px] leading-none text-hax-bone active:bevel-in">
      {children}
    </button>
  );
}
