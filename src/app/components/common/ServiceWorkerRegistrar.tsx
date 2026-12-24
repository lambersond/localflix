"use client";

import { useEffect } from "react";

/** Registers `public/sw.js`. No-ops on plain HTTP, where browsers don't offer it. */
export default function ServiceWorkerRegistrar() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker
      .register("/sw.js", { scope: "/", updateViaCache: "none" })
      .catch((err) => console.warn("[pwa] service worker registration failed:", err));
  }, []);

  return null;
}
