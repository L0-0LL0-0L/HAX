import { useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export function Btn({ className, ...p }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...p}
      className={cn(
        "bevel-out bg-hax-panel px-2.5 py-1 text-[12px] text-hax-bone active:bevel-in disabled:opacity-50 hover:bg-hax-indigo-deep",
        className,
      )}
    />
  );
}

export function Field({ label, error, hint, children }: { label: string; error?: string | undefined; hint?: string; children: ReactNode }) {
  return (
    <label className="block text-[11px] text-hax-lavender">
      <span className="mb-0.5 block uppercase tracking-wider">{label}</span>
      {children}
      {error ? <span className="mt-0.5 block text-hax-red" role="alert">{error}</span> : hint ? <span className="mt-0.5 block text-hax-bone-dim">{hint}</span> : null}
    </label>
  );
}

export const inputCls =
  "bevel-in w-full bg-hax-black px-2 py-1 text-[12px] text-hax-bone placeholder:text-hax-bone-dim outline-hidden";

export function Section({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  return (
    <section className={cn("bevel-in bg-hax-black/60 p-2", className)}>
      <h3 className="mb-1.5 font-pixel text-[12px] uppercase tracking-widest text-hax-lavender">{title}</h3>
      {children}
    </section>
  );
}

export function CopyBtn({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState<"" | "ok" | "fail">("");
  return (
    <Btn
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone("ok");
        } catch {
          setDone("fail");
        }
        setTimeout(() => setDone(""), 1500);
      }}
    >
      {done === "ok" ? "Copied" : done === "fail" ? "Select & copy" : label}
    </Btn>
  );
}

export function Code({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <pre className={cn("hax-scroll bevel-in max-h-48 overflow-auto whitespace-pre-wrap break-all bg-hax-black p-2 text-[11px] leading-snug text-hax-bone", className)}>
      {children}
    </pre>
  );
}

export const fmtTime = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
