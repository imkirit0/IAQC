"use client";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { Icon } from "./Icon";

type Toast = { id: number; msg: string; bad?: boolean };
const ToastCtx = createContext<(msg: string, bad?: boolean) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

// A table (.tw) too wide for its box becomes stacked cards (.stack in globals.css), on any screen; it goes back once the box is wide enough again.
// ponytail: the width it needs is remembered from when it last overflowed, so a table whose rows got narrower stays stacked until the box next resizes.
function useTableFit() {
  useEffect(() => {
    const need = new WeakMap<Element, number>();
    const fit = (w: Element) => {
      if (w.classList.contains("stack")) { if (w.clientWidth < (need.get(w) ?? 0)) return; w.classList.remove("stack"); }
      if (w.scrollWidth > w.clientWidth + 1) { need.set(w, w.scrollWidth); w.classList.add("stack"); }
    };
    const ro = new ResizeObserver(es => es.forEach(e => fit(e.target)));
    const scan = () => document.querySelectorAll(".tw").forEach(w => ro.observe(w));
    const mo = new MutationObserver(scan);
    scan(); mo.observe(document.body, { childList: true, subtree: true });
    return () => { ro.disconnect(); mo.disconnect(); };
  }, []);
}

export function Providers({ children }: { children: ReactNode }) {
  useTableFit();
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((msg: string, bad?: boolean) => {
    const id = Date.now() + Math.random();
    setToasts(t => [...t, { id, msg, bad }]);
    setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), bad ? 6000 : 3200);
  }, []);
  return (
    <MotionConfig reducedMotion="user">
      <ToastCtx.Provider value={push}>
        {children}
        <div className="toasts" aria-live="polite">
          <AnimatePresence>
            {toasts.map(t => (
              <motion.div key={t.id} layout className={`toast${t.bad ? " bad" : ""}`} role={t.bad ? "alert" : "status"}
                initial={{ opacity: 0, y: 16, scale: 0.96 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, x: 40, transition: { duration: 0.2 } }}
                transition={{ type: "spring", stiffness: 420, damping: 32 }}>
                <Icon name={t.bad ? "alert" : "tick"} /><span>{t.msg}</span>
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      </ToastCtx.Provider>
    </MotionConfig>
  );
}
