"use client";
import { useActionState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { login } from "../actions";

export function LoginForm() {
  const [state, action, pending] = useActionState(login, null);
  return (
    <motion.form action={action} className="box" initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.6, ease: [0.16, 1, 0.3, 1] }}>
      <h2>Sign in</h2>
      <p className="muted" style={{ margin: "0 0 24px" }}>Use the account issued by your IAQA Coordinator.</p>
      <label className="f"><span>Username</span><input name="username" autoComplete="username" required autoCapitalize="none" spellCheck={false} /></label>
      <label className="f"><span>Password</span><input name="password" type="password" autoComplete="current-password" required /></label>
      <AnimatePresence>{state?.error && <motion.div className="err" role="alert" initial={{ opacity: 0, x: -6 }} animate={{ opacity: 1, x: [6, -4, 2, 0] }} exit={{ opacity: 0 }}>{state.error}</motion.div>}</AnimatePresence>
      <button className={`btn primary lg${pending ? " loading" : ""}`} disabled={pending}>Sign in</button>
    </motion.form>
  );
}
