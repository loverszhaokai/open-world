import { useEffect, useMemo, useRef } from "react";
import { HTML_PREVIEW_ESCAPE, HTML_PREVIEW_OPEN_LINK, htmlPreviewInAppTarget, htmlPreviewLinkTarget, htmlPreviewSandboxDocument } from "@/lib/html-preview";

// Browsers keep the click's activation for ~5s and noopener opens don't consume
// it, so a script could otherwise turn one click into many tabs.
const OPEN_LINK_INTERVAL_MS = 1000;
let lastLinkOpenedAt = -Infinity;

export function HtmlArtifactPreview({ html, title }: { html: string; title: string }) {
  const srcDoc = useMemo(() => htmlPreviewSandboxDocument(html), [html]);
  const frameRef = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    // Allowlisted links open from this trusted page as a normal tab (browser
    // login, no opener/referrer); the frames keep no popup or navigation rights.
    function openLink(event: MessageEvent) {
      const artifact = frameRef.current?.contentWindow?.[0];
      if (!artifact || event.source !== artifact) return;
      if (event.data?.type === HTML_PREVIEW_ESCAPE) {
        if (document.activeElement === frameRef.current) {
          frameRef.current?.dispatchEvent(new CustomEvent("paperclip:preview-escape", { bubbles: true }));
        }
        return;
      }
      if (event.data?.type !== HTML_PREVIEW_OPEN_LINK) return;
      const url = htmlPreviewLinkTarget(event.data.href) ?? htmlPreviewInAppTarget(event.data.href);
      // Only a real click in this preview: artifact scripts can post this message at
      // any time, and typing or clicking elsewhere on the host also grants activation.
      // Browsers without userActivation fail closed.
      const focused = document.activeElement === frameRef.current;
      if (!url || !focused || !navigator.userActivation?.isActive || event.timeStamp - lastLinkOpenedAt < OPEN_LINK_INTERVAL_MS) return;
      lastLinkOpenedAt = event.timeStamp;
      window.open(url, "_blank", "noopener,noreferrer");
    }
    window.addEventListener("message", openLink);
    return () => window.removeEventListener("message", openLink);
  }, []);
  return (
    <iframe
      ref={frameRef}
      title={`${title} rendered HTML`}
      srcDoc={srcDoc}
      // Never add allow-same-origin: the opaque origin is the cookie/storage
      // and parent-DOM security boundary, including after frame navigation.
      // Never add allow-popups*: links go through openLink's host allowlist.
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; fullscreen 'none'"
      className="block h-full min-h-0 w-full flex-1 border-0 bg-background"
    />
  );
}
