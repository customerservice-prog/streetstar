"use client";

import { useEffect } from "react";
import { usePathname, useSearchParams } from "next/navigation";

const PORTAL_ORIGINS = new Set(["https://bajomundotv.com", "https://www.bajomundotv.com"]);

/** Keep shareable official URLs in sync without adding duplicate history entries. */
export function ViralPortalSync() {
  const pathname = usePathname();
  const query = useSearchParams().toString();

  useEffect(() => {
    if (window.parent === window) return;
    let portalOrigin: string;
    try {
      portalOrigin = new URL(document.referrer).origin;
    } catch {
      return;
    }
    if (!PORTAL_ORIGINS.has(portalOrigin)) return;

    const notifyPortal = () => {
      // Administrative and account URLs never cross the iframe boundary.
      const path = window.location.pathname;
      if (path !== "/" && !/^\/watch\/[a-z0-9-]{1,100}\/?$/.test(path)) return;
      const publicQuery = new URLSearchParams();
      if (path === "/") {
        const current = new URLSearchParams(window.location.search);
        for (const key of ["page", "category", "q", "sort"]) {
          const value = current.get(key);
          if (value) publicQuery.set(key, value.slice(0, key === "q" ? 100 : 32));
        }
      }
      window.parent.postMessage({
        type: "bajo-viral:location",
        pathname: path,
        search: publicQuery.toString() ? "?" + publicQuery.toString() : "",
        hash: window.location.hash.slice(0, 32)
      }, portalOrigin);
    };

    // Let the router finish applying the new anchor before reporting it.
    const timer = window.setTimeout(notifyPortal, 0);
    window.addEventListener("hashchange", notifyPortal);
    window.addEventListener("popstate", notifyPortal);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("hashchange", notifyPortal);
      window.removeEventListener("popstate", notifyPortal);
    };
  }, [pathname, query]);

  return null;
}
