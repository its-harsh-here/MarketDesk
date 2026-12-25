import { PauseCircle } from "lucide-react";
import { useEffect } from "react";
import { api, type Alert } from "@/lib/api/client";
import { useAway, watchPresence } from "@/lib/away";

const PING_MS = 10 * 60_000; // the free server sleeps after 15 minutes without a request

/**
 * Pauses updates in a tab nobody is using (lib/away.ts) and says so. With an armed alert the server is still kept
 * awake, because alerts are only checked while it runs: the ping reaches the server but never the database.
 */
export function AwayNotice() {
  const away = useAway();
  useEffect(() => watchPresence(), []);
  useEffect(() => {
    if (!away) return;
    let armed = false;
    api.get<Alert[]>("/api/alerts").then((list) => { armed = list.some((a) => a.active); }).catch(() => undefined);
    const t = window.setInterval(() => {
      if (armed) void fetch("/api/health").catch(() => undefined);
    }, PING_MS);
    return () => window.clearInterval(t);
  }, [away]);
  if (!away) return null;
  return (
    <div role="status" className="fixed bottom-20 left-1/2 z-40 w-max max-w-[calc(100vw-32px)] -translate-x-1/2 rounded-full border border-line bg-elevated px-4 py-2 text-[13px] text-fg shadow-lg md:bottom-4">
      <PauseCircle className="mr-2 inline size-4 align-[-3px] text-info" aria-hidden />
      Updates paused while you are away. Tap, move or press a key to resume.
    </div>
  );
}
