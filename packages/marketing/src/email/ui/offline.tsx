"use client";
/** "Arrived while this app was off" review: mark all reviewed, or start a skipped sequence for one person. */
import { useRouter } from "next/navigation";
import { Button, toast } from "@one/ui";
import { api, ErrorList, Row, TAP, useAction } from "./shared.tsx";

export function MarkReviewedButton({ slug, count }: { slug: string; count: number }) {
  const router = useRouter();
  const a = useAction();
  if (!count) return null;
  return (
    <div className="flex flex-col gap-2">
      <ErrorList errors={a.errors} />
      <Row>
        <Button className={TAP} loading={a.busy === "review"} data-testid="offline-review" onClick={() => a.run("review", async () => {
          await api(slug, "offline/review", "POST");
          toast("Marked as reviewed.", { tone: "success" });
          router.refresh();
        })}>Mark all as reviewed</Button>
      </Row>
    </div>
  );
}

export function StartSkippedButton({ slug, id, label }: { slug: string; id: string; label: string }) {
  const router = useRouter();
  const a = useAction();
  return (
    <div className="flex flex-col gap-2">
      <ErrorList errors={a.errors} />
      <Button variant="secondary" size="sm" className={TAP} loading={a.busy === "start"} data-testid="offline-start" onClick={() => a.run("start", async () => {
        const r = await api<{ started: number }>(slug, `offline/${id}/start`, "POST");
        toast(r.started ? "Started. Their first email goes out on schedule." : "They're already in it.", { tone: "success" });
        router.refresh();
      })}>{label}</Button>
    </div>
  );
}
