"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { locate, type Fix } from "@/lib/client";
import { startVisit } from "@/app/actions";
import { VISIT_MAX_ACCURACY_M } from "@/lib/attendance";
import { Icon } from "@/components/Icon";

type CentreInfo = { id: number; name: string; code: string; location: string; district: string };
type Step = "locating" | "camera" | "preview" | "sending";

const CAMERA_HELP = "Click the icon at the left of the address bar, allow Camera for this site, then try again.";
function cameraError(e: unknown) {
  const n = (e as Error)?.name;
  return n === "NotAllowedError" || n === "SecurityError" ? `Camera permission was denied. ${CAMERA_HELP}`
    : n === "NotFoundError" || n === "OverconstrainedError" ? "No camera was found on this device. A visit can only be started from a device with a camera."
    : n === "NotReadableError" ? "The camera is in use by another app. Close it and try again."
    : "The camera could not be opened. Check that this site may use the camera, then try again.";
}

/** Start Visit: a fresh device location, then a selfie taken in this page's own camera view. There is no file picker, so a saved photo cannot be used.
 *  The visit (and the day's attendance) is recorded by the server only when both arrive. */
export function StartVisit({ centre }: { centre: CentreInfo }) {
  const router = useRouter();
  const [step, setStep] = useState<Step>("locating"), [err, setErr] = useState(""), [shot, setShot] = useState(""), [acc, setAcc] = useState<number | null>(null);
  const [live, setLive] = useState(0), [ready, setReady] = useState(false); // live: a camera stream was opened; ready: its picture is showing
  const video = useRef<HTMLVideoElement>(null), stream = useRef<MediaStream | null>(null);
  const fix = useRef<{ fix: Fix; at: number } | null>(null), photo = useRef<Blob | null>(null);

  const stopCamera = () => { stream.current?.getTracks().forEach(t => t.stop()); stream.current = null; };

  const openCamera = useCallback(async () => {
    setErr(""); setShot(""); photo.current = null; setReady(false); setStep("camera");
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("unsupported");
      stopCamera();
      const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 1280 } }, audio: false });
      stream.current = s; setLive(n => n + 1);
    } catch (e) { setErr(cameraError(e)); }
  }, []);

  const begin = useCallback(async () => {
    setErr(""); setStep("locating"); fix.current = null;
    try {
      const f = await locate();
      if (f.accuracy == null || f.accuracy > VISIT_MAX_ACCURACY_M)
        return setErr(`Your location is only accurate to ${f.accuracy == null ? "an unknown distance" : `${Math.round(f.accuracy)} m`}; ${VISIT_MAX_ACCURACY_M} m or better is needed. Switch on GPS, move near a window or outdoors, then try again.`);
      fix.current = { fix: f, at: Date.now() }; setAcc(Math.round(f.accuracy));
      await openCamera();
    } catch (e) { setErr((e as Error).message); }
  }, [openCamera]);

  // The stream is attached once the camera view is on the page, whichever of the two comes first.
  useEffect(() => {
    const v = video.current;
    if (step === "camera" && v && stream.current && v.srcObject !== stream.current) { v.srcObject = stream.current; v.play().catch(() => {}); }
  }, [live, step, err]);

  // Arriving here is the Start Visit click, so verification begins at once.
  useEffect(() => { const t = setTimeout(begin, 0); return () => { clearTimeout(t); stopCamera(); }; }, [begin]);

  function capture() {
    const v = video.current;
    if (!v?.videoWidth) return setErr("The camera is not ready yet. Wait for the picture to appear, then capture.");
    const scale = Math.min(1, 720 / v.videoWidth), c = document.createElement("canvas");
    c.width = Math.round(v.videoWidth * scale); c.height = Math.round(v.videoHeight * scale);
    c.getContext("2d")!.drawImage(v, 0, 0, c.width, c.height);
    c.toBlob(b => {
      if (!b) return setErr("The photo could not be taken. Try again.");
      photo.current = b; setShot(URL.createObjectURL(b)); stopCamera(); setErr(""); setStep("preview");
    }, "image/jpeg", 0.85);
  }

  async function send() {
    if (!fix.current || !photo.current) return begin();
    setStep("sending"); setErr("");
    const { fix: f, at } = fix.current, fd = new FormData();
    fd.set("centre_id", String(centre.id)); fd.set("lat", String(f.lat)); fd.set("lng", String(f.lng)); fd.set("accuracy", String(f.accuracy));
    fd.set("age", String(f.age + (Date.now() - at)));
    fd.set("selfie", new File([photo.current], "selfie.jpg", { type: "image/jpeg" }));
    const r = await startVisit(fd).catch(() => ({ error: "The visit could not be started. Check your connection and try again." }));
    if (r.error) { setErr(r.error); return setStep(/location/i.test(r.error) ? "locating" : "preview"); }
    router.refresh(); // the page now shows the visit report form
  }

  return (
    <div className="ac-wrap" style={{ maxWidth: 560 }}>
      <div className="ph" style={{ marginBottom: 8 }}>
        <div className="grow">
          <Link href="/visits" className="back"><Icon name="left" />My centres</Link>
          <div className="code">{centre.code}</div>
          <h1 style={{ marginTop: 4 }}>Start visit</h1>
          <div className="sub">{centre.name} · {centre.location}, {centre.district}</div>
        </div>
      </div>
      <div className="card"><div className="bd">
        <p className="small muted" style={{ marginTop: 0 }}>Your current location and a live selfie are recorded when a visit starts. The first visit of the day is your attendance.</p>
        <ol className="small" style={{ paddingLeft: 18, margin: "0 0 14px", lineHeight: 1.9 }} aria-live="polite">
          <li>{acc != null && step !== "locating" ? <><span className="chip ok">Location captured</span> <span className="faint">accurate to {acc} m</span></> : step === "locating" && !err ? "Finding your location…" : "Location"}</li>
          <li>{step === "preview" || step === "sending" ? <span className="chip ok">Selfie taken</span> : "Live selfie"}</li>
        </ol>

        {step === "camera" && !err && <>
          {/* The picture is mirrored like a front camera preview; the saved photo is not. */}
          <video ref={video} playsInline muted autoPlay onPlaying={() => setReady(true)} style={{ width: "100%", borderRadius: 8, background: "#000", aspectRatio: "4 / 3", objectFit: "cover", transform: "scaleX(-1)" }} />
          <p className="small muted">Hold the device so your face is clearly visible, then capture.</p>
        </>}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {shot && (step === "preview" || step === "sending") && <img src={shot} alt="Your selfie for this visit" style={{ width: "100%", borderRadius: 8 }} />}

        {err && <div className="banner warn" role="alert" style={{ marginTop: 12 }}><Icon name="alert" /><div><b>The visit has not started.</b> {err}</div></div>}

        <div className="row" style={{ marginTop: 14, gap: 8 }}>
          <Link className="btn quiet" href="/visits">Cancel</Link><span className="spacer" />
          {step === "locating" && err && <button className="btn primary" onClick={begin}>Retry location</button>}
          {step === "camera" && (err ? <button className="btn primary" onClick={openCamera}>Retry camera</button> : <button className={`btn primary${ready ? "" : " loading"}`} disabled={!ready} onClick={capture}>Capture selfie</button>)}
          {(step === "preview" || step === "sending") && <>
            <button className="btn" disabled={step === "sending"} onClick={openCamera}>Retake</button>
            <button className={`btn primary${step === "sending" ? " loading" : ""}`} disabled={step === "sending"} onClick={send}>Start visit</button>
          </>}
        </div>
      </div></div>
    </div>
  );
}
